import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../../db/migrate";
import { openTrackerDb, type TrackerDb } from "../../db/open";
import { getCoverage, recordCoverage } from "../../db/repositories/coverage";
import { getCursor } from "../../db/repositories/cursors";
import { countPools, upsertPools } from "../../db/repositories/pools";
import { decodeCreationLog } from "../creation-logs";
import { discoveryLogStreamId, discoveryPinStreamId, discoveryStreamId, runDiscovery, type DiscoveryRunOptions } from "../run";
import type { DiscoveryPage, RegistryRecord } from "../types";
import { address, hash, initializeLog, pairLog, quiet, ScriptedDiscoverySource, v2, v4 } from "./creation-fixtures";

const databases: TrackerDb[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const record = (n = 0, createdBlock = v4.deployBlock) =>
  decodeCreationLog(v4, initializeLog({ currency1: address(n + 2), blockNumber: createdBlock })).record;
const page = (from: bigint, to: bigint, records: RegistryRecord[] = [], rejected = 0): DiscoveryPage =>
  ({ range: { from, to }, records, rejected, cursor: to.toString() });

function setup(options: { target?: typeof v4.target; path?: string } = {}) {
  const target = options.target ?? v4.target;
  const deployBlock = target.family === "v2" ? v2.deployBlock : v4.deployBlock;
  const db = openTrackerDb(options.path ?? ":memory:"); databases.push(db); migrate(db);
  const pin = { number: deployBlock + 3n, hash: hash("runner pin") };
  const source = new ScriptedDiscoverySource(pin);
  const run = (overrides: Partial<DiscoveryRunOptions> = {}) => runDiscovery({ db, source, target, deployBlock, log: quiet, ...overrides });
  const shared = discoveryStreamId(target);
  const logs = discoveryLogStreamId(target);
  const parked = () => getCursor(db, discoveryPinStreamId(target, "logs"));
  const coverage = () => [getCoverage(db, shared), getCoverage(db, logs)];
  return { db, target, deployBlock, pin, requests: source.requests, state: source, source, run, shared, logs, parked, coverage };
}

describe("log discovery commits and resume", () => {
  it("commits records and empty pages, merges both coverage streams, and is idempotent", async () => {
    const t = setup(); const start = t.deployBlock;
    t.state.pages = [page(start, start, [record()]), page(start + 1n, t.pin.number)];
    expect(await t.run()).toMatchObject({ status: "completed", inserted: 1, pages: 2 });
    expect(t.coverage()).toEqual([[{ from: start, to: t.pin.number }], [{ from: start, to: t.pin.number }]]);
    expect(t.parked()).toBeNull();
    t.state.pages = [];
    expect(await t.run()).toMatchObject({ status: "up-to-date", inserted: 0 });
    expect(t.requests).toHaveLength(2);
    expect(t.source.pinChecks).toEqual([t.pin, t.pin]);
    expect(countPools(t.db, t.target)).toBe(1);
  });
  it("gives an indexer's pages discovery coverage only, so a rescan reads their blocks from the chain", async () => {
    const t = setup(); const start = t.deployBlock;
    t.state.pages = [page(start, t.pin.number, [record()])];
    expect(await t.run({ fromIndexer: true })).toMatchObject({ status: "completed", inserted: 1 });
    expect(t.coverage()).toEqual([[{ from: start, to: t.pin.number }], []]);
    await expect(t.run({ fromIndexer: true, rescan: true })).rejects.toThrow("chain's own endpoints");
    t.state.pages = [page(start, t.pin.number, [record()])];
    expect(await t.run({ rescan: true })).toMatchObject({ status: "completed", inserted: 0, pages: 1 });
    expect(t.coverage()[1]).toEqual([{ from: start, to: t.pin.number }]);
  });
  it("after interruption resumes only the uncommitted suffix using the parked pin", async () => {
    const t = setup(); const start = t.deployBlock;
    t.state.pages = [page(start, start, [record()]), page(start + 1n, t.pin.number)];
    t.state.failAfterFirst = true;
    await expect(t.run()).rejects.toThrow("source interrupted");
    expect(t.coverage()).toEqual([[{ from: start, to: start }], [{ from: start, to: start }]]);
    expect(t.parked()).toEqual(t.pin);
    t.state.failAfterFirst = false; t.state.pages = [page(start + 1n, t.pin.number)];
    expect(await t.run()).toMatchObject({ status: "completed", resumed: true, inserted: 0 });
    expect(t.requests.at(-1)).toEqual({ from: start + 1n, to: t.pin.number, pin: t.pin });
    expect(t.state.pinCalls).toBe(1);
  });
  it("survives closing and reopening SQLite after a committed page", async () => {
    const directory = mkdtempSync(join(tmpdir(), "discovery-resume-")); directories.push(directory);
    const path = join(directory, "test.db");
    const t = setup({ path });
    t.state.pages = [page(t.deployBlock, t.deployBlock, [record()]), page(t.deployBlock + 1n, t.pin.number)];
    await expect(t.run({ onPage() { throw new Error("process stopped after commit"); } })).rejects.toThrow("process stopped");
    t.db.close(); databases.splice(databases.indexOf(t.db), 1);
    const resumed = setup({ path });
    resumed.state.pages = [page(resumed.deployBlock + 1n, resumed.pin.number)];
    expect(await resumed.run()).toMatchObject({ status: "completed", resumed: true, inserted: 0 });
    expect(resumed.state.pinCalls).toBe(0);
    expect(countPools(resumed.db, resumed.target)).toBe(1);
  });
  it("rolls back flags, inserts, and both coverage writes if the last coverage write fails", async () => {
    const t = setup(); const existing = record(0);
    upsertPools(t.db, [{ ...existing, source: "subgraph" }]);
    // Fail after the shared coverage write, exercising nested SQLite savepoint rollback.
    t.db.exec("CREATE TRIGGER fail_log_coverage BEFORE INSERT ON coverage WHEN NEW.stream_id LIKE '%:logs' BEGIN SELECT RAISE(ABORT, 'injected disk failure'); END");
    t.state.pages = [page(t.deployBlock, t.pin.number, [record(1)])];
    await expect(t.run()).rejects.toThrow("injected disk failure");
    expect(countPools(t.db, t.target)).toBe(1);
    expect(t.db.query("SELECT status FROM pools").get()).toEqual({ status: "registered" });
    expect(t.coverage()).toEqual([[], []]);
    expect(t.parked()).toEqual(t.pin);
    t.db.exec("DROP TRIGGER fail_log_coverage");
    expect(await t.run()).toMatchObject({ status: "unverified", inserted: 1, flagged: 1, resumed: true });
  });
  it("fetches disjoint gaps without re-reading an already covered middle", async () => {
    const t = setup(); const start = t.deployBlock;
    recordCoverage(t.db, t.shared, { from: start + 1n, to: start + 2n });
    t.source.mirror = true;
    expect((await t.run()).status).toBe("completed");
    expect(t.requests).toEqual([{ from: start, to: start, pin: t.pin }, { from: start + 3n, to: start + 3n, pin: t.pin }]);
    expect(getCoverage(t.db, t.logs)).toEqual([{ from: start, to: start }, { from: start + 3n, to: start + 3n }]);
  });
  it("a rescan ignores shared subgraph coverage but respects existing log coverage", async () => {
    const t = setup(); const start = t.deployBlock;
    recordCoverage(t.db, t.shared, { from: start, to: t.pin.number });
    recordCoverage(t.db, t.logs, { from: start, to: start });
    t.state.pages = [page(start + 1n, t.pin.number)];
    expect(await t.run({ rescan: true })).toMatchObject({ status: "completed", from: start + 1n });
    expect(t.requests[0]).toEqual({ from: start + 1n, to: t.pin.number, pin: t.pin });
  });
  it("keeps the entire rejected page out of pools and coverage", async () => {
    const t = setup();
    t.state.pages = [page(t.deployBlock, t.pin.number, [record()], 1)];
    expect(await t.run()).toMatchObject({ status: "incomplete", seen: 2, rejected: 1, inserted: 0 });
    expect(countPools(t.db, t.target)).toBe(0);
    expect(t.coverage()).toEqual([[], []]);
    expect(t.parked()).toEqual(t.pin);
  });
  it("keeps the pages before a failed read and leaves the run parked", async () => {
    const t = setup(); t.state.pages = [page(t.deployBlock, t.deployBlock)];
    await expect(t.run()).rejects.toThrow("No more fixture pages");
    expect(t.coverage()).toEqual([[{ from: t.deployBlock, to: t.deployBlock }], [{ from: t.deployBlock, to: t.deployBlock }]]);
    expect(t.parked()).toEqual(t.pin);
  });
  it("checks the pin without reading pages when all coverage already exists", async () => {
    const t = setup(); recordCoverage(t.db, t.shared, { from: t.deployBlock, to: t.pin.number });
    expect(await t.run()).toMatchObject({ status: "up-to-date", pages: 0 });
    expect(t.requests).toEqual([]);
    expect(t.source.pinChecks).toEqual([t.pin]);
  });
});

describe("log discovery page validation", () => {
  const badRecords: [string, Partial<RegistryRecord>][] = [
    ["family", { family: "v2" }], ["protocol", { protocol: "another-protocol" }],
    ["deployment", { sourceAddress: address(999) }], ["provenance", { source: "subgraph" }],
    ["missing creation block", { createdBlock: null }], ["out-of-range creation", { createdBlock: v4.deployBlock - 1n }],
  ];
  for (const [name, overrides] of badRecords) it(`rejects wrong ${name} without committing`, async () => {
    const t = setup(); t.state.pages = [page(t.deployBlock, t.pin.number, [{ ...record(), ...overrides }])];
    await expect(t.run()).rejects.toThrow("Invalid record");
    expect(t.coverage()).toEqual([[], []]); expect(countPools(t.db, t.target)).toBe(0);
  });
  it("rejects duplicate records", async () => {
    const t = setup(); t.state.pages = [page(t.deployBlock, t.pin.number, [record(), record()])];
    await expect(t.run()).rejects.toThrow("Invalid record");
    expect(countPools(t.db, t.target)).toBe(0);
  });
  for (const [name, range] of [
    ["missing", undefined], ["skipped prefix", { from: v4.deployBlock + 1n, to: v4.deployBlock + 3n }],
    ["inverted", { from: v4.deployBlock, to: v4.deployBlock - 1n }],
    ["beyond request", { from: v4.deployBlock, to: v4.deployBlock + 4n }],
  ] as const) it(`rejects ${name} range`, async () => {
    const t = setup(); t.state.pages = [{ ...page(t.deployBlock, t.pin.number), range }];
    await expect(t.run()).rejects.toThrow("next requested block range");
    expect(t.coverage()).toEqual([[], []]);
  });
});

describe("log discovery final verification", () => {
  it("requires a final count verifier for v2 before starting", async () => {
    const t = setup({ target: v2.target });
    await expect(t.run()).rejects.toThrow("final registry count check");
    expect(t.state.pinCalls).toBe(0); expect(t.parked()).toBeNull();
  });
  it("retains a failed v2 pin and re-verifies at that pin even when every page is covered", async () => {
    const t = setup({ target: v2.target });
    t.state.pages = [page(t.deployBlock, t.pin.number, [decodeCreationLog(v2, pairLog()).record])];
    const pins: unknown[] = [];
    const verify = async (pin: unknown) => { pins.push(pin); return countPools(t.db, t.target) === 2; };
    expect(await t.run({ verify })).toMatchObject({ status: "unverified", inserted: 1 });
    expect(t.parked()).toEqual(t.pin);
    t.state.pages = [];
    expect((await t.run({ verify })).status).toBe("unverified");
    upsertPools(t.db, [decodeCreationLog(v2, pairLog({ token1: address(3) })).record]);
    expect(await t.run({ verify })).toMatchObject({ status: "up-to-date", resumed: true });
    expect(pins).toEqual([t.pin, t.pin, t.pin]); expect(t.state.pinCalls).toBe(1);
    expect(t.parked()).toBeNull();
  });
  it("inserts missing v4 pools and retains and flags extra or misdated subgraph rows", async () => {
    const t = setup(); const start = t.deployBlock;
    const correct = record(0), extra = record(1), misdated = record(2), outside = record(3), unknown = record(4);
    upsertPools(t.db, [correct, extra, { ...misdated, createdBlock: start + 1n },
      { ...outside, createdBlock: start - 1n }, { ...unknown, createdBlock: null }].map((r) => ({ ...r, source: "subgraph" })));
    t.state.pages = [page(start, t.pin.number, [correct, misdated, outside, unknown, record(5)])];
    const warnings: string[] = [];
    expect(await t.run({ log: { warn: (message) => warnings.push(message) } })).toMatchObject({ status: "unverified", inserted: 1, flagged: 4 });
    expect(warnings).toHaveLength(4);
    expect(countPools(t.db, t.target)).toBe(6);
    const rows = t.db.query<{ pool_id: string; source: string; status: string; created_block: number | null }, []>(
      "SELECT pool_id, source, status, created_block FROM pools").all();
    expect(rows.find((r) => r.pool_id === correct.poolId)).toMatchObject({ status: "registered", source: "subgraph" });
    expect(rows.find((r) => r.pool_id === misdated.poolId)).toMatchObject({ status: "discovery-mismatch", created_block: Number(start + 1n), source: "subgraph" });
    expect(rows.find((r) => r.pool_id === unknown.poolId)).toMatchObject({ status: "discovery-mismatch", created_block: null });
    t.state.pages = [];
    expect(await t.run()).toMatchObject({ status: "unverified", flagged: 4, resumed: true });
    expect(t.parked()).toEqual(t.pin);
  });
});
