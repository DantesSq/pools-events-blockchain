import { isHex } from "viem";
import type { BlockRef, RegistryRecord } from "../../discovery/types";
import { isTrackedStatus, normalizePoolId, normalizeStreamScope } from "../../state/scope";
import type { StreamScope, TrackedStatus } from "../../state/types";
import type { TrackerDb } from "../open";

type PoolId = RegistryRecord["poolId"];
type HeaderRow = { block_number: number; block_hash: BlockRef["hash"]; pool_count: number };
type StateRow = { pool_id: PoolId; block_hash: BlockRef["hash"]; status: TrackedStatus; state: string };

export type CheckpointHeader = Readonly<{ cursor: Readonly<BlockRef>; poolCount: number }>;
export type EncodedCheckpoint = Readonly<{
  scope: Readonly<StreamScope>;
  cursor: Readonly<BlockRef>;
  states: ReadonlyMap<PoolId, string>;
  statuses: ReadonlyMap<PoolId, TrackedStatus>;
}>;

const KEY = "chain = ? AND family = ? AND stream = ?";
type Key = [string, string, string];

/**
 * `rowsMs` runs from the call to the last insert, so it holds the checks and the delete of any
 * version at or above this height too. The commit is timed apart: in WAL mode it is where a long
 * WAL is copied into the file and synced. The prune is the part that reads the oldest version's pages.
 */
export type CheckpointWriteTimes = Readonly<{ rowsMs: number; pruneMs: number; commitMs: number }>;

/** Replace a whole batch, invalidate superseded heights, and retain three complete versions atomically. */
export function writeCheckpoint(db: TrackerDb, checkpoint: EncodedCheckpoint): CheckpointWriteTimes {
  const began = performance.now();
  const scope = normalizeStreamScope(checkpoint.scope);
  const cursor = normalizeCursor(checkpoint.cursor);
  const states = normalizeStates(scope, checkpoint.states);
  const statuses = normalizeStatuses(scope, states, checkpoint.statuses);
  let rowsDone = began;
  let pruneDone = began;

  db.transaction(() => {
    deleteVersions(db, scope, ">=", cursor.number);
    const insert = db.query(
      "INSERT INTO checkpoints (chain, family, stream, pool_id, block_number, block_hash, status, state) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    );
    for (const [poolId, state] of states) {
      insert.run(scope.chain, scope.family, scope.stream, poolId, cursor.number, cursor.hash, statuses.get(poolId)!, state);
    }
    db.query(
      "INSERT INTO checkpoint_batches (chain, family, stream, block_number, block_hash, pool_count) " +
      "VALUES (?, ?, ?, ?, ?, ?)"
    ).run(scope.chain, scope.family, scope.stream, cursor.number, cursor.hash, states.size);
    rowsDone = performance.now();
    pruneCheckpoints(db, scope);
    pruneDone = performance.now();
  })();
  return { rowsMs: rowsDone - began, pruneMs: pruneDone - rowsDone, commitMs: performance.now() - pruneDone };
}

export function listCheckpoints(db: TrackerDb, requestedScope: StreamScope): CheckpointHeader[] {
  const scope = normalizeStreamScope(requestedScope);
  return db.query<HeaderRow, Key>(
    `SELECT block_number, block_hash, pool_count FROM checkpoint_batches WHERE ${KEY} ORDER BY block_number DESC LIMIT 3`
  ).all(scope.chain, scope.family, scope.stream).map(readHeader);
}

/** The header and rows must come from one SQLite snapshot; no transaction spans an RPC call. */
export function readCheckpoint(db: TrackerDb, requestedScope: StreamScope, requestedCursor: BlockRef): EncodedCheckpoint | null {
  const scope = normalizeStreamScope(requestedScope);
  const cursor = normalizeCursor(requestedCursor);
  return db.transaction(() => {
    const row = db.query<HeaderRow, [...Key, bigint]>(
      `SELECT block_number, block_hash, pool_count FROM checkpoint_batches WHERE ${KEY} AND block_number = ?`
    ).get(scope.chain, scope.family, scope.stream, cursor.number);
    if (!row) return null;
    const header = readHeader(row);
    if (header.cursor.hash !== cursor.hash) return null;
    const rows = db.query<StateRow, [...Key, bigint]>(
      `SELECT pool_id, block_hash, status, state FROM checkpoints WHERE ${KEY} AND block_number = ? ORDER BY pool_id`
    ).all(scope.chain, scope.family, scope.stream, cursor.number);
    if (rows.length !== header.poolCount) throw new Error("Checkpoint pool count does not match its complete batch");
    for (const state of rows) {
      if (state.block_hash !== cursor.hash) throw new Error("Checkpoint contains state from a different block hash");
    }
    const states = normalizeStates(scope, rows.map((state) => [state.pool_id, state.state] as const));
    const statuses = normalizeStatuses(scope, states, rows.map((state) => [state.pool_id, state.status] as const));
    return { scope, cursor, states, statuses };
  })();
}

function pruneCheckpoints(db: TrackerDb, scope: StreamScope): void {
  const fourth = db.query<{ block_number: number }, Key>(
    `SELECT block_number FROM checkpoint_batches WHERE ${KEY} ORDER BY block_number DESC LIMIT 1 OFFSET 3`
  ).get(scope.chain, scope.family, scope.stream);
  if (fourth) deleteVersions(db, scope, "<=", storedBlockNumber(fourth.block_number));
}

function deleteVersions(db: TrackerDb, scope: StreamScope, comparison: ">=" | "<=", number: bigint): void {
  const where = `WHERE ${KEY} AND block_number ${comparison} ?`;
  db.query(`DELETE FROM checkpoints ${where}`).run(scope.chain, scope.family, scope.stream, number);
  db.query(`DELETE FROM checkpoint_batches ${where}`).run(scope.chain, scope.family, scope.stream, number);
}

function readHeader(row: HeaderRow): CheckpointHeader {
  if (!Number.isSafeInteger(row.pool_count) || row.pool_count < 0) throw new Error("Invalid checkpoint pool count");
  return Object.freeze({
    cursor: normalizeCursor({ number: storedBlockNumber(row.block_number), hash: row.block_hash }),
    poolCount: row.pool_count,
  });
}

function storedBlockNumber(number: number): bigint {
  // bun:sqlite returns INTEGER as number on this repository's database handle; reject precision loss.
  if (!Number.isSafeInteger(number) || number < 0) throw new Error("Invalid stored checkpoint block number");
  return BigInt(number);
}

function normalizeCursor(cursor: BlockRef): Readonly<BlockRef> {
  if (typeof cursor.number !== "bigint" || cursor.number < 0n || cursor.number > BigInt(Number.MAX_SAFE_INTEGER) ||
    !isHex(cursor.hash, { strict: true }) || cursor.hash.length !== 66) {
    throw new Error("Invalid checkpoint block reference");
  }
  return Object.freeze({ number: cursor.number, hash: cursor.hash.toLowerCase() as BlockRef["hash"] });
}

function normalizeStates(scope: StreamScope, entries: Iterable<readonly [PoolId, string]>): Map<PoolId, string> {
  const states = new Map<PoolId, string>();
  for (const [poolId, state] of entries) {
    const id = normalizePoolId(scope, poolId);
    if (states.has(id)) throw new Error("Checkpoint contains the same pool more than once");
    if (typeof state !== "string") throw new Error("Checkpoint encoding must return JSON text synchronously");
    const value: unknown = JSON.parse(state);
    if (value === null || typeof value !== "object") throw new Error("Checkpoint state must encode an object or array");
    states.set(id, state);
  }
  return states;
}

/** Every pool with state has a status; one without a recorded status is `synced`. */
function normalizeStatuses(
  scope: StreamScope,
  states: ReadonlyMap<PoolId, string>,
  entries: Iterable<readonly [PoolId, TrackedStatus]>
): Map<PoolId, TrackedStatus> {
  const statuses = new Map<PoolId, TrackedStatus>([...states.keys()].map((id) => [id, "synced"]));
  for (const [poolId, status] of entries) {
    const id = normalizePoolId(scope, poolId);
    if (!statuses.has(id)) throw new Error("Checkpoint status refers to a pool without state");
    if (!isTrackedStatus(status)) throw new Error("Invalid checkpoint pool status");
    statuses.set(id, status);
  }
  return statuses;
}
