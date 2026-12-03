import { describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ContractFunctionExecutionError, parseAbi, type Address, type Hex } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { STATE_VIEW_ABI } from "@/pools/v4/core/abi";
import { resolveV4Venue } from "@/pools/v4/protocols/registry";
import { openTrackerDb } from "../../db/open";
import { listCheckpoints, readCheckpoint } from "../../db/repositories/checkpoints";
import { budgetedPool, copyDatabases, root } from "../../runner/__tests__/live-fixture";
import { v4StreamScope } from "../../v4/state";
import { createEndpointClient, toRpcError, type EndpointClient } from "../endpoint-client";

/**
 * How long each state endpoint takes to answer the snapshot's own pages, to set the request timeout
 * and the cooldown of a slow endpoint from measurements. Each page is a block-pinned multicall of
 * StateView `getSlot0`/`getLiquidity` over pools of the newest v4 checkpoint, as `readV4Snapshot`
 * sends it. The endpoints take turns page by page, so a slow minute falls on all of them; the
 * timeout is 60 s, so a request today's 20 s cuts off shows whether it answers late or never.
 * Run it with no runner on the same endpoints.
 * Gate: TRACKER_LIVE=1; 480 pages and about 40 head reads, 10 to 20 minutes.
 */
const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;

const pageSizes = [256, 1_000, 2_000] as const;
const rounds = 40;
const timeoutMs = 60_000;
const todayTimeoutMs = 20_000;
const STATE_VIEW = parseAbi(STATE_VIEW_ABI);

type Endpoint = { url: string; client: EndpointClient };
type Sample = { round: number; endpoint: string; calls: number; ms: number; outcome: string; failedCalls: number };

live("eth_call latency per endpoint — live", () => {
  it("times the snapshot's multicall pages on every state endpoint at three page sizes", async () => {
    const path = join(root, "data", `eth-call-latency.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
    const { deployment } = resolveV4Venue("uniswap", "ETH");
    const pools = trackedV4Pools(deployment.poolManager);
    const endpoints: Endpoint[] = ETHEREUM.rpcs
      .filter(({ roles }) => roles.includes("state"))
      .map(({ url }) => ({ url, client: createEndpointClient(url, { timeoutMs }) }));
    const { pool: headPool } = budgetedPool(rounds * 3);
    const samples: Sample[] = [];
    const startedAt = Date.now();
    let next = 0;
    try {
      for (let round = 0; round < rounds; round++) {
        // a few blocks below the head, which every endpoint has
        const at = await headPool.use({ role: "head" }, (client) => client.getBlockNumber()) - 3n;
        for (const calls of pageSizes) {
          for (const endpoint of endpoints) {
            samples.push({ round, ...await timePage(endpoint, deployment, pageOf(pools, next, calls / 2), at), calls });
            next = (next + calls / 2) % pools.length;
          }
        }
        console.log(`[latency] round ${round + 1}/${rounds} at ${at}, ${Math.round((Date.now() - startedAt) / 1000)} s`);
      }
    } finally {
      const summary = summarize(samples, endpoints, pageSizes);
      for (const line of summary) console.log(`[latency] ${new URL(line.endpoint).host} ${line.calls} calls: ${JSON.stringify({ ...line, endpoint: undefined })}`);
      writeFileSync(path, JSON.stringify({ pools: pools.length, timeoutMs, todayTimeoutMs, summary, samples }, null, 2) + "\n");
      console.log(`[latency] report: ${path}`);
    }
    expect(samples.length).toBe(rounds * pageSizes.length * endpoints.length);
  }, 45 * 60 * 1000);
});

/** The pools the runner reads: the newest v4 checkpoint's, from a disposable copy. */
function trackedV4Pools(poolManager: Address): Hex[] {
  const cwd = copyDatabases("tracker-eth-call-latency-");
  const db = openTrackerDb(join(cwd, "data/ETH.db"));
  try {
    const scope = v4StreamScope("ETH", poolManager);
    const [newest] = listCheckpoints(db, scope);
    if (!newest) throw new Error("No v4 checkpoint");
    return [...readCheckpoint(db, scope, newest.cursor)!.states.keys()] as Hex[];
  } finally {
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

function pageOf(pools: readonly Hex[], from: number, count: number): Hex[] {
  const page: Hex[] = [];
  for (let i = 0; i < count; i++) page.push(pools[(from + i) % pools.length]!);
  return page;
}

async function timePage(endpoint: Endpoint, deployment: { stateView: Address; multicall3: Address }, poolIds: readonly Hex[], at: bigint) {
  const contracts = poolIds.flatMap((poolId) => [
    { address: deployment.stateView, abi: STATE_VIEW, functionName: "getSlot0", args: [poolId] },
    { address: deployment.stateView, abi: STATE_VIEW, functionName: "getLiquidity", args: [poolId] },
  ] as const);
  const began = performance.now();
  try {
    const answers = await endpoint.client.multicall({ multicallAddress: deployment.multicall3, blockNumber: at, allowFailure: true, batchSize: 0, contracts });
    const ms = performance.now() - began;
    // as in `multicallAt`: viem answers a failed request as every call failing
    const first = answers[0];
    if (first?.status === "failure" && first.error instanceof ContractFunctionExecutionError && first.error.functionName === "aggregate3") {
      return { endpoint: endpoint.url, ms, outcome: toRpcError(first.error, "eth_call").kind, failedCalls: answers.length };
    }
    return { endpoint: endpoint.url, ms, outcome: "ok", failedCalls: answers.filter(({ status }) => status !== "success").length };
  } catch (error) {
    return { endpoint: endpoint.url, ms: performance.now() - began, outcome: toRpcError(error, "eth_call").kind, failedCalls: contracts.length };
  }
}

function summarize(samples: readonly Sample[], endpoints: readonly Endpoint[], sizes: readonly number[]) {
  const lines = [];
  for (const { url } of endpoints) {
    for (const calls of sizes) {
      const mine = samples.filter((sample) => sample.endpoint === url && sample.calls === calls);
      const answered = mine.filter(({ outcome }) => outcome === "ok").map(({ ms }) => ms).sort((a, b) => a - b);
      const outcomes: Record<string, number> = {};
      for (const { outcome } of mine) outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      lines.push({
        endpoint: url, calls, pages: mine.length, outcomes,
        overTodayTimeout: mine.filter(({ ms }) => ms > todayTimeoutMs).length,
        answeredOverTodayTimeout: answered.filter((ms) => ms > todayTimeoutMs).length,
        failedCalls: mine.reduce((sum, { failedCalls }) => sum + failedCalls, 0),
        p50: percentile(answered, 0.5), p90: percentile(answered, 0.9), p99: percentile(answered, 0.99), max: answered.at(-1) === undefined ? null : Math.round(answered.at(-1)!),
      });
    }
  }
  return lines;
}

function percentile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!);
}
