import { BlockNotFoundError, keccak256, stringToHex, toHex, type Address, type Hash } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import type { BlockHeader, LogPage } from "../../../logs/types";
import type { EndpointClient } from "../../../providers/endpoint-client";
import { createRpcPool } from "../../../providers/pool";

export const hash = (label: string) => keccak256(stringToHex(label));
export const pair = toHex(1, { size: 20 });
export type BlockQuery = { blockTag?: string; blockNumber?: bigint; blockHash?: Hash };
type RangeQuery = { fromBlock: bigint; toBlock: bigint };
type LogQuery = RangeQuery | { blockHash: Hash };
export type MulticallQuery = { blockNumber?: bigint; contracts: { address: Address; functionName?: string; args?: readonly unknown[] }[] };

export function branch(head: number, label = "a", prefix: BlockHeader[] = []): BlockHeader[] {
  const result = prefix.slice();
  for (let number = result.length; number <= head; number++) {
    result.push({ number: BigInt(number), hash: hash(`${label}:${number}`), parentHash: result.at(-1)?.hash ?? hash("genesis-parent") });
  }
  return result;
}

export function log(header: BlockHeader): LogPage["logs"][number] {
  return {
    address: pair, blockNumber: header.number, blockHash: header.hash,
    transactionHash: hash(`tx:${header.hash}`), transactionIndex: 0, logIndex: 0,
    topics: [], data: "0x", removed: false,
  };
}

/** `maxMulticallCalls: null` leaves the endpoints unmeasured; left out, they are measured at 500 */
export function chainHarness(initial: BlockHeader[], options: { reorgDepth?: number; range?: number; tipByBlockHash?: boolean; maxMulticallCalls?: number | null } = {}) {
  const endpoints = [0, 1].map((index) => ({
    url: `endpoint-${index}`, chain: initial,
    byHash: new Map(initial.map((header) => [header.hash, header])), missing: new Set<Hash>(),
  }));
  const blockCalls: { endpoint: number; query: BlockQuery }[] = [];
  const logCalls: { endpoint: number; from: bigint; to: bigint; byHash?: Hash }[] = [];
  const multicallCalls: { endpoint: number; blockNumber?: bigint; contracts: number }[] = [];
  /** `getReserves` answers per pair, the same at every block; a pair absent here fails its call */
  const reserves = new Map<Address, readonly [bigint, bigint, bigint]>();
  const timeline: string[] = [];
  const empty = new Set<bigint>();
  let onBlock: ((endpoint: number, query: BlockQuery) => Promise<BlockHeader | null | void> | BlockHeader | null | void) | undefined;
  let onLogs: ((endpoint: number, query: RangeQuery, logs: LogPage["logs"]) => Promise<LogPage["logs"]> | LogPage["logs"]) | undefined;
  /** answers a whole multicall in place of the `reserves` map, for contracts that are not v2 pairs */
  let onMulticall: ((query: MulticallQuery) => unknown[]) | undefined;
  const config = {
    ...ETHEREUM, reorgDepth: options.reorgDepth ?? 3,
    getLogs: { initialRange: options.range ?? 2, maxRange: options.range ?? 2, minUsefulRange: 1, tipByBlockHash: options.tipByBlockHash ?? false },
    rpcs: endpoints.map(({ url }) => ({ url, roles: ["head", "logs", "block-logs", "state"] as const, measured: {
      ...ETHEREUM.rpcs.find(({ roles }) => roles.includes("logs"))!.measured, maxLogsRangeByAddress: 100,
      maxMulticallCalls: options.maxMulticallCalls === null ? undefined : options.maxMulticallCalls ?? 500,
    } })),
  };
  const pool = createRpcPool({
    config, defaultMaxRequestsPerSecond: Infinity, log: { warn: () => {} },
    // its tests take every endpoint down to see what the caller does next; the pool's second round is tested with the pool
    retryWaitMaxMs: 0,
    createClient: (url, instrument) => {
      const index = endpoints.findIndex((endpoint) => endpoint.url === url);
      const endpoint = endpoints[index]!;
      return {
        getBlock: async (query: BlockQuery) => {
          const result = await instrument(query.blockHash ? "eth_getBlockByHash" : "eth_getBlockByNumber", async () => {
            blockCalls.push({ endpoint: index, query });
            timeline.push(query.blockTag ? "head" : "header");
            const override = await onBlock?.(index, query);
            if (override !== undefined) return override;
            if (query.blockHash) return endpoint.missing.has(query.blockHash) ? null : endpoint.byHash.get(query.blockHash) ?? null;
            return query.blockNumber === undefined ? endpoint.chain.at(-1)! : endpoint.chain[Number(query.blockNumber)] ?? null;
          });
          if (!result) throw new BlockNotFoundError(query);
          return result;
        },
        getBlockNumber: () => instrument("eth_blockNumber", async () => endpoint.chain.at(-1)!.number),
        getLogs: (query: LogQuery) => instrument("eth_getLogs", async () => {
          timeline.push("logs");
          let range: RangeQuery;
          if ("blockHash" in query) {
            const header = endpoint.missing.has(query.blockHash) ? undefined : endpoint.byHash.get(query.blockHash);
            logCalls.push({ endpoint: index, from: header?.number ?? -1n, to: header?.number ?? -1n, byHash: query.blockHash });
            // a node that does not know the hash answers with an error, never with an empty page
            if (!header || !endpoint.chain.includes(header)) throw new Error("unknown block");
            range = { fromBlock: header.number, toBlock: header.number };
          } else {
            range = query;
            logCalls.push({ endpoint: index, from: query.fromBlock, to: query.toBlock });
          }
          const logs = endpoint.chain.filter((header) => header.number >= range.fromBlock && header.number <= range.toBlock && !empty.has(header.number)).map(log);
          return onLogs ? onLogs(index, range, logs) : logs;
        }),
        multicall: (query: MulticallQuery) => instrument("eth_call", async () => {
          multicallCalls.push({ endpoint: index, blockNumber: query.blockNumber, contracts: query.contracts.length });
          if (onMulticall) return onMulticall(query);
          return query.contracts.map(({ address }) => {
            const answer = reserves.get(address);
            return answer ? { status: "success", result: answer } : { status: "failure", error: new Error("execution reverted") };
          });
        }),
      } as unknown as EndpointClient;
    },
  });
  function setChain(index: number, chain: BlockHeader[]) {
    endpoints[index]!.chain = chain;
    for (const header of chain) endpoints[index]!.byHash.set(header.hash, header);
  }
  return {
    pool, config, endpoints, blockCalls, logCalls, multicallCalls, reserves, timeline, empty, setChain,
    setAll: (chain: BlockHeader[]) => endpoints.forEach((_, index) => setChain(index, chain)),
    onBlock: (hook: typeof onBlock) => { onBlock = hook; },
    onLogs: (hook: typeof onLogs) => { onLogs = hook; },
    onMulticall: (hook: typeof onMulticall) => { onMulticall = hook; },
  };
}
