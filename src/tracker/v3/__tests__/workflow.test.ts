import { describe, expect, it } from "bun:test";
import { toHex, type Address, type Hash } from "viem";
import { getSqrtRatioAtTick } from "@/pools/v3/core/tick-math";
import { pancakeSwapEvent } from "@/pools/v3/protocols/pancakeswap/__fixtures__/pool-events";
import { burnEvent, mintEvent, swapEvent } from "@/pools/v3/protocols/uniswap/__fixtures__/pool-events";
import type { EventLog } from "@/pools/v3/protocols/protocol";
import type { RegistryRecord } from "../../discovery/types";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { listCheckpoints } from "../../db/repositories/checkpoints";
import { upsertPools } from "../../db/repositories/pools";
import { HeadTracker } from "../../logs/head-tracker";
import type { BlockHeader } from "../../logs/types";
import type { StateLog } from "../../state/stream";
import { branch, chainHarness, hash, log } from "../../state/__tests__/fixtures/chain";
import type { EffectiveToken, EffectiveWhitelist } from "../../whitelist/manager";
import { v3StreamScope } from "../state";
import { V3Workflow } from "../workflow";
import { answer, type FakePool } from "./fixtures/pool-contracts";
import { emptyPool, v3Pool } from "./fixtures/registry";

const token = (n: number): Address => toHex(0xc0 + n, { size: 20 });
const [WETH, USDC, TGT] = [token(1), token(2), token(3)];
const WETH_USDC = v3Pool(WETH, USDC, { fee: 500, tickSpacing: 10 });
const WETH_TGT = v3Pool(WETH, TGT);
const TGT_USDC = v3Pool(TGT, USDC, { fee: 10_000, tickSpacing: 200 });
const registry = [WETH_USDC, WETH_TGT, TGT_USDC];

function whitelist(...extra: EffectiveToken[]): EffectiveWhitelist {
  const tokens: EffectiveToken[] = [
    { address: WETH, role: "hub", sources: ["manual"] },
    { address: USDC, role: "hub", sources: ["manual"], stablecoin: true },
    ...extra,
  ];
  return { tokens: new Map(tokens.map((entry) => [entry.address, entry])), denied: new Set() };
}
const hubsAndTarget = whitelist({ address: TGT, role: "target", sources: ["binance"] });

/** the pool events each block carries, keyed by block hash so a fork carries its own */
type Events = Map<Hash, { pool: Address; event: EventLog }[]>;

function poolLogsIn(chain: readonly BlockHeader[], range: { fromBlock: bigint; toBlock: bigint }, events: Events): StateLog[] {
  return chain
    .filter((header) => header.number >= range.fromBlock && header.number <= range.toBlock)
    .flatMap((header) => (events.get(header.hash) ?? []).map(({ pool, event }, logIndex) => (
      { ...log(header), address: pool, logIndex, data: event.data, topics: event.topics as StateLog["topics"] }
    )));
}

/** a 12-block chain and the registry; every registry pool exists on chain, empty at price 1 */
function setup(records: readonly RegistryRecord[] = registry) {
  const t = chainHarness(branch(12));
  const db = openTrackerDb(":memory:");
  migrate(db);
  upsertPools(db, records);
  const config = { ...t.config, stateGapThresholdBlocks: 5, checkpointIntervalBlocks: 3 };
  const held = new Map<Address, FakePool>(records.map((record) => [record.poolId, emptyPool(record)]));
  const events: Events = new Map();
  t.onLogs((endpoint, range) => poolLogsIn(t.endpoints[endpoint]!.chain, range, events));
  t.onMulticall((query) => query.contracts.map((call) => answer(held, call)));
  return { ...t, db, config, held, events };
}

function start(x: ReturnType<typeof setup>) {
  const tracker = new HeadTracker({ pool: x.pool, config: x.config });
  return { tracker, workflow: new V3Workflow({ db: x.db, pool: x.pool, tracker, config: x.config }) };
}

async function cycle(run: ReturnType<typeof start>, effective: EffectiveWhitelist = hubsAndTarget) {
  return run.workflow.step(await run.tracker.poll(), effective);
}

function swapTo(tick: number, liquidity: bigint) {
  return { pool: WETH_USDC.poolId, event: swapEvent({ sqrtPriceX96: getSqrtRatioAtTick(tick), tick, liquidity }) };
}

describe("v3 workflow", () => {
  it("starts from a snapshot at head, then follows the pools' logs without reading again", async () => {
    const x = setup();
    const run = start(x);
    expect(await cycle(run)).toEqual({
      kind: "snapshotted", reason: "start", cursor: { number: 12n, hash: branch(12)[12]!.hash },
      pools: { admitted: 3, resynced: 0, rebanded: 0, evicted: 0, failed: [], uninitialized: [], eligible: 3 },
      checkpoint: { number: 12n, hash: branch(12)[12]!.hash },
    });
    expect(x.multicallCalls.every(({ blockNumber }) => blockNumber === 12n)).toBe(true);
    const reads = x.multicallCalls.length;

    const chain = branch(13);
    x.events.set(chain[13]!.hash, [swapTo(25, 9n)]);
    x.setAll(chain);
    expect(await cycle(run)).toMatchObject({ kind: "polled", poll: { kind: "processed", appliedLogs: 1 }, pools: { admitted: 0, resynced: 0, rebanded: 0 } });
    expect(run.workflow.stream!.getState(WETH_USDC.poolId)).toMatchObject({ tick: 25, liquidity: 9n, fee: 500, blockNumber: 13n });
    expect(x.multicallCalls).toHaveLength(reads);
  });

  it("follows a Uniswap, a SushiSwap and a PancakeSwap pool from one log query, and replays all three from a checkpoint", async () => {
    const forks = [
      v3Pool(WETH, USDC, { fee: 500, tickSpacing: 10 }),
      v3Pool(WETH, USDC, { fee: 3000, tickSpacing: 60, protocol: "sushiswap" }),
      v3Pool(WETH, USDC, { fee: 2500, tickSpacing: 50, protocol: "pancakeswap" }),
    ];
    const [uniswap, sushi, pancake] = forks.map(({ poolId }) => poolId) as [Address, Address, Address];
    const x = setup(forks);
    const run = start(x);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", pools: { admitted: 3, failed: [], uninitialized: [], eligible: 3 } });
    const reads = x.multicallCalls.length;

    const chain = branch(13);
    x.events.set(chain[13]!.hash, [
      { pool: uniswap, event: swapEvent({ sqrtPriceX96: getSqrtRatioAtTick(25), tick: 25, liquidity: 9n }) },
      // Sushi's pools emit Uniswap's Swap, read by the same decoder
      { pool: sushi, event: swapEvent({ sqrtPriceX96: getSqrtRatioAtTick(-30), tick: -30, liquidity: 0n }) },
      { pool: pancake, event: pancakeSwapEvent({ sqrtPriceX96: getSqrtRatioAtTick(40), tick: 40, liquidity: 0n }) },
      { pool: pancake, event: mintEvent(-50, 50, 500n) },
    ]);
    x.setAll(chain);
    expect(await cycle(run)).toMatchObject({ kind: "polled", poll: { kind: "processed", appliedLogs: 4 }, pools: { admitted: 0, resynced: 0, rebanded: 0 } });
    const states = (workflow: V3Workflow) => [uniswap, sushi, pancake].map((poolId) => workflow.stream!.getState(poolId));
    const [afterUniswap, afterSushi, afterPancake] = states(run.workflow);
    expect(afterUniswap).toMatchObject({ tick: 25, liquidity: 9n, fee: 500, blockNumber: 13n });
    expect(afterSushi).toMatchObject({ tick: -30, liquidity: 0n, fee: 3000, blockNumber: 13n });
    expect(afterPancake).toMatchObject({ tick: 40, liquidity: 500n, fee: 2500, blockNumber: 13n });
    expect(afterPancake!.band!.ticks.get(-50)).toEqual({ liquidityGross: 500n, liquidityNet: 500n });
    expect([...run.workflow.stream!.statuses().values()]).toEqual(["synced", "synced", "synced"]);
    expect(x.multicallCalls).toHaveLength(reads);

    const restarted = start(x);
    expect(await cycle(restarted)).toMatchObject({ kind: "restored", cursor: { number: 12n } });
    expect(await cycle(restarted)).toMatchObject({ kind: "polled", poll: { kind: "processed", appliedLogs: 4 } });
    expect(states(restarted.workflow)).toEqual(states(run.workflow));
    expect(x.multicallCalls).toHaveLength(reads);
  });

  it("restarts from its newest canonical checkpoint and replays the logs after it, reading no pool", async () => {
    const x = setup();
    await cycle(start(x));
    const chain = branch(13);
    x.events.set(chain[13]!.hash, [swapTo(25, 9n)]);
    x.setAll(chain);
    const reads = x.multicallCalls.length;

    const restarted = start(x);
    expect(await cycle(restarted)).toMatchObject({ kind: "restored", reason: "start", cursor: { number: 12n, hash: chain[12]!.hash } });
    expect(await cycle(restarted)).toMatchObject({ kind: "polled", poll: { kind: "processed", appliedLogs: 1 }, pools: { admitted: 0, resynced: 0, rebanded: 0 } });
    expect(restarted.workflow.stream!.getState(WETH_USDC.poolId)).toMatchObject({ tick: 25, liquidity: 9n, fee: 500, blockNumber: 13n, band: { lower: -5_120, upper: 5_119 } });
    expect([...restarted.workflow.stream!.statuses().values()]).toEqual(["synced", "synced", "synced"]);
    expect(x.multicallCalls).toHaveLength(reads);
  });

  it("saves a checkpoint after its snapshot, every interval blocks, and when asked on the way out", async () => {
    const x = setup();
    const run = start(x);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", checkpoint: { number: 12n } });
    const checkpoints: (bigint | undefined)[] = [];
    for (const head of [13, 14, 15, 16]) {
      x.setAll(branch(head));
      const result = await cycle(run);
      if (result.kind !== "polled") throw new Error(`Expected a poll, got ${result.kind}`);
      checkpoints.push(result.checkpoint?.number);
    }
    expect(checkpoints).toEqual([undefined, undefined, 15n, undefined]);
    expect(run.workflow.checkpointNow()).toMatchObject({ number: 16n });
    expect(listCheckpoints(x.db, v3StreamScope("ETH")).map(({ cursor }) => cursor.number)).toEqual([16n, 15n, 12n]);
  });

  for (const interval of [undefined, 0, 1.5]) it(`refuses checkpoint interval ${interval}`, () => {
    const x = setup();
    const tracker = new HeadTracker({ pool: x.pool, config: x.config });
    const config = { ...x.config, checkpointIntervalBlocks: interval };
    expect(() => new V3Workflow({ db: x.db, pool: x.pool, tracker, config })).toThrow("Invalid checkpoint interval");
  });

  it("reads a pool never given a price again only on the steps that save a checkpoint, and admits it once it has one", async () => {
    const x = setup();
    x.held.get(TGT_USDC.poolId)!.slot0 = [0n, 0];
    const run = start(x);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", checkpoint: { number: 12n }, pools: { admitted: 2, failed: [], uninitialized: [TGT_USDC.poolId] } });
    const steps: unknown[] = [];
    for (const head of [13, 14, 15, 16, 17, 18]) {
      if (head === 16) x.held.get(TGT_USDC.poolId)!.slot0 = [getSqrtRatioAtTick(0), 0];
      x.setAll(branch(head));
      const reads = x.multicallCalls.length;
      const result = await cycle(run);
      if (result.kind !== "polled" || !result.pools) throw new Error(`Expected a processed poll, got ${result.kind}`);
      steps.push([head, result.checkpoint?.number, result.pools.admitted, result.pools.uninitialized, x.multicallCalls.length - reads]);
    }
    // [head, checkpoint, admitted, uninitialized, requests]: the pool's price is read at 15 and 18 only, and has none before 16
    expect(steps).toEqual([
      [13, undefined, 0, [], 0],
      [14, undefined, 0, [], 0],
      [15, 15n, 0, [TGT_USDC.poolId], 1],
      [16, undefined, 0, [], 0],
      [17, undefined, 0, [], 0],
      [18, 18n, 1, [], 2],
    ]);
    expect(run.workflow.stream!.has(TGT_USDC.poolId)).toBe(true);
  });

  it("with a read limit fills its stream, then rechecks pools without a price in turns, only on the steps that save a checkpoint (D68)", async () => {
    const x = setup();
    Object.assign(x.config, { poolReadsPerStep: 1 });
    for (const { poolId } of [WETH_TGT, TGT_USDC]) x.held.get(poolId)!.slot0 = [0n, 0];
    const run = start(x);
    const steps: unknown[] = [];
    const rechecked: string[] = [];
    for (let head = 12; head <= 24; head++) {
      x.setAll(branch(head));
      const reads = x.multicallCalls.length;
      const result = await cycle(run);
      if (result.kind === "restored" || !result.pools) throw new Error(`Expected a step that reads pools, got ${result.kind}`);
      if (head > 15) rechecked.push(...result.pools.uninitialized);
      steps.push([head, "filling" in result && result.filling === true, result.pools.waiting, x.multicallCalls.length > reads]);
    }
    expect(steps.slice(0, 4)).toEqual([[12, false, 2, true], [13, true, 1, true], [14, false, 0, true], [15, false, 0, true]]);
    // [head, filling, waiting, whether any pool was read]
    expect(steps.slice(4).filter((step) => (step as unknown[])[3]).map((step) => (step as unknown[])[0])).toEqual([18, 21, 24]);
    expect(new Set(rechecked)).toEqual(new Set([WETH_TGT.poolId, TGT_USDC.poolId]));
    expect(run.workflow.stream!.statuses().size).toBe(1);
  });

  it("refuses a chain with no v3 protocol", () => {
    const x = setup();
    const tracker = new HeadTracker({ pool: x.pool, config: x.config });
    expect(() => new V3Workflow({ db: x.db, pool: x.pool, tracker, config: { ...x.config, chain: "XRP" } })).toThrow("No v3 protocol is registered for XRP");
  });

  it("reads a pool's band again when its price has moved out of it, and keeps the pool synced", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    // WETH priced in USDC: 3,567 ticks below and 4,701 above tick 0, widened to whole words of spacing 10
    expect(run.workflow.stream!.getState(WETH_USDC.poolId)!.band).toMatchObject({ lower: -5_120, upper: 5_119 });

    const chain = branch(13);
    x.events.set(chain[13]!.hash, [swapTo(1_000, 0n)]);
    x.held.get(WETH_USDC.poolId)!.slot0 = [getSqrtRatioAtTick(1_000), 1_000];
    x.setAll(chain);
    expect(await cycle(run)).toMatchObject({ kind: "polled", pools: { admitted: 0, resynced: 0, rebanded: 1, failed: [] } });
    expect(run.workflow.stream!.getStatus(WETH_USDC.poolId)).toBe("synced");
    expect(run.workflow.stream!.getState(WETH_USDC.poolId)).toMatchObject({ tick: 1_000, blockNumber: 13n, band: { lower: -5_120, upper: 7_679 } });
  });

  it("does not read a pool again when the band asked for ends between two usable ticks", async () => {
    const x = setup();
    // spacing 60: 8,400 + 6,932 = 15,332 lies after the last usable tick of word 0 (15,300) and before word 1 (15,360)
    x.held.get(WETH_TGT.poolId)!.slot0 = [getSqrtRatioAtTick(8_400), 8_400];
    const run = start(x);
    await cycle(run);
    expect(run.workflow.stream!.getState(WETH_TGT.poolId)!.band).toMatchObject({ upper: 15_359 });
    const reads = x.multicallCalls.length;
    x.setAll(branch(13));
    expect(await cycle(run)).toMatchObject({ kind: "polled", pools: { rebanded: 0 } });
    expect(x.multicallCalls).toHaveLength(reads);
  });

  it("reads again, in the same step, a pool a log has made inconsistent", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    const chain = branch(13);
    // the pool is empty, so no position can be burned from it
    x.events.set(chain[13]!.hash, [{ pool: WETH_TGT.poolId, event: burnEvent(-60, 60, 5n) }]);
    x.setAll(chain);
    expect(await cycle(run)).toMatchObject({ kind: "polled", poll: { appliedLogs: 1 }, pools: { admitted: 0, resynced: 1, rebanded: 0 } });
    expect(run.workflow.stream!.getStatus(WETH_TGT.poolId)).toBe("synced");
    const state = run.workflow.stream!.getState(WETH_TGT.poolId)!;
    expect(state.inconsistent).toBeUndefined();
    expect(state.band).toMatchObject({ sorted: [] });
  });

  it("follows the whitelist: a token that leaves it takes its pools out of the stream", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    x.setAll(branch(13));
    expect(await cycle(run, whitelist())).toMatchObject({ kind: "polled", pools: { evicted: 2, eligible: 1 } });
    expect([...run.workflow.stream!.statuses().keys()]).toEqual([WETH_USDC.poolId]);
  });

  it("reads a gap up to the gap threshold as logs and takes a new snapshot at head beyond it", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    const near = branch(17);
    x.events.set(near[15]!.hash, [swapTo(25, 9n)]);
    x.setAll(near);
    expect(await cycle(run)).toMatchObject({ kind: "polled", poll: { kind: "processed", appliedLogs: 1, cursor: { number: 17n } } });

    x.held.get(WETH_USDC.poolId)!.slot0 = [getSqrtRatioAtTick(40), 40];
    x.setAll(branch(23));
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", reason: "gap", cursor: { number: 23n }, pools: { admitted: 3 } });
    expect(run.workflow.stream!.getState(WETH_USDC.poolId)).toMatchObject({ tick: 40, blockNumber: 23n });
  });

  it("recovers from a reorg below its start block with a new snapshot", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    const fork = branch(13, "fork", branch(12).slice(0, 12));
    x.setAll(fork);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", reason: "recovery", cursor: { number: 13n, hash: fork[13]!.hash } });
  });

  it("stops on a head tracker that lost its chain, which no state operation can repair", async () => {
    const run = start(setup());
    const head = { number: 12n, hash: hash("elsewhere"), parentHash: hash("elsewhere-parent") };
    await expect(run.workflow.step({ kind: "recovery-required", head, observed: head, reason: "no-common-ancestor" }, hubsAndTarget))
      .rejects.toThrow("no common ancestor");
  });

  it("refuses overlapping steps", async () => {
    const run = start(setup());
    const update = await run.tracker.poll();
    const first = run.workflow.step(update, hubsAndTarget);
    await expect(run.workflow.step(update, hubsAndTarget)).rejects.toThrow("must not overlap");
    expect(await first).toMatchObject({ kind: "snapshotted" });
  });
});
