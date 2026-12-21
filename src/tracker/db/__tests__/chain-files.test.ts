import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainFiles } from "../chain-files";
import { migrate, MIGRATIONS } from "../migrate";
import { openTrackerDb, type TrackerDb } from "../open";
import { WriterLock } from "../writer-lock";

// the files are named relative to the working directory, as the runner names them
const home = process.cwd();
let directory = "";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "chain-files-"));
  process.chdir(directory);
});
afterEach(() => {
  process.chdir(home);
  rmSync(directory, { recursive: true, force: true });
});

const APART = { chain: "BASE", separateRegistry: true } as const;
const applied = (db: TrackerDb) => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM schema_migrations").get()?.n;

/** a registry as `discover` leaves it, migrated up to `upTo` */
function registryFile(upTo = Number.POSITIVE_INFINITY): void {
  const db = openTrackerDb("data/BASE.registry.db");
  migrate(db, MIGRATIONS.filter(({ id }) => id <= upTo));
  db.close();
}

describe("a chain's files", () => {
  it("are one file and one lock on a chain without a registry of its own", () => {
    const files = new ChainFiles({ chain: "ETH" }, { migrate: false });
    try {
      expect(files.registry).toBe(files.tracker);
      expect(applied(files.tracker)).toBe(MIGRATIONS.length);
      expect(readdirSync("data").filter((name) => name.endsWith(".lock"))).toEqual(["ETH.db.lock"]);
      expect(() => new ChainFiles({ chain: "ETH" }, { migrate: false })).toThrow("Another process is writing data/ETH.db");
    } finally { files.close(); }
    new ChainFiles({ chain: "ETH" }, { migrate: false }).close();
  });

  it("are two files, each locked and migrated, on a chain with its registry apart", () => {
    registryFile();
    const files = new ChainFiles(APART, { migrate: false });
    try {
      expect(files.registry).not.toBe(files.tracker);
      expect(applied(files.tracker)).toBe(MIGRATIONS.length);
      expect(applied(files.registry)).toBe(MIGRATIONS.length);
      expect(readdirSync("data").filter((name) => name.endsWith(".lock")).sort()).toEqual(["BASE.db.lock", "BASE.registry.db.lock"]);
      // neither a second runner nor `discover`, which locks the registry alone
      expect(() => new ChainFiles(APART, { migrate: false })).toThrow("Another process is writing data/BASE.db");
      expect(() => new WriterLock("data/BASE.registry.db")).toThrow("Another process is writing data/BASE.registry.db");
    } finally { files.close(); }
    new ChainFiles(APART, { migrate: false }).close();
  });

  it("refuses a missing registry before it creates anything", () => {
    expect(() => new ChainFiles(APART, { migrate: true })).toThrow("data/BASE.registry.db is missing: BASE keeps its registry in a file of its own (D82)");
    expect(existsSync("data")).toBe(false);
  });

  it("lets go of the tracker's file when the registry's cannot be opened", () => {
    registryFile(MIGRATIONS.at(-1)!.id - 1);
    expect(() => new ChainFiles(APART, { migrate: false })).toThrow("Pending migrations");
    new WriterLock("data/BASE.db").release();
    new WriterLock("data/BASE.registry.db").release();
    const files = new ChainFiles(APART, { migrate: true });
    expect(applied(files.registry)).toBe(MIGRATIONS.length);
    files.close();
  });

  it("closes both files and lets go of both locks when the WAL cannot be moved into the file, and says so", () => {
    registryFile();
    const files = new ChainFiles(APART, { migrate: false });
    spyOn(files.tracker, "query").mockImplementationOnce(() => { throw new Error("disk I/O error"); });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => files.close()).not.toThrow();
      expect(warn.mock.calls.map(([message]) => message)).toEqual([expect.stringContaining("data/BASE.db: WAL not moved into the file")]);
    } finally { warn.mockRestore(); }
    expect(() => files.tracker.query("SELECT 1").get()).toThrow();
    new ChainFiles(APART, { migrate: false }).close();
  });
});
