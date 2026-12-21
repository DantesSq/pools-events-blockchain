import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, erc20Abi, multicall3Abi, toEventSelector, toHex, type Address, type Hex } from "viem";
import { getChainConfig } from "@/chains";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { address, hash, initializeLog, pairLog, v2, v4 } from "../../discovery/__tests__/creation-fixtures";

const originalConfig = getChainConfig;
const scenario = process.env.RUNNER_TEST_SCENARIO;
/** the head endpoint answers with the block before the head after the first poll */
const laggingHead = scenario === "lagging-head";
/**
 * ETH's slots, with a head whose slot ended long ago: the next block never comes, so the runner
 * keeps asking for it. The other scenarios poll a chain without slots every 10 ms.
 */
const lateBlock = scenario === "late-block" || laggingHead;
/** a chain with `headSockets`: the test's own socket server, or none when it names no URL */
const headSocketUrl = process.env.RUNNER_TEST_HEAD_SOCKET;
const headSockets = scenario === "head-sockets" ? (headSocketUrl ? [{ url: headSocketUrl, probedAt: "2026-12-17" }] : []) : undefined;
/** the registry in a file of its own (D82), whatever the scenario */
const separateRegistry = process.env.RUNNER_TEST_SEPARATE_REGISTRY === "1" ? true : undefined;
mock.module("@/chains", () => ({ getChainConfig: (chain: string) => {
  const config = originalConfig(chain);
  return { ...config, reorgDepth: 3, pollIntervalMs: 10, headPollDelayMs: lateBlock ? config.headPollDelayMs : undefined, headSockets, separateRegistry,
    getLogs: { ...config.getLogs, initialRange: 30_000_000, maxRange: 30_000_000 },
    rpcs: config.rpcs.map((rpc) => ({ ...rpc, maxRequestsPerSecond: 10_000,
      measured: { ...rpc.measured, maxLogsRangeBySparseTopic: 30_000_000, maxLogsRangeByAddress: 30_000_000,
        ...(headSockets ? { maxLogsRangeByDenseTopic: 30_000_000 } : {}) } })) };
} }));
const pin = v4.deployBlock + 100n;

/** the tip read of a chain with `headSockets`: a log in every block from the one asked for to the head, of a pair nobody tracks */
function tipLogs(from: bigint) {
  const logs = [];
  for (let number = from; number <= pin + 32n; number++) {
    logs.push({ address: address(9), topics: [toEventSelector(UNIV2_SYNC_EVENT)], data: encodeAbiParameters([{ type: "uint112" }, { type: "uint112" }], [1n, 2n]),
      blockNumber: toHex(number), blockHash: hash(`block:${number}`), transactionHash: hash(`tip:${number}`), transactionIndex: "0x0", logIndex: "0x0", removed: false });
  }
  return logs;
}

function pairCount(factory: Address) {
  return encodeAbiParameters([{ type: "uint256" }], [scenario === "bad-count" ? 2n : factory.toLowerCase() === v2.target.sourceAddress ? 1n : 0n]);
}
const DECIMALS_CALL = encodeFunctionData({ abi: erc20Abi, functionName: "decimals" });
const SYMBOL_CALL = encodeFunctionData({ abi: erc20Abi, functionName: "symbol" });

/** the runner's multicalls: every factory's allPairsLength, and the whitelisted tokens' decimals and symbols */
function answer(call: { target: Address; callData: Hex }): Hex {
  if (call.callData === DECIMALS_CALL) return encodeFunctionResult({ abi: erc20Abi, functionName: "decimals", result: 18 });
  if (call.callData === SYMBOL_CALL) return encodeFunctionResult({ abi: erc20Abi, functionName: "symbol", result: "TOKEN" });
  return pairCount(call.target);
}
let logReads = 0;
let headPolls = 0;
/** two refusals per endpoint that serves a block's logs: the pool tries them all, waits for a cooldown, tries them all again, then the cycle fails */
const rateLimitedLogReads = 2 * originalConfig("ETH").rpcs.filter((rpc) => rpc.roles.includes("block-logs")).length;
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body));
  const requests = Array.isArray(body) ? body : [body];
  const replies = await Promise.all(requests.map(async (request: any) => {
    appendFileSync("rpc-audit.jsonl", JSON.stringify({ method: request.method, params: request.params }) + "\n");
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: request.id, result });
    switch (request.method) {
      case "eth_blockNumber": return reply(toHex(pin + 32n));
      case "eth_getBlockByHash": {
        const number = [pin + 31n, pin + 30n, pin + 29n].find((n) => hash(`block:${n}`) === request.params[0]);
        if (number === undefined) throw new Error("Unknown fixture parent");
        return reply({ number: toHex(number), hash: hash(`block:${number}`), parentHash: hash(`block:${number - 1n}`), transactions: [] });
      }
      case "eth_getBlockByNumber": {
        const latest = request.params[0] === "latest";
        // the second head poll opens the second cycle: v2 already holds a stream to checkpoint on the way out
        if (latest && ++headPolls === 2 && scenario === "SIGTERM-second-cycle") { process.kill(process.pid, "SIGTERM"); await Bun.sleep(20); }
        const number = !latest ? BigInt(request.params[0]) : laggingHead && headPolls > 1 ? pin + 31n : pin + 32n;
        return reply({ number: toHex(number), hash: hash(`block:${number}`), parentHash: hash(`block:${number - 1n}`), transactions: [],
          ...(lateBlock ? { timestamp: toHex(1_000n) } : {}) });
      }
      case "eth_call": {
        const { args } = decodeFunctionData({ abi: multicall3Abi, data: request.params[0].data });
        const calls = args[0] as readonly { target: Address; callData: Hex }[];
        return reply(encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3",
          result: calls.map((call) => ({ success: true, returnData: answer(call) })) }));
      }
      case "eth_getLogs": {
        logReads++;
        if (scenario === "stuck-stream") return { jsonrpc: "2.0", id: request.id, error: { code: -32005, message: "too many results" } };
        // every endpoint refuses the first cycle's log read; later reads are answered
        if (scenario === "rate-limited-first-cycle" && logReads <= rateLimitedLogReads) return { jsonrpc: "2.0", id: request.id, error: { code: 429, message: "Too Many Requests" } };
        if (scenario === "SIGTERM" && logReads === 1) { process.kill(process.pid, "SIGTERM"); await Bun.sleep(20); }
        // head discovery asks for every registered deployment at once; the fixture holds one v2 pair and one v4 pool at the pin
        const filter = request.params[0];
        if (headSockets && filter.toBlock === "latest") return reply(tipLogs(BigInt(filter.fromBlock)));
        // a query by topic alone (the v2 and v3 state streams) finds no state logs in the fixture
        if (!filter.address) return reply([]);
        const requested = new Set([filter.address].flat().map((entry: string) => entry.toLowerCase()));
        const from = BigInt(filter.fromBlock ?? 0);
        const to = BigInt(filter.toBlock ?? pin);
        const tipPair = scenario === "tip-pool" ? [pairLog({ blockNumber: pin + 20n, token0: address(3), token1: address(4) })] : [];
        const entries = [pairLog({ blockNumber: pin }), initializeLog({ blockNumber: pin, logIndex: 1 }), ...tipPair]
          .filter((entry) => requested.has(entry.address.toLowerCase()) && entry.blockNumber >= from && entry.blockNumber <= to);
        return reply(entries.map((entry) => ({ ...entry, blockNumber: toHex(entry.blockNumber),
          logIndex: toHex(entry.logIndex), transactionIndex: toHex(entry.transactionIndex) })));
      }
      default: throw new Error(`Unexpected RPC ${request.method}`);
    }
  }));
  return new Response(JSON.stringify(Array.isArray(body) ? replies : replies[0]), { headers: { "content-type": "application/json" } });
}) as typeof fetch;
