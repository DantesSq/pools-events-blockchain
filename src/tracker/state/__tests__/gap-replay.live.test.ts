import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ETHEREUM } from "@/chains/ethereum";
import { UNISWAP_V4_ETH } from "@/pools/v4/protocols/uniswap/chains/ethereum";
import { HeadTracker } from "../../logs/head-tracker";
import { createTrackerMetrics } from "../../metrics/collector";
import { budgetedPool, root } from "../../runner/__tests__/live-fixture";
import { createV3Poller, createV3Stream } from "../../v3/state";
import { createV4Poller, createV4Stream } from "../../v4/state";

/**
 * What a long catch-up by replay costs, to set each family's gap limit against its snapshot. Each
 * case starts the family's real poller on an empty stream `gap` blocks behind the head and replays to
 * the head: the same pages, block-by-hash tail and pin checks as a restart. The stream holds no pool,
 * but the queries read the same logs either way (v3 every v3 log of the chain, v4 every log of the
 * PoolManager); only applying them is left out. The gap threshold is raised above the gap, so the
 * poller replays instead of asking for a snapshot.
 * Gate: TRACKER_LIVE=1; at most 2,900 requests, each case its own pool and cap; no database.
 */
const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;

type Family = "v3" | "v4";
/** v4 250 first: the VPS replayed 249 v4 blocks in 49 s, which calibrates this machine against it */
const cases: { family: Family; gap: bigint; maxRequests: number }[] = [
  { family: "v4", gap: 250n, maxRequests: 200 },
  { family: "v3", gap: 1_000n, maxRequests: 400 },
  { family: "v3", gap: 3_000n, maxRequests: 800 },
  { family: "v4", gap: 3_000n, maxRequests: 400 },
  { family: "v4", gap: 10_000n, maxRequests: 1_100 },
];
const config = { ...ETHEREUM, stateGapThresholdBlocks: 1_000_000 };

async function replayGap(family: Family, gap: bigint, maxRequests: number) {
  const { pool, budget } = budgetedPool(maxRequests);
  const tracker = new HeadTracker({ pool, config });
  const metrics = createTrackerMetrics("ETH");
  const streamMetrics = metrics.stream(`state:${family}`);
  const observed = await tracker.poll();
  if (observed.kind !== "initialized") throw new Error(`Unexpected first head update: ${observed.kind}`);
  const start = observed.head.number - gap;
  const block = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: start }));
  const cursor = { number: start, hash: block.hash! };
  const initial = { cursor, states: new Map() };
  const poller = family === "v3"
    ? createV3Poller({ pool, tracker, config, metrics: streamMetrics, stream: createV3Stream({ chain: "ETH", reorgDepth: config.reorgDepth, initial }) })
    : createV4Poller({ pool, tracker, config, metrics: streamMetrics,
      stream: createV4Stream({ chain: "ETH", poolManager: UNISWAP_V4_ETH.poolManager, reorgDepth: config.reorgDepth, initial }) });
  const setupRequests = budget.sent;
  const began = performance.now();
  const polls: string[] = [];
  let pages = 0;
  while (true) {
    const result = await poller.poll();
    polls.push(result.kind === "waiting" || result.kind === "retry" ? `${result.kind}:${result.reason}` : result.kind);
    if (result.kind === "processed" || result.kind === "retry") pages += result.pages;
    if (result.kind === "processed") {
      const seconds = (performance.now() - began) / 1000;
      const blocks = result.cursor.number - start;
      return { family, gap, start, end: result.cursor.number, blocks, seconds, blocksPerSecond: Number(blocks) / seconds, pages,
        logs: streamMetrics.snapshot().logs, requests: budget.sent - setupRequests, setupRequests, byMethod: { ...budget.byMethod }, polls,
        endpoints: pool.stats() };
    }
    if (result.kind !== "waiting" && result.kind !== "retry") throw new Error(`Replay stopped: ${result.kind}`);
    await Bun.sleep(config.pollIntervalMs);
  }
}

live("gap replay — live", () => {
  it("replays long v3 and v4 gaps to the head and reports what each cost", async () => {
    const path = join(root, "data", `gap-replay.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
    const results: unknown[] = [];
    try {
      for (const { family, gap, maxRequests } of cases) {
        try {
          const result = await replayGap(family, gap, maxRequests);
          results.push(result);
          console.log(`[gap] ${family} ${gap} blocks: ${result.blocks} replayed in ${result.seconds.toFixed(1)} s, ${result.pages} pages, ` +
            `${result.logs} logs, ${result.requests} requests ${JSON.stringify(result.byMethod)}`);
        } catch (error) {
          results.push({ family, gap, maxRequests, failure: error instanceof Error ? error.message : String(error) });
          console.error(`[gap] ${family} ${gap} blocks failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      writeFileSync(path, JSON.stringify({ cases: results }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[gap] report: ${path}`);
    }
    expect(results.filter((result) => "failure" in (result as object))).toEqual([]);
  }, 30 * 60 * 1000);
});
