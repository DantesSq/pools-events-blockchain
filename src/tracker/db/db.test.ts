import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeTrackerDb, openTrackerDb } from "./open";
import { migrate, migrateWithConsent, MIGRATIONS } from "./migrate";
import { getCoverage, recordCoverage } from "./repositories/coverage";

/**
 * Runs against real FILES in a temp dir, not `:memory:` — an in-memory database reports
 * `journal_mode = memory` and cannot be reopened read-only, so it would prove neither of the
 * things that matter here.
 */
const dir = mkdtempSync(join(tmpdir(), "tracker-db-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
const freshPath = () => join(dir, `chain-${counter++}.db`);

const pragma = (db: ReturnType<typeof openTrackerDb>, name: string) =>
  Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];

describe("openTrackerDb", () => {
  it("applies the four pragmas on a writer handle", () => {
    const db = openTrackerDb(freshPath(), { busyTimeoutMs: 1234 });
    expect(pragma(db, "journal_mode")).toBe("wal");
    expect(pragma(db, "synchronous")).toBe(1); // NORMAL
    expect(pragma(db, "busy_timeout")).toBe(1234);
    expect(pragma(db, "foreign_keys")).toBe(1);
    db.close();
  });

  it("creates the parent directory", () => {
    const db = openTrackerDb(join(dir, "nested", "deeper", "eth.db"));
    expect(pragma(db, "journal_mode")).toBe("wal");
    db.close();
  });

  it("gives other processes a handle that can read but not write", () => {
    const path = freshPath();
    const writer = openTrackerDb(path);
    migrate(writer);
    recordCoverage(writer, "s", { from: 1n, to: 9n });

    const reader = openTrackerDb(path, { readonly: true });
    expect(getCoverage(reader, "s")).toEqual([{ from: 1n, to: 9n }]);
    expect(pragma(reader, "journal_mode")).toBe("wal"); // inherited from the file
    expect(() => recordCoverage(reader, "s", { from: 20n, to: 30n })).toThrow();

    reader.close();
    writer.close();
  });
});

describe("closeTrackerDb", () => {
  it("leaves the WAL empty and its rows in the file, after more distinct queries than Bun keeps prepared", () => {
    const path = freshPath();
    const db = openTrackerDb(path);
    db.exec("CREATE TABLE t (n INTEGER)");
    db.transaction(() => { for (let n = 0; n < 100; n++) db.query("INSERT INTO t VALUES (?)").run(n); })();
    for (let n = 0; n < 40; n++) db.query(`SELECT count(*) + ${n} AS c FROM t`).get();
    const warned: unknown[] = [];
    closeTrackerDb(db, { warn: (message: unknown) => { warned.push(message); } });

    expect(warned).toEqual([]);
    expect(existsSync(`${path}-wal`) ? statSync(`${path}-wal`).size : 0).toBe(0);
    // immutable: the file alone, as if no WAL were beside it
    const file = openTrackerDb(`file:${path}?immutable=1`, { readonly: true });
    expect(file.query("SELECT count(*) AS c FROM t").get()).toEqual({ c: 100 });
    file.close();
  });

  it("tells of a reader that holds the WAL, and closes all the same", () => {
    const path = freshPath();
    const db = openTrackerDb(path, { busyTimeoutMs: 50 });
    db.exec("CREATE TABLE t (n INTEGER)");
    const reader = openTrackerDb(path, { readonly: true });
    reader.exec("BEGIN");
    reader.query("SELECT count(*) FROM t").get();
    db.query("INSERT INTO t VALUES (?)").run(1);
    const warned: unknown[] = [];
    closeTrackerDb(db, { warn: (message: unknown) => { warned.push(message); } });

    expect(warned).toEqual([expect.stringContaining("a reader holds the WAL")]);
    expect(() => db.query("SELECT 1").get()).toThrow();
    reader.exec("COMMIT");
    reader.close();
  });
});

describe("migrate", () => {
  it("applies cleanly to an empty database and creates every table", () => {
    const db = openTrackerDb(freshPath());
    expect(migrate(db)).toEqual(MIGRATIONS.map((m) => m.id));

    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    expect(tables).toEqual([
      "checkpoint_batches",
      "checkpoints",
      "coverage",
      "cursors",
      "pool_bans",
      "pools",
      "registry_copies",
      "registry_copy_tokens",
      "schema_migrations",
      "tokens",
      "whitelist_entries",
    ]);
    db.close();
  });

  it("is a no-op the second time, including across a reopen", () => {
    const path = freshPath();
    const first = openTrackerDb(path);
    migrate(first);
    expect(migrate(first)).toEqual([]);
    first.close();

    const second = openTrackerDb(path);
    expect(migrate(second)).toEqual([]);
    second.close();
  });

  it("rolls a failing migration back entirely and does not record it", () => {
    const db = openTrackerDb(freshPath());
    const broken = {
      id: MIGRATIONS.at(-1)!.id + 1,
      name: "broken",
      sql: "CREATE TABLE half_done (x INTEGER); CREATE TABLE pools (x INTEGER);", // pools exists
    };
    expect(() => migrate(db, [...MIGRATIONS, broken])).toThrow();

    const names = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    expect(names).not.toContain("half_done");
    expect(db.query("SELECT id FROM schema_migrations ORDER BY id").all()).toEqual(MIGRATIONS.map(({ id }) => ({ id })));
    db.close();
  });

  it("enforces the schema's own invariants", () => {
    const db = openTrackerDb(freshPath());
    migrate(db);
    expect(() =>
      db.query("INSERT INTO coverage (stream_id, from_block, to_block) VALUES ('s', 10, 9)").run()
    ).toThrow();
    const insertRole = (role: string) =>
      db
        .query(
          "INSERT INTO whitelist_entries (chain, address, source, role, first_seen, last_seen, active) " +
            "VALUES ('ETH', '0x00', ?, ?, 0, 0, 1)"
        )
        .run(role, role);
    expect(() => insertRole("hub")).not.toThrow(); // the statement itself is valid…
    expect(() => insertRole("whatever")).toThrow(); // …so this failure is the CHECK on role
    db.close();
  });

  it("004 lets head discovery look up a factory's pools by creation block instead of reading them all", () => {
    const db = openTrackerDb(freshPath());
    migrate(db);
    const plan = (sql: string) => db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map(({ detail }) => detail).join("\n");
    const factory = "chain = 'ETH' AND family = 'v4' AND source_address = '0x01'";
    // the discrepancy check's page and the v2 pair count, as `repositories/pools.ts` asks them
    expect(plan(`SELECT pool_id, created_block FROM pools WHERE ${factory} AND created_block >= 1 AND created_block <= 2`)).toContain("pools_source_block");
    expect(plan(`SELECT COUNT(*) AS n FROM pools WHERE ${factory} AND created_block <= 2`)).toContain("pools_source_block");
    db.close();
  });

  it("005 adds the ban list's pools to a database that has data, one row per pool of a stream", () => {
    const db = openTrackerDb(freshPath());
    migrate(db, MIGRATIONS.filter(({ id }) => id < 5));
    expect(() => migrateWithConsent(db, { allowed: false })).toThrow("5 (pool-bans)");
    // every migration from 005 on, as the list stands: a written-out one goes stale with each new migration
    expect(migrateWithConsent(db, { allowed: true })).toEqual(MIGRATIONS.map(({ id }) => id).filter((id) => id >= 5));
    const insert = (stream: string) => db
      .query("INSERT INTO pool_bans (chain, stream, pool_id, token, reason, block, note, first_seen) VALUES ('ETH', ?, '0x01', '0x02', 'token-refuses-pool', 1, NULL, 1)")
      .run(stream);
    insert("v2");
    insert("v3");
    expect(() => insert("v2")).toThrow();
    db.close();
  });

  it("007 rebuilds the three tables with a family CHECK, keeping their rows, row numbers and indexes, and lets algebra in", () => {
    const db = openTrackerDb(freshPath());
    migrate(db, MIGRATIONS.filter(({ id }) => id < 7));
    const insert = {
      pools: (family: string, pool: string) => db
        .query("INSERT INTO pools (chain, family, protocol, source_address, pool_id, token0, token1, created_block, source) VALUES ('ETH', ?, 'p', '0x01', ?, '0x0a', '0x0b', 7, 'logs')")
        .run(family, pool),
      checkpoint_batches: (family: string, stream: string) => db
        .query("INSERT INTO checkpoint_batches (chain, family, stream, block_number, block_hash, pool_count) VALUES ('ETH', ?, ?, 9, '0xh', 2)")
        .run(family, stream),
      registry_copies: (family: string) => db
        .query("INSERT INTO registry_copies (chain, family, registry_version, version_pool) VALUES ('ETH', ?, 3, 'v2:0x01:0x02')")
        .run(family),
    };
    for (const family of ["v2", "v3", "v4"]) {
      insert.pools(family, `0x${family}`);
      insert.checkpoint_batches(family, family);
      insert.registry_copies(family);
    }
    const tables = ["pools", "checkpoint_batches", "registry_copies"];
    const rows = () => tables.map((table) => db.query(`SELECT rowid, * FROM ${table} ORDER BY rowid`).all());
    const schema = () => db.query("SELECT name, tbl_name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name").all();
    const before = { rows: rows(), schema: schema() };

    expect(migrate(db)).toEqual([7]);

    expect(rows()).toEqual(before.rows);
    expect(schema()).toEqual(before.schema);
    // on the handle that migrated, with no reopen: the tracker goes on with this one
    expect(() => insert.pools("algebra", "0xalgebra")).not.toThrow();
    expect(() => insert.checkpoint_batches("algebra", "algebra")).not.toThrow();
    expect(() => insert.registry_copies("algebra")).not.toThrow();
    expect(() => insert.pools("bogus", "0xbogus")).toThrow("CHECK");
    expect(() => insert.checkpoint_batches("bogus", "bogus")).toThrow("CHECK");
    expect(() => insert.registry_copies("bogus")).toThrow("CHECK");
    expect(pragma(db, "integrity_check")).toBe("ok");
    db.close();
  });
});

describe("migrateWithConsent", () => {
  const next = { id: MIGRATIONS.at(-1)!.id + 1, name: "next", sql: "CREATE TABLE next_table (x INTEGER);" };
  const tables = (db: ReturnType<typeof openTrackerDb>) =>
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);

  it("initialises a new database without asking", () => {
    const db = openTrackerDb(freshPath());
    expect(migrateWithConsent(db, { allowed: false })).toEqual(MIGRATIONS.map(({ id }) => id));
    db.close();
  });

  it("REFUSES to migrate a database that already holds data, names what is pending, and changes nothing", () => {
    const db = openTrackerDb(freshPath());
    migrate(db);
    expect(() => migrateWithConsent(db, { allowed: false, migrations: [...MIGRATIONS, next] }))
      .toThrow(`${next.id} (next)`);
    expect(tables(db)).not.toContain("next_table");
    db.close();
  });

  it("migrates it once the operator allows", () => {
    const db = openTrackerDb(freshPath());
    migrate(db);
    expect(migrateWithConsent(db, { allowed: true, migrations: [...MIGRATIONS, next] })).toEqual([next.id]);
    expect(tables(db)).toContain("next_table");
    db.close();
  });

  it("needs no consent when nothing is pending", () => {
    const db = openTrackerDb(freshPath());
    migrate(db);
    expect(migrateWithConsent(db, { allowed: false })).toEqual([]);
    db.close();
  });
});

describe("coverage repository", () => {
  it("stores merged intervals, so adjacent scans collapse into one row", () => {
    const db = openTrackerDb(freshPath());
    migrate(db);
    recordCoverage(db, "v2:uniswap:PairCreated", { from: 100n, to: 199n });
    recordCoverage(db, "v2:uniswap:PairCreated", { from: 300n, to: 399n });
    expect(recordCoverage(db, "v2:uniswap:PairCreated", { from: 200n, to: 299n })).toEqual([
      { from: 100n, to: 399n },
    ]);
    expect(db.query("SELECT COUNT(*) AS n FROM coverage").get()).toEqual({ n: 1 });
    db.close();
  });

  it("keeps streams independent", () => {
    const db = openTrackerDb(freshPath());
    migrate(db);
    recordCoverage(db, "a", { from: 1n, to: 5n });
    recordCoverage(db, "b", { from: 6n, to: 9n });
    expect(getCoverage(db, "a")).toEqual([{ from: 1n, to: 5n }]);
    expect(getCoverage(db, "b")).toEqual([{ from: 6n, to: 9n }]);
    db.close();
  });

  it("joins an outer transaction — a rolled-back window leaves coverage untouched", () => {
    const db = openTrackerDb(freshPath());
    migrate(db);
    recordCoverage(db, "s", { from: 1n, to: 5n });

    expect(() =>
      db.transaction(() => {
        recordCoverage(db, "s", { from: 6n, to: 9n });
        throw new Error("crash before the cursor advanced");
      })()
    ).toThrow("crash before the cursor advanced");

    expect(getCoverage(db, "s")).toEqual([{ from: 1n, to: 5n }]);
    db.close();
  });

  it("round-trips block numbers beyond 32 bits", () => {
    const db = openTrackerDb(freshPath());
    migrate(db);
    recordCoverage(db, "s", { from: 5_000_000_000n, to: 5_000_000_100n });
    expect(getCoverage(db, "s")).toEqual([{ from: 5_000_000_000n, to: 5_000_000_100n }]);
    db.close();
  });
});
