import { describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseAbi, zeroAddress, type Address } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { V4_QUOTER_ABI } from "@/pools/v4/core/abi";
import { deriveV4PoolId } from "@/pools/v4/core/pool-id";
import { Q96 } from "@/pools/v4/core/tick-math";
import { walkExactInput } from "@/pools/v4/core/tick-walk";
import type { V4PoolKey } from "@/pools/v4/core/types";
import { resolveV4Venue } from "@/pools/v4/protocols/registry";
import { openTrackerDb } from "../../db/open";
import { listPoolsByTokens } from "../../db/repositories/pools";
import { HeadTracker } from "../../logs/head-tracker";
import { createTrackerMetrics } from "../../metrics/collector";
import type { RpcPool } from "../../providers/pool";
import { budgetedPool, canonicalHash, copyDatabases, root } from "../../runner/__tests__/live-fixture";
import { pollHead } from "../../runner/heads";
import { startWhitelist } from "../../runner/whitelist";
import { selectV4Eligible } from "../selection";
import { readV4Snapshot } from "../snapshot";
import { V4Workflow } from "../workflow";
import { differences, sameBandRequest } from "./fixtures/conformance";

/**
 * The v4 path on real data. A V4Workflow runs in this process, so its stream can be read directly
 * at the end: it takes its snapshot of every eligible pool, with Binance's listed tokens as
 * targets, and follows the PoolManager's logs until its time is up. Then every tracked pool
 * must equal StateView at the stream's cursor block, band tick by band tick, and a walk over the
 * tracked band must return what V4Quoter returns at that block.
 * Gate: TRACKER_LIVE=1; disposable database copies; about 20 minutes, at most 5,000 requests
 * (1,185 on 2026-10-13 for 11,439 pools). A cycle that fails is reported and the next one goes on.
 */
const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const maxRequests = 5_000;
const followSeconds = 900;
const quotedPools = 10;
const quoterAbi = parseAbi(V4_QUOTER_ABI);

/** null when the quoter reverts or the call fails; the report shows it, the comparison skips it */
async function quote(pool: RpcPool, quoter: Address, poolKey: V4PoolKey, zeroForOne: boolean, exactAmount: bigint, blockNumber: bigint): Promise<bigint | null> {
  try {
    const { result } = await pool.use({ role: "state", accepts: (measured) => measured.recentState }, (client) => client.simulateContract({
      address: quoter, abi: quoterAbi, functionName: "quoteExactInputSingle", args: [{ poolKey, zeroForOne, exactAmount, hookData: "0x" }], blockNumber,
    }));
    return result[0];
  } catch {
    return null;
  }
}

live("v4 conformance — live", () => {
  it("state and bands kept from the PoolManager's logs equal StateView at the cursor, and band walks equal V4Quoter", async () => {
    const cwd = copyDatabases("tracker-v4-conformance-");
    const db = openTrackerDb(join(cwd, "data/ETH.db"));
    const { pool, budget } = budgetedPool(maxRequests);
    const path = join(root, "data", `6e-v4-conformance.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
    const report: Record<string, unknown> = { temporaryDatabases: true, maxRequests, followSeconds };
    try {
      const manager = await startWhitelist(db, ETHEREUM, { cexTargets: false, binanceTargets: true, bridgeTargets: false, connectors: false });
      manager.stop();
      const whitelist = manager.effective();
      const { deployment } = resolveV4Venue("uniswap", "ETH");
      const poolManager = deployment.poolManager.toLowerCase() as Address;
      const rows = new Map(listPoolsByTokens(db, { chain: "ETH", family: "v4" }, whitelist.tokens.keys()).map((row) => [row.poolId, row]));
      const eligible = selectV4Eligible(rows.values(), whitelist, poolManager);
      // every pool's price and liquidity, and the words of its band if its tick were 0; the tick reads come on top
      const callsBeforeTicks = [...eligible.values()].reduce((calls, { band, tickSpacing }) => calls + 2 + Math.ceil((band.above - band.below) / (256 * tickSpacing)) + 1, 0);
      Object.assign(report, { tokens: whitelist.tokens.size, registryPools: rows.size, eligiblePools: eligible.size, estimatedSnapshotRequestsBeforeTicks: Math.ceil(callsBeforeTicks / 256) });
      console.log(`[6e] ${whitelist.tokens.size} tokens, ${rows.size} registry pools between them, ${eligible.size} eligible; a snapshot is about ${Math.ceil(callsBeforeTicks / 256)} requests before its tick reads`);
      if (callsBeforeTicks / 256 > maxRequests / 3) throw new Error("One snapshot would take over a third of the request budget before its tick reads");

      const metrics = createTrackerMetrics("ETH");
      const tracker = new HeadTracker({ pool, config: ETHEREUM });
      const workflow = new V4Workflow({ db, pool, tracker, config: ETHEREUM, deployment, metrics: metrics.stream(`state:v4:${poolManager}`) });
      const snapshots: unknown[] = [];
      const stepErrors: string[] = [];
      const totals = { cycles: 0, processed: 0, appliedLogs: 0, admitted: 0, resynced: 0, rebanded: 0, evicted: 0, failedReads: 0 };
      const deadline = Date.now() + followSeconds * 1000;
      while (Date.now() < deadline && budget.sent < maxRequests) {
        try {
          const update = await pollHead(tracker, metrics.stream("head"));
          if (update) {
            totals.cycles++;
            const [sentBefore, began] = [budget.sent, Date.now()];
            const step = await workflow.step(update, whitelist);
            if (step.kind === "snapshotted") {
              snapshots.push({ reason: step.reason, cursor: step.cursor, requests: budget.sent - sentBefore, seconds: (Date.now() - began) / 1000, pools: { ...step.pools, failed: step.pools.failed.length } });
              console.log(`[6e] snapshot (${step.reason}) at ${step.cursor.number}: ${step.pools.admitted} pools, ${budget.sent - sentBefore} requests, ${((Date.now() - began) / 1000).toFixed(0)} s, ${step.pools.failed.length} unread`);
            } else if (step.kind === "polled") {
              if (step.poll.kind === "processed") { totals.processed++; totals.appliedLogs += step.poll.appliedLogs; }
              if (step.pools) {
                totals.admitted += step.pools.admitted; totals.resynced += step.pools.resynced; totals.rebanded += step.pools.rebanded;
                totals.evicted += step.pools.evicted; totals.failedReads += step.pools.failed.length;
              }
            }
          }
        } catch (error) {
          stepErrors.push(error instanceof Error ? error.message : String(error));
          console.error(`[6e] cycle failed: ${stepErrors.at(-1)}`);
        }
        await Bun.sleep(ETHEREUM.pollIntervalMs);
      }
      const followRequests = budget.sent;
      Object.assign(report, { snapshots, totals, stepErrors, followRequests, followByMethod: { ...budget.byMethod } });

      const stream = workflow.stream;
      if (!stream) throw new Error(`No v4 stream was installed: ${stepErrors.join("; ")}`);
      const cursor = stream.cursor();
      const held = stream.snapshot();
      // the same words the stream holds: its band's bounds, relative to its own tick
      const requests = [...held.states].filter(([poolId, state]) => held.statuses.get(poolId) === "synced" && state.band && !state.inconsistent)
        .map(([poolId, state]) => sameBandRequest(poolId, state, eligible.get(poolId)!.tickSpacing));
      const hashBefore = await canonicalHash(pool, cursor.number);
      const chain = await readV4Snapshot(pool, deployment, requests, cursor);
      const hashAfter = await canonicalHash(pool, cursor.number);
      const mismatches = requests.map(({ poolId }) => ({ poolId, fields: differences(held.states.get(poolId)!, chain.states.get(poolId)) })).filter(({ fields }) => fields.length > 0);
      const firstBlock = (snapshots[0] as { cursor: { number: bigint } } | undefined)?.cursor.number ?? cursor.number;
      const changedByLogs = requests.filter(({ poolId }) => held.states.get(poolId)!.blockNumber > firstBlock).length;
      const withLiquidity = requests.filter(({ poolId }) => held.states.get(poolId)!.liquidity > 0n).length;
      const bandTicks = requests.reduce((ticks, { poolId }) => ticks + held.states.get(poolId)!.band!.sorted.length, 0);

      const quotes: { poolId: string; zeroForOne: boolean; amountIn: bigint; bandTicks: number; walk: bigint | string; ticksCrossed?: number; quoted: bigint | null }[] = [];
      const deepest = requests.map(({ poolId }) => [poolId, held.states.get(poolId)!] as const)
        .filter(([, state]) => state.liquidity > 0n && state.band!.sorted.length >= 2)
        .sort(([, a], [, b]) => b.band!.sorted.length - a.band!.sorted.length).slice(0, quotedPools);
      for (const [poolId, state] of deepest) {
        const row = rows.get(poolId)!;
        const key: V4PoolKey = { currency0: row.token0, currency1: row.token1, fee: state.lpFee, tickSpacing: row.tickSpacing!, hooks: zeroAddress };
        if (deriveV4PoolId(key) !== poolId) continue;
        const ticks = state.band!.sorted.map((tick) => ({ tick, liquidityNet: state.band!.ticks.get(tick)!.liquidityNet }));
        for (const zeroForOne of [true, false]) {
          // an input that moves the price by about 1%
          const amountIn = zeroForOne ? state.liquidity * Q96 / state.sqrtPriceX96 / 200n : state.liquidity * state.sqrtPriceX96 / Q96 / 200n;
          if (amountIn === 0n) continue;
          const walk = walkExactInput({ sqrtPriceX96: state.sqrtPriceX96, tick: state.tick, liquidity: state.liquidity, protocolFee: state.protocolFee,
            lpFee: state.lpFee, ticks, tickSpacing: row.tickSpacing!, zeroForOne, amountIn });
          const quoted = await quote(pool, deployment.quoter, key, zeroForOne, amountIn, cursor.number);
          quotes.push({ poolId, zeroForOne, amountIn, bandTicks: ticks.length, quoted,
            walk: walk.status === "ok" ? walk.amountOut : walk.status, ticksCrossed: walk.status === "ok" ? walk.initializedTicksCrossed : undefined });
        }
      }
      const compared = quotes.filter((entry) => typeof entry.walk === "bigint" && entry.quoted !== null);
      const wrongQuotes = compared.filter((entry) => entry.walk !== entry.quoted);

      Object.assign(report, {
        finalBlock: cursor.number, blocksFollowed: cursor.number - firstBlock, trackedPools: held.states.size, comparedPools: requests.length,
        withLiquidity, bandTicks, changedByLogs, unread: chain.failed.length, mismatches,
        canonicalBefore: hashBefore === cursor.hash, canonicalAfter: hashAfter === cursor.hash,
        quotes, quotesCompared: compared.length, wrongQuotes: wrongQuotes.length,
        requests: { follow: followRequests, conformance: budget.sent - followRequests, total: budget.sent, byMethod: budget.byMethod },
        metrics: metrics.snapshot(), endpoints: pool.stats(),
      });
      console.log(`[6e] ${requests.length} pools at block ${cursor.number} (${cursor.number - firstBlock} blocks after the snapshot), ${changedByLogs} changed by logs, ` +
        `${mismatches.length} mismatches, ${chain.failed.length} unread; ${compared.length} quotes compared, ${wrongQuotes.length} wrong; ` +
        `${budget.sent} requests (${followRequests} to follow); ${stepErrors.length} failed cycles; ${path}`);

      expect(hashBefore).toBe(cursor.hash);
      expect(hashAfter).toBe(cursor.hash);
      expect(chain.failed).toEqual([]);
      expect(mismatches).toEqual([]);
      expect(wrongQuotes).toEqual([]);
      // without a log after the snapshot the comparison would only re-check the snapshot itself
      expect(changedByLogs).toBeGreaterThan(0);
      expect(compared.length).toBeGreaterThan(0);
    } finally {
      writeFileSync(path, JSON.stringify(report, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, (followSeconds + 1_200) * 1000);
});
