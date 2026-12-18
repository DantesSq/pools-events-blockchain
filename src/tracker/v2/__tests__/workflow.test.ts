import { describe, expect, it } from "bun:test";
import type { Address, Hash } from "viem";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { listCheckpoints } from "../../db/repositories/checkpoints";
import { upsertPools } from "../../db/repositories/pools";
import type { RegistryRecord } from "../../discovery/types";
import { HeadTracker } from "../../logs/head-tracker";
import type { BlockHeader } from "../../logs/types";
import { branch, chainHarness, hash } from "../../state/__tests__/fixtures/chain";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { v2StreamScope } from "../state";
import { isCheckpointDue } from "../../state/checkpoints/due";
import { V2Workflow } from "../workflow";
import { DAI, TGT, USDC, WETH, record, registryDb, syncLog, whitelist } from "./fixtures/pairs";

const registry = [record(TGT, WETH), record(TGT, USDC), record(WETH, USDC), record(TGT, DAI)];
const tgtWeth = record(TGT, WETH).poolId;
const tgtUsdc = record(TGT, USDC).poolId;
const tgtDai = record(TGT, DAI).poolId;
const hubsAndTarget = whitelist([[WETH, "hub"], [USDC, "hub"], [TGT, "target"]]);
const withDai = whitelist([[WETH, "hub"], [USDC, "hub"], [TGT, "target"], [DAI, "connector"]]);

/** the reserves each block's Sync logs carry, keyed by block hash so a fork carries its own */
type Syncs = Map<Hash, [Address, bigint, bigint][]>;

function syncLogsIn(chain: readonly BlockHeader[], range: { fromBlock: bigint; toBlock: bigint }, syncs: Syncs) {
  return chain
    .filter((header) => header.number >= range.fromBlock && header.number <= range.toBlock)
    .flatMap((header) => (syncs.get(header.hash) ?? []).map(([pair, reserve0, reserve1], logIndex) => syncLog(header, pair, reserve0, reserve1, logIndex)));
}

/** a 12-block chain and the registry; every pair answers getReserves with (1, 2) until a test says otherwise */
function setup(options: { interval?: number; threshold?: number } = {}) {
  const t = chainHarness(branch(12));
  const db = registryDb(registry);
  const config = { ...t.config, checkpointIntervalBlocks: options.interval ?? 3, stateGapThresholdBlocks: options.threshold ?? 5 };
  for (const { poolId } of registry) t.reserves.set(poolId, [1n, 2n, 0n]);
  const syncs: Syncs = new Map();
  t.onLogs((endpoint, range) => syncLogsIn(t.endpoints[endpoint]!.chain, range, syncs));
  return { ...t, db, config, syncs };
}

/** one tracker process: its own head journal and workflow, over the shared chain and database */
function start(x: ReturnType<typeof setup>, held: RegistryRecord[] = [], banned: Set<string> = new Set()) {
  const tracker = new HeadTracker({ pool: x.pool, config: x.config });
  const tip = { pools: (family: RegistryRecord["family"]) => held.filter((entry) => entry.family === family) };
  const bans = { pools: (stream: string) => (stream === "v2" ? banned : new Set<string>()) };
  return { tracker, workflow: new V2Workflow({ db: x.db, pool: x.pool, tracker, config: x.config, tip, bans }) };
}

async function cycle(run: ReturnType<typeof start>, effective: EffectiveWhitelist = hubsAndTarget) {
  return run.workflow.step(await run.tracker.poll(), effective);
}

function saved(x: ReturnType<typeof setup>) {
  return listCheckpoints(x.db, v2StreamScope("ETH")).map(({ cursor }) => cursor.number);
}

function block(number: bigint) {
  return { number, hash: hash(`block:${number}`) };
}

describe("v2 workflow", () => {
  it("starts without a checkpoint from a snapshot at head, then follows Sync", async () => {
    const x = setup();
    const run = start(x);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", reason: "start", cursor: { number: 12n },
      pairs: { admitted: 3, resynced: 0, evicted: 0, failed: [], eligible: 3 }, checkpoint: { number: 12n } });
    expect(x.multicallCalls.map(({ blockNumber }) => blockNumber)).toEqual([12n]);
    expect(saved(x)).toEqual([12n]);

    const chain = branch(13);
    x.syncs.set(chain[13]!.hash, [[tgtWeth, 5n, 6n]]);
    x.setAll(chain);
    expect(await cycle(run)).toMatchObject({ kind: "polled", poll: { kind: "processed", appliedLogs: 1 }, pairs: { admitted: 0, resynced: 0 } });
    expect(run.workflow.stream!.getState(tgtWeth)).toEqual({ reserve0: 5n, reserve1: 6n, blockNumber: 13n });
    expect(x.multicallCalls).toHaveLength(1);
  });

  it("tracks a pair the tip holds before the registry does, saves and restores it, and keeps it once discovery commits it", async () => {
    const x = setup();
    const fresh = record(WETH, DAI);
    x.reserves.set(fresh.poolId, [3n, 4n, 0n]);
    const held: RegistryRecord[] = [];
    const run = start(x, held);
    expect(await cycle(run, withDai)).toMatchObject({ kind: "snapshotted", pairs: { admitted: 4 } });
    held.push(fresh);
    x.setAll(branch(13));
    expect(await cycle(run, withDai)).toMatchObject({ kind: "polled", pairs: { admitted: 1, evicted: 0 } });
    expect(x.multicallCalls.at(-1)!.blockNumber).toBe(13n);
    x.setAll(branch(15));
    expect(await cycle(run, withDai)).toMatchObject({ kind: "polled", checkpoint: { number: 15n } });

    // restarted before the tip is read again, and discovery commits the pair meanwhile
    const restarted = start(x);
    expect(await cycle(restarted, withDai)).toMatchObject({ kind: "restored", cursor: { number: 15n } });
    expect(restarted.workflow.stream!.getState(fresh.poolId)).toEqual({ reserve0: 3n, reserve1: 4n, blockNumber: 13n });
    upsertPools(x.db, [fresh]);
    x.setAll(branch(16));
    expect(await cycle(restarted, withDai)).toMatchObject({ kind: "polled", pairs: { admitted: 0, evicted: 0 } });
    expect(restarted.workflow.stream!.getState(fresh.poolId)).toEqual({ reserve0: 3n, reserve1: 4n, blockNumber: 13n });
  });

  it("leaves a banned pair out of its snapshot, evicts one banned later on the next step, and reads it again once the ban is lifted (D65)", async () => {
    const x = setup();
    const banned = new Set<string>([tgtUsdc]);
    const run = start(x, [], banned);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", pairs: { admitted: 2, eligible: 2 } });
    expect(run.workflow.stream!.getState(tgtUsdc)).toBeUndefined();

    banned.add(tgtWeth);
    x.setAll(branch(13));
    expect(await cycle(run)).toMatchObject({ kind: "polled", pairs: { admitted: 0, evicted: 1, eligible: 1 } });
    expect(run.workflow.stream!.getState(tgtWeth)).toBeUndefined();

    banned.clear();
    x.setAll(branch(14));
    expect(await cycle(run)).toMatchObject({ kind: "polled", pairs: { admitted: 2, evicted: 0, eligible: 3 } });
    expect(run.workflow.stream!.getState(tgtUsdc)).toEqual({ reserve0: 1n, reserve1: 2n, blockNumber: 14n });
  });

  it("restarts from its newest canonical checkpoint and replays Sync after it, reading no reserves", async () => {
    const x = setup();
    await cycle(start(x));
    const chain = branch(14);
    x.syncs.set(chain[13]!.hash, [[tgtUsdc, 7n, 8n]]);
    x.setAll(chain);

    const restarted = start(x);
    expect(await cycle(restarted)).toMatchObject({ kind: "restored", reason: "start", cursor: { number: 12n } });
    expect(await cycle(restarted)).toMatchObject({ kind: "polled", poll: { kind: "processed", appliedLogs: 1 }, pairs: { admitted: 0 } });
    expect(x.logCalls[0]!.from).toBe(13n);
    expect(restarted.workflow.stream!.getState(tgtUsdc)).toEqual({ reserve0: 7n, reserve1: 8n, blockNumber: 13n });
    expect(x.multicallCalls).toHaveLength(1);
  });

  it("re-reads the tracked pairs at head after a gap longer than the threshold, replaying none of it", async () => {
    const x = setup({ threshold: 5 });
    const run = start(x);
    await cycle(run);
    x.setAll(branch(18));
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", reason: "gap", cursor: { number: 18n }, pairs: { admitted: 3 }, checkpoint: { number: 18n } });
    expect(x.logCalls).toEqual([]);
    expect(x.multicallCalls.map(({ blockNumber }) => blockNumber)).toEqual([12n, 18n]);
    expect(saved(x)).toEqual([18n, 12n]);
  });

  it("re-reads, in the same step, a pair whose snapshot block a reorg removed", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    x.setAll(branch(13));
    await cycle(run);
    expect(await cycle(run, withDai)).toMatchObject({ kind: "polled", pairs: { admitted: 1 } });

    x.reserves.set(tgtDai, [9n, 10n, 0n]);
    x.setAll(branch(14, "fork", branch(13).slice(0, 13)));
    expect(await cycle(run, withDai)).toMatchObject({
      kind: "polled", poll: { kind: "processed", removedBlocks: 1n, resyncing: 1 }, pairs: { admitted: 0, resynced: 1 },
    });
    expect(run.workflow.stream!.getState(tgtDai)).toEqual({ reserve0: 9n, reserve1: 10n, blockNumber: 14n });
    expect(run.workflow.stream!.getStatus(tgtDai)).toBe("synced");
  });

  it("recovers from a reorg below its start block with a new snapshot when no checkpoint is canonical", async () => {
    const x = setup();
    const run = start(x);
    await cycle(run);
    const fork = branch(13, "fork", branch(12).slice(0, 12));
    x.setAll(fork);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", reason: "recovery", cursor: { number: 13n, hash: fork[13]!.hash } });
    expect(x.multicallCalls.map(({ blockNumber }) => blockNumber)).toEqual([12n, 13n]);
    expect(saved(x)).toEqual([13n, 12n]);
  });

  it("saves a checkpoint every interval blocks", async () => {
    const x = setup({ interval: 3 });
    const run = start(x);
    await cycle(run);
    const checkpoints: (bigint | undefined)[] = [];
    for (const head of [13, 14, 15, 16]) {
      x.setAll(branch(head));
      const result = await cycle(run);
      if (result.kind !== "polled") throw new Error(`Expected a poll, got ${result.kind}`);
      checkpoints.push(result.checkpoint?.number);
    }
    expect(checkpoints).toEqual([undefined, undefined, 15n, undefined]);
    expect(saved(x)).toEqual([15n, 12n]);
  });

  it("installs a snapshot only after its pinned read succeeded", async () => {
    const x = setup();
    const run = start(x);
    const update = await run.tracker.poll();
    x.onBlock((_endpoint, query) => query.blockNumber === 12n ? branch(12, "fork")[12] : undefined);
    await expect(run.workflow.step(update, hubsAndTarget)).rejects.toMatchObject({ kind: "head-moved" });
    expect(run.workflow.stream).toBeUndefined();
    expect(saved(x)).toEqual([]);

    x.onBlock(undefined);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", reason: "start", cursor: { number: 12n } });
  });

  it("stops on a head tracker that lost its chain, which no state operation can repair", async () => {
    const head = branch(12)[12]!;
    const run = start(setup());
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

  it("with a read limit fills its stream over several steps, following the pairs it has, and again after a restart midway (D68)", async () => {
    const x = setup({ interval: 1 });
    Object.assign(x.config, { poolReadsPerStep: 1 });
    const run = start(x);
    expect(await cycle(run)).toMatchObject({ kind: "snapshotted", pairs: { admitted: 1, eligible: 3, waiting: 2 } });
    const [firstPair] = [...run.workflow.stream!.statuses().keys()];
    const chain = branch(13);
    x.syncs.set(chain[13]!.hash, [[firstPair as Address, 5n, 6n]]);
    x.setAll(chain);
    expect(await cycle(run)).toMatchObject({ kind: "polled", filling: true, pairs: { admitted: 1, waiting: 1 } });
    expect(run.workflow.stream!.getState(firstPair!)).toEqual({ reserve0: 5n, reserve1: 6n, blockNumber: 13n });

    // its checkpoint holds two of the three pairs: the restored stream is filling until it has read the third
    const restarted = start(x);
    expect(await cycle(restarted)).toMatchObject({ kind: "restored", cursor: { number: 13n } });
    expect(restarted.workflow.stream!.statuses().size).toBe(2);
    x.setAll(branch(14));
    const filled = await cycle(restarted);
    expect(filled).toMatchObject({ kind: "polled", pairs: { admitted: 1, waiting: 0 } });
    expect("filling" in filled && filled.filling).toBeFalsy();
    expect(restarted.workflow.stream!.statuses().size).toBe(3);
    expect(x.multicallCalls.map(({ blockNumber, contracts }) => [blockNumber, contracts])).toEqual([[12n, 1], [13n, 1], [14n, 1]]);
  });

  it("with a read limit is done filling once a pair that cannot be read was tried", async () => {
    const x = setup();
    Object.assign(x.config, { poolReadsPerStep: 2 });
    x.reserves.delete(tgtWeth);
    const run = start(x);
    await cycle(run);
    x.setAll(branch(13));
    const step = await cycle(run);
    expect(step).toMatchObject({ kind: "polled", pairs: { eligible: 3, waiting: 0 } });
    expect("filling" in step && step.filling).toBeFalsy();
    expect(run.workflow.stream!.statuses().size).toBe(2);
  });

  it("on Base reads an Aerodrome pool's fee in the step that first reads its reserves, and after a restart in the first step that reads the tip", async () => {
    const [weth, usdc]: Address[] = ["0x4200000000000000000000000000000000000006", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"];
    const { deployment } = resolveV2Venue("aerodrome", "BASE");
    const volatile: RegistryRecord = {
      ...record(WETH, USDC), chain: "BASE", protocol: "aerodrome", sourceAddress: deployment.factory.toLowerCase() as Address,
      poolId: "0xcdac0d6c6c59727a65f871236188350531885c43", token0: weth!, token1: usdc!,
    };
    const t = chainHarness(branch(12));
    const config = { ...t.config, chain: "BASE" as const, blockTimeMs: 200, checkpointIntervalBlocks: 3, stateGapThresholdBlocks: 5 };
    const x = { ...t, db: registryDb([volatile]), config, syncs: new Map() };
    t.onLogs(() => []);
    const asked: (string | undefined)[][] = [];
    t.onMulticall(({ contracts }) => {
      asked.push(contracts.map(({ functionName }) => functionName));
      return contracts.map(({ functionName }) => ({ status: "success", result: functionName === "getFee" ? 30n : [1n, 2n, 0n] }));
    });
    const hubs = whitelist([[weth!, "hub"], [usdc!, "hub"]]);
    const run = start(x);
    expect(await cycle(run, hubs)).toMatchObject({ kind: "snapshotted", pairs: { admitted: 1 } });
    expect(asked).toEqual([["getReserves"], ["getFee"]]);
    expect(run.workflow.fees.get(volatile.poolId)).toEqual({ stable: false, feeBps: 30 });
    t.setAll(branch(13));
    await cycle(run, hubs);
    expect(asked).toHaveLength(2);

    const restarted = start(x);
    expect(await cycle(restarted, hubs)).toMatchObject({ kind: "restored" });
    expect(restarted.workflow.fees.get(volatile.poolId)).toBeUndefined();
    t.setAll(branch(14));
    expect(await cycle(restarted, hubs)).toMatchObject({ kind: "polled", poll: { kind: "processed" } });
    expect(asked).toEqual([["getReserves"], ["getFee"], ["getFee"]]);
    expect(restarted.workflow.fees.get(volatile.poolId)).toEqual({ stable: false, feeBps: 30 });
  });

  for (const interval of [undefined, 0, 1.5]) it(`refuses checkpoint interval ${interval}`, () => {
    const x = setup();
    const tracker = new HeadTracker({ pool: x.pool, config: x.config });
    const config = { ...x.config, checkpointIntervalBlocks: interval };
    expect(() => new V2Workflow({ db: x.db, pool: x.pool, tracker, config })).toThrow("Invalid checkpoint interval");
  });
});

describe("checkpoint schedule", () => {
  it("is due without a save, at the interval, and at once after a rollback below the last save", () => {
    expect(isCheckpointDue(undefined, block(5n), 3n)).toBe(true);
    expect(isCheckpointDue(block(5n), block(7n), 3n)).toBe(false);
    expect(isCheckpointDue(block(5n), block(8n), 3n)).toBe(true);
    expect(isCheckpointDue(block(5n), block(4n), 3n)).toBe(true);
  });
});
