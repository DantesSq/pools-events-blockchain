import { toEventSelector, type AbiEvent, type Hash, type Hex } from "viem";
import type { ChainConfig } from "@/chains/types";
import { createGetLogsByBlockHash } from "@/tracker/logs/get-logs";
import { headerFrom } from "@/tracker/logs/head-tracker";
import { prepareJournalPage } from "@/tracker/logs/journal-page";
import type { TipAnswer, TipAnswers } from "@/tracker/logs/tip-answers";
import type { TipSighting } from "@/tracker/logs/tip-read";
import type { BlockHeader, LogPage } from "@/tracker/logs/types";
import { toRpcError, type EndpointClient } from "@/tracker/providers/endpoint-client";
import { RpcError } from "@/tracker/providers/errors";
import type { EndpointInfo, RpcPool } from "@/tracker/providers/pool";
import { bloomBitsOf, bloomBytes, bloomHolds, type BloomBits } from "./bloom";

/** An audit that could not be made keeps its blocks for the next; past this many they are let go, so an endpoint that never serves the range cannot grow the list for ever. */
export const MAX_BLOCKS_AWAITING_AUDIT = 1_000;

type Sighted = { header: BlockHeader; bloom: Uint8Array };
type RpcBlock = { number: bigint | null; hash: Hash | null; parentHash: Hash; timestamp?: bigint; logsBloom: Hex | null };

/**
 * A log the chain holds in a block whose bloom said it had none: this endpoint's blooms cannot be
 * trusted, and the state read since the audit before this one may lack a log. No later cycle cures
 * that, so it is no `RpcError` and stops the chain's run. `blockNumber` is the lowest such block:
 * state saved below it is whole.
 */
export class BloomMissError extends Error {
  readonly blockNumber: bigint;

  constructor(message: string, blockNumber: bigint) {
    super(message);
    this.name = "BloomMissError";
    this.blockNumber = blockNumber;
  }
}

/**
 * The head and the logs of a quiet chain, read every few blocks and not every block, in the place
 * of `TipRead` (D68), whose head is the last block WITH A LOG and so stands still on a chain like
 * this. One read: `latest`, then the header of every block since the last finished one, by number
 * from the same endpoint. Each header's `logsBloom` is tested for the events the chain's readers
 * ask for; only a block whose bloom shows one has its logs read, BY ITS HASH. So every log read is
 * for one block on one fork or an error, as on the chains read every block, and a block without a
 * read is one whose own header says it holds no such log. The answer is kept in `TipAnswers`,
 * from where `BlockLogs.held` gives the state steps and discovery their pages without a request.
 *
 * The head is handed to the head tracker WITHOUT its header, so the tracker asks another endpoint
 * for it: that is the confirmation, and the headers read here are taken only where their hashes
 * link up to that confirmed head.
 *
 * What this adds to trust is the bloom. A header that links by hash carries it, and a node
 * computes it from the same receipts its logs come from, but nothing here recomputes a header's
 * hash. Every `auditEvery` reads one range read of the same events over the blocks judged since
 * the last audit is compared with what the blooms showed: a log in a block judged empty is a
 * `BloomMissError`. A range read can lack a lagging backend's newest logs, so the audit can miss
 * but cannot cry wolf.
 */
export class IntervalRead {
  private readonly pool: RpcPool;
  private readonly answers: TipAnswers;
  private readonly events: readonly AbiEvent[];
  private readonly selectors: ReadonlySet<Hex>;
  private readonly bits: readonly BloomBits[];
  private readonly depth: bigint;
  private readonly auditEvery: number;
  private readonly logsAt: ReturnType<typeof createGetLogsByBlockHash>;
  /** the headers of the last read, for the head tracker's walk down from its head */
  private held = new Map<Hash, BlockHeader>();
  /** every block judged by its bloom since the last audit, and those a log was found in */
  private readonly judged = new Map<bigint, Hash>();
  private readonly withLogs = new Set<Hash>();
  private readsSinceAudit = 0;
  private readonly counts = { reads: 0, headers: 0, flagged: 0, flaggedWithoutLog: 0, audits: 0, auditsFailed: 0, blocksNotAudited: 0 };

  constructor(options: {
    pool: RpcPool;
    config: Pick<ChainConfig, "chain" | "reorgDepth">;
    answers: TipAnswers;
    /** what any reader of the chain asks for: a block whose bloom shows none of these is not read */
    events: readonly AbiEvent[];
    /** 0: never */
    auditEvery: number;
  }) {
    const { pool, config, answers, events, auditEvery } = options;
    if (events.length === 0) throw new Error(`${config.chain}: an interval read needs the events to look for`);
    if (!Number.isSafeInteger(auditEvery) || auditEvery < 0) throw new Error("Invalid audit interval");
    this.pool = pool;
    this.answers = answers;
    this.events = events;
    this.selectors = new Set(events.map((event) => toEventSelector(event)));
    this.bits = [...this.selectors].map((selector) => bloomBitsOf(selector));
    this.depth = BigInt(config.reorgDepth);
    this.auditEvery = auditEvery;
    this.logsAt = createGetLogsByBlockHash(pool, (page, expected) => prepareJournalPage(page, expected, []));
  }

  async read(journal: readonly BlockHeader[]): Promise<TipSighting> {
    const finished = journal.at(-1);
    this.counts.reads++;
    const { blocks, exclude } = await this.pool.use({ role: "head" }, (client, endpoint) => this.sight(client, endpoint, finished));
    const head = blocks.at(-1)!.header;
    if (finished?.hash === head.hash) return { block: head, header: finished, exclude: [] };
    const block = { number: head.number, hash: head.hash };
    // an endpoint behind the journal, or a fork that is shorter: the head tracker settles which, and no block here is new
    if (finished && head.number <= finished.number) return { block, exclude };
    this.answers.keep(await this.answerFor(blocks), journal);
    this.held = new Map(blocks.map(({ header }) => [header.hash, header]));
    await this.auditIfDue();
    return { block, exclude };
  }

  /** A header of the last read costs the head tracker no request. */
  header(hash: Hash): BlockHeader | undefined {
    return this.held.get(hash);
  }

  status(): Readonly<{ reads: number; headers: number; flagged: number; flaggedWithoutLog: number; audits: number; auditsFailed: number; blocksNotAudited: number }> {
    return { ...this.counts };
  }

  /**
   * `latest` and the blocks between it and the last finished one, oldest first, all from one
   * endpoint. The head alone on the first read, when it did not move on, and over a gap longer
   * than a reorg window, where the head tracker rebuilds its journal by hash and the state steps
   * read what they miss themselves.
   */
  private async sight(client: EndpointClient, endpoint: EndpointInfo, finished: BlockHeader | undefined): Promise<{ blocks: Sighted[]; exclude: readonly string[] }> {
    const head = sighted(await client.getBlock({ blockTag: "latest", includeTransactions: false }));
    const exclude = endpoint.eligibleEndpointCount > 1 ? [endpoint.url] : [];
    const gap = finished ? head.header.number - finished.number : 0n;
    if (gap <= 1n || gap > this.depth) {
      this.counts.headers++;
      return { blocks: [head], exclude };
    }
    const numbers = Array.from({ length: Number(gap) - 1 }, (_, index) => finished!.number + 1n + BigInt(index));
    // every answer is awaited even when one fails, so a retry cannot overlap a pending batch member
    const settled = await endpoint.together(numbers.length, () => Promise.allSettled(
      numbers.map((blockNumber) => client.getBlock({ blockNumber, includeTransactions: false })),
    ));
    const blocks: Sighted[] = [];
    for (const entry of settled) {
      if (entry.status === "rejected") throw toRpcError(entry.reason, "eth_getBlockByNumber");
      blocks.push(sighted(entry.value));
    }
    blocks.push(head);
    this.counts.headers += blocks.length;
    checkLinked(blocks);
    return { blocks, exclude };
  }

  private async answerFor(blocks: readonly Sighted[]): Promise<TipAnswer> {
    const found = new Map<bigint, { hash: Hash; logs: LogPage["logs"] }>();
    for (const { header, bloom } of blocks) {
      this.judged.set(header.number, header.hash);
      if (!this.bits.some((bits) => bloomHolds(bloom, bits))) continue;
      this.counts.flagged++;
      const { logs } = await this.logsAt(header, { events: this.events, strict: false });
      if (logs.length === 0) {
        this.counts.flaggedWithoutLog++;
        continue;
      }
      found.set(header.number, { hash: header.hash, logs });
      this.withLogs.add(header.hash);
    }
    const head = blocks.at(-1)!.header;
    return { from: blocks[0]!.header.number, to: head.number, head: head.hash, selectors: this.selectors, blocks: found };
  }

  private async auditIfDue(): Promise<void> {
    if (this.auditEvery === 0 || ++this.readsSinceAudit < this.auditEvery) return;
    let from: bigint | undefined;
    let to: bigint | undefined;
    for (const number of this.judged.keys()) {
      if (from === undefined || number < from) from = number;
      if (to === undefined || number > to) to = number;
    }
    if (from === undefined || to === undefined) return;
    let logs: LogPage["logs"];
    try {
      logs = await this.pool.use({ role: "logs" }, (client) => client.getLogs({ events: this.events, strict: false, fromBlock: from, toBlock: to }));
    } catch {
      // a second opinion that could not be had now is asked for again at the next read
      this.counts.auditsFailed++;
      if (this.judged.size > MAX_BLOCKS_AWAITING_AUDIT) this.forgetJudged(true);
      return;
    }
    this.counts.audits++;
    let missed: LogPage["logs"][number] | undefined;
    for (const log of logs) {
      if (this.judged.get(log.blockNumber) !== log.blockHash || this.withLogs.has(log.blockHash)) continue;
      if (!missed || log.blockNumber < missed.blockNumber) missed = log;
    }
    this.forgetJudged(false);
    if (missed) {
      throw new BloomMissError(`Block ${missed.blockNumber} (${missed.blockHash}) holds a log of ${missed.address} that its bloom did not show`, missed.blockNumber);
    }
  }

  private forgetJudged(unaudited: boolean): void {
    if (unaudited) this.counts.blocksNotAudited += this.judged.size;
    this.judged.clear();
    this.withLogs.clear();
    this.readsSinceAudit = 0;
  }
}

function sighted(block: RpcBlock): Sighted {
  const header = headerFrom(block, "eth_getBlockByNumber");
  if (block.logsBloom === null) throw new RpcError("Block has no logs bloom", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
  return { header, bloom: bloomBytes(block.logsBloom) };
}

/** Blocks asked for by number may come from an endpoint that changed its mind between two of them. */
function checkLinked(blocks: readonly Sighted[]): void {
  for (let index = 1; index < blocks.length; index++) {
    const parent = blocks[index - 1]!.header;
    const child = blocks[index]!.header;
    if (child.parentHash !== parent.hash || child.number !== parent.number + 1n) {
      throw new RpcError(`Blocks ${parent.number} and ${child.number} read by number do not link`, { method: "eth_getBlockByNumber", knownKind: "behind-head" });
    }
  }
}
