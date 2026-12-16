import { describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { Q96 } from "@/pools/v3/core/tick-math";
import { walkExactInput } from "@/pools/v3/core/tick-walk";
import { poolKeyArg, type V3Venue } from "@/pools/v3/protocols/protocol";
import { v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import { openTrackerDb } from "../../db/open";
import { listPoolsByTokens, type TokenPairPool } from "../../db/repositories/pools";
import { HeadTracker } from "../../logs/head-tracker";
import { createTrackerMetrics } from "../../metrics/collector";
import type { RpcPool } from "../../providers/pool";
import { budgetedPool, canonicalHash, copyDatabases, dropCheckpoints, root } from "../../runner/__tests__/live-fixture";
import { pollHead } from "../../runner/heads";
import { startWhitelist } from "../../runner/whitelist";
import type { PoolId } from "../../state/undo-journal";
import { selectV3Eligible } from "../selection";
import { readV3Snapshot } from "../snapshot";
import { encodeV3State } from "../state";
import { V3Workflow } from "../workflow";
import { differences, sameBandRequest } from "./fixtures/conformance";

/**
 * The v3 path on real data, as 6e did for v4. A V3Workflow runs in this process, so its stream can
 * be read directly at the end: it takes its snapshot of every eligible pool, with Binance's listed
 * tokens as targets, and follows the chain's v3 logs until its time is up. Then every tracked pool
 * must equal the pool contract at the stream's cursor block, band tick by band tick, and a walk over
 * the tracked band must return what the fork's QuoterV2 returns at that block, for the deepest pools
 * and for each fork's deepest.
 * The registry is built from `PoolCreated`, so it holds pools that were never initialized: they
 * are reported apart from failed reads, and read again only on the steps that save a checkpoint.
 * Gate: TRACKER_LIVE=1; a disposable database copy; about 20 minutes, at most 1,500 requests.
 * A cycle that fails is reported and the next one goes on.
 */
const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const maxRequests = 1_500;
const followSeconds = 900;
const quotedPools = 10;
const quotedPerFork = 2;

/**
 * The deepest bands overall, then each fork's deepest until it has `quotedPerFork`: Uniswap's pools
 * hold the most ticks, and every fork must be quoted against its own QuoterV2.
 */
function quotedPoolsOf<T>(byDepth: readonly (readonly [PoolId, T])[], protocolOf: (poolId: PoolId) => string): (readonly [PoolId, T])[] {
  const chosen = byDepth.slice(0, quotedPools);
  for (const protocol of new Set(byDepth.map(([poolId]) => protocolOf(poolId)))) {
    const missing = quotedPerFork - chosen.filter(([poolId]) => protocolOf(poolId) === protocol).length;
    chosen.push(...byDepth.filter((entry) => protocolOf(entry[0]) === protocol && !chosen.includes(entry)).slice(0, Math.max(0, missing)));
  }
  return chosen;
}

/** null when the quoter reverts or the call fails; the report shows it, the comparison skips it */
async function quote(pool: RpcPool, venue: V3Venue, row: TokenPairPool, zeroForOne: boolean, amountIn: bigint, blockNumber: bigint): Promise<bigint | null> {
  const poolKey = venue.protocol.poolKeyKind === "fee" ? row.fee! : row.tickSpacing!;
  try {
    const { result } = await pool.use({ role: "state", accepts: (measured) => measured.recentState }, (client) => client.simulateContract({
      address: venue.deployment.quoter, abi: venue.protocol.abis.quoter, functionName: "quoteExactInputSingle",
      args: [{ tokenIn: zeroForOne ? row.token0 : row.token1, tokenOut: zeroForOne ? row.token1 : row.token0, amountIn, ...poolKeyArg(venue.protocol, poolKey), sqrtPriceLimitX96: 0n }],
      blockNumber,
    }));
    return (result as readonly bigint[])[0]!;
  } catch {
    return null;
  }
}

live("v3 conformance — live", () => {
  it("state and bands kept from the chain's v3 logs equal each pool contract at the cursor, and band walks equal QuoterV2", async () => {
    const cwd = copyDatabases("tracker-v3-conformance-");
    // the real database holds the checkpoints of earlier runs; this test starts from a snapshot
    dropCheckpoints(cwd);
    const db = openTrackerDb(join(cwd, "data/ETH.db"));
    const { pool, budget } = budgetedPool(maxRequests);
    const path = join(root, "data", `7d-v3-conformance.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
    const report: Record<string, unknown> = { temporaryDatabases: true, maxRequests, followSeconds };
    try {
      const manager = await startWhitelist(db, ETHEREUM, { cexTargets: false, binanceTargets: true, bridgeTargets: false, connectors: false });
      manager.stop();
      const whitelist = manager.effective();
      const rows = new Map(listPoolsByTokens(db, { chain: "ETH", family: "v3" }, whitelist.tokens.keys()).map((row) => [row.poolId, row]));
      const eligible = selectV3Eligible(rows.values(), whitelist, "ETH");
      const bySpacing: Record<string, number> = {};
      for (const { tickSpacing } of eligible.values()) bySpacing[tickSpacing] = (bySpacing[tickSpacing] ?? 0) + 1;
      // every pool's price and liquidity, and the words of its band if its tick were 0; the tick reads come on top
      const callsBeforeTicks = [...eligible.values()].reduce((calls, { band, tickSpacing }) => calls + 2 + Math.ceil((band.above - band.below) / (256 * tickSpacing)) + 1, 0);
      Object.assign(report, { tokens: whitelist.tokens.size, registryPools: rows.size, eligiblePools: eligible.size, eligibleBySpacing: bySpacing,
        estimatedSnapshotRequestsBeforeTicks: Math.ceil(callsBeforeTicks / 256) });
      console.log(`[7d] ${whitelist.tokens.size} tokens, ${rows.size} registry pools between them, ${eligible.size} eligible ${JSON.stringify(bySpacing)}; ` +
        `a snapshot is about ${Math.ceil(callsBeforeTicks / 256)} requests before its tick reads`);
      if (callsBeforeTicks / 256 > maxRequests / 3) throw new Error("One snapshot would take over a third of the request budget before its tick reads");

      const metrics = createTrackerMetrics("ETH");
      const tracker = new HeadTracker({ pool, config: ETHEREUM });
      const workflow = new V3Workflow({ db, pool, tracker, config: ETHEREUM, metrics: metrics.stream("state:v3") });
      const snapshots: unknown[] = [];
      const stepErrors: string[] = [];
      const totals = { cycles: 0, processed: 0, appliedLogs: 0, admitted: 0, resynced: 0, rebanded: 0, evicted: 0, failedReads: 0, uninitializedReads: 0, checkpoints: 0 };
      const failedAtSnapshot = new Set<PoolId>();
      let uninitializedAtSnapshot: PoolId[] = [];
      let failedAtLastUpdate: PoolId[] = [];
      const deadline = Date.now() + followSeconds * 1000;
      while (Date.now() < deadline && budget.sent < maxRequests) {
        try {
          const update = await pollHead(tracker, metrics.stream("head"));
          if (update) {
            totals.cycles++;
            const [sentBefore, began] = [budget.sent, Date.now()];
            const step = await workflow.step(update, whitelist);
            if (step.kind === "snapshotted") {
              for (const poolId of step.pools.failed) failedAtSnapshot.add(poolId);
              failedAtLastUpdate = step.pools.failed;
              uninitializedAtSnapshot = step.pools.uninitialized;
              snapshots.push({ reason: step.reason, cursor: step.cursor, requests: budget.sent - sentBefore, seconds: (Date.now() - began) / 1000,
                pools: { ...step.pools, failed: step.pools.failed.length, uninitialized: step.pools.uninitialized.length } });
              console.log(`[7d] snapshot (${step.reason}) at ${step.cursor.number}: ${step.pools.admitted} pools, ${budget.sent - sentBefore} requests, ` +
                `${((Date.now() - began) / 1000).toFixed(0)} s, ${step.pools.failed.length} unread, ${step.pools.uninitialized.length} uninitialized`);
            } else if (step.kind === "polled") {
              if (step.poll.kind === "processed") { totals.processed++; totals.appliedLogs += step.poll.appliedLogs; }
              if (step.checkpoint) totals.checkpoints++;
              if (step.pools) {
                totals.admitted += step.pools.admitted; totals.resynced += step.pools.resynced; totals.rebanded += step.pools.rebanded;
                totals.evicted += step.pools.evicted; totals.failedReads += step.pools.failed.length;
                totals.uninitializedReads += step.pools.uninitialized.length;
                failedAtLastUpdate = step.pools.failed;
              }
            }
          }
        } catch (error) {
          stepErrors.push(error instanceof Error ? error.message : String(error));
          console.error(`[7d] cycle failed: ${stepErrors.at(-1)}`);
        }
        await Bun.sleep(ETHEREUM.pollIntervalMs);
      }
      const followRequests = budget.sent;
      const stillFailing = failedAtLastUpdate.filter((poolId) => failedAtSnapshot.has(poolId));
      Object.assign(report, { snapshots, totals, stepErrors, followRequests, followByMethod: { ...budget.byMethod },
        failed: { atSnapshot: [...failedAtSnapshot], atLastUpdate: failedAtLastUpdate, stillFailing: stillFailing.length },
        uninitialized: { atSnapshot: uninitializedAtSnapshot, readsAfterSnapshot: totals.uninitializedReads } });

      const stream = workflow.stream;
      if (!stream) throw new Error(`No v3 stream was installed: ${stepErrors.join("; ")}`);
      const cursor = stream.cursor();
      const held = stream.snapshot();
      // the same words the stream holds: its band's bounds, relative to its own tick
      const requests = [...held.states].filter(([poolId, state]) => held.statuses.get(poolId) === "synced" && state.band && !state.inconsistent)
        .map(([poolId, state]) => sameBandRequest(poolId, state, eligible.get(poolId)!.tickSpacing));
      const hashBefore = await canonicalHash(pool, cursor.number);
      const chain = await readV3Snapshot(pool, ETHEREUM.multicall3, requests, cursor);
      const hashAfter = await canonicalHash(pool, cursor.number);
      const mismatches = requests.map(({ poolId }) => ({ poolId, fields: differences(held.states.get(poolId)!, chain.states.get(poolId)) })).filter(({ fields }) => fields.length > 0);
      const firstBlock = (snapshots[0] as { cursor: { number: bigint } } | undefined)?.cursor.number ?? cursor.number;
      const changedByLogs = requests.filter(({ poolId }) => held.states.get(poolId)!.blockNumber > firstBlock).length;
      const withLiquidity = requests.filter(({ poolId }) => held.states.get(poolId)!.liquidity > 0n).length;
      const bandTicks = requests.reduce((ticks, { poolId }) => ticks + held.states.get(poolId)!.band!.sorted.length, 0);
      const checkpointBytes = [...held.states.values()].reduce((bytes, state) => bytes + encodeV3State(state).length, 0);

      const quotes: { poolId: string; protocol: string; zeroForOne: boolean; amountIn: bigint; bandTicks: number; walk: bigint | string; ticksCrossed?: number; quoted: bigint | null }[] = [];
      const protocolOf = (poolId: PoolId) => rows.get(poolId)!.protocol;
      const byDepth = requests.map(({ poolId }) => [poolId, held.states.get(poolId)!] as const)
        .filter(([, state]) => state.liquidity > 0n && state.band!.sorted.length >= 2)
        .sort(([, a], [, b]) => b.band!.sorted.length - a.band!.sorted.length);
      const quotableForks = [...new Set(byDepth.map(([poolId]) => protocolOf(poolId)))].sort();
      for (const [poolId, state] of quotedPoolsOf(byDepth, protocolOf)) {
        const row = rows.get(poolId)!;
        const venue = v3VenueBySourceId("ETH", row.sourceAddress as Address);
        if (!venue) continue;
        const ticks = state.band!.sorted.map((tick) => ({ tick, liquidityNet: state.band!.ticks.get(tick)!.liquidityNet }));
        for (const zeroForOne of [true, false]) {
          // an input that moves the price by about 1%
          const amountIn = zeroForOne ? state.liquidity * Q96 / state.sqrtPriceX96 / 200n : state.liquidity * state.sqrtPriceX96 / Q96 / 200n;
          if (amountIn === 0n) continue;
          const walk = walkExactInput({ sqrtPriceX96: state.sqrtPriceX96, tick: state.tick, liquidity: state.liquidity, fee: state.fee,
            ticks, tickSpacing: row.tickSpacing!, zeroForOne, amountIn });
          const quoted = await quote(pool, venue, row, zeroForOne, amountIn, cursor.number);
          quotes.push({ poolId, protocol: row.protocol, zeroForOne, amountIn, bandTicks: ticks.length, quoted,
            walk: walk.status === "ok" ? walk.amountOut : walk.status, ticksCrossed: walk.status === "ok" ? walk.initializedTicksCrossed : undefined });
        }
      }
      const compared = quotes.filter((entry) => typeof entry.walk === "bigint" && entry.quoted !== null);
      const wrongQuotes = compared.filter((entry) => entry.walk !== entry.quoted);
      const comparedByProtocol: Record<string, number> = {};
      for (const { protocol } of compared) comparedByProtocol[protocol] = (comparedByProtocol[protocol] ?? 0) + 1;

      Object.assign(report, {
        finalBlock: cursor.number, blocksFollowed: cursor.number - firstBlock, trackedPools: held.states.size, comparedPools: requests.length,
        withLiquidity, bandTicks, changedByLogs, checkpointBytes, unread: chain.failed.length, mismatches,
        canonicalBefore: hashBefore === cursor.hash, canonicalAfter: hashAfter === cursor.hash,
        quotes, quotableForks, quotesCompared: compared.length, comparedByProtocol, wrongQuotes: wrongQuotes.length,
        requests: { follow: followRequests, conformance: budget.sent - followRequests, total: budget.sent, byMethod: budget.byMethod },
        metrics: metrics.snapshot(), endpoints: pool.stats(),
      });
      console.log(`[7d] ${requests.length} pools at block ${cursor.number} (${cursor.number - firstBlock} blocks after the snapshot), ${changedByLogs} changed by logs, ` +
        `${mismatches.length} mismatches, ${chain.failed.length} unread; ${failedAtSnapshot.size} unread at the snapshot, ${stillFailing.length} still at the end, ` +
        `${uninitializedAtSnapshot.length} uninitialized (read ${totals.uninitializedReads} times after the snapshot); ` +
        `${compared.length} quotes compared ${JSON.stringify(comparedByProtocol)}, ${wrongQuotes.length} wrong; ` +
        `${budget.sent} requests (${followRequests} to follow); ${stepErrors.length} failed cycles; ${path}`);

      expect(hashBefore).toBe(cursor.hash);
      expect(hashAfter).toBe(cursor.hash);
      expect(chain.failed).toEqual([]);
      expect(mismatches).toEqual([]);
      expect(wrongQuotes).toEqual([]);
      // without a log after the snapshot the comparison would only re-check the snapshot itself
      expect(changedByLogs).toBeGreaterThan(0);
      expect(compared.length).toBeGreaterThan(0);
      // a fork whose quoter answers nothing, or whose walks all leave the band, would otherwise go unseen
      expect(Object.keys(comparedByProtocol).sort()).toEqual(quotableForks);
    } finally {
      writeFileSync(path, JSON.stringify(report, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, (followSeconds + 1_200) * 1000);
});
