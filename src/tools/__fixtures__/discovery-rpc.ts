import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { encodeFunctionResult, toHex } from "viem";
import { getChainConfig } from "@/chains";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_FACTORY_ABI } from "@/pools/v2/protocols/univ2-abi";
import { address, algebraPoolLog, hash, initializeLog, pairLog, poolCreatedLog, quickswapV3, v2, v3, v4 } from "@/tracker/discovery/__tests__/creation-fixtures";
import { decodeCreationLog } from "@/tracker/discovery/creation-logs";
import { getFlavour } from "@/tracker/discovery/flavours";
import { findDiscoveryDeployment } from "@/tracker/discovery/targets";
import { createGraphqlClient, GraphqlFatalError, subgraphUrl } from "@/tracker/discovery/graphql";

const originalConfig = getChainConfig;
const originalGraphqlClient = createGraphqlClient;
mock.module("@/chains", () => ({ getChainConfig: (chain: string) => {
  const config = originalConfig(chain);
  return { ...config, rpcs: config.rpcs.map((rpc) => ({ ...rpc, maxRequestsPerSecond: 1000,
    measured: { ...rpc.measured, maxLogsRangeByAddress: 5 } })) };
} }));
mock.module("@/tracker/discovery/graphql", () => ({ GraphqlFatalError, subgraphUrl,
  createGraphqlClient: (options: Parameters<typeof createGraphqlClient>[0]) =>
    originalGraphqlClient({ ...options, minIntervalMs: 0, baseDelayMs: 1 }),
}));

const scenario = process.env.DISCOVERY_TEST_SCENARIO;
const family = process.env.DISCOVERY_TEST_FAMILY;
// Base is here for the HyperSync runs, which no other chain has an address for.
const onBase = process.env.DISCOVERY_TEST_CHAIN === "BASE";
// ETH has no Algebra factory, so that family's runs are Polygon's QuickSwap V3.
const deployment = onBase ? findDiscoveryDeployment("BASE", "v3", "uniswap")
  : family === "algebra" ? quickswapV3 : family === "v2" ? v2 : family === "v3" ? v3 : v4;
const confirmations = originalConfig(deployment.target.chain).discoveryConfirmations;
const pinNumber = deployment.deployBlock + 9n;
const entries = [0n, 5n].map((offset, index) => deployment.target.family === "v4"
  ? initializeLog({ blockNumber: deployment.deployBlock + offset, currency1: address(index + 2) })
  : deployment.target.family === "v3"
    ? poolCreatedLog({ deployment, blockNumber: deployment.deployBlock + offset, token1: address(index + 2) })
    : deployment.target.family === "algebra"
      ? algebraPoolLog({ deployment, blockNumber: deployment.deployBlock + offset, token1: address(index + 2) })
      : pairLog({ blockNumber: deployment.deployBlock + offset, token1: address(index + 2), pairCount: BigInt(index + 1) }));
const records = entries.map((log) => decodeCreationLog(deployment, log));
let logReads = 0;
let headerReads = 0;
let graphReads = 0;
let hyperSyncReads = 0;

// Intercept below viem and GraphQL so batching, retries and request accounting remain real.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const body = JSON.parse(String(init?.body));
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  if (typeof body.query === "string") {
    graphReads++;
    appendFileSync("request-audit.jsonl", JSON.stringify({ method: "graphql" }) + "\n");
    if (scenario === "subgraph-secret-error") throw new Error(`Offline transport failed at ${url}`);
    if (scenario === "subgraph-retry" && graphReads === 1) return new Response("", { status: 429 });
    if (body.query.includes("query Meta")) return json({ data: { _meta: {
      block: { number: Number(pinNumber) + confirmations }, hasIndexingErrors: false,
    } } });
    if (body.query.includes("query Schema")) return json({ data: { __type: {
      fields: getFlavour(deployment.subgraph!.schemaFlavour).requiredFields.map((name) => ({ name })),
    } } });
    return json({ data: { rows: records.map(({ record }) => ({ id: record.poolId,
      token0: { id: record.token0 }, token1: { id: record.token1 }, fee: record.fee,
      tickSpacing: record.tickSpacing, hooks: record.hooks, createdAtBlockNumber: String(record.createdBlock),
    })).filter((row) => row.id > body.variables.after).sort((a, b) => a.id.localeCompare(b.id)) } });
  }

  if (typeof body.from_block === "number") {
    hyperSyncReads++;
    appendFileSync("request-audit.jsonl", JSON.stringify({ method: "hypersync_query" }) + "\n");
    if ((init?.headers as Record<string, string>).authorization !== `Bearer ${process.env.ENVIO_TOKEN}`) {
      return new Response(`{"error":"Your token is malformed."}`, { status: 401 });
    }
    if (scenario === "hypersync-slow" && hyperSyncReads === 1) await Bun.sleep(1100);
    // An answer stops where the service likes: here after five blocks, so ten blocks take two.
    const next = Math.min(body.to_block, body.from_block + 5);
    const held = scenario === "hypersync-missing" ? entries.slice(0, 1) : entries;
    return json({ next_block: next, archive_height: Number(pinNumber) + confirmations, data: [{ logs: held
      .filter((entry) => entry.blockNumber >= BigInt(body.from_block) && entry.blockNumber < BigInt(next))
      .map((entry) => ({ removed: null, log_index: entry.logIndex, transaction_index: entry.transactionIndex,
        transaction_hash: entry.transactionHash, block_hash: entry.blockHash, block_number: Number(entry.blockNumber),
        address: entry.address, data: entry.data, topic0: entry.topics[0], topic1: entry.topics[1] ?? null,
        topic2: entry.topics[2] ?? null, topic3: entry.topics[3] ?? null })) }] });
  }

  const requests = Array.isArray(body) ? body : [body];
  const responses = await Promise.all(requests.map(async (request: { id: number; method: string; params: unknown[] }) => {
    appendFileSync("request-audit.jsonl", JSON.stringify({ endpoint: url, method: request.method, params: request.params }) + "\n");
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: request.id, result });
    switch (request.method) {
      case "eth_blockNumber": return reply(toHex(pinNumber + BigInt(confirmations)));
      case "eth_getBlockByNumber": {
        headerReads++;
        const number = BigInt(request.params[0] as string);
        return reply({ number: toHex(number), hash: scenario === "head-moved" && headerReads >= 3
          ? hash("changed pin") : hash(`block:${number}`), transactions: [] });
      }
      case "eth_call": {
        const block = BigInt(request.params[1] as string);
        const count = entries.filter((entry) => entry.blockNumber <= block).length;
        return reply(encodeFunctionResult({ abi: UNIV2_FACTORY_ABI, functionName: "allPairsLength",
          result: BigInt(scenario === "count-mismatch" && block === pinNumber ? count + 1 : count) }));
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
        const filter = request.params[0] as { fromBlock: string; toBlock: string; address: string };
        if (filter.address !== deployment.target.sourceAddress) throw new Error("Wrong discovery deployment");
        return reply(entries.filter((entry) => entry.blockNumber >= BigInt(filter.fromBlock) && entry.blockNumber <= BigInt(filter.toBlock))
          .map((entry) => ({ ...entry, data: scenario === "invalid-log" ? "0x" : entry.data,
            blockNumber: toHex(entry.blockNumber), transactionIndex: toHex(entry.transactionIndex), logIndex: toHex(entry.logIndex) })));
      }
      default: throw new Error(`Unexpected offline RPC method ${request.method}`);
    }
  }));
  return json(Array.isArray(body) ? responses : responses[0]);
}) as typeof fetch;
