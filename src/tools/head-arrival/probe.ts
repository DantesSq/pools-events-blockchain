import { toRpcError } from "@/tracker/providers/endpoint-client";
import type { EndpointReads, PushFeed, SeenBlock } from "./endpoints";

/** `sentMs` is from the slot's start; `outcome` is `has`, `missing`, `empty` (logs) or the error's kind. */
export type Attempt = { sentMs: number; tookMs: number; outcome: string; error?: string };
/** `complete` compares the answer with a read five slots later; null when one of the two is missing. */
export type LogAttempt = Attempt & { logs: number | null; complete: boolean | null };

export type SlotRecord = {
  slotStart: number;
  /** null: nobody had a block for this slot while it was followed */
  block: { number: number; hash: string } | null;
  pushMs: number | null;
  polls: Attempt[];
  confirmations: Attempt[];
  logs: { endpoint: string; attempts: LogAttempt[] }[];
  laterLogs: number | null;
};

export interface HeadArrivalOptions {
  blockTimeMs: number;
  slots: number;
  maxRequests: number;
  /** the endpoint the runner asks for the head */
  head: EndpointReads;
  /** the endpoint it confirms a new head on */
  confirm: EndpointReads;
  logs: readonly EndpointReads[];
  /** asked again for each block's logs five slots later */
  later: EndpointReads;
  push?: PushFeed;
  pushOnly?: boolean;
  /** endpoints that ban an address: never asked again after their first refusal */
  bansTheIp: readonly string[];
  save: (record: SlotRecord) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

const FIRST_POLL_MS = 1_000;
/** the first poll moves by this much from slot to slot, so a run covers every quarter second at one request a second */
const POLL_SHIFT_MS = 250;
const POLL_SHIFTS = 4;
const RETRY_MS = 1_000;
const MAX_POLLS = 8;
const MAX_TRIES = 5;
/** a push is looked for this often; it is far below what is being measured */
const PUSH_CHECK_MS = 10;
const LATER_SLOTS = 5;
/** away from the new block's own reads */
const LATER_READ_MS = 8_000;
const LATER_TRIES = 3;
/** an endpoint's refusal can be a whole HTML page */
const MAX_ERROR_LENGTH = 200;
/** Any other error may be a refusal: a ban can come as a 429, a 403 or a page of HTML. */
const NOT_REFUSALS: readonly string[] = ["behind-head", "timeout"];

type Followed = { record: SlotRecord; answers: Map<LogAttempt, string[]> };

/** Follows one slot at a time along the runner's own path: head seen, head confirmed, logs read. */
export class HeadArrivalProbe {
  private readonly options: HeadArrivalOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<unknown>;
  private readonly refused = new Set<string>();
  private readonly unsettled: Followed[] = [];
  private sent = 0;

  constructor(options: HeadArrivalOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  requests(): number {
    return this.sent;
  }

  /** `anchorMs` is any block's timestamp: the slots are counted from it. */
  async run(anchorMs: number): Promise<void> {
    const { blockTimeMs, slots, pushOnly } = this.options;
    let slotStart = anchorMs;
    for (let index = 0; index < slots; index++) {
      slotStart = Math.max(slotStart + blockTimeMs, nextSlot(anchorMs, blockTimeMs, this.now()));
      await this.sleepUntil(slotStart);
      const followed = await this.follow(slotStart, index);
      if (pushOnly) {
        await this.options.save(followed.record);
        continue;
      }
      this.unsettled.push(followed);
      await this.sleepUntil(slotStart + LATER_READ_MS);
      if (this.unsettled.length > LATER_SLOTS) await this.settle(this.unsettled.shift()!);
    }
    if (this.unsettled.length > 0) await this.sleepUntil(slotStart + LATER_SLOTS * blockTimeMs);
    for (const followed of this.unsettled.splice(0)) {
      await this.settle(followed);
      await this.sleep(RETRY_MS);
    }
  }

  private async follow(slotStart: number, index: number): Promise<Followed> {
    const record: SlotRecord = { slotStart, block: null, pushMs: null, polls: [], confirmations: [], logs: [], laterLogs: null };
    const followed: Followed = { record, answers: new Map() };
    const polling = this.options.pushOnly ? undefined : this.pollHead(record, index);
    const seen = await this.firstSeen(record);
    if (seen && !this.options.pushOnly) {
      await this.confirm(record, seen);
      await Promise.all(this.options.logs.map((endpoint) => this.readLogs(followed, endpoint, seen)));
    }
    await polling;
    const pushed = this.options.push?.arrival(slotStart);
    if (pushed) record.pushMs = pushed.atMs - slotStart;
    return followed;
  }

  private async pollHead(record: SlotRecord, index: number): Promise<void> {
    const firstPoll = record.slotStart + FIRST_POLL_MS + (index % POLL_SHIFTS) * POLL_SHIFT_MS;
    for (let poll = 0; poll < MAX_POLLS; poll++) {
      await this.sleepUntil(firstPoll + poll * RETRY_MS);
      const answer = await this.ask(this.options.head, record.slotStart, () => this.options.head.latest());
      if (!answer) return;
      const has = answer.value?.timestampMs === record.slotStart;
      record.polls.push({ ...answer.attempt, outcome: answer.value ? (has ? "has" : "missing") : answer.attempt.outcome });
      if (!has) continue;
      record.block ??= { number: answer.value!.number, hash: answer.value!.hash };
      return;
    }
  }

  /** Whichever says it first, the push or a poll, as that is the earliest the runner could act on it. */
  private async firstSeen(record: SlotRecord): Promise<Pick<SeenBlock, "number" | "hash"> | undefined> {
    const until = record.slotStart + this.options.blockTimeMs - RETRY_MS;
    while (this.now() < until) {
      const pushed = this.options.push?.arrival(record.slotStart);
      if (pushed) record.block ??= { number: pushed.block.number, hash: pushed.block.hash };
      if (record.block) return { number: record.block.number, hash: record.block.hash as SeenBlock["hash"] };
      await this.sleep(PUSH_CHECK_MS);
    }
    return undefined;
  }

  private async confirm(record: SlotRecord, seen: Pick<SeenBlock, "number" | "hash">): Promise<void> {
    const { confirm } = this.options;
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      if (attempt > 0) await this.sleep(RETRY_MS);
      const answer = await this.ask(confirm, record.slotStart, () => confirm.byNumber(seen.number));
      if (!answer) return;
      const outcome = answer.value ? (answer.value.hash === seen.hash ? "has" : "other-hash") : answer.attempt.outcome;
      record.confirmations.push({ ...answer.attempt, outcome });
      // a 429 says nothing about the block, and asking again would only bring another
      if (outcome === "has" || outcome === "rate-limited") return;
    }
  }

  private async readLogs(followed: Followed, endpoint: EndpointReads, seen: Pick<SeenBlock, "hash">): Promise<void> {
    const attempts: LogAttempt[] = [];
    followed.record.logs.push({ endpoint: endpoint.url, attempts });
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      if (attempt > 0) await this.sleep(RETRY_MS);
      const answer = await this.ask(endpoint, followed.record.slotStart, () => endpoint.logKeys(seen.hash));
      if (!answer) return;
      const keys = answer.value;
      const outcome = keys ? (keys.length > 0 ? "has" : "empty") : answer.attempt.outcome;
      const entry: LogAttempt = { ...answer.attempt, outcome, logs: keys?.length ?? null, complete: null };
      attempts.push(entry);
      if (keys) followed.answers.set(entry, keys);
      if (outcome === "has" || outcome === "rate-limited") return;
    }
  }

  private async settle(followed: Followed): Promise<void> {
    const { record, answers } = followed;
    const laterKeys = record.block && answers.size > 0 ? await this.readLater(record.slotStart, record.block.hash as SeenBlock["hash"]) : undefined;
    if (laterKeys) {
      record.laterLogs = laterKeys.length;
      const expected = new Set(laterKeys);
      for (const [attempt, keys] of answers) attempt.complete = keys.length === expected.size && keys.every((key) => expected.has(key));
    }
    await this.options.save(record);
  }

  private async readLater(slotStart: number, hash: SeenBlock["hash"]): Promise<string[] | undefined> {
    const { later } = this.options;
    for (let attempt = 0; attempt < LATER_TRIES; attempt++) {
      if (attempt > 0) await this.sleep(RETRY_MS);
      const answer = await this.ask(later, slotStart, () => later.logKeys(hash));
      if (!answer) return undefined;
      if (answer.value) return answer.value;
    }
    return undefined;
  }

  /** Undefined when the endpoint may no longer be asked: it refused and bans, or the request budget is spent. */
  private async ask<T>(endpoint: EndpointReads, slotStart: number, read: () => Promise<T>): Promise<{ attempt: Attempt; value?: T } | undefined> {
    if (this.refused.has(endpoint.url) || this.sent >= this.options.maxRequests) return undefined;
    this.sent++;
    const sentAt = this.now();
    const attempt: Attempt = { sentMs: sentAt - slotStart, tookMs: 0, outcome: "has" };
    try {
      const value = await read();
      attempt.tookMs = this.now() - sentAt;
      return { attempt, value };
    } catch (error) {
      const { kind, message } = toRpcError(error);
      attempt.tookMs = this.now() - sentAt;
      attempt.error = message.slice(0, MAX_ERROR_LENGTH);
      attempt.outcome = kind === "behind-head" ? "missing" : kind;
      if (this.options.bansTheIp.includes(endpoint.url) && !NOT_REFUSALS.includes(kind)) {
        this.refused.add(endpoint.url);
        console.warn(`[head-arrival] ${new URL(endpoint.url).host} refused (${kind}); it is not asked again`);
      }
      return { attempt };
    }
  }

  private async sleepUntil(at: number): Promise<void> {
    const wait = at - this.now();
    if (wait > 0) await this.sleep(wait);
  }
}

/** The first slot that has not started yet. */
function nextSlot(anchorMs: number, blockTimeMs: number, now: number): number {
  return anchorMs + Math.ceil((now - anchorMs) / blockTimeMs) * blockTimeMs;
}
