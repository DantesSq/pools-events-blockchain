import { BlockNotFoundError, toEventSelector, type Hash } from "viem";
import type { ChainConfig, RpcRole } from "@/chains/types";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { address, hash } from "../../discovery/__tests__/creation-fixtures";
import type { EndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { StatePoller } from "../../state/poll";
import { StateStream } from "../../state/stream";
import { BlockLogs } from "../block-logs";
import type { HeadConnection, HeadListener } from "../head-socket";
import { HeadTracker } from "../head-tracker";
import { SocketFeed } from "../socket-feed";
import { TipAnswers } from "../tip-answers";
import { TipRead } from "../tip-read";
import type { BlockHeader, HeadUpdate, LogPage } from "../types";

export const SHORT = "https://short.test";
export const WIDE = "https://wide.test";
export const HEADERS = "https://headers.test";
/** the same operator as the first log endpoint */
export const SHORT_SOCKET = "wss://short.test";
export const OTHER_SOCKET = "wss://push.test";

export const BLOCK_MS = 200;
export const CYCLE_MS = 2_000;
export const REORG_DEPTH = 40;
/** less than a reorg window, as sentio's 100 is on Base */
export const SHORT_RANGE = 40;
const SYNC = toEventSelector(UNIV2_SYNC_EVENT);
const PAIR = address(1);

type LogQuery = { blockHash?: Hash; fromBlock?: bigint; toBlock?: bigint | "latest" };
type BlockQuery = { blockTag?: string; blockNumber?: bigint; blockHash?: Hash };
type Endpoint = { url: string; down: boolean; lag: number; /** what it serves instead of the world's chain */ chain?: BlockHeader[] };

const endpoint = (url: string, roles: RpcRole[], range: number): ChainConfig["rpcs"][number] => ({ url, roles, measured: {
  probedAt: "2026-12-17", archive: true, recentState: true, supportsLogsByBlockHash: true,
  maxLogsRangeByAddress: range, maxLogsRangeBySparseTopic: range, maxLogsRangeByDenseTopic: range,
} });

export const FAST_CHAIN: ChainConfig = {
  ...ETHEREUM,
  blockTimeMs: BLOCK_MS, pollIntervalMs: CYCLE_MS, headPollDelayMs: undefined, reorgDepth: REORG_DEPTH, stateGapThresholdBlocks: 10_000,
  getLogs: { initialRange: 100, minUsefulRange: 1, maxRange: 500 },
  headSockets: [SHORT_SOCKET, OTHER_SOCKET].map((url) => ({ url, probedAt: "2026-12-17" })),
  rpcs: [endpoint(SHORT, ["block-logs"], SHORT_RANGE), endpoint(WIDE, ["block-logs", "logs", "head"], 500), endpoint(HEADERS, ["head"], 0)],
};

class WorldSocket implements HeadConnection {
  readonly url: string;
  listener: HeadListener | undefined;
  private readonly world: TipWorld;
  constructor(world: TipWorld, url: string) { this.world = world; this.url = url; }
  async open(listener: HeadListener): Promise<void> {
    if (this.world.socketsDown.has(this.url)) throw new Error("refused");
    this.listener = listener;
  }
  close(): void { this.listener = undefined; }
}

/** A chain of 200 ms blocks on a fake clock, its endpoints and sockets, and the tracker's whole path to one state stream. */
export class TipWorld {
  now = 1_800_000_000_000;
  chain: BlockHeader[] = [];
  /** blocks without any of our logs, by hash */
  readonly empty = new Set<Hash>();
  readonly endpoints: Endpoint[] = FAST_CHAIN.rpcs.map(({ url }) => ({ url, down: false, lag: 0 }));
  readonly socketsDown = new Set<string>();
  readonly logCalls: { url: string; from?: bigint; to?: bigint | "latest"; byHash?: Hash; blocks: number }[] = [];
  readonly headerCalls: { url: string; query: BlockQuery | "number" }[] = [];
  readonly byHash = new Map<Hash, BlockHeader>();
  readonly pool;
  readonly feed: SocketFeed;
  readonly answers = new TipAnswers();
  readonly tipRead: TipRead;
  readonly tracker: HeadTracker;
  readonly blockLogs: BlockLogs;
  private readonly sockets: WorldSocket[] = [];
  private follower: { stream: ReturnType<TipWorld["streamFrom"]>; poller: StatePoller<{ events: string[] }, string> } | undefined;

  constructor(length: number) {
    this.mine(length);
    this.pool = createRpcPool({
      config: FAST_CHAIN, defaultMaxRequestsPerSecond: Infinity, now: () => this.now, log: { warn: () => {} }, retryWaitMaxMs: 0,
      createClient: (url, instrument) => ({
        getBlock: async (query: BlockQuery) => {
          const found = await instrument("eth_getBlock", async () => this.block(url, query));
          if (!found) throw new BlockNotFoundError(query);
          return found;
        },
        getBlockNumber: () => instrument("eth_blockNumber", async () => {
          this.headerCalls.push({ url, query: "number" });
          return this.served(url).at(-1)!.number;
        }),
        getLogs: (query: LogQuery) => instrument("eth_getLogs", async () => this.logs(url, query)),
      } as unknown as EndpointClient),
    });
    this.feed = new SocketFeed({ sockets: FAST_CHAIN.headSockets!, keepBlocks: REORG_DEPTH * 2, now: () => this.now, log: { warn: () => {} },
      connect: (url) => {
        const socket = new WorldSocket(this, url);
        this.sockets.push(socket);
        return socket;
      } });
    this.tipRead = new TipRead({ pool: this.pool, config: FAST_CHAIN, feed: this.feed, answers: this.answers, events: [UNIV2_SYNC_EVENT], now: () => this.now });
    this.tracker = new HeadTracker({ pool: this.pool, config: FAST_CHAIN, tipRead: this.tipRead });
    this.blockLogs = new BlockLogs({ pool: this.pool, tracker: this.tracker, answers: this.answers });
    this.feed.check();
  }

  /** `count` new blocks, pushed as they come; every seventh has none of our logs. */
  mine(count: number, label = "a"): void {
    for (let index = 0; index < count; index++) {
      const number = BigInt(this.chain.length);
      const block = { number, hash: hash(`${label}:${number}`), parentHash: this.chain.at(-1)?.hash ?? hash("before genesis"), timestamp: BigInt(Math.floor(this.now / 1000)) };
      if (number % 7n === 3n) this.empty.add(block.hash);
      this.chain.push(block);
      this.byHash.set(block.hash, block);
      this.now += BLOCK_MS;
      for (const socket of this.sockets ?? []) socket.listener?.onHead(block);
    }
  }

  /** Replaces the newest `count` blocks by as many others. */
  reorg(count: number, label = "fork"): void {
    this.chain = this.chain.slice(0, -count);
    this.mine(count, label);
  }

  loseSockets(...urls: string[]): void {
    for (const url of urls) this.socketsDown.add(url);
    for (const socket of this.sockets) if (urls.includes(socket.url)) socket.listener?.onLost("closed");
  }

  at(url: string): Endpoint {
    return this.endpoints.find((entry) => entry.url === url)!;
  }

  /** The head poll as the runner makes it, then the state stream's step. */
  async cycle(): Promise<HeadUpdate | undefined> {
    this.feed.check();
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
      pool: this.pool, tracker: this.tracker, config: FAST_CHAIN, stream, blockLogs: this.blockLogs,
      request: { streamId: "state:v2", shape: "dense-topic", event: UNIV2_SYNC_EVENT },
    }) };
  }

  /** What the stream has applied, and what the chain holds between its start and its cursor. */
  applied(from: number): { applied: string[]; truth: string[]; cursor: bigint } {
    const { stream } = this.follower!;
    const cursor = stream.cursor().number;
    const truth = this.chain.filter(({ number, hash: each }) => number > BigInt(from) && number <= cursor && !this.empty.has(each)).map((block) => block.hash);
    return { applied: stream.getState(PAIR)!.events, truth, cursor };
  }

  /** The newest block with a log: what the tracker can see as the head. */
  visibleHead(): BlockHeader {
    return this.chain.findLast((block) => !this.empty.has(block.hash))!;
  }

  private streamFrom(cursor: BlockHeader) {
    return new StateStream<{ events: string[] }, string>({
      scope: { chain: FAST_CHAIN.chain, family: "v2", stream: "v2" }, reorgDepth: REORG_DEPTH,
      initial: { cursor, states: new Map([[PAIR, { events: [] }]]) },
      decodeLog: (entry) => ({ poolId: PAIR, event: entry.blockHash }),
      applyEvent: (draft, event) => { draft.events.push(event); return draft; },
    });
  }

  private served(url: string): BlockHeader[] {
    const { lag, chain = this.chain } = this.at(url);
    return lag === 0 ? chain : chain.slice(0, -lag);
  }

  private block(url: string, query: BlockQuery): BlockHeader | null {
    this.headerCalls.push({ url, query });
    if (this.at(url).down) throw new Error("fetch failed");
    if (query.blockHash) return this.byHash.get(query.blockHash) ?? null;
    const chain = this.served(url);
    return query.blockNumber === undefined ? chain.at(-1)! : chain[Number(query.blockNumber)] ?? null;
  }

  private logs(url: string, { blockHash, fromBlock, toBlock }: LogQuery): LogPage["logs"] {
    const chain = this.served(url);
    const blocks = blockHash ? chain.filter((block) => block.hash === blockHash)
      : chain.filter(({ number }) => number >= fromBlock! && (toBlock === "latest" || number <= toBlock!));
    this.logCalls.push({ url, from: fromBlock, to: toBlock, byHash: blockHash, blocks: blocks.length });
    if (this.at(url).down) throw new Error("fetch failed");
    if (blockHash && blocks.length === 0) throw new Error("unknown block");
    return blocks.filter((block) => !this.empty.has(block.hash)).map((block) => ({
      address: PAIR, topics: [SYNC], data: "0x", blockNumber: block.number, blockHash: block.hash,
      transactionHash: hash(`tx:${block.hash}`), transactionIndex: 0, logIndex: 0, removed: false,
    }));
  }
}
