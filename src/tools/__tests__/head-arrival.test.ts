import { describe, expect, it } from "bun:test";
import type { Hash } from "viem";
import { RpcError } from "@/tracker/providers/errors";
import type { EndpointReads, PushFeed, SeenBlock } from "../head-arrival/endpoints";
import { HeadArrivalProbe, type HeadArrivalOptions, type SlotRecord } from "../head-arrival/probe";
import { compareSetting, pushAgainstPolls, shareByOffset, summaryLines } from "../head-arrival/summary";

const SLOT = 12_000;
const ANCHOR = 1_200_000;
const LOGS = ["a", "b", "c"];

/** Time moves only when everyone waiting has been let go up to it. */
class ScriptedClock {
  private at: number;
  private waiting: { until: number; resolve: () => void }[] = [];

  constructor(at: number) { this.at = at; }

  now = () => this.at;
  sleep = (ms: number) => new Promise<void>((resolve) => { this.waiting.push({ until: this.at + ms, resolve }); });

  async drive(run: Promise<void>): Promise<void> {
    let done = false;
    const ended = run.finally(() => { done = true; });
    while (!done) {
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      const next = this.waiting.sort((a, b) => a.until - b.until).shift();
      if (!next) { await new Promise((resolve) => setTimeout(resolve, 0)); continue; }
      this.at = Math.max(this.at, next.until);
      next.resolve();
    }
    await ended;
  }
}

/** An endpoint that has each slot's block `arrivesMs` into it, and its full logs `logsMs` into it. */
class ScriptedEndpoint implements EndpointReads {
  asked = 0;
  constructor(
    readonly url: string,
    private readonly clock: ScriptedClock,
    private readonly chain: { arrivesMs: number; logsMs?: number; missed?: number; refuses?: boolean },
  ) {}

  async latest(): Promise<SeenBlock> {
    this.count();
    return blockAt(this.newest());
  }

  async byNumber(number: number): Promise<SeenBlock> {
    this.count();
    if (number > this.newest()) throw new RpcError("no block", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
    return blockAt(number);
  }

  async logKeys(hash: Hash): Promise<string[]> {
    this.count();
    const complete = this.clock.now() >= ANCHOR + Number(hash) * SLOT + (this.chain.logsMs ?? 0);
    return complete ? LOGS : LOGS.slice(0, 1);
  }

  private count() {
    this.asked++;
    if (this.chain.refuses) throw new RpcError("banned", { method: "eth_getBlockByNumber", httpStatus: 403 });
  }

  /** blocks are numbered by their slot, so a missed slot leaves its number out */
  private newest(): number {
    const slot = Math.floor((this.clock.now() - ANCHOR - this.chain.arrivesMs) / SLOT);
    return slot === this.chain.missed ? slot - 1 : slot;
  }
}

class ScriptedPush implements PushFeed {
  constructor(private readonly clock: ScriptedClock, private readonly arrivesMs: number) {}
  arrival(slotStart: number) {
    const atMs = slotStart + this.arrivesMs;
    return this.clock.now() >= atMs ? { atMs, block: blockAt((slotStart - ANCHOR) / SLOT) } : undefined;
  }
}

function blockAt(number: number): SeenBlock {
  return { number, hash: `0x${number.toString(16)}`, timestampMs: ANCHOR + number * SLOT };
}

type Scene = { head?: number; confirm?: number; logsMs?: number; missed?: number; refuses?: boolean; push?: number; slots?: number };

async function follow(scene: Scene, extra: Partial<HeadArrivalOptions> = {}) {
  const clock = new ScriptedClock(ANCHOR + 500);
  const chain = { arrivesMs: scene.head ?? 2_600, missed: scene.missed };
  const head = new ScriptedEndpoint("https://head.test", clock, chain);
  const confirm = new ScriptedEndpoint("https://confirm.test", clock, { arrivesMs: scene.confirm ?? 2_600, refuses: scene.refuses });
  const logs = new ScriptedEndpoint("https://logs.test", clock, { arrivesMs: 0, logsMs: scene.logsMs });
  const records: SlotRecord[] = [];
  const probe = new HeadArrivalProbe({
    blockTimeMs: SLOT, slots: scene.slots ?? 1, maxRequests: 1_000, head, confirm, logs: [logs], later: logs,
    push: scene.push === undefined ? undefined : new ScriptedPush(clock, scene.push),
    bansTheIp: ["https://confirm.test"], save: async (record) => { records.push(record); }, now: clock.now, sleep: clock.sleep, ...extra,
  });
  await clock.drive(probe.run(ANCHOR));
  return { records, confirm, probe };
}

describe("head arrival probe", () => {
  it("asks once a second until the block is there, then confirms it and reads its logs at once", async () => {
    const { records: [record] } = await follow({});
    expect(record!.polls.map(({ sentMs, outcome }) => [sentMs, outcome])).toEqual([[1_000, "missing"], [2_000, "missing"], [3_000, "has"]]);
    expect(record!.block?.number).toBe(1);
    expect(record!.confirmations.map(({ outcome }) => outcome)).toEqual(["has"]);
    expect(record!.confirmations[0]!.sentMs).toBeLessThanOrEqual(3_010);
    expect(record!.logs[0]!.attempts).toMatchObject([{ outcome: "has", logs: 3, complete: true }]);
  });

  it("starts a quarter of a second later in each slot", async () => {
    const { records } = await follow({ slots: 5 });
    expect(records.map(({ polls }) => polls[0]!.sentMs)).toEqual([1_000, 1_250, 1_500, 1_750, 1_000]);
  });

  it("confirms from the push when it comes first, and goes on polling", async () => {
    const { records: [record] } = await follow({ push: 2_300, confirm: 2_000 });
    expect(record!.pushMs).toBe(2_300);
    expect(record!.confirmations[0]!.sentMs).toBeLessThanOrEqual(2_310);
    expect(record!.polls.at(-1)).toMatchObject({ sentMs: 3_000, outcome: "has" });
  });

  it("records a confirming endpoint that is behind, and asks it again a second later", async () => {
    const { records: [record] } = await follow({ confirm: 4_500 });
    expect(record!.confirmations.map(({ outcome }) => outcome)).toEqual(["missing", "missing", "has"]);
  });

  it("finds logs that were short with no error", async () => {
    const { records: [record] } = await follow({ logsMs: 5_000 });
    expect(record!.logs[0]!.attempts).toMatchObject([{ outcome: "has", logs: 1, complete: false }]);
    expect(record!.laterLogs).toBe(3);
  });

  it("records a missed slot and stops asking for its block", async () => {
    const { records: [record] } = await follow({ missed: 1 });
    expect(record!.block).toBeNull();
    expect(record!.polls).toHaveLength(8);
    expect(record!.confirmations).toEqual([]);
  });

  it("never asks an endpoint that bans again after it refused", async () => {
    const { records, confirm } = await follow({ refuses: true, slots: 3 });
    expect(confirm.asked).toBe(1);
    expect(records.map(({ confirmations }) => confirmations.length)).toEqual([1, 0, 0]);
    expect(records[0]!.confirmations[0]!.error).toBe("banned");
    expect(records.every(({ logs }) => logs[0]!.attempts.length === 1)).toBe(true);
  });

  it("stops at its request budget", async () => {
    const { probe } = await follow({ slots: 4 }, { maxRequests: 5 });
    expect(probe.requests()).toBe(5);
  });

  it("sends nothing when only the push is followed", async () => {
    const { records, probe } = await follow({ push: 2_300, slots: 3 }, { pushOnly: true });
    expect(probe.requests()).toBe(0);
    expect(records.map(({ pushMs }) => pushMs)).toEqual([2_300, 2_300, 2_300]);
  });
});

describe("head arrival summary", () => {
  it("replays a delay and a retry step on known arrivals", () => {
    const setting = compareSetting([1_900, 4_000, 4_100, 5_200], 4_000, 1_000);
    expect(setting).toEqual({ delayMs: 4_000, retryMs: 1_000, averageMs: 4_750, p90Ms: 6_000, requestsPerBlock: 1.75 });
    expect(compareSetting([2_600], 2_000, 250)).toMatchObject({ averageMs: 2_750, requestsPerBlock: 4 });
  });

  it("counts a block once there as there later in its slot", () => {
    const shares = shareByOffset([record({ polls: [poll(1_004, "missing"), poll(2_003, "has")] }), record({ polls: [poll(1_001, "has")] })]);
    expect(shares.slice(0, 3)).toEqual([{ offsetMs: 1_000, asked: 2, there: 1 }, { offsetMs: 2_000, asked: 2, there: 2 }, { offsetMs: 3_000, asked: 2, there: 2 }]);
  });

  it("shows polls that missed a block already pushed", () => {
    const agreement = pushAgainstPolls([record({ pushMs: 2_000, polls: [poll(1_500, "missing"), poll(2_500, "missing"), poll(3_500, "has")] })]);
    expect(agreement).toMatchObject({ pushed: 1, missedAfterPush: { count: 1, p50: 500 }, hadBeforePush: { count: 0 } });
  });

  it("summarises an empty run", () => {
    expect(summaryLines([])).toEqual(["0 slots, 0 blocks, 0 without one", "pushed: none"]);
  });
});

function poll(sentMs: number, outcome: string) {
  return { sentMs, tookMs: 50, outcome };
}

function record(fields: Partial<SlotRecord>): SlotRecord {
  return { slotStart: ANCHOR, block: { number: 1, hash: "0x1" }, pushMs: null, polls: [], confirmations: [], logs: [], laterLogs: null, ...fields };
}
