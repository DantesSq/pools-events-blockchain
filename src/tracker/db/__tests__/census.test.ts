import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, keccak256, stringToHex, toHex, type Address } from "viem";
import { findGaps } from "../../logs/intervals";
import { migrate } from "../migrate";
import { CENSUS_V2_MIGRATIONS } from "../migrations/census/003-creation-position";
import { openTrackerDb, type TrackerDb } from "../open";
import { commitCensusPage, countUndatedCensusPools, listCensusPools, type CensusPool, type StoredCensusPool } from "../repositories/census";
import { getCoverage } from "../repositories/coverage";
import { deleteCursor, getCursor, setCursor } from "../repositories/cursors";

const databases = new Set<TrackerDb>();
const directories: string[] = [];
const streamId = "census:v2:PairCreated";
const pinStream = `${streamId}:pin`;
const range = { from: 100n, to: 199n };
const address = (n: number): Address => toHex(n, { size: 20 });
const factory = address(0xabcdef);
const pool = (n = 1, blockNumber = 150n): CensusPool => ({ factory, pair: address(0xabcdef + n), token0: address(0xabc), token1: address(0xdef), blockNumber, logIndex: n });
const pin = { number: 299n, hash: keccak256(stringToHex("census test pin")) };

afterEach(() => {
  for (const db of databases) db.close();
  databases.clear();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function open(path = ":memory:", readonly = false) {
  const db = openTrackerDb(path, { readonly });
  databases.add(db);
  if (!readonly) migrate(db, CENSUS_V2_MIGRATIONS);
  return db;
}

function close(db: TrackerDb) {
  db.close();
  databases.delete(db);
}

function tempDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "census-storage-"));
  directories.push(directory);
  return directory;
}

describe("census storage", () => {
  it("uses the shared migrator and resumes migration without changing stored pools", () => {
    const db = open();
    commitCensusPage(db, { streamId, range, pools: [pool()] });
    expect(migrate(db, CENSUS_V2_MIGRATIONS)).toEqual([]);
    expect(listCensusPools(db, factory)).toEqual([pool()]);
    expect(getCoverage(db, streamId)).toEqual([range]);
    expect(db.query("SELECT name FROM schema_migrations ORDER BY id").all()).toEqual([{ name: "census-init" }, { name: "census-creation-position" }]);
  });

  it("gives an undated legacy row its position when a later scan re-reads its creation log", () => {
    const db = open();
    commitCensusPage(db, { streamId, range, pools: [pool(1), pool(2)] });
    db.exec("UPDATE census_pools SET block_number = NULL, log_index = NULL");
    expect(countUndatedCensusPools(db)).toBe(2);
    expect(listCensusPools(db, factory)[0]).toMatchObject({ blockNumber: null, logIndex: null });

    expect(commitCensusPage(db, { streamId, range, pools: [pool(1)] })).toBe(0);
    expect(countUndatedCensusPools(db)).toBe(1);
    expect(listCensusPools(db, factory)[0]).toEqual(pool(1));
  });

  it("keeps the EARLIEST creation log as the position, whatever order scans arrive in", () => {
    const db = open();
    commitCensusPage(db, { streamId, range: { from: 200n, to: 299n }, pools: [pool(1, 250n)] });
    commitCensusPage(db, { streamId, range, pools: [pool(1, 150n)] });
    commitCensusPage(db, { streamId, range: { from: 200n, to: 299n }, pools: [pool(1, 260n)] });
    expect(listCensusPools(db, factory)).toEqual([pool(1, 150n)]);
  });

  it("rejects a pool whose position lies outside the page that claims it", () => {
    const db = open();
    expect(() => commitCensusPage(db, { streamId, range, pools: [pool(1, 200n)] })).toThrow("outside its page");
    expect(listCensusPools(db, factory)).toEqual([]);
    expect(getCoverage(db, streamId)).toEqual([]);
  });

  it("stores unknown factories without registration and keeps their pools separate", () => {
    const db = open();
    const other = { ...pool(), factory: address(0x123456), token1: address(0x123) };
    expect(commitCensusPage(db, { streamId, range, pools: [pool(), other] })).toBe(2);
    expect(listCensusPools(db, factory)).toEqual([pool()]);
    expect(listCensusPools(db, other.factory)).toEqual([other]);
    expect(listCensusPools(db, address(999))).toEqual([]);
  });

  it("normalizes checksummed addresses for insertion, replay and factory lookup", () => {
    const db = open();
    const original = pool();
    const checksummed: CensusPool = { ...original, factory: getAddress(original.factory), pair: getAddress(original.pair),
      token0: getAddress(original.token0), token1: getAddress(original.token1) };
    expect([checksummed.factory, checksummed.pair].some((value) => value !== value.toLowerCase())).toBe(true);
    expect(commitCensusPage(db, { streamId, range, pools: [checksummed] })).toBe(1);
    expect(commitCensusPage(db, { streamId, range, pools: [original] })).toBe(0);
    expect(listCensusPools(db, checksummed.factory)).toEqual([original]);
  });

  it("deduplicates within a page and across overlapping replays", () => {
    const db = open();
    expect(commitCensusPage(db, { streamId, range, pools: [pool(2), pool(1), pool(2)] })).toBe(2);
    expect(commitCensusPage(db, { streamId, range: { from: 150n, to: 249n }, pools: [pool(1), pool(3)] })).toBe(1);
    expect(listCensusPools(db, factory)).toEqual([pool(1), pool(2), pool(3)]);
    expect(getCoverage(db, streamId)).toEqual([{ from: 100n, to: 249n }]);
  });

  it("records empty pages and merges adjacent coverage without filling gaps", () => {
    const db = open();
    commitCensusPage(db, { streamId, range, pools: [pool()] });
    expect(commitCensusPage(db, { streamId, range: { from: 200n, to: 249n }, pools: [] })).toBe(0);
    commitCensusPage(db, { streamId, range: { from: 275n, to: 299n }, pools: [] });
    expect(getCoverage(db, streamId)).toEqual([{ from: 100n, to: 249n }, { from: 275n, to: 299n }]);
    expect(findGaps(getCoverage(db, streamId), { from: 100n, to: 299n })).toEqual([{ from: 250n, to: 274n }]);
  });

  for (const token of ["token0", "token1"] as const) {
    it(`rolls back a whole page when a replay conflicts on ${token}`, () => {
      const db = open();
      commitCensusPage(db, { streamId, range, pools: [pool()] });
      const conflicting = { ...pool(1, 250n), [token]: address(999) };
      expect(() => commitCensusPage(db, { streamId, range: { from: 200n, to: 299n }, pools: [pool(2, 250n), conflicting] }))
        .toThrow("Conflicting census pool");
      expect(listCensusPools(db, factory)).toEqual([pool()]);
      expect(getCoverage(db, streamId)).toEqual([range]);
    });
  }

  it("rolls back conflicting duplicates within the first page", () => {
    const db = open();
    expect(() => commitCensusPage(db, { streamId, range, pools: [pool(), { ...pool(), token1: address(999) }] }))
      .toThrow("Conflicting census pool");
    expect(listCensusPools(db, factory)).toEqual([]);
    expect(getCoverage(db, streamId)).toEqual([]);
  });

  it("allows the caller to skip a conflict while preserving the first tuple and committing peers", () => {
    const db = open();
    commitCensusPage(db, { streamId, range, pools: [pool()] });
    const incoming = { ...pool(1, 250n), token1: address(999) };
    const conflicts: { stored: StoredCensusPool; incoming: CensusPool }[] = [];
    expect(commitCensusPage(db, { streamId, range: { from: 200n, to: 299n }, pools: [incoming, pool(2, 250n)],
      onConflict(stored, normalized) { conflicts.push({ stored, incoming: normalized }); return "skip"; },
    })).toBe(1);
    expect(conflicts).toEqual([{ stored: pool(), incoming }]);
    expect(listCensusPools(db, factory)).toEqual([pool(), pool(2, 250n)]);
    expect(getCoverage(db, streamId)).toEqual([{ from: 100n, to: 299n }]);
  });

  it("rolls back the page when a later conflict is rejected after an earlier one was skipped", () => {
    const db = open();
    commitCensusPage(db, { streamId, range, pools: [pool(), pool(2)] });
    expect(() => commitCensusPage(db, { streamId, range: { from: 200n, to: 299n },
      pools: [pool(3, 250n), { ...pool(1, 250n), token1: address(999) }, { ...pool(2, 250n), token1: address(999) }],
      onConflict(stored) { return stored.pair === pool().pair ? "skip" : "reject"; },
    })).toThrow("Conflicting census pool");
    expect(listCensusPools(db, factory)).toEqual([pool(), pool(2)]); expect(getCoverage(db, streamId)).toEqual([range]);
  });

  it("restores earlier coverage and pools if writing merged coverage fails", () => {
    const db = open();
    commitCensusPage(db, { streamId, range, pools: [pool()] });
    // recordCoverage deletes earlier intervals before inserting the merged result.
    db.exec("CREATE TRIGGER fail_coverage BEFORE INSERT ON coverage BEGIN SELECT RAISE(ABORT, 'injected coverage failure'); END");
    expect(() => commitCensusPage(db, { streamId, range: { from: 200n, to: 299n }, pools: [pool(2, 250n)] }))
      .toThrow("injected coverage failure");
    expect(listCensusPools(db, factory)).toEqual([pool()]);
    expect(getCoverage(db, streamId)).toEqual([range]);
    db.exec("DROP TRIGGER fail_coverage");
    expect(commitCensusPage(db, { streamId, range: { from: 200n, to: 299n }, pools: [pool(2, 250n)] })).toBe(1);
    expect(getCoverage(db, streamId)).toEqual([{ from: 100n, to: 299n }]);
  });

  it("joins an outer transaction with the shared pin repository", () => {
    const db = open();
    setCursor(db, pinStream, pin);
    expect(() => db.transaction(() => {
      commitCensusPage(db, { streamId, range, pools: [pool()] });
      deleteCursor(db, pinStream);
      throw new Error("interrupted before commit");
    })()).toThrow("interrupted before commit");
    expect(listCensusPools(db, factory)).toEqual([]);
    expect(getCoverage(db, streamId)).toEqual([]);
    expect(getCursor(db, pinStream)).toEqual(pin);
  });

  for (const [name, overrides] of [
    ["blank stream", { streamId: " " }],
    ["negative range", { range: { from: -1n, to: 10n } }],
    ["inverted range", { range: { from: 20n, to: 10n } }],
  ] as const) {
    it(`rejects ${name} without inserting pools`, () => {
      const db = open();
      expect(() => commitCensusPage(db, { streamId, range, pools: [pool()], ...overrides })).toThrow("Invalid census page");
      expect(listCensusPools(db, factory)).toEqual([]);
      expect(getCoverage(db, streamId)).toEqual([]);
    });
  }

  it("keeps coverage and pins independent between streams", () => {
    const db = open();
    commitCensusPage(db, { streamId, range, pools: [pool()] });
    commitCensusPage(db, { streamId: "another-stream", range: { from: 300n, to: 399n }, pools: [] });
    setCursor(db, pinStream, pin);
    expect(getCoverage(db, streamId)).toEqual([range]);
    expect(getCoverage(db, "another-stream")).toEqual([{ from: 300n, to: 399n }]);
    expect(getCursor(db, "another-stream:pin")).toBeNull();
  });

  it("retains pools, uncovered gaps and the original pin after closing and reopening", () => {
    const path = join(tempDirectory(), "ETH.census.db");
    const first = open(path);
    setCursor(first, pinStream, pin);
    commitCensusPage(first, { streamId, range, pools: [pool()] });
    close(first);

    const resumed = open(path);
    expect(getCursor(resumed, pinStream)).toEqual(pin);
    expect(listCensusPools(resumed, factory)).toEqual([pool()]);
    const gaps = findGaps(getCoverage(resumed, streamId), { from: range.from, to: pin.number });
    expect(gaps).toEqual([{ from: 200n, to: 299n }]);
    commitCensusPage(resumed, { streamId, range: gaps[0]!, pools: [pool(2, 250n)] });
    deleteCursor(resumed, pinStream);
    close(resumed);

    const reader = open(path, true);
    expect(listCensusPools(reader, factory)).toEqual([pool(), pool(2, 250n)]);
    expect(getCoverage(reader, streamId)).toEqual([{ from: range.from, to: pin.number }]);
    expect(getCursor(reader, pinStream)).toBeNull();
  });

  it("isolates identical factory and pair addresses in separate chain files", () => {
    const directory = tempDirectory();
    const eth = open(join(directory, "ETH.census.db"));
    const robinhood = open(join(directory, "ROBINHOOD.census.db"));
    const otherChainPool = { ...pool(1, 5n), token1: address(999) };
    commitCensusPage(eth, { streamId, range, pools: [pool()] });
    commitCensusPage(robinhood, { streamId, range: { from: 1n, to: 9n }, pools: [otherChainPool] });
    setCursor(eth, pinStream, pin);
    expect(listCensusPools(eth, factory)).toEqual([pool()]);
    expect(listCensusPools(robinhood, factory)).toEqual([otherChainPool]);
    expect(getCoverage(eth, streamId)).toEqual([range]);
    expect(getCoverage(robinhood, streamId)).toEqual([{ from: 1n, to: 9n }]);
    expect(getCursor(robinhood, pinStream)).toBeNull();
  });
});
