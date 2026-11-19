import type { ChainConfig } from "@/chains/types";
import type { NormalizedChain } from "@/types/chains";
import { RpcError, type RpcErrorKind } from "../providers/errors";
import type { RpcPool } from "../providers/pool";
import { PageValidationError, prepareStatePage, type PageValidationReason } from "../state/prepare-page";
import { createGetLogsByBlockHash, type LogFilter, type LogRangeRequest, type PrepareLogPage } from "./get-logs";
import type { HeadTracker } from "./head-tracker";
import type { BlockInterval } from "./intervals";
import { RangeLogSource } from "./source";
import type { LogPage, LogSource } from "./types";

const errorKinds = {
  range: "invalid-request",
  "journal-mismatch": "journal-mismatch",
  malformed: "invalid-response",
  inconsistent: "invalid-response",
} as const satisfies Record<PageValidationReason, RpcErrorKind>;

/**
 * Validate inside the provider's operation so a rejected page can fail over before it is returned.
 * After a journal mismatch, head-moved tells the caller to poll and handle any rollback first.
 *
 * Blocks whose hash the head journal holds (the reorg window) are read one by one BY HASH: the
 * answer is for that exact block or an error, never a lagging backend's empty page. Older blocks
 * (catch-up) are read by range. `tipByBlockHash: false` keeps everything on ranges.
 * By hash costs one request per block, a range page two (logs + head guard), so a reader that stays
 * well behind the head (discovery) sets `maxBlocksByHash` and takes one range page for longer requests.
 */
export class JournalLogSource implements LogSource {
  readonly chain: NormalizedChain;
  private readonly tracker: Pick<HeadTracker, "headers">;
  private readonly maxBlocksByHash: bigint | undefined;
  private readonly ranges: RangeLogSource;
  private readonly byHash: ReturnType<typeof createGetLogsByBlockHash> | undefined;

  constructor(options: {
    pool: RpcPool;
    config: Pick<ChainConfig, "chain" | "getLogs">;
    tracker: Pick<HeadTracker, "headers">;
    /** A request for more blocks than this goes by range as a whole. Unset: every journaled block by hash. */
    maxBlocksByHash?: number;
  }) {
    const { pool, config, tracker, maxBlocksByHash } = options;
    if (maxBlocksByHash !== undefined && (!Number.isSafeInteger(maxBlocksByHash) || maxBlocksByHash < 1)) {
      throw new Error("Invalid by-hash block limit");
    }
    this.chain = config.chain;
    this.tracker = tracker;
    this.maxBlocksByHash = maxBlocksByHash === undefined ? undefined : BigInt(maxBlocksByHash);
    const prepare: PrepareLogPage = (page, expected) => this.prepare(page, expected);
    this.ranges = new RangeLogSource({ pool, config, preparePage: prepare });
    this.byHash = config.getLogs.tipByBlockHash === false ? undefined : createGetLogsByBlockHash(pool, prepare);
  }

  async page(request: LogRangeRequest): Promise<LogPage> {
    const { fromBlock, toBlock, streamId: _streamId, shape: _shape, ...filter } = request;
    const tooLong = this.maxBlocksByHash !== undefined && toBlock - fromBlock + 1n > this.maxBlocksByHash;
    if (!this.byHash || tooLong) return this.ranges.page(request);
    if (fromBlock < 0n || toBlock < fromBlock) {
      throw new RpcError("Invalid block interval", { method: "eth_getLogs", knownKind: "invalid-request" });
    }
    const journal = this.tracker.headers();
    const oldest = journal.reduce((min, header) => (header.number < min ? header.number : min), toBlock + 1n);
    if (fromBlock < oldest) return this.ranges.page({ ...request, toBlock: oldest - 1n });
    const header = journal.find((entry) => entry.number === fromBlock);
    // the journal is contiguous up to the head; a hole means the request outran the tracker
    if (!header) throw new RpcError(`Head journal has no block ${fromBlock}`, { method: "eth_getLogs", knownKind: "head-moved" });
    try {
      const page = await this.byHash(header, filter as LogFilter);
      return { ...page, blockHash: header.hash };
    } catch (error) {
      if (!(error instanceof RpcError) || error.kind !== "behind-head") throw error;
      // No endpoint knows this hash: the block was orphaned after the head poll, or has not reached
      // them yet. The next head poll settles which, so the caller retries instead of failing.
      throw new RpcError(`No endpoint knows block ${header.number} by its journaled hash`, { method: "eth_getLogs", knownKind: "head-moved", cause: error });
    }
  }

  private prepare(page: LogPage, expected: BlockInterval): LogPage["logs"] {
    try {
      return prepareStatePage(page, expected, this.tracker.headers());
    } catch (error) {
      if (!(error instanceof PageValidationError)) throw error;
      throw new RpcError(error.message, { method: "eth_getLogs", knownKind: errorKinds[error.reason], cause: error });
    }
  }
}
