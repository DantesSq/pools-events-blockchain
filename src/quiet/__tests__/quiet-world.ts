import { BlockNotFoundError, bytesToHex, toEventSelector, type Hash, type Hex } from "viem";
import { KUB } from "@/chains/kub";
import type { ChainConfig } from "@/chains/types";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { address, hash } from "@/tracker/discovery/__tests__/creation-fixtures";
import { BlockLogs } from "@/tracker/logs/block-logs";
import { HeadTracker } from "@/tracker/logs/head-tracker";
import { TipAnswers } from "@/tracker/logs/tip-answers";
import type { BlockHeader, HeadUpdate, LogPage } from "@/tracker/logs/types";
import type { EndpointClient } from "@/tracker/providers/endpoint-client";
import { RpcError } from "@/tracker/providers/errors";
import { createRpcPool } from "@/tracker/providers/pool";
import { StatePoller } from "@/tracker/state/poll";
import { StateStream } from "@/tracker/state/stream";
import { bloomBitsOf } from "../bloom";
import { IntervalRead } from "../interval-read";

export const FIRST = "https://first.test";
export const SECOND = "https://second.test";
export const QUIET_DEPTH = 20;
export const BLOCK_MS = 3_000;
const SYNC = toEventSelector(UNIV2_SYNC_EVENT);
const PAIR = address(1);
const NO_BLOOM = bytesToHex(new Uint8Array(256));

type WorldBlock = BlockHeader & { logsBloom: Hex };
type LogQuery = { blockHash?: Hash; fromBlock?: bigint; toBlock?: bigint };
type BlockQuery = { blockTag?: string; blockNumber?: bigint; blockHash?: Hash; includeTransactions?: boolean };
type Endpoint = {
  url: string;
  down: boolean;
  lag: number;
  /** every header comes with an empty bloom, as from a node that does not keep them */
  noBlooms: boolean;
  /** range reads fail; a block's logs by its hash are served */
  noRanges: boolean;
  /** what it serves by number instead of the world's chain */
  chain?: WorldBlock[];
};

const endpoint = (url: string): ChainConfig["rpcs"][number] => ({ url, roles: ["head", "block-logs", "logs", "state"], measured: {
  probedAt: "2026-12-26", archive: true, recentState: true, supportsLogsByBlockHash: true,
  maxLogsRangeByAddress: 500, maxLogsRangeBySparseTopic: 500, maxLogsRangeByDenseTopic: 500,
} });

export const QUIET_CHAIN: ChainConfig = {
  ...KUB,
  blockTimeMs: BLOCK_MS, reorgDepth: QUIET_DEPTH, stateGapThresholdBlocks: 10_000,
  getLogs: { initialRange: 100, minUsefulRange: 1, maxRange: 500, tipByBlockHash: true },
  rpcs: [endpoint(FIRST), endpoint(SECOND)],
};

/** A logs bloom with `items` marked. Built with the function under test: `bloom.test.ts` checks that one against a real block. */
export function bloomOf(items: readonly Hex[]): Hex {
  const bloom = new Uint8Array(256);
  for (const item of items) for (const [byte, mask] of bloomBitsOf(item)) bloom[byte]! |= mask;
  return bytesToHex(bloom);
}

/** A chain of 3 s blocks, two endpoints of two operators, and the whole path from the interval read to one state stream. */
export class QuietWorld {
  now = 1_800_000_000_000;
  chain: WorldBlock[] = [];
  /** blocks with one Sync of the pair, by hash */
  readonly logged = new Set<Hash>();
  readonly endpoints: Endpoint[] = QUIET_CHAIN.rpcs.map(({ url }) => ({ url, down: false, lag: 0, noBlooms: false, noRanges: false }));
  readonly headerCalls: { url: string; query: BlockQuery }[] = [];
  readonly logCalls: { url: string; from?: bigint; to?: bigint; byHash?: Hash }[] = [];
  readonly byHash = new Map<Hash, WorldBlock>();
  readonly pool;
  readonly answers = new TipAnswers();
  readonly reader: IntervalRead;
  readonly tracker: HeadTracker;
  readonly blockLogs: BlockLogs;
  private follower: { stream: ReturnType<QuietWorld["streamFrom"]>; poller: StatePoller<{ events: string[] }, string> } | undefined;

  constructor(length: number, auditEvery = 0) {
    this.mine(length);
    this.pool = createRpcPool({
      config: QUIET_CHAIN, defaultMaxRequestsPerSecond: Infinity, now: () => this.now, log: { warn: () => {} }, retryWaitMaxMs: 0,
      createClient: (url, instrument) => ({
        getBlock: async (query: BlockQuery) => {
          const found = await instrument("eth_getBlock", async () => this.block(url, query));
          if (!found) throw new BlockNotFoundError(query);
          return found;
        },
        // the guard of a range read, which the state stream makes when it catches up over a long gap
        getBlockNumber: () => instrument("eth_blockNumber", async () => this.served(url).at(-1)!.number),
        getLogs: (query: LogQuery) => instrument("eth_getLogs", async () => this.logs(url, query)),
      } as unknown as EndpointClient),
    });
    this.reader = new IntervalRead({ pool: this.pool, config: QUIET_CHAIN, answers: this.answers, events: [UNIV2_SYNC_EVENT], auditEvery });
    this.tracker = new HeadTracker({ pool: this.pool, config: QUIET_CHAIN, tipRead: this.reader });
    this.blockLogs = new BlockLogs({ pool: this.pool, tracker: this.tracker, answers: this.answers, events: [UNIV2_SYNC_EVENT] });
  }

  /**
   * `count` new blocks. `logs` says which hold the pair's Sync (by default every fourth), and
   * `bloom` what a block's bloom marks when that is not its own log: an event that is not there.
   */
  mine(count: number, options: { logs?: (number: bigint) => boolean; bloom?: (number: bigint) => readonly Hex[] | undefined; label?: string } = {}): void {
    const { logs = (number) => number % 4n === 2n, bloom, label = "a" } = options;
    for (let index = 0; index < count; index++) {
      const number = BigInt(this.chain.length);
      const blockHash = hash(`${label}:${number}`);
      const has = logs(number);
      const block: WorldBlock = {
        number, hash: blockHash, parentHash: this.chain.at(-1)?.hash ?? hash("before genesis"), timestamp: BigInt(Math.floor(this.now / 1000)),
        logsBloom: bloomOf(bloom?.(number) ?? (has ? [PAIR, SYNC] : [])),
      };
      if (has) this.logged.add(blockHash);
      this.chain.push(block);
      this.byHash.set(blockHash, block);
      this.now += BLOCK_MS;
    }
  }

  /** Replaces the newest `count` blocks by as many others. */
  reorg(count: number, label = "fork"): void {
    this.chain = this.chain.slice(0, -count);
    this.mine(count, { label });
  }

  at(url: string): Endpoint {
    return this.endpoints.find((entry) => entry.url === url)!;
  }

  forget(): void {
    this.headerCalls.length = 0;
    this.logCalls.length = 0;
  }

  /** The head poll as the runner makes it, then the state stream's step. */
  async cycle(): Promise<HeadUpdate | undefined> {
    let update: HeadUpdate;
    try {
      update = await this.tracker.poll();
    } catch (error) {
      if (error instanceof RpcError && error.kind === "head-moved") return undefined;
      throw error;
    }
    await this.follower?.poller.poll(update);
    return update;
  }

  /** Follows the chain with a state stream restored at block `cursor`. */
  follow(cursor: number): void {
    const stream = this.streamFrom(this.chain[cursor]!);
    this.follower = { stream, poller: new StatePoller({
      pool: this.pool, tracker: this.tracker, config: QUIET_CHAIN, stream, blockLogs: this.blockLogs,
      request: { streamId: "state:v2", shape: "dense-topic", event: UNIV2_SYNC_EVENT },
    }) };
  }

  /** What the stream has applied, and what the chain holds between `from` and its cursor. */
  applied(from: number): { applied: string[]; truth: string[]; cursor: bigint } {
    const { stream } = this.follower!;
    const cursor = stream.cursor().number;
    const truth = this.chain.filter(({ number, hash: each }) => number > BigInt(from) && number <= cursor && this.logged.has(each)).map((block) => block.hash);
    return { applied: stream.getState(PAIR)!.events, truth, cursor };
  }

  private streamFrom(cursor: BlockHeader) {
    return new StateStream<{ events: string[] }, string>({
      scope: { chain: QUIET_CHAIN.chain, family: "v2", stream: "v2" }, reorgDepth: QUIET_DEPTH,
      initial: { cursor, states: new Map([[PAIR, { events: [] }]]) },
      decodeLog: (entry) => ({ poolId: PAIR, event: entry.blockHash }),
      applyEvent: (draft, event) => { draft.events.push(event); return draft; },
    });
  }

  private served(url: string): WorldBlock[] {
    const { lag, chain = this.chain } = this.at(url);
    return lag === 0 ? chain : chain.slice(0, -lag);
  }

  private block(url: string, query: BlockQuery): WorldBlock | null {
    this.headerCalls.push({ url, query });
    const { down, noBlooms } = this.at(url);
    if (down) throw new Error("fetch failed");
    const chain = this.served(url);
    const found = query.blockHash ? this.byHash.get(query.blockHash) : query.blockNumber === undefined ? chain.at(-1) : chain[Number(query.blockNumber)];
    if (!found) return null;
    return noBlooms ? { ...found, logsBloom: NO_BLOOM } : found;
  }

  private logs(url: string, { blockHash, fromBlock, toBlock }: LogQuery): LogPage["logs"] {
    this.logCalls.push({ url, from: fromBlock, to: toBlock, byHash: blockHash });
    const { down, noRanges } = this.at(url);
    if (down || (noRanges && !blockHash)) throw new Error("fetch failed");
    const chain = this.served(url);
    const blocks = blockHash ? chain.filter((block) => block.hash === blockHash) : chain.filter(({ number }) => number >= fromBlock! && number <= toBlock!);
    if (blockHash && blocks.length === 0) throw new Error("unknown block");
    return blocks.filter((block) => this.logged.has(block.hash)).map((block) => ({
      address: PAIR, topics: [SYNC], data: "0x", blockNumber: block.number, blockHash: block.hash,
      transactionHash: hash(`tx:${block.hash}`), transactionIndex: 0, logIndex: 0, removed: false,
    }));
  }
}
