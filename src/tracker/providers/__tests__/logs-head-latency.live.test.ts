import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AbiEvent, Address, Hash } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import type { RpcRole } from "@/chains/types";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { POOL_STATE_EVENTS } from "@/pools/v4/core/events";
import { resolveV4Venue } from "@/pools/v4/protocols/registry";
import { budgetedPool, root } from "../../runner/__tests__/live-fixture";
import { v3StateEvents } from "../../v3/state/decode-log";
import { createEndpointClient, toRpcError, type EndpointClient } from "../endpoint-client";

/**
 * How long each endpoint takes to answer the runner's head and log requests, to set their timeout
 * from measurements as D48 did for state. Each round, every head endpoint reads the latest block (the
 * head poll), and a block a few below it by number and by hash; every logs endpoint reads that block's
 * logs by hash and a 10-block range ending at it, with the runner's own v2, v4 and v3 state filters.
 * mevblocker, the only endpoint with long ranges, also reads the ranges a v4 gap replay asks it for:
 * 1,000 and 3,000 blocks (v2 and v3 snapshot again instead). The endpoints take turns request by
 * request; the timeout is 60 s, so a request today's 20 s cuts off shows whether it answers late or
 * never. Run it with no runner on the same endpoints.
 * Gate: TRACKER_LIVE=1; about 700 requests, about 30 minutes (a round took 90 s on 2026-12-04).
 */
const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;

// on 2026-12-04 a round took about 90 s: 30 did not fit in 45 minutes
const rounds = 20;
const timeoutMs = 60_000;
const todayTimeoutMs = 20_000;
const slowMs = 5_000;
const CATCH_UP_URL = "https://rpc.mevblocker.io";

type Filter = { name: string; address?: Address; events: readonly AbiEvent[] };
type Endpoint = { url: string; client: EndpointClient };
type Block = { number: bigint; hash: Hash };
type Request =
  | { kind: "block-latest" | "block-by-number" | "block-by-hash" }
  | { kind: "logs-by-hash"; filter: Filter }
  | { kind: "logs-range"; filter: Filter; blocks: number };
type Sample = { round: number; endpoint: string; request: string; ms: number; outcome: string; logs: number | null };

live("head and log latency per endpoint — live", () => {
  it("times the runner's head and log requests on every endpoint that serves them", async () => {
    const path = join(root, "data", `logs-head-latency.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
    const filters = stateFilters();
    const headEndpoints = endpointsWith("head");
    const blockLogEndpoints = endpointsWith("block-logs");
    const rangeEndpoints = endpointsWith("logs");
    const catchUp = rangeEndpoints.find(({ url }) => url === CATCH_UP_URL);
    if (!catchUp) throw new Error(`${CATCH_UP_URL} no longer serves logs`);
    const { pool: headPool } = budgetedPool(rounds * 3);
    const samples: Sample[] = [];
    const startedAt = Date.now();
    try {
      for (let round = 0; round < rounds; round++) {
        const block = await headPool.use({ role: "head" }, async (client) => {
          // a few blocks below the head, which every endpoint has
          const latest = await client.getBlock({ blockTag: "latest", includeTransactions: false });
          const below = await client.getBlock({ blockNumber: latest.number - 3n, includeTransactions: false });
          return { number: below.number, hash: below.hash } satisfies Block;
        });
        const v4 = filters.find(({ name }) => name === "v4")!;
        const requests: { endpoints: Endpoint[]; request: Request }[] = [
          { endpoints: headEndpoints, request: { kind: "block-latest" } },
          { endpoints: headEndpoints, request: { kind: "block-by-number" } },
          { endpoints: headEndpoints, request: { kind: "block-by-hash" } },
          ...filters.map((filter) => ({ endpoints: blockLogEndpoints, request: { kind: "logs-by-hash", filter } as Request })),
          ...filters.map((filter) => ({ endpoints: rangeEndpoints, request: { kind: "logs-range", filter, blocks: 10 } as Request })),
          { endpoints: [catchUp], request: { kind: "logs-range", filter: v4, blocks: 1_000 } },
          { endpoints: [catchUp], request: { kind: "logs-range", filter: v4, blocks: 3_000 } },
        ];
        for (const { endpoints, request } of requests) {
          for (const endpoint of endpoints) samples.push({ round, ...await timeRequest(endpoint, request, block) });
        }
        const slow = samples.filter((sample) => sample.round === round && sample.ms > slowMs)
          .map(({ endpoint, request, ms, outcome }) => `${new URL(endpoint).host} ${request} ${Math.round(ms)} ms ${outcome}`);
        console.log(`[latency] round ${round + 1}/${rounds} at ${block.number}, ${Math.round((Date.now() - startedAt) / 1000)} s; over ${slowMs} ms: ${slow.join("; ") || "none"}`);
        // a timed-out test never reaches `finally`
        saveReport(path, samples);
      }
    } finally {
      const summary = saveReport(path, samples);
      for (const line of summary) console.log(`[latency] ${new URL(line.endpoint).host} ${line.request}: ${JSON.stringify({ ...line, endpoint: undefined, request: undefined })}`);
      console.log(`[latency] report: ${path}`);
    }
    expect(samples.length).toBeGreaterThan(0);
  }, 60 * 60 * 1000);
});

/** The runner's state log queries on ETH, as the v2, v4 and v3 pollers send them. */
function stateFilters(): Filter[] {
  const { deployment } = resolveV4Venue("uniswap", "ETH");
  return [
    { name: "v2", events: [UNIV2_SYNC_EVENT] },
    { name: "v4", address: deployment.poolManager, events: POOL_STATE_EVENTS },
    { name: "v3", events: v3StateEvents("ETH").events },
  ];
}

function endpointsWith(role: RpcRole): Endpoint[] {
  return ETHEREUM.rpcs
    .filter(({ roles }) => roles.includes(role))
    .map(({ url }) => ({ url, client: createEndpointClient(url, { timeoutMs }) }));
}

function requestName(request: Request): string {
  switch (request.kind) {
    case "block-latest":
    case "block-by-number":
    case "block-by-hash":
      return request.kind;
    case "logs-by-hash":
      return `${request.filter.name} logs-by-hash`;
    case "logs-range":
      return `${request.filter.name} logs-range ${request.blocks}`;
  }
}

async function sendRequest(client: EndpointClient, request: Request, block: Block): Promise<number | null> {
  switch (request.kind) {
    case "block-latest":
      await client.getBlock({ blockTag: "latest", includeTransactions: false });
      return null;
    case "block-by-number":
      await client.getBlock({ blockNumber: block.number, includeTransactions: false });
      return null;
    case "block-by-hash":
      await client.getBlock({ blockHash: block.hash, includeTransactions: false });
      return null;
    case "logs-by-hash":
      return (await client.getLogs({ address: request.filter.address, events: request.filter.events, blockHash: block.hash })).length;
    case "logs-range":
      return (await client.getLogs({
        address: request.filter.address,
        events: request.filter.events,
        fromBlock: block.number - BigInt(request.blocks) + 1n,
        toBlock: block.number,
      })).length;
  }
}

async function timeRequest(endpoint: Endpoint, request: Request, block: Block) {
  const began = performance.now();
  try {
    const logs = await sendRequest(endpoint.client, request, block);
    return { endpoint: endpoint.url, request: requestName(request), ms: performance.now() - began, outcome: "ok", logs };
  } catch (error) {
    const method = request.kind.startsWith("logs") ? "eth_getLogs" : "eth_getBlock";
    return { endpoint: endpoint.url, request: requestName(request), ms: performance.now() - began, outcome: toRpcError(error, method).kind, logs: null };
  }
}

function saveReport(path: string, samples: readonly Sample[]) {
  const summary = summarize(samples);
  writeFileSync(path, JSON.stringify({ timeoutMs, todayTimeoutMs, summary, samples }, null, 2) + "\n");
  return summary;
}

function summarize(samples: readonly Sample[]) {
  const groups = new Map<string, Sample[]>();
  for (const sample of samples) {
    const key = `${sample.endpoint} ${sample.request}`;
    groups.set(key, [...groups.get(key) ?? [], sample]);
  }
  return [...groups.values()].map((mine) => {
    const answered = mine.filter(({ outcome }) => outcome === "ok");
    const times = answered.map(({ ms }) => ms).sort((a, b) => a - b);
    const outcomes: Record<string, number> = {};
    for (const { outcome } of mine) outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    return {
      endpoint: mine[0]!.endpoint, request: mine[0]!.request, requests: mine.length, outcomes,
      overTodayTimeout: mine.filter(({ ms }) => ms > todayTimeoutMs).length,
      answeredOverTodayTimeout: times.filter((ms) => ms > todayTimeoutMs).length,
      logsMax: answered.reduce((max, { logs }) => Math.max(max, logs ?? 0), 0),
      p50: percentile(times, 0.5), p90: percentile(times, 0.9), p99: percentile(times, 0.99), max: times.at(-1) === undefined ? null : Math.round(times.at(-1)!),
    };
  });
}

function percentile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!);
}
