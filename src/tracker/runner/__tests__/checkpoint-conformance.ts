import { expect } from "bun:test";
import { join } from "node:path";
import { ETHEREUM } from "@/chains/ethereum";
import { resolveV4Venue } from "@/pools/v4/protocols/registry";
import { BINANCE_SOURCE_ID } from "@/sources/types";
import { openTrackerDb, type TrackerDb } from "../../db/open";
import { listCheckpoints, readCheckpoint, type EncodedCheckpoint } from "../../db/repositories/checkpoints";
import { listPoolsByTokens } from "../../db/repositories/pools";
import type { RpcPool } from "../../providers/pool";
import type { StreamScope } from "../../state/types";
import type { PoolId } from "../../state/undo-journal";
import { readV2Reserves } from "../../v2/snapshot";
import { decodeV2State, v2StreamScope } from "../../v2/state";
import { differences as v3Differences, sameBandRequest as v3SameBandRequest } from "../../v3/__tests__/fixtures/conformance";
import { selectV3Eligible } from "../../v3/selection";
import { readV3Snapshot, type V3SnapshotRequest } from "../../v3/snapshot";
import { decodeV3State, v3StreamScope } from "../../v3/state";
import { differences as v4Differences, sameBandRequest as v4SameBandRequest } from "../../v4/__tests__/fixtures/conformance";
import { readV4Snapshot } from "../../v4/snapshot";
import { decodeV4State, v4StreamScope } from "../../v4/state";
import { defaultWhitelistConfig } from "../../whitelist/config";
import { createWhitelistManager } from "../../whitelist/manager";
import { budgetedPool, canonicalHash } from "./live-fixture";

type V4Deployment = ReturnType<typeof resolveV4Venue>["deployment"];

/** Per family, the block its stream's snapshot was read at; by default the oldest block any of its states holds. */
export type SnapshotBlocks = { v2?: bigint; v4?: bigint; v3?: bigint };

export type CheckpointConformance = Awaited<ReturnType<typeof compareNewestCheckpoints>>;

/**
 * Every family's newest checkpoint in `cwd`'s ETH database against the chain at that checkpoint's
 * block: v2 pairs against `getReserves`, v4 pools against StateView and v3 pools against their own
 * contracts, band tick by band tick, the block canonical before and after each family's reads. The
 * eligible v3 pools the checkpoint does not hold are read too, since D43 leaves out only pools with
 * no price. Each family's result lands in `report` as soon as it is known, so a failure keeps what
 * was compared.
 */
export async function compareNewestCheckpoints(cwd: string, options: { maxRequests: number; snapshotBlocks?: SnapshotBlocks; targetSources?: readonly string[]; report: Record<string, unknown> }) {
  const { maxRequests, snapshotBlocks = {}, targetSources = [BINANCE_SOURCE_ID], report } = options;
  const held = readNewest(cwd, targetSources);
  const { pool, budget } = budgetedPool(maxRequests);
  // the live object: the report shows the count as it stands when written
  report.conformanceBudget = budget;

  await logStart(pool, "v2", held.v2);
  const v2 = { ...await compareV2(pool, held.v2, snapshotBlocks.v2), requests: budget.sent };
  report.v2 = v2;
  logEnd(pool, report, "v2", v2.requests);
  await logStart(pool, "v4", held.v4);
  const v4 = { ...await compareV4(pool, held.deployment, held.v4, held.v4Spacing, snapshotBlocks.v4), requests: budget.sent - v2.requests };
  report.v4 = v4;
  logEnd(pool, report, "v4", v4.requests);
  await logStart(pool, "v3", held.v3);
  const v3 = { ...await compareV3(pool, held.v3, held.v3Eligible, snapshotBlocks.v3), requests: budget.sent - v2.requests - v4.requests };
  report.v3 = v3;
  logEnd(pool, report, "v3", v3.requests);
  return { v2, v4, v3, requests: budget.sent };
}

/** The checkpoint's distance from the head: state older than about 128 blocks is gone from endpoints that are not archives. */
async function logStart(pool: RpcPool, family: string, checkpoint: EncodedCheckpoint) {
  const head = await pool.use({ role: "head" }, (client) => client.getBlockNumber());
  console.log(`[conformance] ${family}: ${checkpoint.states.size} states at ${checkpoint.cursor.number}, ${head - checkpoint.cursor.number} blocks behind the head`);
}

function logEnd(pool: RpcPool, report: Record<string, unknown>, family: string, requests: number) {
  const endpoints = pool.stats();
  report.endpoints = endpoints;
  const errors = endpoints.filter(({ errorsByKind }) => Object.keys(errorsByKind).length > 0).map(({ url, errorsByKind }) => `${new URL(url).host} ${JSON.stringify(errorsByKind)}`);
  console.log(`[conformance] ${family} done: ${requests} requests; endpoint errors so far: ${errors.join(", ") || "none"}`);
}

/** The assertions every live check of checkpoints shares; `changedByLogs` proves logs were applied after the snapshot. */
export function expectConformant({ v2, v4, v3 }: CheckpointConformance) {
  for (const family of [v2, v4, v3]) {
    expect(family.canonicalBefore).toBe(true);
    expect(family.canonicalAfter).toBe(true);
    expect(family.unread).toEqual([]);
    expect(family.mismatches).toEqual([]);
    expect(family.changedByLogs).toBeGreaterThan(0);
  }
  expect(v2.notSynced).toEqual([]);
  expect(v4.comparedPools).toBe(v4.trackedPools);
  expect(v3.comparedPools).toBe(v3.trackedPools);
  expect(v3.missingWithPrice).toEqual([]);
}

/**
 * The newest checkpoints, and from the whitelist the runs left in the database (no source is asked
 * again) what comparing them needs. `targetSources` must be the ones the run took its targets from:
 * the stored rows of any other would widen the eligible pools.
 */
function readNewest(cwd: string, targetSources: readonly string[]) {
  const { deployment } = resolveV4Venue("uniswap", "ETH");
  // read-write although only read: a fresh copy of a WAL file has no -shm yet, and a read-only connection cannot create one
  const db = openTrackerDb(join(cwd, "data/ETH.db"));
  try {
    const settings = defaultWhitelistConfig(ETHEREUM);
    for (const source of targetSources) settings.sources[source] = { enabled: true };
    const whitelist = createWhitelistManager({ db, config: settings, sources: [] }).effective();
    return {
      deployment,
      v2: newestCheckpoint(db, v2StreamScope("ETH")),
      v4: newestCheckpoint(db, v4StreamScope("ETH", deployment.poolManager)),
      v3: newestCheckpoint(db, v3StreamScope("ETH")),
      v4Spacing: new Map(listPoolsByTokens(db, { chain: "ETH", family: "v4" }, whitelist.tokens.keys()).map((row) => [row.poolId, row.tickSpacing!])),
      v3Eligible: selectV3Eligible(listPoolsByTokens(db, { chain: "ETH", family: "v3" }, whitelist.tokens.keys()), whitelist, "ETH"),
    };
  } finally { db.close(); }
}

function newestCheckpoint(db: TrackerDb, scope: StreamScope): EncodedCheckpoint {
  const [newest] = listCheckpoints(db, scope);
  if (!newest) throw new Error(`No ${scope.family} checkpoint`);
  return readCheckpoint(db, scope, newest.cursor)!;
}

/** A pool unchanged since the snapshot still holds the snapshot's block, so the oldest block held is the snapshot's. */
function oldestBlock(states: Iterable<{ blockNumber: bigint }>): bigint {
  let oldest: bigint | undefined;
  for (const { blockNumber } of states) if (oldest === undefined || blockNumber < oldest) oldest = blockNumber;
  return oldest ?? 0n;
}

async function compareV2(pool: RpcPool, checkpoint: EncodedCheckpoint, snapshotBlock?: bigint) {
  const { cursor } = checkpoint;
  const tracked = new Map([...checkpoint.states].map(([pair, json]) => [pair, decodeV2State(json)] as const));
  const since = snapshotBlock ?? oldestBlock(tracked.values());
  const before = await canonicalHash(pool, cursor.number);
  const chain = await readV2Reserves(pool, ETHEREUM, [...tracked.keys()], cursor);
  const after = await canonicalHash(pool, cursor.number);
  const mismatches = [...tracked].filter(([pair, state]) => {
    const read = chain.states.get(pair);
    return read === undefined || read.reserve0 !== state.reserve0 || read.reserve1 !== state.reserve1;
  }).map(([pair]) => pair);
  return {
    cursor, snapshotBlock: since, pairs: tracked.size, changedByLogs: [...tracked.values()].filter((state) => state.blockNumber > since).length,
    mismatches, unread: chain.failed, notSynced: [...checkpoint.statuses].filter(([, status]) => status !== "synced").map(([pair]) => pair),
    canonicalBefore: before === cursor.hash, canonicalAfter: after === cursor.hash,
  };
}

async function compareV4(pool: RpcPool, deployment: V4Deployment, checkpoint: EncodedCheckpoint, spacing: ReadonlyMap<PoolId, number>, snapshotBlock?: bigint) {
  const { cursor } = checkpoint;
  const tracked = new Map([...checkpoint.states].map(([poolId, json]) => [poolId, decodeV4State(json)] as const));
  const since = snapshotBlock ?? oldestBlock(tracked.values());
  const requests = [...tracked]
    .filter(([poolId, state]) => checkpoint.statuses.get(poolId) === "synced" && state.band && !state.inconsistent && spacing.has(poolId))
    .map(([poolId, state]) => v4SameBandRequest(poolId, state, spacing.get(poolId)!));
  const before = await canonicalHash(pool, cursor.number);
  const chain = await readV4Snapshot(pool, deployment, requests, cursor);
  const after = await canonicalHash(pool, cursor.number);
  return {
    cursor, snapshotBlock: since, trackedPools: tracked.size, comparedPools: requests.length,
    changedByLogs: requests.filter(({ poolId }) => tracked.get(poolId)!.blockNumber > since).length,
    mismatches: requests.map(({ poolId }) => ({ poolId, fields: v4Differences(tracked.get(poolId)!, chain.states.get(poolId)) })).filter(({ fields }) => fields.length > 0),
    unread: chain.failed, canonicalBefore: before === cursor.hash, canonicalAfter: after === cursor.hash,
    checkpointBytes: [...checkpoint.states.values()].reduce((bytes, json) => bytes + json.length, 0),
  };
}

async function compareV3(pool: RpcPool, checkpoint: EncodedCheckpoint, eligible: ReadonlyMap<PoolId, V3SnapshotRequest>, snapshotBlock?: bigint) {
  const { cursor } = checkpoint;
  const tracked = new Map([...checkpoint.states].map(([poolId, json]) => [poolId, decodeV3State(json)] as const));
  const since = snapshotBlock ?? oldestBlock(tracked.values());
  const requests = [...tracked]
    .filter(([poolId, state]) => checkpoint.statuses.get(poolId) === "synced" && state.band && !state.inconsistent && eligible.has(poolId))
    .map(([poolId, state]) => v3SameBandRequest(poolId, state, eligible.get(poolId)!.tickSpacing));
  // read in the same batch: D43 leaves a pool out of the stream only when it has no price
  const missing = [...eligible.values()].filter(({ poolId }) => !tracked.has(poolId));
  const before = await canonicalHash(pool, cursor.number);
  const chain = await readV3Snapshot(pool, ETHEREUM.multicall3, [...requests, ...missing], cursor);
  const after = await canonicalHash(pool, cursor.number);
  return {
    cursor, snapshotBlock: since, eligiblePools: eligible.size, trackedPools: tracked.size, comparedPools: requests.length,
    changedByLogs: requests.filter(({ poolId }) => tracked.get(poolId)!.blockNumber > since).length,
    mismatches: requests.map(({ poolId }) => ({ poolId, fields: v3Differences(tracked.get(poolId)!, chain.states.get(poolId)) })).filter(({ fields }) => fields.length > 0),
    unread: chain.failed, uninitialized: chain.uninitialized,
    missingWithPrice: missing.filter(({ poolId }) => !chain.uninitialized.includes(poolId)).map(({ poolId }) => poolId),
    canonicalBefore: before === cursor.hash, canonicalAfter: after === cursor.hash,
    checkpointBytes: [...checkpoint.states.values()].reduce((bytes, json) => bytes + json.length, 0),
  };
}
