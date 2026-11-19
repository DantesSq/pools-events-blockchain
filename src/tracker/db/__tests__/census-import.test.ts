import { afterEach, describe, expect, it } from "bun:test";
import { address, hash, v2 } from "../../discovery/__tests__/creation-fixtures";
import { discoveryStreamId } from "../../discovery/run/streams";
import { migrate } from "../migrate";
import { CENSUS_V2_MIGRATIONS } from "../migrations/census/003-creation-position";
import { openTrackerDb, type TrackerDb } from "../open";
import { commitCensusPage } from "../repositories/census";
import { importV2Census } from "../repositories/census-import";
import { getCoverage } from "../repositories/coverage";
import { setCursor } from "../repositories/cursors";

const databases: TrackerDb[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const createdAt = v2.deployBlock + 3n;
function setup() {
  const db = openTrackerDb(":memory:"); const census = openTrackerDb(":memory:");
  databases.push(db, census); migrate(db); migrate(census, CENSUS_V2_MIGRATIONS);
  const pin = { number: v2.deployBlock + 10n, hash: hash("pin") };
  commitCensusPage(census, { streamId: "census:v2:pair-created", range: { from: v2.deployBlock, to: pin.number },
    pools: [{ factory: v2.target.sourceAddress, pair: address(50), token0: address(1), token1: address(2), blockNumber: createdAt, logIndex: 0 },
      { factory: address(999), pair: address(51), token0: address(1), token1: address(2), blockNumber: createdAt, logIndex: 1 }] });
  return { db, census, deployment: v2, pin, onChainCount: 1n };
}
const registry = (db: TrackerDb) => db.query("SELECT pool_id, created_block, source FROM pools").all();

/** a later census page with one more registered pair; the factory count on chain grows with it */
function advance(t: ReturnType<typeof setup>, pair: number) {
  const next = { number: t.pin.number + 10n, hash: hash(`pin ${pair}`) };
  commitCensusPage(t.census, { streamId: "census:v2:pair-created", range: { from: t.pin.number + 1n, to: next.number },
    pools: [{ factory: v2.target.sourceAddress, pair: address(pair), token0: address(1), token1: address(2), blockNumber: next.number - 1n, logIndex: 0 }] });
  t.pin = next;
  t.onChainCount++;
}

describe("completed census import", () => {
  it("first import walks the whole factory, with creation blocks, and is idempotent", () => {
    const t = setup();
    expect(importV2Census(t)).toEqual({ mode: "full", inserted: 1, dated: 0, disagreeing: [] });
    expect(importV2Census(t)).toEqual({ mode: "incremental", inserted: 0, dated: 0, disagreeing: [] });
    expect(registry(t.db)).toEqual([{ pool_id: address(50), created_block: Number(createdAt), source: "logs" }]);
    expect(getCoverage(t.db, discoveryStreamId(v2.target))).toEqual([{ from: v2.deployBlock, to: t.pin.number }]);
  });
  it("later imports insert only the rows created after the registry's coverage", () => {
    const t = setup();
    importV2Census(t);
    advance(t, 60);
    advance(t, 61);
    expect(importV2Census(t)).toEqual({ mode: "incremental", inserted: 2, dated: 0, disagreeing: [] });
    expect(registry(t.db).map((row: any) => row.pool_id)).toEqual([address(50), address(60), address(61)]);
    expect(getCoverage(t.db, discoveryStreamId(v2.target))).toEqual([{ from: v2.deployBlock, to: t.pin.number }]);
  });
  it("falls back to a full walk while the census still has undated rows for the factory", () => {
    const t = setup();
    importV2Census(t);
    advance(t, 60);
    t.census.query("UPDATE census_pools SET block_number = NULL, log_index = NULL WHERE pair = ?").run(address(60));
    expect(importV2Census(t)).toEqual({ mode: "full", inserted: 1, dated: 0, disagreeing: [] });
    expect(registry(t.db)).toMatchObject([{ pool_id: address(50) }, { pool_id: address(60), created_block: null }]);
  });
  it("repairs a registry that lost a pool instead of stopping on the count check", () => {
    const t = setup();
    importV2Census(t);
    advance(t, 60);
    importV2Census(t);
    t.db.query("DELETE FROM pools WHERE pool_id = ?").run(address(50));
    expect(importV2Census(t)).toEqual({ mode: "full", inserted: 1, dated: 0, disagreeing: [] });
    expect(registry(t.db).map((row: any) => row.pool_id).sort()).toEqual([address(50), address(60)]);
  });
  it("keeps a pool undated while the census has no position for it, then dates it once it does", () => {
    const t = setup();
    t.census.exec("UPDATE census_pools SET block_number = NULL, log_index = NULL");
    expect(importV2Census(t)).toEqual({ mode: "full", inserted: 1, dated: 0, disagreeing: [] });
    expect(registry(t.db)).toMatchObject([{ created_block: null }]);

    t.census.query("UPDATE census_pools SET block_number = ?, log_index = 0").run(createdAt);
    expect(importV2Census(t)).toEqual({ mode: "incremental", inserted: 0, dated: 0, disagreeing: [] });
    expect(registry(t.db)).toMatchObject([{ created_block: null }]);
  });
  it("REPORTS a stored creation block that disagrees with the chain and leaves it untouched", () => {
    const t = setup();
    importV2Census(t);
    t.db.query("UPDATE pools SET created_block = ?, source = 'subgraph'").run(createdAt + 1n);
    t.db.exec("DELETE FROM coverage");
    expect(importV2Census(t)).toEqual({ mode: "full", inserted: 0, dated: 0, disagreeing: [address(50)] });
    expect(registry(t.db)).toEqual([{ pool_id: address(50), created_block: Number(createdAt + 1n), source: "subgraph" }]);
  });
  it("rejects incomplete, future or count-mismatched census without registry coverage", () => {
    for (const kind of ["parked", "gap", "future", "count"]) {
      const t = setup();
      if (kind === "parked") setCursor(t.census, "census:v2:pair-created:pin", t.pin);
      if (kind === "gap") t.census.exec("DELETE FROM coverage");
      if (kind === "future") t.pin.number--;
      if (kind === "count") t.onChainCount++;
      expect(() => importV2Census(t)).toThrow();
      expect(t.db.query("SELECT * FROM pools").all()).toEqual([]);
      expect(getCoverage(t.db, discoveryStreamId(v2.target))).toEqual([]);
    }
  });
  it("rolls back inserted rows and coverage when registry contains an extra pool", () => {
    const t = setup();
    importV2Census(t);
    t.db.query("UPDATE pools SET pool_id = ?").run(address(52));
    t.db.exec("DELETE FROM coverage");
    expect(() => importV2Census(t)).toThrow("outside the census");
    expect(t.db.query("SELECT pool_id FROM pools").all()).toEqual([{ pool_id: address(52) }]);
    expect(getCoverage(t.db, discoveryStreamId(v2.target))).toEqual([]);
  });
});
