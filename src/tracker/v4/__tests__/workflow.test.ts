import { describe, expect, it } from "bun:test";
import { getAddress, toHex, type Address, type Hash, type Hex } from "viem";
import { NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import { modifyLiquidityEvent, swapEvent } from "@/pools/v4/core/__fixtures__/pool-events";
import type { EventLog } from "@/pools/v4/core/events";
import { getSqrtRatioAtTick } from "@/pools/v4/core/tick-math";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { listCheckpoints } from "../../db/repositories/checkpoints";
import { upsertPools } from "../../db/repositories/pools";
import { HeadTracker } from "../../logs/head-tracker";
import type { BlockHeader } from "../../logs/types";
import type { StateLog } from "../../state/stream";
import { branch, chainHarness, hash, log } from "../../state/__tests__/fixtures/chain";
import type { EffectiveToken, EffectiveWhitelist } from "../../whitelist/manager";
import { v4StreamScope, V4_REPLAY_LIMIT_BLOCKS } from "../state";
import { V4Workflow } from "../workflow";
import { emptyPool, MANAGER, v4Pool } from "./fixtures/registry";
import { deployment, success, type FakePool } from "./fixtures/state-view";

const token = (n: number): Address => toHex(0xc0 + n, { size: 20 });
const [WETH, USDC, TGT] = [token(1), token(2), token(3)];
const ETH_USDC = v4Pool(NATIVE_CURRENCY, USDC, { fee: 500, tickSpacing: 10 });
const ETH_TGT = v4Pool(NATIVE_CURRENCY, TGT);
const TGT_USDC = v4Pool(TGT, USDC, { fee: 10_000, tickSpacing: 200 });
const registry = [ETH_USDC, ETH_TGT, TGT_USDC];

function whitelist(...extra: EffectiveToken[]): EffectiveWhitelist {
  const tokens: EffectiveToken[] = [
    { address: WETH, role: "hub", sources: ["manual"] },
    { address: NATIVE_CURRENCY, role: "hub", sources: ["manual"], aliasOf: WETH },
    { address: USDC, role: "hub", sources: ["manual"], stablecoin: true },
    ...extra,
  ];
  return { tokens: new Map(tokens.map((entry) => [entry.address, entry])), denied: new Set() };
}
const hubsAndTarget = whitelist({ address: TGT, role: "target", sources: ["binance"] });

/** the PoolManager events each block carries, keyed by block hash so a fork carries its own */
type Events = Map<Hash, EventLog[]>;

function managerLogsIn(chain: readonly BlockHeader[], range: { fromBlock: bigint; toBlock: bigint }, events: Events): StateLog[] {
  return chain
    .filter((header) => header.number >= range.fromBlock && header.number <= range.toBlock)
    .flatMap((header) => (events.get(header.hash) ?? []).map((event, logIndex) => (
      { ...log(header), address: MANAGER, logIndex, data: event.data, topics: event.topics as StateLog["topics"] }
    )));
}

/** a 12-block chain and the registry; StateView holds every registry pool, all of them empty at price 1 */
function setup() {
  const t = chainHarness(branch(12));
  const db = openTrackerDb(":memory:");
  migrate(db);
  upsertPools(db, registry);
  const config = { ...t.config, stateGapThresholdBlocks: 5, checkpointIntervalBlocks: 3 };
  const held = new Map<Hex, FakePool>(registry.map((record) => [record.poolId, emptyPool(record)]));
  const events: Events = new Map();
  t.onLogs((endpoint, range) => managerLogsIn(t.endpoints[endpoint]!.chain, range, events));
  t.onMulticall((query) => query.contracts.map((call) => success(held, call)));
  return { ...t, db, config, held, events };
}

function start(x: ReturnType<typeof setup>) {
  const tracker = new HeadTracker({ pool: x.pool, config: x.config });
  return { tracker, workflow: new V4Workflow({ db: x.db, pool: x.pool, tracker, config: x.config, deployment: { ...deployment, poolManager: MANAGER } }) };
}

async function cycle(run: ReturnType<typeof start>, effective: EffectiveWhitelist = hubsAndTarget) {
  return run.workflow.step(await run.tracker.poll(), effective);
}

function swapTo(tick: number, liquidity: bigint): EventLog {
  return swapEvent(ETH_USDC.poolId, { sqrtPriceX96: getSqrtRatioAtTick(tick), tick, liquidity });
}

describe("v4 workflow", () => {
  it("starts from a snapshot at head, then follows the PoolManager's logs without reading again", async () => {
    const x = setup();
    const run = start(x);
    expect(await cycle(run)).toEqual({
      kind: "snapshotted", reason: "start", cursor: { number: 12n, hash: branch(12)[12]!.hash },
      pools: { admitted: 3, resynced: 0, rebanded: 0, evicted: 0, failed: [], eligible: 3 },
      checkpoint: { number: 12n, hash: branch(12)[12]!.hash },
    });
    expect(x.multicallCalls.every(({ blockNumber }) => blockNumber === 12n)).toBe(true);
    const reads = x.multicallCalls.length;

    const chain = branch(13);
    x.events.set(chain[13]!.hash, [swapTo(25, 9n)]);
    x.setAll(chain);
    expect(await cycle(run)).toMatchObject({ kind: "polled", poll: { kind: "processed", appliedLogs: 1 }, pools: { admitted: 0, resynced: 0, rebanded: 0 } });
    expect(run.workflow.stream!.getState(ETH_USDC.poolId)).toMatchObject({ tick: 25, liquidity: 9n, blockNumber: 13n });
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
    expect(restarted.workflow.stream!.getState(ETH_USDC.poolId)).toMatchObject({ tick: 25, liquidity: 9n, blockNumber: 13n, band: { lower: -5_120, upper: 5_119 } });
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
    expect(listCheckpoints(x.db, v4StreamScope("ETH", MANAGER)).map(({ cursor }) => cursor.number)).toEqual([16n, 15n, 12n]);
  });

  for (const interval of [undefined, 0, 1.5]) it(`refuses checkpoint interval ${interval}`, () => {
    const x = setup();
    const tracker = new HeadTracker({ pool: x.pool, config: x.config });
    const config = { ...x.config, checkpointIntervalBlocks: interval };
    expect(() => new V4Workflow({ db: x.db, pool: x.pool, tracker, config, deployment: { ...deployment, poolManager: MANAGER } })).toThrow("Invalid checkpoint interval");
  });

  it("reads a pool's band again when its price has moved out of it, and keeps the pool synced", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    // ETH priced in USDC: 3,567 ticks below and 4,701 above tick 0, widened to whole words of spacing 10
    expect(run.workflow.stream!.getState(ETH_USDC.poolId)!.band).toMatchObject({ lower: -5_120, upper: 5_119 });

    const chain = branch(13);
    x.events.set(chain[13]!.hash, [swapTo(1_000, 0n)]);
    x.held.get(ETH_USDC.poolId)!.slot0 = [getSqrtRatioAtTick(1_000), 1_000, 0, 500];
    x.setAll(chain);
    expect(await cycle(run)).toMatchObject({ kind: "polled", pools: { admitted: 0, resynced: 0, rebanded: 1, failed: [] } });
    expect(run.workflow.stream!.getStatus(ETH_USDC.poolId)).toBe("synced");
    expect(run.workflow.stream!.getState(ETH_USDC.poolId)).toMatchObject({ tick: 1_000, blockNumber: 13n, band: { lower: -5_120, upper: 7_679 } });
  });

  it("does not read a pool again when the band asked for ends between two usable ticks", async () => {
    const x = setup();
    // spacing 60: 8,400 + 6,932 = 15,332 lies after the last usable tick of word 0 (15,300) and before word 1 (15,360)
    x.held.get(ETH_TGT.poolId)!.slot0 = [getSqrtRatioAtTick(8_400), 8_400, 0, 3000];
    const run = start(x);
    await cycle(run);
    expect(run.workflow.stream!.getState(ETH_TGT.poolId)!.band).toMatchObject({ upper: 15_359 });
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
    // the pool is empty, so no position can be removed from it
    x.events.set(chain[13]!.hash, [modifyLiquidityEvent(ETH_TGT.poolId, -60, 60, -5n)]);
    x.setAll(chain);
    expect(await cycle(run)).toMatchObject({ kind: "polled", poll: { appliedLogs: 1 }, pools: { admitted: 0, resynced: 1, rebanded: 0 } });
    expect(run.workflow.stream!.getStatus(ETH_TGT.poolId)).toBe("synced");
    const state = run.workflow.stream!.getState(ETH_TGT.poolId)!;
    expect(state.inconsistent).toBeUndefined();
    expect(state.band).toMatchObject({ sorted: [] });
  });

  it("follows the whitelist: a token that leaves it takes its pools out of the stream", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    x.setAll(branch(13));
    expect(await cycle(run, whitelist())).toMatchObject({ kind: "polled", pools: { evicted: 2, eligible: 1 } });
    expect([...run.workflow.stream!.statuses().keys()]).toEqual([ETH_USDC.poolId]);
  });

  it("evicts a pool the ban list names under this PoolManager's stream, as the Redis contract spells it, and no other's (D65)", async () => {
    const x = setup();
    const tracker = new HeadTracker({ pool: x.pool, config: x.config });
    const banned = new Map<string, Set<string>>();
    // the deployment's address is checksummed; the contract's stream id is lowercase
    const workflow = new V4Workflow({ db: x.db, pool: x.pool, tracker, config: x.config, deployment: { ...deployment, poolManager: getAddress(MANAGER) },
      bans: { pools: (stream) => banned.get(stream) ?? new Set() } });
    const run = { tracker, workflow };
    await cycle(run);
    banned.set(`v4:${toHex(1, { size: 20 })}`, new Set([ETH_TGT.poolId]));
    x.setAll(branch(13));
    expect(await cycle(run)).toMatchObject({ kind: "polled", pools: { evicted: 0, eligible: 3 } });
    banned.set(`v4:${MANAGER}`, new Set([ETH_TGT.poolId]));
    x.setAll(branch(14));
    expect(await cycle(run)).toMatchObject({ kind: "polled", pools: { evicted: 1, eligible: 2 } });
    expect([...workflow.stream!.statuses().keys()].sort()).toEqual([ETH_USDC.poolId, TGT_USDC.poolId].sort());
    banned.clear();
    x.setAll(branch(15));
    expect(await cycle(run)).toMatchObject({ kind: "polled", pools: { admitted: 1, evicted: 0, eligible: 3 } });
  });

  it("replays a gap up to the replay limit and takes a new snapshot at head beyond it", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    const near = branch(32);
    x.events.set(near[20]!.hash, [swapTo(25, 9n)]);
    x.setAll(near);
    expect(await cycle(run)).toMatchObject({ kind: "polled", poll: { kind: "processed", appliedLogs: 1, cursor: { number: 32n } } });

    const far = 32 + Number(V4_REPLAY_LIMIT_BLOCKS) + 1;
    x.held.get(ETH_USDC.poolId)!.slot0 = [getSqrtRatioAtTick(40), 40, 0, 500];
    x.setAll(branch(far));
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", reason: "gap", cursor: { number: BigInt(far) }, pools: { admitted: 3 } });
    expect(run.workflow.stream!.getState(ETH_USDC.poolId)).toMatchObject({ tick: 40, blockNumber: BigInt(far) });
  });

  it("takes the replay limit the chain sets", async () => {
    const x = setup();
    Object.assign(x.config, { v4ReplayLimitBlocks: 10 });
    const run = start(x);
    await cycle(run);
    x.setAll(branch(22));
    expect(await cycle(run)).toMatchObject({ kind: "polled", poll: { kind: "processed", cursor: { number: 22n } } });
    x.setAll(branch(33));
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", reason: "gap", cursor: { number: 33n } });
  });

  it("with a read limit fills its stream over several steps (D68)", async () => {
    const x = setup();
    Object.assign(x.config, { poolReadsPerStep: 2 });
    const run = start(x);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", pools: { admitted: 2, eligible: 3, waiting: 1 } });
    x.setAll(branch(13));
    const filled = await cycle(run);
    expect(filled).toMatchObject({ kind: "polled", pools: { admitted: 1, waiting: 0 } });
    expect("filling" in filled && filled.filling).toBeFalsy();
    expect(run.workflow.stream!.statuses().size).toBe(3);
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
