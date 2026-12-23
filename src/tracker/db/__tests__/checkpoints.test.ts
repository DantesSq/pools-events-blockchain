import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, stringToHex, toHex } from "viem";
import type { BlockRef } from "../../discovery/types";
import type { StreamScope } from "../../state/types";
import { migrate } from "../migrate";
import { INIT } from "../migrations/001-init";
import { CHECKPOINT_HISTORY } from "../migrations/002-checkpoint-history";
import { openTrackerDb, type TrackerDb } from "../open";
import { listCheckpoints, readCheckpoint, writeCheckpoint, type EncodedCheckpoint } from "../repositories/checkpoints";

const dir = mkdtempSync(join(tmpdir(), "checkpoint-db-"));
const handles: TrackerDb[] = [];
afterAll(() => { for (const db of handles) db.close(); rmSync(dir, { recursive: true, force: true }); });
let serial = 0;
const scope: StreamScope = { chain: "ETH", family: "v2", stream: "v2" };
const pairA = toHex(0xabcdef, { size: 20 });
const pairB = toHex(2, { size: 20 });
const hash = (value: string) => keccak256(stringToHex(value));
const block = (number: bigint): BlockRef => ({ number, hash: hash(`block:${number}`) });
const upper = (value: `0x${string}`) => `0x${value.slice(2).toUpperCase()}` as `0x${string}`;

function database(upTo = 3) {
  const path = join(dir, `${serial++}.db`);
  const db = openTrackerDb(path);
  handles.push(db);
  migrate(db, upTo >= 3 ? undefined : [INIT, CHECKPOINT_HISTORY].slice(0, upTo));
  return { db, path };
}
function snapshot(number: bigint, ids = [pairA, pairB], deployment = scope): EncodedCheckpoint {
  return {
    scope: deployment, cursor: block(number),
    states: new Map(ids.map((id) => [id, JSON.stringify({ reserve: number.toString() })])),
    statuses: new Map(ids.map((id) => [id, "synced"])),
  };
}
function stored(db: TrackerDb) {
  return {
    headers: db.query("SELECT * FROM checkpoint_batches ORDER BY chain, family, stream, block_number").all(),
    rows: db.query("SELECT * FROM checkpoints ORDER BY chain, family, stream, block_number, pool_id").all(),
  };
}

describe("checkpoint migration", () => {
  it("003 rebuilds the two tables around the stream key and leaves unrelated data intact", () => {
    const { db } = database(2);
    db.query("INSERT INTO coverage VALUES ('discovery', 1, 10)").run();
    db.query("INSERT INTO cursors VALUES ('pin', 12, ?, 1)").run(block(12n).hash);
    expect(migrate(db)).toEqual([3, 4, 5, 6, 7]);
    const columns = (table: string) => db.query(`PRAGMA table_info(${table})`).all().map((column: any) => column.name);
    expect(columns("checkpoint_batches")).toEqual(["chain", "family", "stream", "block_number", "block_hash", "pool_count"]);
    expect(columns("checkpoints")).toContain("status");
    expect(columns("checkpoints")).not.toContain("source_address");
    expect(db.query("SELECT * FROM coverage").get()).toEqual({ stream_id: "discovery", from_block: 1, to_block: 10 });
    expect(db.query("SELECT block_number FROM cursors").get()).toEqual({ block_number: 12 });
    expect(migrate(db)).toEqual([]);
  });

  it("rolls the rebuild back entirely if migration 003 fails late", () => {
    const { db } = database(2);
    db.query("INSERT INTO checkpoint_batches VALUES (?, ?, ?, ?, ?, ?)").run(scope.chain, scope.family, pairA, 10, block(10n).hash, 0);
    const before = db.query("SELECT * FROM checkpoint_batches").all();
    db.exec("CREATE TABLE checkpoints_new_collision AS SELECT 1 AS x");
    db.exec("CREATE TRIGGER block_rebuild BEFORE INSERT ON schema_migrations WHEN NEW.id = 3 BEGIN SELECT RAISE(ABORT, 'late failure'); END");
    expect(() => migrate(db)).toThrow("late failure");
    expect(db.query("SELECT * FROM checkpoint_batches").all()).toEqual(before);
    expect(db.query("SELECT id FROM schema_migrations ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }]);
  });
});

describe("checkpoint persistence", () => {
  it("returns the time of its row changes, its prune and its commit", () => {
    const { db } = database();
    const began = performance.now();
    const times = writeCheckpoint(db, snapshot(10n));
    const total = performance.now() - began;
    expect(Object.keys(times)).toEqual(["rowsMs", "pruneMs", "commitMs"]);
    for (const part of Object.values(times)) expect(part).toBeGreaterThanOrEqual(0);
    expect(times.rowsMs + times.pruneMs + times.commitMs).toBeLessThanOrEqual(total);
  });

  it("persists one exact batch across close and reopen", () => {
    const { db, path } = database();
    const expected = snapshot(5_000_000_000n);
    writeCheckpoint(db, expected);
    db.close();
    handles.splice(handles.indexOf(db), 1);
    const reopened = openTrackerDb(path, { readonly: true });
    handles.push(reopened);
    expect(listCheckpoints(reopened, scope)).toEqual([{ cursor: expected.cursor, poolCount: 2 }]);
    expect(readCheckpoint(reopened, scope, expected.cursor)).toEqual(expected);
    expect(reopened.query("SELECT COUNT(*) AS n FROM cursors").get()).toEqual({ n: 0 });
  });

  it("retains three complete snapshots with their own membership, including an empty snapshot", () => {
    const { db } = database();
    for (const [number, ids] of [[10n, [pairA]], [11n, [pairB]], [12n, []], [13n, [pairA, pairB]]] as const) {
      writeCheckpoint(db, snapshot(number, [...ids]));
    }
    expect(listCheckpoints(db, scope).map(({ cursor }) => cursor.number)).toEqual([13n, 12n, 11n]);
    expect(readCheckpoint(db, scope, block(10n))).toBeNull();
    expect(readCheckpoint(db, scope, block(11n))!.states.size).toBe(1);
    expect([...readCheckpoint(db, scope, block(11n))!.states.keys()]).toEqual([pairB]);
    expect(readCheckpoint(db, scope, block(12n))!.states.size).toBe(0);
    expect(db.query("SELECT COUNT(*) AS n FROM checkpoints WHERE block_number = 10").get()).toEqual({ n: 0 });
  });

  it("replaces same-height membership and invalidates higher checkpoints after rollback", () => {
    const { db } = database();
    for (const number of [10n, 11n, 12n]) writeCheckpoint(db, snapshot(number));
    const replacement = { ...snapshot(11n, [pairB]), cursor: { number: 11n, hash: hash("fork") } };
    writeCheckpoint(db, replacement);
    expect(listCheckpoints(db, scope).map(({ cursor }) => cursor.number)).toEqual([11n, 10n]);
    expect(readCheckpoint(db, scope, block(11n))).toBeNull();
    expect(readCheckpoint(db, scope, replacement.cursor)).toEqual(replacement);
    expect(db.query("SELECT COUNT(*) AS n FROM checkpoints WHERE block_number >= 11").get()).toEqual({ n: 1 });
    const before = stored(db);
    writeCheckpoint(db, replacement);
    expect(stored(db)).toEqual(before);
  });

  it("isolates chain, family and stream identity during replacement and pruning", () => {
    const { db } = database();
    const scopes: StreamScope[] = [scope, { ...scope, chain: "ARBITRUM" }, { ...scope, family: "v3" }, { ...scope, stream: "other" }];
    for (const deployment of scopes) writeCheckpoint(db, snapshot(10n, [pairA], deployment));
    for (const number of [11n, 12n, 13n]) writeCheckpoint(db, snapshot(number));
    for (const deployment of scopes.slice(1)) expect(listCheckpoints(db, deployment)).toEqual([{ cursor: block(10n), poolCount: 1 }]);
    const poolId = hash("same v4 pool key");
    const managers: StreamScope[] = [pairA, pairB].map((stream) => ({ chain: "ETH", family: "v4", stream }));
    for (const deployment of managers) writeCheckpoint(db, snapshot(10n, [poolId], deployment));
    writeCheckpoint(db, snapshot(10n, [], managers[0]!));
    expect(readCheckpoint(db, managers[1]!, block(10n))!.states.size).toBe(1);
  });

  it("normalizes identities and rejects case-duplicate pools before replacing anything", () => {
    const { db } = database();
    const mixedScope: StreamScope = { chain: "ETH", family: "v4", stream: upper(pairB) };
    writeCheckpoint(db, { scope: mixedScope, cursor: { ...block(10n), hash: upper(block(10n).hash) }, states: new Map([[upper(hash("pool")), '{}']]), statuses: new Map() });
    expect([...readCheckpoint(db, { ...mixedScope, stream: pairB }, block(10n))!.states.keys()]).toEqual([hash("pool")]);
    const before = stored(db);
    expect(() => writeCheckpoint(db, { ...snapshot(10n), states: new Map([[pairA, '{}'], [upper(pairA), '{}']]) })).toThrow("same pool");
    expect(stored(db)).toEqual(before);
  });

  for (const phase of ["row", "header", "prune"] as const) {
    it(`rolls back replacement, inserts, and pruning on a ${phase} failure`, () => {
      const { db } = database();
      for (const number of [10n, 11n, 12n]) writeCheckpoint(db, snapshot(number));
      const before = stored(db);
      const trigger = phase === "row"
        ? `CREATE TRIGGER fail_write BEFORE INSERT ON checkpoints WHEN NEW.pool_id = '${pairB}' BEGIN SELECT RAISE(ABORT, 'injected row'); END`
        : phase === "header"
          ? "CREATE TRIGGER fail_write BEFORE INSERT ON checkpoint_batches BEGIN SELECT RAISE(ABORT, 'injected header'); END"
          : "CREATE TRIGGER fail_write BEFORE DELETE ON checkpoint_batches WHEN OLD.block_number = 10 BEGIN SELECT RAISE(ABORT, 'injected prune'); END";
      db.exec(trigger);
      expect(() => writeCheckpoint(db, snapshot(phase === "prune" ? 13n : 11n))).toThrow("injected");
      expect(stored(db)).toEqual(before);
    });
  }

  it("joins an outer transaction without publishing a durable cursor", () => {
    const { db } = database();
    writeCheckpoint(db, snapshot(10n));
    const before = stored(db);
    expect(() => db.transaction(() => { writeCheckpoint(db, snapshot(11n)); throw new Error("outer failure"); })()).toThrow("outer failure");
    expect(stored(db)).toEqual(before);
    expect(db.query("SELECT COUNT(*) AS n FROM cursors").get()).toEqual({ n: 0 });
  });

  for (const corruption of ["missing-pool", "extra-pool", "hash", "json"] as const) {
    it(`rejects a batch with ${corruption} corruption`, () => {
      const { db } = database();
      writeCheckpoint(db, snapshot(10n));
      if (corruption === "missing-pool") db.query("DELETE FROM checkpoints WHERE pool_id = ?").run(pairB);
      if (corruption === "extra-pool") db.query("UPDATE checkpoint_batches SET pool_count = 1").run();
      if (corruption === "hash") db.query("UPDATE checkpoints SET block_hash = ? WHERE pool_id = ?").run(hash("other"), pairB);
      if (corruption === "json") db.query("UPDATE checkpoints SET state = 'broken' WHERE pool_id = ?").run(pairB);
      expect(() => readCheckpoint(db, scope, block(10n))).toThrow();
    });
  }

  it("rejects invalid encoding and unsafe block numbers before deleting the existing checkpoint", () => {
    const { db } = database();
    writeCheckpoint(db, snapshot(10n));
    const before = stored(db);
    for (const state of ['broken', 'null', '"text"', '42']) {
      expect(() => writeCheckpoint(db, { ...snapshot(10n), states: new Map([[pairA, state]]) })).toThrow();
    }
    expect(() => writeCheckpoint(db, snapshot(BigInt(Number.MAX_SAFE_INTEGER) + 1n))).toThrow("block reference");
    expect(stored(db)).toEqual(before);
  });
  it("stores each pool's status and restores it; a pool without one is synced", () => {
    const { db } = database();
    const mixed = { ...snapshot(10n), statuses: new Map([[pairB, "resyncing" as const]]) };
    writeCheckpoint(db, mixed);
    expect(readCheckpoint(db, scope, block(10n))!.statuses).toEqual(new Map([[pairA, "synced"], [pairB, "resyncing"]]));
    expect(() => writeCheckpoint(db, { ...snapshot(10n), statuses: new Map([[toHex(3, { size: 20 }), "synced"]]) })).toThrow("without state");
    expect(() => writeCheckpoint(db, { ...snapshot(10n), statuses: new Map([[pairA, "weird" as never]]) })).toThrow("status");
  });
});
