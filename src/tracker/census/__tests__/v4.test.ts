import { afterEach, describe, expect, it } from "bun:test";
import { migrate } from "../../db/migrate";
import { CENSUS_INIT } from "../../db/migrations/census/001-init";
import { CENSUS_V4 } from "../../db/migrations/census/002-v4-pools";
import { openTrackerDb, type TrackerDb } from "../../db/open";
import { listV4CensusPools, commitV4CensusPage } from "../../db/repositories/census-v4";
import { getCoverage } from "../../db/repositories/coverage";
import { getCursor, setCursor } from "../../db/repositories/cursors";
import { address, hash, initializeLog, v4 } from "../../discovery/__tests__/creation-fixtures";
import { decodeInitialize } from "../../discovery/creation-logs/v4/initialize";
import { ScriptedLogSource } from "../../logs/__tests__/scripted-source";
import type { LogPage } from "../../logs/types";
import type { RpcPool } from "../../providers/pool";
import { runV4Discovery } from "../v4";

const databases: TrackerDb[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const streamId = "census:v4:initialize";
const pin = { number: v4.deployBlock + 9n, hash: hash(`block:${v4.deployBlock + 9n}`) };
const unknown = address(999);
function setup(entries: LogPage["logs"] = []) {
  const db = openTrackerDb(":memory:"); databases.push(db); migrate(db, [CENSUS_INIT, CENSUS_V4]);
  const warnings: string[] = [];
  let reads = 0;
  let failRead = Infinity;
  const pool: RpcPool = { stats: () => [], use: async (_selector, work) => work({
    getBlockNumber: async () => pin.number + 32n,
    getBlock: async () => ({ number: pin.number, hash: ++reads === failRead ? hash("orphan") : pin.hash }),
  } as never, {} as never) };
  const pages: LogPage[] = [{ from: v4.deployBlock, to: pin.number, logs: entries }];
  const logs = new ScriptedLogSource(pages);
  return { db, requests: logs.requests, warnings, pages, failRead: (n: number) => { failRead = n; },
    options: { db, pool, logs, config: { chain: "ETH" as const, discoveryConfirmations: 32 }, fromBlock: v4.deployBlock,
      log: { warn: (line: string) => { warnings.push(line); } } } };
}
describe("v4 census", () => {
  it("keeps the same pool ID under different managers and stores derived hook metadata", async () => {
    const entry = initializeLog({ fee: 0x800000, hooks: address(136) });
    const t = setup([entry, { ...entry, address: unknown, logIndex: 1 }]);
    expect(await runV4Discovery(t.options)).toMatchObject({ inserted: 2, rejected: 0 });
    expect(listV4CensusPools(t.db, unknown)[0]).toMatchObject({ hookClass: 3, hookFlags: 136, isDynamicFee: true });
    expect(listV4CensusPools(t.db, v4.target.sourceAddress)).toHaveLength(1);
    expect(t.requests[0]).not.toHaveProperty("address");
    expect(getCoverage(t.db, streamId)).toEqual([{ from: v4.deployBlock, to: pin.number }]);
    expect(getCursor(t.db, `${streamId}:pin`)).toBeNull();
  });
  it("rejects and logs mismatched IDs from unknown managers without discarding valid peers", async () => {
    const invalid = { ...initializeLog({ id: hash("wrong") }), address: unknown };
    const t = setup([invalid, { ...initializeLog(), logIndex: 1 }]);
    expect(await runV4Discovery(t.options)).toMatchObject({ status: "completed", rejected: 1, inserted: 1 });
    expect(listV4CensusPools(t.db, unknown)).toEqual([]);
    expect(t.warnings.join("\n")).toContain("Derived PoolId differs");
  });
  it("withholds a page on invalid known-manager logs", async () => {
    const t = setup([initializeLog({ id: hash("wrong") })]);
    expect(await runV4Discovery(t.options)).toMatchObject({ status: "incomplete", inserted: 0 });
    expect(getCoverage(t.db, streamId)).toEqual([]);
    expect(getCursor(t.db, `${streamId}:pin`)).toEqual(pin);
  });
  it("keeps the first unknown repetition but rejects duplicate log positions", async () => {
    const entry = { ...initializeLog(), address: unknown };
    const t = setup([entry, { ...entry, logIndex: 1 }]);
    expect(await runV4Discovery(t.options)).toMatchObject({ inserted: 1, rejected: 1 });
    const duplicate = setup([entry, entry]);
    expect(await runV4Discovery(duplicate.options)).toMatchObject({ status: "incomplete", inserted: 0 });
  });
  it("resumes a parked pin, verifies it, and commits empty coverage", async () => {
    const t = setup(); setCursor(t.db, `${streamId}:pin`, pin);
    expect(await runV4Discovery(t.options)).toMatchObject({ resumed: true, pages: 1, inserted: 0 });
    t.pages.length = 0;
    expect(await runV4Discovery(t.options)).toMatchObject({ status: "up-to-date", pages: 0 });
  });
  it("leaves the page uncovered when the pin changes before commit", async () => {
    const t = setup([initializeLog()]); t.failRead(3);
    await expect(runV4Discovery(t.options)).rejects.toThrow("no longer canonical");
    expect(getCoverage(t.db, streamId)).toEqual([]);
    expect(listV4CensusPools(t.db, v4.target.sourceAddress)).toEqual([]);
  });
  it("rolls back metadata if coverage persistence fails", async () => {
    const t = setup([initializeLog()]);
    t.db.exec("CREATE TRIGGER fail_coverage BEFORE INSERT ON coverage BEGIN SELECT RAISE(ABORT, 'injected'); END");
    await expect(runV4Discovery(t.options)).rejects.toThrow("injected");
    expect(listV4CensusPools(t.db, v4.target.sourceAddress)).toEqual([]);
  });
  it("preserves v2 data, inserts idempotently and refuses conflicting stored metadata", () => {
    const t = setup();
    t.db.query("INSERT INTO census_pools VALUES (?, ?, ?, ?)").run(address(1), address(2), address(3), address(4));
    expect(migrate(t.db, [CENSUS_INIT, CENSUS_V4])).toEqual([]);
    const candidate = { manager: unknown, ...decodeInitialize(initializeLog()) };
    const page = { streamId, range: { from: v4.deployBlock, to: pin.number }, pools: [candidate] };
    expect(commitV4CensusPage(t.db, page)).toBe(1);
    expect(commitV4CensusPage(t.db, page)).toBe(0);
    expect(t.db.query("SELECT * FROM census_pools").all()).toHaveLength(1);
    expect(listV4CensusPools(t.db, unknown)).toEqual([candidate]);
    expect(() => commitV4CensusPage(t.db, { ...page, pools: [{ ...candidate, fee: 100 }] })).toThrow("Conflicting");
    expect(listV4CensusPools(t.db, unknown)).toEqual([candidate]);
  });
});
