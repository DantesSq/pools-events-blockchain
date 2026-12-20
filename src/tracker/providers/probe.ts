import type { AbiEvent, Address, PublicClient } from "viem";
import type { RpcCapabilities } from "@/chains/types";
import { V2_PAIR_ABI } from "@/pools/v2/core/abi";
import { UNIV2_FACTORY_ABI } from "@/pools/v2/protocols/univ2-abi";
import { toRpcError } from "./endpoint-client";

/**
 * Measures what one RPC endpoint can actually do. Chain-agnostic: everything chain-specific
 * arrives in the `ProbeSpec`, so the same probe characterises ETH today and any later chain.
 *
 * Public endpoints differ in exactly the ways that break a log-driven tracker silently —
 * non-archive state, refused topic-only filters, tiny range caps, result-size caps — and none of
 * that is documented reliably. So it is measured, and stored as data in `RpcEndpoint.measured`.
 */

export type ProbeClient = Pick<PublicClient, "getChainId" | "getBlockNumber" | "getBalance" | "getBlock" | "getLogs" | "multicall">;

export interface ProbeSpec {
  chainId: number;
  /** a contract that emits `sparseEvent` regularly — a v2 factory and its PairCreated */
  emitter: Address;
  sparseEvent: AbiEvent;
  /** the chain's busiest tracked event — v2 Sync */
  denseEvent: AbiEvent;
  /** ascending; a ladder stops at the first refusal */
  ranges: readonly number[];
  multicall3: Address;
  /** ascending calls per multicall; the emitter's pairs (`allPairs`) are the targets */
  multicallSizes: readonly number[];
  /** the chain's `stateHistoryFromBlock`: where `archive` is tested. Unset: block 1. */
  stateHistoryFromBlock?: bigint;
}

export interface LadderResult {
  maxRange: number;
  /** tells a range cap from a result-size cap */
  logsAtMax: number;
  stoppedBy?: string;
}

export interface MulticallLadderResult {
  maxCalls: number;
  stoppedBy?: string;
}

export interface EndpointReport {
  url: string;
  /** false = unreachable, or serving another chain; nothing else was probed */
  usable: boolean;
  fatal?: string;
  head: bigint | null;
  latencyMs: number | null;
  supportsBatch?: boolean;
  batchLatencyMs?: number;
  batchError?: string;
  archive: boolean;
  archiveError?: string;
  recentState: boolean;
  recentStateError?: string;
  supportsLogsByBlockHash: boolean;
  logsByBlockHashError?: string;
  logsByAddress: LadderResult;
  logsBySparseTopic: LadderResult;
  logsByDenseTopic: LadderResult;
  multicall: MulticallLadderResult;
}

/** The rungs are the caps providers actually advertise. */
export const DEFAULT_RANGES = [1, 10, 50, 100, 500, 1_000, 2_000, 5_000, 10_000] as const;

/** `getReserves` costs ~6k gas cold, so the top rung is ~50M gas — where `eth_call` caps usually sit. */
export const DEFAULT_MULTICALL_SIZES = [100, 250, 500, 1_000, 2_000, 4_000, 8_000] as const;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** The provider's own words, with its code where it gave one. */
function describeError(error: unknown): string {
  const rpcError = toRpcError(error);
  return rpcError.code !== undefined ? `${rpcError.code} ${rpcError.message}` : rpcError.message;
}

const errorOf = async (work: () => Promise<unknown>): Promise<string | null> => {
  try {
    await work();
    return null;
  } catch (error) {
    return describeError(error);
  }
};

/**
 * Every window ENDS at the same block, so a bigger range is a strict superset of the previous
 * one and a refusal can only mean "too wide" or "too many results" — never "busier blocks".
 */
async function climb(
  client: ProbeClient,
  filter: { address?: Address; event: AbiEvent },
  toBlock: bigint,
  ranges: readonly number[]
): Promise<LadderResult> {
  const result: LadderResult = { maxRange: 0, logsAtMax: 0 };
  for (const range of ranges) {
    const fromBlock = toBlock - BigInt(range) + 1n;
    if (fromBlock < 0n) break;
    try {
      const logs = await client.getLogs({ ...filter, fromBlock, toBlock });
      result.maxRange = range;
      result.logsAtMax = logs.length;
    } catch (error) {
      result.stoppedBy = `range ${range}: ${describeError(error)}`;
      break;
    }
  }
  return result;
}

/**
 * How many `getReserves` one multicall may carry: real pairs, so the gas per call is the cold
 * account access the snapshot pays in production. A rung's pairs are fetched by `allPairs` in
 * chunks of the previous rung, so a failing rung never masks a smaller working one.
 */
async function climbMulticall(client: ProbeClient, spec: ProbeSpec): Promise<MulticallLadderResult> {
  const result: MulticallLadderResult = { maxCalls: 0 };
  const pairs: Address[] = [];
  for (const size of spec.multicallSizes) {
    try {
      while (pairs.length < size) {
        const chunk = Math.min(size - pairs.length, Math.max(result.maxCalls, spec.multicallSizes[0]!));
        const answers = await client.multicall({
          multicallAddress: spec.multicall3,
          allowFailure: false,
          contracts: Array.from({ length: chunk }, (_, i) => ({
            address: spec.emitter, abi: UNIV2_FACTORY_ABI, functionName: "allPairs", args: [BigInt(pairs.length + i)],
          } as const)),
        });
        pairs.push(...answers);
      }
      const reserves = await client.multicall({
        multicallAddress: spec.multicall3,
        allowFailure: true,
        // one request per rung: viem would otherwise split it by calldata size and measure its own chunks
        batchSize: 0,
        contracts: pairs.slice(0, size).map((address) => ({ address, abi: V2_PAIR_ABI, functionName: "getReserves" } as const)),
      });
      if (reserves.length !== size) throw new Error(`answered ${reserves.length} of ${size} calls`);
      result.maxCalls = size;
    } catch (error) {
      result.stoppedBy = `${size} calls: ${describeError(error)}`;
      break;
    }
  }
  return result;
}

export async function probeEndpoint(
  client: ProbeClient,
  url: string,
  spec: ProbeSpec,
  batchClient?: Pick<ProbeClient, "getBlockNumber" | "getChainId">
): Promise<EndpointReport> {
  const emptyLadder = (): LadderResult => ({ maxRange: 0, logsAtMax: 0 });
  const report: EndpointReport = {
    url,
    usable: false,
    head: null,
    latencyMs: null,
    archive: false,
    recentState: false,
    supportsLogsByBlockHash: false,
    logsByAddress: emptyLadder(),
    logsBySparseTopic: emptyLadder(),
    logsByDenseTopic: emptyLadder(),
    multicall: { maxCalls: 0 },
  };

  try {
    const chainId = await client.getChainId();
    if (chainId !== spec.chainId) {
      report.fatal = `serves chain ${chainId}, expected ${spec.chainId}`;
      return report;
    }
    const started = performance.now();
    report.head = await client.getBlockNumber();
    report.latencyMs = Math.round(performance.now() - started);
  } catch (error) {
    report.fatal = describeError(error);
    return report;
  }
  report.usable = true;
  const head = report.head;

  if (batchClient) {
    const started = performance.now();
    const batchError = await errorOf(async () => {
      // The caller supplies a client configured with batchSize: 2 and no per-action delay.
      const [batchHead, batchChain] = await Promise.allSettled([
        batchClient.getBlockNumber({ cacheTime: 0 }),
        batchClient.getChainId(),
      ]);
      if (batchHead.status === "rejected") throw batchHead.reason;
      if (batchChain.status === "rejected") throw batchChain.reason;
      if (batchHead.value < 0n || batchChain.value !== spec.chainId) throw new Error("Batch returned invalid chain or head");
    });
    report.supportsBatch = batchError === null;
    report.batchLatencyMs = Math.round(performance.now() - started);
    if (batchError) report.batchError = batchError;
  }

  // address(0)'s balance is state on every EVM chain, at every block a node holds state at
  const oldestStateBlock = spec.stateHistoryFromBlock ?? 1n;
  const archiveError = await errorOf(() => client.getBalance({ address: ZERO_ADDRESS, blockNumber: oldestStateBlock }));
  report.archive = archiveError === null;
  if (archiveError) report.archiveError = archiveError;

  const recentBlock = head > 1_000n ? head - 1_000n : 0n;
  const recentError = await errorOf(() => client.getBalance({ address: ZERO_ADDRESS, blockNumber: recentBlock }));
  report.recentState = recentError === null;
  if (recentError) report.recentStateError = recentError;

  // behind head: some load balancers have backends that have not seen head yet
  const toBlock = head > 100n ? head - 100n : head;

  const byHashError = await errorOf(async () => {
    const { hash } = await client.getBlock({ blockNumber: toBlock });
    await client.getLogs({ event: spec.denseEvent, blockHash: hash });
  });
  report.supportsLogsByBlockHash = byHashError === null;
  if (byHashError) report.logsByBlockHashError = byHashError;

  report.logsByAddress = await climb(client, { address: spec.emitter, event: spec.sparseEvent }, toBlock, spec.ranges);
  report.logsBySparseTopic = await climb(client, { event: spec.sparseEvent }, toBlock, spec.ranges);
  report.logsByDenseTopic = await climb(client, { event: spec.denseEvent }, toBlock, spec.ranges);
  report.multicall = await climbMulticall(client, spec);
  return report;
}

export function toCapabilities(report: EndpointReport, probedAt: string): RpcCapabilities {
  return {
    probedAt,
    ...(report.supportsBatch === undefined ? {} : { supportsBatch: report.supportsBatch }),
    archive: report.archive,
    recentState: report.recentState,
    supportsLogsByBlockHash: report.supportsLogsByBlockHash,
    maxLogsRangeByAddress: report.logsByAddress.maxRange,
    maxLogsRangeBySparseTopic: report.logsBySparseTopic.maxRange,
    maxLogsRangeByDenseTopic: report.logsByDenseTopic.maxRange,
    maxMulticallCalls: report.multicall.maxCalls,
  };
}
