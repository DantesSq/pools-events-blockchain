import { toEventSelector, type AbiEvent, type Hash, type Hex } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { BlockRef } from "../discovery/types";
import { toRpcError } from "../providers/endpoint-client";
import { RpcError } from "../providers/errors";
import type { RpcPool } from "../providers/pool";
import { prepareJournalPage } from "./journal-page";
import type { SocketFeed } from "./socket-feed";
import type { TipAnswer, TipAnswers } from "./tip-answers";
import type { BlockHeader, LogPage } from "./types";

/** A head seen longer ago than this is asked for again before the whole window is read from it. */
const FRESH_HEAD_MS = 5_000;
/** The chain moves on while a request travels, and the socket that spoke last may lag: the blocks of this time are added to what a read is expected to span. */
const SPAN_MARGIN_MS = 2_000;

/** A head seen at a moment; the chain has moved on since. */
type SeenHead = { number: bigint; at: number };
type Read = { answer: TipAnswer; url: string };

/** `header` when another operator has given it too; without one the caller asks an endpoint not in `exclude`. */
export type TipSighting = { block: BlockRef; header?: BlockHeader; exclude: readonly string[] };

/**
 * The newest blocks of a chain with `headSockets`, their logs and their head in one request (D68):
 * every reader's events from the last finished block to `latest`. The head is the last block that
 * has a log, as the answer gives the hash of no other; an empty newest block waits for the next
 * read, whose range covers it. The first block asked for is the last finished one, which had a log:
 * an answer without it, or with another hash there, is a reorg, and the whole window is read again.
 */
export class TipRead {
  private readonly pool: RpcPool;
  private readonly feed: Pick<SocketFeed, "header" | "newest">;
  private readonly answers: TipAnswers;
  private readonly events: readonly AbiEvent[];
  private readonly selectors: ReadonlySet<Hex>;
  private readonly rpcUrls: readonly string[];
  private readonly depth: bigint;
  private readonly blockTimeMs: number;
  private readonly now: () => number;
  private latest: TipAnswer | undefined;
  private seen: SeenHead | undefined;
  /** the highest head any answer gave, and when it was first given */
  private highest: SeenHead | undefined;
  private previous: { url: string; head: Hash; lagging: boolean } | undefined;
  private readonly counts = { reads: 0, windowReads: 0, confirmedBySocket: 0, confirmedByHttp: 0, doubted: 0 };

  constructor(options: {
    pool: RpcPool;
    config: Pick<ChainConfig, "chain" | "rpcs" | "reorgDepth" | "blockTimeMs">;
    feed: Pick<SocketFeed, "header" | "newest">;
    answers: TipAnswers;
    /** what any reader of the chain asks for: a block without one of these has no hash here */
    events: readonly AbiEvent[];
    now?: () => number;
  }) {
    const { pool, config, feed, answers, events, now = Date.now } = options;
    this.pool = pool;
    this.feed = feed;
    this.answers = answers;
    this.events = events;
    this.selectors = new Set(events.map((event) => toEventSelector(event)));
    this.rpcUrls = config.rpcs.map(({ url }) => url);
    this.depth = BigInt(config.reorgDepth);
    this.blockTimeMs = config.blockTimeMs;
    this.now = now;

    const logEndpoints = config.rpcs.filter(({ roles }) => roles.includes("block-logs"));
    const widest = this.depth + 2n + this.blocksIn(FRESH_HEAD_MS) + this.blocksIn(SPAN_MARGIN_MS);
    if (!logEndpoints.some(({ measured }) => measured.maxLogsRangeByDenseTopic >= widest)) {
      throw new Error(`${config.chain}: no block-logs endpoint serves the ${widest} blocks of a reorg window in one read`);
    }
    for (const { url } of logEndpoints) {
      if (!config.rpcs.some((other) => other.roles.includes("head") && hostOf(other.url) !== hostOf(url))) {
        throw new Error(`${config.chain}: no other operator's head endpoint can check the head ${hostOf(url)} gives`);
      }
    }
  }

  async read(journal: readonly BlockHeader[]): Promise<TipSighting> {
    const finished = journal.at(-1);
    const doubted = this.doubtedEndpoint(journal);
    if (doubted) this.counts.doubted++;
    const { answer, url } = (finished && await this.readAfter(finished, doubted)) ?? await this.readWindow(doubted);
    this.answers.keep(answer, journal);
    this.latest = answer;
    this.previous = { url, head: answer.head, lagging: this.lags(answer.to) };
    const block = { number: answer.to, hash: answer.head };
    if (finished?.hash === block.hash) return { block, header: finished, exclude: [] };
    const exclude = this.rpcUrls.filter((other) => hostOf(other) === hostOf(url));
    const pushed = this.feed.header(block.hash);
    if (pushed && [...pushed.hosts].some((host) => host !== hostOf(url))) {
      this.counts.confirmedBySocket++;
      return { block, header: pushed.header, exclude };
    }
    this.counts.confirmedByHttp++;
    return { block, exclude };
  }

  /** A header that costs no request: a pushed one, or one the last answer spells out, as it has the block's hash and the hash of the block below. */
  header(hash: Hash): BlockHeader | undefined {
    const pushed = this.feed.header(hash)?.header;
    if (pushed || !this.latest) return pushed;
    for (const [number, block] of this.latest.blocks) {
      if (block.hash !== hash) continue;
      const parent = this.latest.blocks.get(number - 1n);
      return parent && Object.freeze({ number, hash, parentHash: parent.hash });
    }
    return undefined;
  }

  status(): Readonly<{ reads: number; windowReads: number; confirmedBySocket: number; confirmedByHttp: number; doubted: number }> {
    return { ...this.counts };
  }

  /**
   * An endpoint that stands still, or follows a fork of its own, answers without an error, so the
   * pool would ask it first for as long as that lasts. It is asked last in the read after an answer
   * that led nowhere: its head lagged, or was not taken into the journal. The second also happens to
   * an endpoint merely ahead of the operator that checks its head.
   */
  private doubtedEndpoint(journal: readonly BlockHeader[]): string | undefined {
    const { previous } = this;
    this.previous = undefined;
    if (!previous) return undefined;
    return previous.lagging || !journal.some(({ hash }) => hash === previous.head) ? previous.url : undefined;
  }

  /** Below a head already given, or no new one for a while; on a chain that stands still the endpoints merely take turns. */
  private lags(head: bigint): boolean {
    if (!this.highest || head > this.highest.number) {
      this.highest = { number: head, at: this.now() };
      return false;
    }
    return head < this.highest.number || this.now() - this.highest.at >= FRESH_HEAD_MS;
  }

  /** The blocks from the last finished one on; undefined when they do not continue it, or it is further back than a reorg window. */
  private async readAfter(finished: BlockHeader, doubted: string | undefined): Promise<Read | undefined> {
    const newest = this.newestSeen();
    if (!newest || this.expectedHead(newest) - finished.number > this.depth) return undefined;
    const read = await this.logsFrom(finished.number, newest, doubted);
    return read.answer.blocks.get(finished.number)?.hash === finished.hash ? read : undefined;
  }

  private async readWindow(doubted: string | undefined): Promise<Read> {
    this.counts.windowReads++;
    let newest = this.newestSeen();
    if (!newest || this.now() - newest.at >= FRESH_HEAD_MS) {
      newest = { number: await this.pool.use({ role: "head" }, (client) => client.getBlockNumber({ cacheTime: 0 })), at: this.now() };
    }
    const from = newest.number - this.depth - 1n;
    return this.logsFrom(from > 0n ? from : 0n, newest, doubted);
  }

  private async logsFrom(from: bigint, newest: SeenHead, doubted: string | undefined): Promise<Read> {
    this.counts.reads++;
    const read = await this.pool.use({ role: "block-logs", last: doubted }, async (client, { url, measured }) => {
      // worked out for each endpoint: the one before may have taken seconds to fail
      const span = this.expectedHead(newest) - from + 1n;
      if (span > measured.maxLogsRangeByDenseTopic) {
        throw new RpcError(`Serves ${measured.maxLogsRangeByDenseTopic} blocks a read; about ${span} are due`, { method: "eth_getLogs", knownKind: "unsupported" });
      }
      try {
        return { url, answer: this.answerFrom(from, await client.getLogs({ events: this.events, strict: false, fromBlock: from, toBlock: "latest" })) };
      } catch (error) {
        throw anotherEndpointMay(toRpcError(error, "eth_getLogs"));
      }
    });
    this.seen = { number: read.answer.to, at: this.now() };
    return read;
  }

  private answerFrom(from: bigint, logs: LogPage["logs"]): TipAnswer {
    // the last finished block had a log, and a whole window without one is no answer either
    if (logs.length === 0) throw new RpcError(`No log from block ${from} on`, { method: "eth_getLogs", knownKind: "behind-head" });
    const to = logs.reduce((max, { blockNumber }) => blockNumber > max ? blockNumber : max, from);
    const ordered = prepareJournalPage({ from, to, logs }, { from, to }, []);
    const blocks = new Map<bigint, { hash: Hash; logs: LogPage["logs"] }>();
    for (const log of ordered) {
      const block = blocks.get(log.blockNumber);
      if (block) block.logs.push(log);
      else blocks.set(log.blockNumber, { hash: log.blockHash, logs: [log] });
    }
    return { from, to, head: ordered.at(-1)!.blockHash, selectors: this.selectors, blocks };
  }

  private newestSeen(): SeenHead | undefined {
    const pushed = this.feed.newest();
    if (!pushed || !this.seen) return pushed ?? this.seen;
    return pushed.at >= this.seen.at ? pushed : this.seen;
  }

  /** Where the chain is by the time an answer comes, rather too high than too low. */
  private expectedHead({ number, at }: SeenHead): bigint {
    return number + this.blocksIn(this.now() - at) + this.blocksIn(SPAN_MARGIN_MS);
  }

  private blocksIn(ms: number): bigint {
    return BigInt(Math.ceil(Math.max(ms, 0) / this.blockTimeMs));
  }
}

/** A range or a result too big for one endpoint is nothing the caller can make smaller here, but another endpoint may serve it. */
function anotherEndpointMay(error: RpcError): RpcError {
  if (error.kind !== "range-too-wide" && error.kind !== "too-many-results") return error;
  return new RpcError(error.message, { method: "eth_getLogs", knownKind: "unsupported", cause: error });
}

function hostOf(url: string): string {
  return new URL(url).host;
}
