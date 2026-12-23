import { encodeAbiParameters, encodeEventTopics, formatLog, keccak256, stringToHex, toHex, zeroAddress, type Address, type Hash, type RpcLog } from "viem";
import { resolveAlgebraVenue } from "@/pools/algebra/protocols/registry";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { resolveV3Venue } from "@/pools/v3/protocols/registry";
import { deriveV4PoolId } from "@/pools/v4/core/pool-id";
import fixture from "@/pools/v4/core/__fixtures__/initialize-logs.ETH.json";
import type { CreationLog } from "../creation-logs/shared";
import { findDiscoveryDeployment, type DiscoveryDeployment } from "../targets";
import type { BlockInterval } from "../../logs/intervals";
import type { BlockOrderedSource, BlockRef, DiscoveryPage } from "../types";

export const v2 = findDiscoveryDeployment("ETH", "v2", "uniswap");
export const aerodromeV2 = findDiscoveryDeployment("BASE", "v2", "aerodrome");
export const v3 = findDiscoveryDeployment("ETH", "v3", "uniswap");
export const sushiV3 = findDiscoveryDeployment("ETH", "v3", "sushiswap");
export const pancakeV3 = findDiscoveryDeployment("ETH", "v3", "pancakeswap");
export const v4 = findDiscoveryDeployment("ETH", "v4", "uniswap");
export const quickswapV3 = findDiscoveryDeployment("POLYGON", "algebra", "quickswap-v3");
export const address = (n: number): Address => toHex(n, { size: 20 });
export const hash = (name: string): Hash => keccak256(stringToHex(name));
export const quiet = { warn() {} };
export const recordedV4 = fixture.logs.map((entry) => ({ kind: entry.kind, log: formatLog(entry as unknown as RpcLog) as CreationLog }));

export function envelope(deployment: DiscoveryDeployment, blockNumber = deployment.deployBlock): CreationLog {
  return { address: deployment.target.sourceAddress, blockNumber, blockHash: hash(`block:${blockNumber}`),
    transactionHash: hash(`transaction:${blockNumber}`), transactionIndex: 0, logIndex: 0, removed: false,
    data: "0x", topics: [] };
}

export function pairLog(options: { deployment?: DiscoveryDeployment; token0?: Address; token1?: Address;
  pair?: Address; pairCount?: bigint; blockNumber?: bigint; logIndex?: number } = {}): CreationLog {
  const deployment = options.deployment ?? v2;
  const token0 = options.token0 ?? address(1);
  const token1 = options.token1 ?? address(2);
  const venue = resolveV2Venue(deployment.target.protocol, deployment.target.chain);
  const pair = options.pair ?? venue.protocol.pairAddress(venue.deployment, token0, token1);
  return { ...envelope(deployment, options.blockNumber), logIndex: options.logIndex ?? 0,
    topics: encodeEventTopics({ abi: [deployment.creationEvent.event], eventName: "PairCreated", args: { token0, token1 } }) as CreationLog["topics"],
    data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [pair, options.pairCount ?? 1n]) };
}

/** A Solidly factory's `PoolCreated`; the pool is the CREATE2 address of `stable` unless one is given. */
export function solidlyPoolLog(options: { token0?: Address; token1?: Address; stable?: boolean; pool?: Address; poolCount?: bigint;
  blockNumber?: bigint; logIndex?: number } = {}): CreationLog {
  const token0 = options.token0 ?? address(1);
  const token1 = options.token1 ?? address(2);
  const stable = options.stable ?? false;
  const venue = resolveV2Venue(aerodromeV2.target.protocol, "BASE");
  const pool = options.pool ?? venue.protocol.pairAddress(venue.deployment, token0, token1, stable);
  return { ...envelope(aerodromeV2, options.blockNumber), logIndex: options.logIndex ?? 0,
    topics: encodeEventTopics({ abi: [aerodromeV2.creationEvent.event], eventName: "PoolCreated", args: { token0, token1, stable } }) as CreationLog["topics"],
    data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [pool, options.poolCount ?? 1n]) };
}

export function poolCreatedLog(options: { deployment?: DiscoveryDeployment; token0?: Address; token1?: Address; fee?: number;
  tickSpacing?: number; pool?: Address; blockNumber?: bigint; logIndex?: number } = {}): CreationLog {
  const deployment = options.deployment ?? v3;
  const token0 = options.token0 ?? address(1);
  const token1 = options.token1 ?? address(2);
  const fee = options.fee ?? 500;
  const venue = resolveV3Venue(deployment.target.protocol, deployment.target.chain);
  const pool = options.pool ?? venue.protocol.poolAddress(venue.deployment, token0, token1, fee);
  return { ...envelope(deployment, options.blockNumber), logIndex: options.logIndex ?? 0,
    topics: encodeEventTopics({ abi: [deployment.creationEvent.event], eventName: "PoolCreated", args: { token0, token1, fee } }) as CreationLog["topics"],
    data: encodeAbiParameters([{ type: "int24" }, { type: "address" }], [options.tickSpacing ?? 10, pool]) };
}

/** An Algebra factory's `Pool`; the pool is the CREATE2 address of the two tokens unless one is given. */
export function algebraPoolLog(options: { deployment?: DiscoveryDeployment; token0?: Address; token1?: Address; pool?: Address;
  blockNumber?: bigint; logIndex?: number } = {}): CreationLog {
  const deployment = options.deployment ?? quickswapV3;
  const token0 = options.token0 ?? address(1);
  const token1 = options.token1 ?? address(2);
  const venue = resolveAlgebraVenue(deployment.target.protocol, deployment.target.chain);
  const pool = options.pool ?? venue.protocol.poolAddress(venue.deployment, token0, token1);
  return { ...envelope(deployment, options.blockNumber), logIndex: options.logIndex ?? 0,
    topics: encodeEventTopics({ abi: [deployment.creationEvent.event], eventName: "Pool", args: { token0, token1 } }) as CreationLog["topics"],
    data: encodeAbiParameters([{ type: "address" }], [pool]) };
}

export function initializeLog(options: { currency0?: Address; currency1?: Address; fee?: number; tickSpacing?: number;
  hooks?: Address; id?: Hash; blockNumber?: bigint; logIndex?: number } = {}): CreationLog {
  const key = { currency0: options.currency0 ?? zeroAddress, currency1: options.currency1 ?? address(2),
    fee: options.fee ?? 500, tickSpacing: options.tickSpacing ?? 10, hooks: options.hooks ?? zeroAddress };
  const id = options.id ?? deriveV4PoolId(key);
  return { ...envelope(v4, options.blockNumber), logIndex: options.logIndex ?? 0,
    topics: encodeEventTopics({ abi: [v4.creationEvent.event], eventName: "Initialize", args: { ...key, id } }) as CreationLog["topics"],
    data: encodeAbiParameters([{ type: "uint24" }, { type: "int24" }, { type: "address" }, { type: "uint160" }, { type: "int24" }],
      [key.fee, key.tickSpacing, key.hooks, 1n << 96n, 0]) };
}

type PageRequest = { from: bigint; to: bigint; pin: BlockRef };

/** Serves `pages` in order and records every call; a request that does not move forward is a new run and starts over. */
export class ScriptedDiscoverySource implements BlockOrderedSource {
  readonly id = "logs";
  readonly requests: PageRequest[] = [];
  readonly pinChecks: BlockRef[] = [];
  pinCalls = 0;
  failAfterFirst = false;
  /** answer every request with one empty page covering exactly that request */
  mirror = false;
  pages: DiscoveryPage[];
  private readonly pinned: BlockRef | undefined;
  private index = 0;
  private lastFrom = -1n;

  /** Without `pinned`, choosing a pin fails: the caller must bring its own. */
  constructor(pinned?: BlockRef, pages: DiscoveryPage[] = []) {
    this.pinned = pinned;
    this.pages = pages;
  }

  async pin(): Promise<BlockRef> {
    this.pinCalls++;
    if (!this.pinned) throw new Error("This source must not choose a fresh pin");
    return this.pinned;
  }

  async checkPin(pin: BlockRef): Promise<void> {
    this.pinChecks.push(pin);
  }

  async page(request: PageRequest): Promise<DiscoveryPage & { range: BlockInterval }> {
    this.requests.push(request);
    const covering = { from: request.from, to: request.to };
    if (this.mirror) return { range: covering, records: [], rejected: 0, cursor: request.to.toString() };
    if (request.from <= this.lastFrom) this.index = 0;
    this.lastFrom = request.from;
    const index = this.index++;
    if (index === 1 && this.failAfterFirst) throw new Error("source interrupted");
    const entry = this.pages[index];
    if (!entry) throw new Error("No more fixture pages");
    return entry as DiscoveryPage & { range: BlockInterval };
  }
}

/** A log discovery source held to one pin, for runs scoped to a test window. */
export class FixedPinSource implements BlockOrderedSource {
  readonly id = "logs";
  private readonly source: BlockOrderedSource;
  private readonly pinned: BlockRef;

  constructor(source: BlockOrderedSource, pinned: BlockRef) {
    this.source = source;
    this.pinned = pinned;
  }

  async pin(): Promise<BlockRef> {
    return this.pinned;
  }

  checkPin(pin: BlockRef): Promise<void> {
    return this.source.checkPin(pin);
  }

  page(request: PageRequest): Promise<DiscoveryPage & { range: BlockInterval }> {
    return this.source.page(request);
  }
}

/** Pages of `[from, to]` the way a discovery run reads them: one pin check, then pages until a rejection. */
export async function readPages(source: BlockOrderedSource, args: { from: bigint; to: bigint; pin: BlockRef }): Promise<DiscoveryPage[]> {
  await source.checkPin(args.pin);
  const pages: DiscoveryPage[] = [];
  let next = args.from;
  while (next <= args.to) {
    const page = await source.page({ ...args, from: next });
    pages.push(page);
    if (page.rejected > 0) break;
    next = page.range.to + 1n;
  }
  return pages;
}
