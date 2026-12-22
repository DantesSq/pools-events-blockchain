import { describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RedisClient } from "bun";
import { parseAbi, zeroAddress, type Address } from "viem";
import { V4_QUOTER_ABI } from "@/pools/v4/core/abi";
import { deriveV4PoolId } from "@/pools/v4/core/pool-id";
import { Q96 } from "@/pools/v4/core/tick-math";
import { walkExactInput as walkV3 } from "@/pools/v3/core/tick-walk";
import { walkExactInput as walkV4 } from "@/pools/v4/core/tick-walk";
import { poolKeyArg } from "@/pools/v3/protocols/protocol";
import { v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import { resolveV4Venue } from "@/pools/v4/protocols/registry";
import { openTrackerDb } from "@/tracker/db/open";
import { listCheckpoints, readCheckpoint } from "@/tracker/db/repositories/checkpoints";
import type { RpcPool } from "@/tracker/providers/pool";
import { compareNewestCheckpoints, expectConformant } from "@/tracker/runner/__tests__/checkpoint-conformance";
import { budgetedPool, copyDatabases, dropCheckpoints, root, startTracker } from "@/tracker/runner/__tests__/live-fixture";
import type { StreamScope } from "@/tracker/state/types";
import { decodeV2State, v2StreamScope, type V2TrackedState } from "@/tracker/v2/state";
import { decodeV3State, v3StreamScope, type V3TrackedState } from "@/tracker/v3/state";
import { decodeV4State, v4StreamScope, type V4TrackedState } from "@/tracker/v4/state";
import { REDIS_SERVER, TestRedis } from "../__fixtures__/test-redis";
import { DexV3Replica } from "../client/replica";
import { quoteExactInput } from "../client/quote";
import type { StreamId, WirePool, WireV3Pool, WireV4Pool } from "../contract";
import { ticksPriceable, v2Priceable } from "../records";

/**
 * Redis against the chain, through the reader (`client/replica.ts`). The runner publishes to a Redis
 * of the test's own while a replica follows it; `followSeconds` after the first v3 head the test stops
 * the runner right after a cycle's v3 head, v3 being stepped last, so every family stands at a
 * published block (a time budget could stop it inside a family's step).
 * A clean stop withdraws the heads and keeps the records. Then:
 *  - the followed replica equals a reader that starts now, with no request sent;
 *  - each stream's last published block is its family's final checkpoint, and every record equals
 *    that checkpoint's state, which in turn must equal the chain (`checkpoint-conformance.ts`);
 *  - quotes from records equal QuoterV2 and V4Quoter at that block, walks that cross the empty part of
 *    a band past its outermost tick among them.
 * The manual list alone gives the targets (on 2026-12-02 about 340 v4 pools, 36 v3, 17 v2): the
 * reader does not depend on how many pools there are, and with Binance's list the first v4 snapshot
 * outlasted a 25-minute run while mevblocker timed out (`data/replica-conformance.ETH.2026-12-02T15-24-18.844Z.json`).
 * Gate: TRACKER_LIVE=1 and a local redis-server; a disposable database copy; about 20 minutes, at most
 * 1,500 runner requests, 1,500 for the checkpoints and 200 for quotes.
 */
const live = process.env.TRACKER_LIVE === "1" && REDIS_SERVER ? describe : describe.skip;
const followSeconds = 900;
const runner = { requests: 1_500, seconds: 1_800 };
const conformanceRequests = 1_500;
const quoteRequests = 200;
const quotesPerKind = 10;
const quoterAbi = parseAbi(V4_QUOTER_ABI);
const { deployment: v4Deployment } = resolveV4Venue("uniswap", "ETH");
const poolManager = v4Deployment.poolManager.toLowerCase() as Address;
const streams = ["v2", `v4:${poolManager}`, "v3"] as const;

type State = V2TrackedState | V3TrackedState | V4TrackedState;
type Newest = { cursor: { number: bigint; hash: string }; states: Map<string, State>; synced: Set<string> };

/** Each stream's newest checkpoint in the copy, decoded. */
function newestCheckpoints(cwd: string): Record<StreamId, Newest> {
  const db = openTrackerDb(join(cwd, "data/ETH.db"));
  try {
    const scopes: [StreamId, StreamScope, (json: string) => State][] = [
      ["v2", v2StreamScope("ETH"), decodeV2State], [`v4:${poolManager}`, v4StreamScope("ETH", poolManager), decodeV4State], ["v3", v3StreamScope("ETH"), decodeV3State],
    ];
    const newest: Record<StreamId, Newest> = {};
    for (const [stream, scope, decode] of scopes) {
      const [header] = listCheckpoints(db, scope);
      const checkpoint = readCheckpoint(db, scope, header!.cursor)!;
      newest[stream] = {
        cursor: checkpoint.cursor, states: new Map([...checkpoint.states].map(([id, json]) => [id, decode(json)])),
        synced: new Set([...checkpoint.statuses].filter(([, status]) => status === "synced").map(([id]) => id)),
      };
    }
    return newest;
  } finally { db.close(); }
}

/** The fields of a record that do not say what its state says. */
function recordDifferences(record: WirePool, state: State): string[] {
  const differ: string[] = [];
  if (record.block !== Number(state.blockNumber)) differ.push("block");
  if (record.family === "v2" || record.family === "solidly" || record.family === "solidly-v1" || record.family === "camelot") {
    const pair = state as V2TrackedState;
    if (record.reserve0 !== String(pair.reserve0)) differ.push("reserve0");
    if (record.reserve1 !== String(pair.reserve1)) differ.push("reserve1");
    return differ;
  }
  const pool = state as V3TrackedState | V4TrackedState;
  if (record.sqrtPriceX96 !== String(pool.sqrtPriceX96)) differ.push("sqrtPriceX96");
  if (record.tick !== pool.tick) differ.push("tick");
  if (record.liquidity !== String(pool.liquidity)) differ.push("liquidity");
  if (record.band.lower !== pool.band?.lower || record.band.upper !== pool.band?.upper) differ.push("band");
  const ticks = pool.band?.sorted.map((tick) => [tick, String(pool.band!.ticks.get(tick)!.liquidityNet)]) ?? [];
  if (JSON.stringify(record.ticks) !== JSON.stringify(ticks)) differ.push("ticks");
  if (record.family === "v3" && record.fee !== (pool as V3TrackedState).fee) differ.push("fee");
  if (record.family === "v4" && (record.lpFee !== (pool as V4TrackedState).lpFee || record.protocolFee !== (pool as V4TrackedState).protocolFee)) differ.push("fees");
  if (record.family === "algebra") differ.push("unexpected-algebra");
  return differ;
}

/** An input that moves the pool's price by about `1 / divisor`, in the token sold. */
function sizeFor(record: WireV3Pool | WireV4Pool, zeroForOne: boolean, divisor: bigint): bigint {
  const [liquidity, sqrtPriceX96] = [BigInt(record.liquidity), BigInt(record.sqrtPriceX96)];
  return zeroForOne ? liquidity * Q96 / sqrtPriceX96 / divisor : liquidity * sqrtPriceX96 / Q96 / divisor;
}

/** Whether a walk with only the record's ticks, and not its band, would have no answer: the quote crosses the band's empty part. */
function needsBand(record: WireV3Pool | WireV4Pool, zeroForOne: boolean, amountIn: bigint): boolean {
  const params = { sqrtPriceX96: BigInt(record.sqrtPriceX96), tick: record.tick, liquidity: BigInt(record.liquidity), tickSpacing: record.tickSpacing,
    ticks: record.ticks.map(([tick, net]) => ({ tick, liquidityNet: BigInt(net) })), zeroForOne, amountIn };
  const walked = record.family === "v3" ? walkV3({ ...params, fee: record.fee }) : walkV4({ ...params, lpFee: record.lpFee, protocolFee: record.protocolFee });
  return walked.status === "window-exhausted";
}

/** null when the quoter reverts or the call fails; the report shows it, the comparison skips it */
async function quoteOnChain(pool: RpcPool, record: WireV3Pool | WireV4Pool, zeroForOne: boolean, amountIn: bigint, blockNumber: bigint): Promise<bigint | null> {
  const [tokenIn, tokenOut] = zeroForOne ? [record.token0.address, record.token1.address] : [record.token1.address, record.token0.address];
  try {
    if (record.family === "v3") {
      const venue = v3VenueBySourceId("ETH", record.factory);
      if (!venue) return null;
      const poolKey = venue.protocol.poolKeyKind === "fee" ? record.fee : record.tickSpacing;
      const { result } = await pool.use({ role: "state", accepts: (measured) => measured.recentState }, (client) => client.simulateContract({
        address: venue.deployment.quoter, abi: venue.protocol.abis.quoter, functionName: "quoteExactInputSingle",
        args: [{ tokenIn, tokenOut, amountIn, ...poolKeyArg(venue.protocol, poolKey), sqrtPriceLimitX96: 0n }], blockNumber,
      }));
      return (result as readonly bigint[])[0]!;
    }
    const poolKey = { currency0: record.token0.address as Address, currency1: record.token1.address as Address, fee: record.lpFee, tickSpacing: record.tickSpacing, hooks: zeroAddress };
    if (deriveV4PoolId(poolKey) !== record.id) return null;
    const { result } = await pool.use({ role: "state", accepts: (measured) => measured.recentState }, (client) => client.simulateContract({
      address: v4Deployment.quoter, abi: quoterAbi, functionName: "quoteExactInputSingle", args: [{ poolKey, zeroForOne, exactAmount: amountIn, hookData: "0x" }], blockNumber,
    }));
    return result[0];
  } catch {
    return null;
  }
}

/** The pools with the most ticks at a 1% move, and every case that crosses a band's empty part at a 1% or 10% move, `quotesPerKind` of each. */
function quoteCases(records: readonly (WireV3Pool | WireV4Pool)[]) {
  const cases: { record: WireV3Pool | WireV4Pool; zeroForOne: boolean; amountIn: bigint; kind: "deep" | "band" }[] = [];
  const priced = records.filter((record) => BigInt(record.liquidity) > 0n);
  for (const record of [...priced].sort((a, b) => b.ticks.length - a.ticks.length).slice(0, quotesPerKind)) {
    for (const zeroForOne of [true, false]) cases.push({ record, zeroForOne, amountIn: sizeFor(record, zeroForOne, 200n), kind: "deep" });
  }
  let crossing = 0;
  for (const record of priced) {
    for (const zeroForOne of [true, false]) for (const divisor of [200n, 20n]) {
      const amountIn = sizeFor(record, zeroForOne, divisor);
      if (crossing >= quotesPerKind || amountIn === 0n || !needsBand(record, zeroForOne, amountIn)) continue;
      if (quoteExactInput(record, zeroForOne ? record.token0.address : record.token1.address, amountIn).status !== "ok") continue;
      cases.push({ record, zeroForOne, amountIn, kind: "band" });
      crossing++;
    }
  }
  return cases;
}

live("dex:v3 replica against the chain — live", () => {
  it("a replica that followed the runner's Redis equals a fresh read, the final checkpoints and the chain", async () => {
    const cwd = copyDatabases("tracker-replica-conformance-");
    const path = join(root, "data", `replica-conformance.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
    const report: Record<string, unknown> = { temporaryDatabases: true, followSeconds, runner, conformanceRequests, quoteRequests };
    const redis = new TestRedis();
    const clients: RedisClient[] = [];
    try {
      dropCheckpoints(cwd);
      await redis.start();
      const client = new RedisClient(redis.url, { autoReconnect: false, maxRetries: 0, enableOfflineQueue: false });
      await client.connect();
      clients.push(client);
      const replica = new DexV3Replica((command, args) => client.send(command, args), "ETH", { blockMs: 500 });

      const { child, finished } = startTracker(cwd, ["ETH", "--publish", "--migrate", `--max-requests=${runner.requests}`, `--max-seconds=${runner.seconds}`],
        (runner.seconds + 60) * 1000, { DEX_V3_REDIS_URL: redis.url, CEX_REDIS_URL: "redis://127.0.0.1:1" });
      let exited = false;
      void finished.then(() => { exited = true; });
      let firstV3At: number | undefined;
      const countMismatches: { stream: string; block: number; records: number; headPools: number }[] = [];
      const heads: Record<string, { blocks: number; maxGapMs: number; lastPublishedAt?: number; blockAgeMs: number[] }> = {};
      let signalled = false;
      let v3Block = 0;
      while (!exited) {
        await replica.update();
        for (const stream of replica.streamIds()) {
          const head = replica.head(stream);
          if (!head || !replica.usable(stream)) continue;
          const seen = heads[stream] ??= { blocks: 0, maxGapMs: 0, blockAgeMs: [] };
          if (seen.lastPublishedAt !== head.publishedAt) {
            if (seen.lastPublishedAt !== undefined) seen.maxGapMs = Math.max(seen.maxGapMs, head.publishedAt - seen.lastPublishedAt);
            seen.lastPublishedAt = head.publishedAt;
          }
          // the records a head vouches for are all applied once the last step read is the head's
          if (replica.stepBlock(stream) === head.block && replica.pools(stream).size !== head.pools) {
            countMismatches.push({ stream, block: head.block, records: replica.pools(stream).size, headPools: head.pools });
          }
        }
        const v3Head = replica.head("v3");
        if (v3Head && replica.usable("v3") && v3Head.block !== v3Block) {
          v3Block = v3Head.block;
          firstV3At ??= Date.now();
          for (const stream of streams) if (heads[stream] && replica.head(stream)?.blockTime) heads[stream].blockAgeMs.push(Date.now() - replica.head(stream)!.blockTime! * 1000);
          if (!signalled && Date.now() - firstV3At >= followSeconds * 1000) {
            child.kill("SIGTERM");
            signalled = true;
          }
        }
      }
      const run = await finished;
      while ((await replica.update()).applied > 0);
      report.runner = run.report;
      report.heads = Object.fromEntries(Object.entries(heads).map(([stream, { maxGapMs, blockAgeMs }]) => [stream, {
        maxGapMs, blockAgeMs: { count: blockAgeMs.length, mean: Math.round(blockAgeMs.reduce((sum, ms) => sum + ms, 0) / Math.max(1, blockAgeMs.length)), max: Math.max(0, ...blockAgeMs) },
      }]));
      report.countMismatches = countMismatches;
      report.replica = replica.stats;
      if (run.report?.stopReason !== "SIGTERM") console.error(run.stdout.slice(-4_000), run.stderr.slice(-4_000));
      expect(signalled).toBe(true);
      expect(run.report).toMatchObject({ status: "stopped", stopReason: "SIGTERM", published: { failures: 0, superseded: false } });

      // the reader's own claim: following ends where reading everything ends
      const freshClient = new RedisClient(redis.url, { autoReconnect: false, maxRetries: 0, enableOfflineQueue: false });
      await freshClient.connect();
      clients.push(freshClient);
      const fresh = new DexV3Replica((command, args) => freshClient.send(command, args), "ETH");
      await fresh.load();
      const differing = streams.filter((stream) => JSON.stringify(Object.fromEntries([...replica.pools(stream)].sort())) !== JSON.stringify(Object.fromEntries([...fresh.pools(stream)].sort())));
      report.followedEqualsFresh = differing.length === 0;

      // Redis against the final checkpoints
      const newest = newestCheckpoints(cwd);
      const byStream: Record<string, unknown> = {};
      for (const stream of streams) {
        const { cursor, states, synced } = newest[stream]!;
        const records = replica.pools(stream);
        const mismatches = [...records].map(([id, record]) => ({ id, fields: states.has(id) ? recordDifferences(record, states.get(id)!) : ["no state"] })).filter(({ fields }) => fields.length > 0);
        const priceable = [...states].filter(([id, state]) => synced.has(id) && (stream === "v2" ? v2Priceable(state as V2TrackedState) : ticksPriceable(state as V3TrackedState)));
        const published = (run.report.published.streams as { stream: string; pools: number }[]).find((entry) => entry.stream === stream)?.pools;
        byStream[stream] = { stepBlock: replica.stepBlock(stream), checkpointBlock: Number(cursor.number), records: records.size, publishedCount: published,
          states: states.size, priceableWithoutRecord: priceable.filter(([id]) => !records.has(id)).length, mismatches };
      }
      report.streams = byStream;
      console.log(`[replica] ${JSON.stringify(byStream, (_key, value) => Array.isArray(value) && value.length > 5 ? `${value.length} items` : value)}`);
      expect(differing).toEqual([]);
      expect(countMismatches).toEqual([]);
      for (const stream of streams) {
        const entry = byStream[stream] as { stepBlock: number; checkpointBlock: number; records: number; publishedCount: number; mismatches: unknown[] };
        expect(entry.stepBlock).toBe(entry.checkpointBlock);
        expect(entry.records).toBe(entry.publishedCount);
        expect(entry.records).toBeGreaterThan(0);
        expect(entry.mismatches).toEqual([]);
      }

      // the checkpoints against the chain
      const checked = await compareNewestCheckpoints(cwd, { maxRequests: conformanceRequests, targetSources: [], report });

      // quotes from records against the quoters, at each stream's block
      const { pool, budget } = budgetedPool(quoteRequests);
      const quotes: { stream: string; id: string; kind: string; zeroForOne: boolean; amountIn: bigint; local: bigint | string; quoted: bigint | null }[] = [];
      for (const stream of ["v3", `v4:${poolManager}`]) {
        const block = BigInt(replica.stepBlock(stream)!);
        for (const { record, zeroForOne, amountIn, kind } of quoteCases([...replica.pools(stream).values()] as (WireV3Pool | WireV4Pool)[])) {
          const local = quoteExactInput(record, zeroForOne ? record.token0.address : record.token1.address, amountIn);
          const quoted = await quoteOnChain(pool, record, zeroForOne, amountIn, block);
          quotes.push({ stream, id: record.id, kind, zeroForOne, amountIn, quoted, local: local.status === "ok" ? local.amountOut : local.status });
        }
      }
      const compared = quotes.filter((entry) => typeof entry.local === "bigint" && entry.quoted !== null);
      const wrong = compared.filter((entry) => entry.local !== entry.quoted);
      Object.assign(report, { quotes, quotesCompared: compared.length, wrongQuotes: wrong.length, quoteRequestsSent: budget.sent });
      console.log(`[replica] followed equals fresh: ${differing.length === 0}; ${countMismatches.length} count mismatches; checkpoints: v2 ${checked.v2.mismatches.length}, ` +
        `v4 ${checked.v4.mismatches.length}, v3 ${checked.v3.mismatches.length} mismatches; quotes ${compared.length} compared ` +
        `(${compared.filter((entry) => entry.kind === "band").length} across a band's empty part), ${wrong.length} wrong; ${path}`);
      expectConformant(checked);
      expect(wrong).toEqual([]);
      expect(compared.filter((entry) => entry.kind === "deep").length).toBeGreaterThan(0);
      expect(compared.filter((entry) => entry.kind === "band").length).toBeGreaterThan(0);
    } finally {
      writeFileSync(path, JSON.stringify(report, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      for (const client of clients) client.close();
      await redis.stop();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 40 * 60 * 1000);
});
