import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { toHex } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { getChainConfig } from "@/chains";
import { address, hash, pairLog, initializeLog, v2, v4 } from "@/tracker/discovery/__tests__/creation-fixtures";

const originalConfig = getChainConfig;
mock.module("@/chains", () => ({ getChainConfig: (chain: string) => {
  const config = originalConfig(chain);
  return { ...config, rpcs: config.rpcs.map((rpc) => ({ ...rpc, maxRequestsPerSecond: 1000,
    measured: { ...rpc.measured, maxLogsRangeBySparseTopic: 5 } })) };
} }));

const scenario = process.env.CENSUS_TEST_SCENARIO;
const deployment = process.argv.includes("v4") ? v4 : v2;
const pinNumber = deployment.deployBlock + 9n;
let logReads = 0;
let headerReads = 0;

// Intercept below viem so the CLI still exercises real batching, instrumentation and failover.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const body = JSON.parse(String(init?.body));
  const requests = Array.isArray(body) ? body : [body];
  const responses = await Promise.all(requests.map(async (request: { id: number; method: string; params: unknown[] }) => {
    appendFileSync("rpc-audit.jsonl", JSON.stringify({ endpoint: url, method: request.method }) + "\n");
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: request.id, result });
    switch (request.method) {
      case "eth_blockNumber": return reply(toHex(pinNumber + BigInt(ETHEREUM.discoveryConfirmations)));
      case "eth_getBlockByNumber": {
        headerReads++;
        const number = BigInt(request.params[0] as string);
        return reply({ number: toHex(number), hash: scenario === "head-moved" && headerReads >= 3
          ? hash("changed pin") : hash(`block:${number}`), transactions: [] });
      }
      case "eth_getLogs": {
        logReads++;
        if (scenario === "failover" && new URL(url).href === new URL(ETHEREUM.rpcs.find(({ roles }) => roles.includes("logs"))!.url).href) {
          return { jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "header not found" } };
        }
        if (scenario === "stuck-stream") {
          return { jsonrpc: "2.0", id: request.id, error: { code: -32005, message: "too many results" } };
        }
        if (scenario === "time-budget" && logReads === 1) await Bun.sleep(1100);
        if ((scenario === "SIGINT" || scenario === "SIGTERM") && logReads === 2) {
          process.kill(process.pid, scenario);
          await Bun.sleep(20);
        }
        const filter = request.params[0] as { fromBlock: string; toBlock: string; address?: unknown };
        if (filter.address !== undefined) throw new Error("Census must query all emitters");
        const blockNumber = BigInt(filter.fromBlock);
        const entry = { ...(deployment === v4 ? initializeLog({ blockNumber, fee: Number(blockNumber - deployment.deployBlock) + 500 })
          : pairLog({ blockNumber, pair: address(Number(blockNumber - v2.deployBlock) + 1000) })),
          address: scenario === "invalid-log" ? deployment.target.sourceAddress : address(888) };
        return reply([{ ...entry, data: scenario === "invalid-log" || scenario === "invalid-unknown" ? "0x" : entry.data,
          blockNumber: toHex(entry.blockNumber), transactionIndex: toHex(entry.transactionIndex), logIndex: toHex(entry.logIndex) }]);
      }
      default: throw new Error(`Unexpected offline RPC method ${request.method}`);
    }
  }));
  return new Response(JSON.stringify(Array.isArray(body) ? responses : responses[0]), {
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;
