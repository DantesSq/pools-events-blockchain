import { afterEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { zeroAddress } from "viem";
import { migrate } from "../../db/migrate";
import { openTrackerDb, type TrackerDb } from "../../db/open";
import { getCoverage } from "../../db/repositories/coverage";
import { getCursor } from "../../db/repositories/cursors";
import { countPools, listPoolIds } from "../../db/repositories/pools";
import type { RpcPool } from "../../providers/pool";
import { discoveryLogStreamId, discoveryPinStreamId, discoveryStreamId, runDiscovery, type DiscoveryRunOptions } from "../run";
import { ScanFileDiscoverySource } from "../scan-file-source";
import { findDiscoveryDeployment, type DiscoveryDeployment } from "../targets";
import { hash, readPages } from "./creation-fixtures";
import { scanFile, SCANNED, SCANNED_V4, type ScanFixtureRow } from "./scan-file-fixtures";

const polygonV4 = findDiscoveryDeployment("POLYGON", "v4", "uniswap");
const v4Rows = [SCANNED_V4.first, SCANNED_V4.second, SCANNED_V4.dynamic, ...SCANNED_V4.sameBlock];
const SCANNED_TO = 99_352_826n;
const CONFIRMATIONS = 32;

const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function setup(deployment: DiscoveryDeployment, rows: readonly ScanFixtureRow[], options: Partial<Parameters<typeof scanFile>[2]> & { pageRows?: number } = {}) {
  const { pageRows, scannedTo = SCANNED_TO, ...scan } = options;
  const file = scanFile(deployment, rows, { scannedTo, ...scan }); databases.push(file);
  const warnings: string[] = [];
  const headers: bigint[] = [];
  const state = { head: scannedTo + 1_000n };
  const client = {
    async getBlockNumber() { return state.head; },
    async getBlock(args: { blockNumber: bigint }) {
      headers.push(args.blockNumber);
      return { number: args.blockNumber, hash: hash(`block:${args.blockNumber}`), parentHash: hash(`block:${args.blockNumber - 1n}`) };
    },
  };
  const pool = { use: async (_selector, work) => work(client as never, {} as never), stats: () => [] } satisfies RpcPool;
  const create = () => new ScanFileDiscoverySource({ file, pool, deployment, confirmations: CONFIRMATIONS, pageRows,
    log: { warn: (message) => warnings.push(message) } });
  const pin = { number: scannedTo, hash: hash(`block:${scannedTo}`) };
  return { file, create, warnings, headers, state, pin, deployment };
}

function registry(t: ReturnType<typeof setup>, source = t.create()) {
  const db: TrackerDb = openTrackerDb(":memory:"); databases.push(db); migrate(db);
  const { target, deployBlock } = t.deployment;
  const run = (overrides: Partial<DiscoveryRunOptions> = {}) => runDiscovery({ db, source, target, deployBlock, fromIndexer: true,
    log: { warn() {} }, ...overrides });
  const coverage = () => [getCoverage(db, discoveryStreamId(target)), getCoverage(db, discoveryLogStreamId(target))];
  const parked = () => getCursor(db, discoveryPinStreamId(target, "logs"));
  return { db, run, coverage, parked };
}

/** One row of `deployment` read back through the source, as the record it becomes; the scan ends 1,000 blocks after the row. */
async function recordOf(deployment: DiscoveryDeployment, row: ScanFixtureRow) {
  const t = setup(deployment, [row], { scannedTo: BigInt(row.block) + 1_000n });
  const [page] = await readPages(t.create(), { from: deployment.deployBlock, to: t.pin.number, pin: t.pin });
  return { record: page!.records[0], rejected: page!.rejected, warnings: t.warnings };
}

describe("scan file rows", () => {
  const cases: [string, DiscoveryDeployment, ScanFixtureRow][] = [
    ["QuickSwap v2 on Polygon", findDiscoveryDeployment("POLYGON", "v2", "quickswap"), SCANNED.quickswapV2],
    ["Uniswap v2 on Polygon", findDiscoveryDeployment("POLYGON", "v2", "uniswap"), SCANNED.uniswapV2],
    ["SushiSwap v2 on Polygon", findDiscoveryDeployment("POLYGON", "v2", "sushiswap"), SCANNED.sushiswapV2],
    ["Uniswap v3 on Polygon", findDiscoveryDeployment("POLYGON", "v3", "uniswap"), SCANNED.uniswapV3],
    ["SushiSwap v3 on Polygon", findDiscoveryDeployment("POLYGON", "v3", "sushiswap"), SCANNED.sushiswapV3],
    ["PancakeSwap v2 on Arbitrum", findDiscoveryDeployment("ARBITRUM", "v2", "pancakeswap"), SCANNED.pancakeswapV2Arbitrum],
    ["PancakeSwap v3 on Arbitrum, created by its deployer", findDiscoveryDeployment("ARBITRUM", "v3", "pancakeswap"), SCANNED.pancakeswapV3Arbitrum],
  ];
  for (const [name, deployment, row] of cases) it(`gives a real ${name} row the record its creation log would`, async () => {
    const scanned = { ...row, block: Number(deployment.deployBlock) + 5 };
    const { record, rejected } = await recordOf(deployment, scanned);
    expect(rejected).toBe(0);
    const v3 = deployment.target.family === "v3";
    expect(record as object).toEqual({ ...deployment.target, poolId: row.pool, token0: row.token0, token1: row.token1,
      fee: v3 ? (row as { fee: number }).fee : null, tickSpacing: v3 ? (row as { tickSpacing: number }).tickSpacing : null,
      hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null, createdBlock: deployment.deployBlock + 5n, source: "logs" });
  });

  it("gives a v4 row its key's pool id, the zero address for no hooks, and its hooks class", async () => {
    expect((await recordOf(polygonV4, SCANNED_V4.first)).record as object).toEqual({ ...polygonV4.target, poolId: SCANNED_V4.first.pool,
      token0: SCANNED_V4.first.token0, token1: SCANNED_V4.first.token1, fee: 500, tickSpacing: 10, hooks: zeroAddress, hookFlags: 0,
      isDynamicFee: false, hookClass: 0, createdBlock: 67_012_640n, source: "logs" });
    // BEFORE_SWAP with BEFORE_SWAP_RETURNS_DELTA: the hook rewrites amounts
    expect((await recordOf(polygonV4, SCANNED_V4.sameBlock[0]!)).record).toMatchObject({ fee: 0, hooks: SCANNED_V4.sameBlock[0]!.hooks,
      hookFlags: 0x88, isDynamicFee: false, hookClass: 3 });
  });

  it("reads the dynamic-fee flag the scan stored as a negative number, so the pool is not taken for a fixed-fee one", async () => {
    const { record, rejected } = await recordOf(polygonV4, SCANNED_V4.dynamic);
    expect(rejected).toBe(0);
    expect(record).toMatchObject({ poolId: SCANNED_V4.dynamic.pool, fee: 0x800000, isDynamicFee: true, hookClass: 2, hooks: SCANNED_V4.dynamic.hooks });
  });

  const v2 = findDiscoveryDeployment("POLYGON", "v2", "uniswap");
  const v3 = findDiscoveryDeployment("POLYGON", "v3", "uniswap");
  const refused: [string, DiscoveryDeployment, ScanFixtureRow, string][] = [
    ["a v2 pair that is not the CREATE2 of its tokens", v2, { ...SCANNED.uniswapV2, token1: SCANNED.sushiswapV2.token1 }, "CREATE2"],
    ["v2 tokens out of order", v2, { ...SCANNED.uniswapV2, token0: SCANNED.uniswapV2.token1, token1: SCANNED.uniswapV2.token0 }, "Invalid scan row fields"],
    ["a v2 row without a token", v2, { ...SCANNED.uniswapV2, token1: null }, "Invalid creation address"],
    ["a row of another factory", v2, { ...SCANNED.uniswapV2, factory: polygonV4.target.sourceAddress }, "another deployment"],
    ["a row of another family", v2, { ...SCANNED.uniswapV2, family: "v2-like" }, "another deployment"],
    ["a v3 pool whose spacing is not its tier's", v3, { ...SCANNED.uniswapV3, tickSpacing: 10 }, "tick spacing"],
    ["a v3 pool of a tier the factory has not", v3, { ...SCANNED.uniswapV3, fee: 2500, tickSpacing: 50 }, "2500"],
    ["a v3 fee stored as text", v3, { ...SCANNED.uniswapV3, fee: "3000x" }, "no fee tier"],
    ["a v3 pool that is not the CREATE2 of its tokens and tier", v3, { ...SCANNED.uniswapV3, fee: 500, tickSpacing: 10 }, "CREATE2"],
    ["a v4 key that does not hash to its id", polygonV4, { ...SCANNED_V4.first, tickSpacing: 60 }, "Derived PoolId"],
    ["a v4 row without hooks, which would pass for a hookless pool", polygonV4, { ...SCANNED_V4.first, hooks: null }, "Invalid creation address"],
    ["a negative v4 fee that is not the dynamic flag", polygonV4, { ...SCANNED_V4.first, fee: -1 }, "Invalid Initialize pool key"],
  ];
  for (const [name, deployment, row, reason] of refused) it(`rejects ${name}`, async () => {
    const { record, rejected, warnings } = await recordOf(deployment, { ...row, block: Math.max(row.block, Number(deployment.deployBlock)) });
    expect(record).toBeUndefined(); expect(rejected).toBe(1);
    expect(warnings).toHaveLength(1); expect(warnings[0]).toContain("REJECTED scan row"); expect(warnings[0]).toContain(reason);
  });

  it("refuses a Solidly deployment, whose pool address needs a flag the scan does not carry", async () => {
    const aerodrome = findDiscoveryDeployment("BASE", "v2", "aerodrome");
    const { rejected, warnings } = await recordOf(aerodrome, { ...SCANNED.uniswapV2, block: Number(aerodrome.deployBlock) });
    expect(rejected).toBe(1); expect(warnings[0]).toContain("UniV2 pairs only");
  });
});

describe("scan file source", () => {
  it("pins the scan's last block, with the chain's hash for it", async () => {
    const t = setup(polygonV4, v4Rows);
    expect(await t.create().pin()).toEqual(t.pin);
    expect(t.headers).toEqual([t.state.head - BigInt(CONFIRMATIONS), SCANNED_TO]);
  });
  it("pins the confirmed head instead when the scan is newer than that", async () => {
    const t = setup(polygonV4, v4Rows); t.state.head = SCANNED_TO + 10n;
    const confirmed = SCANNED_TO + 10n - BigInt(CONFIRMATIONS);
    expect(await t.create().pin()).toEqual({ number: confirmed, hash: hash(`block:${confirmed}`) });
  });
  it("fails its pin check when the chain holds another block at that height", async () => {
    const t = setup(polygonV4, v4Rows);
    await t.create().checkPin(t.pin);
    await expect(t.create().checkPin({ ...t.pin, hash: hash("another fork") })).rejects.toThrow("no longer canonical");
  });

  const { deployBlock } = polygonV4;
  const unusable: [string, Parameters<typeof scanFile>[2], string][] = [
    ["a scan that started after the deployment's first block", { scannedTo: SCANNED_TO, fromBlock: deployBlock + 1n }, "after the deployment's first block"],
    ["a scan that ended before the deployment's first block", { scannedTo: deployBlock - 1n, fromBlock: deployBlock - 10n }, "before the deployment's first block"],
    ["a segment that was not read to its end", { scannedTo: SCANNED_TO, segments: [
      { from: deployBlock, to: 80_000_000n, scannedTo: 79_999_999n }, { from: 80_000_001n, to: SCANNED_TO, scannedTo: SCANNED_TO }] }, "not all read"],
    ["segments that leave the scan's first blocks out", { scannedTo: SCANNED_TO, segments: [
      { from: deployBlock + 1n, to: SCANNED_TO, scannedTo: SCANNED_TO }] }, "not all read"],
  ];
  for (const [name, options, reason] of unusable) it(`refuses ${name}`, () => {
    expect(() => setup(polygonV4, v4Rows, options).create()).toThrow(reason);
  });
  it("refuses a file with no coverage row for the factory, or with two", () => {
    const none = setup(findDiscoveryDeployment("POLYGON", "v3", "uniswap"), []);
    none.file.exec("DELETE FROM coverage");
    expect(() => none.create()).toThrow("no single usable coverage row");
    const two = setup(polygonV4, v4Rows);
    two.file.query("INSERT INTO coverage VALUES ('uniswap-v4-again', 'v4', ?, ?, ?, 'now')").run(polygonV4.target.sourceAddress, deployBlock, SCANNED_TO);
    expect(() => two.create()).toThrow("no single usable coverage row");
  });
  it("finds its rows by factory and family, whatever the scan calls the protocol", async () => {
    const t = setup(polygonV4, v4Rows, { protocol: "some-other-name" });
    const pages = await readPages(t.create(), { from: deployBlock, to: SCANNED_TO, pin: t.pin });
    expect(pages.flatMap((page) => page.records)).toHaveLength(6);
  });

  it("ends a page with a whole block and runs the last one to the end of the range", async () => {
    const t = setup(polygonV4, v4Rows, { pageRows: 4 });
    const pages = await readPages(t.create(), { from: deployBlock, to: SCANNED_TO, pin: t.pin });
    expect(pages.map((page) => [page.range, page.records.length, page.cursor])).toEqual([
      // the fourth row is the first of three in block 87,832,727
      [{ from: deployBlock, to: 87_832_727n }, 6, "87832727"],
      [{ from: 87_832_728n, to: SCANNED_TO }, 0, SCANNED_TO.toString()],
    ]);
    expect(pages[0]!.records.map((record) => record.poolId)).toEqual(v4Rows.map((row) => row.pool as `0x${string}`));
  });
  it("pages a few rows at a time in chain order", async () => {
    const t = setup(polygonV4, v4Rows, { pageRows: 1 });
    const pages = await readPages(t.create(), { from: deployBlock, to: SCANNED_TO, pin: t.pin });
    expect(pages.map((page) => [page.range!.to, page.records.length])).toEqual([
      [67_012_640n, 1], [67_059_630n, 1], [73_617_141n, 1], [87_832_727n, 3], [SCANNED_TO, 0]]);
  });
  it("answers for no block the scan did not read, nor for one before the deployment", async () => {
    const t = setup(polygonV4, v4Rows, { scannedTo: 90_000_000n });
    const above = { number: 90_000_005n, hash: hash("a pin parked by a run on the chain's endpoints") };
    await expect(t.create().page({ from: deployBlock, to: above.number, pin: above })).rejects.toThrow("was read to block 90000000, not to 90000005");
    await expect(t.create().page({ from: deployBlock - 1n, to: 90_000_000n, pin: above })).rejects.toThrow("Invalid discovery interval");
    await expect(t.create().page({ from: deployBlock, to: 90_000_006n, pin: above })).rejects.toThrow("Invalid discovery interval");
  });
});

describe("scan file import into the registry", () => {
  const { target, deployBlock } = polygonV4;
  const whole = [{ from: deployBlock, to: SCANNED_TO }];

  it("loads every pool, earns discovery coverage to the scan's last block and no log coverage, and is idempotent", async () => {
    const t = setup(polygonV4, v4Rows, { pageRows: 2 });
    const r = registry(t);
    // two rows, then the dynamic one with the whole block of three, then the empty rest
    expect(await r.run()).toMatchObject({ status: "completed", pin: t.pin, from: deployBlock, pages: 3, seen: 6, inserted: 6, rejected: 0, flagged: 0 });
    expect(r.coverage()).toEqual([whole, []]);
    expect(r.parked()).toBeNull();
    expect(listPoolIds(r.db, target, deployBlock, SCANNED_TO).sort()).toEqual(v4Rows.map((row) => row.pool).sort());
    expect(await r.run()).toMatchObject({ status: "up-to-date", inserted: 0, pages: 0 });
    await expect(r.run({ rescan: true })).rejects.toThrow("chain's own endpoints");
  });
  it("resumes after an interruption from the last committed page, at the parked pin", async () => {
    const t = setup(polygonV4, v4Rows, { pageRows: 2 });
    const r = registry(t);
    await expect(r.run({ onPage() { throw new Error("stopped after the first commit"); } })).rejects.toThrow("stopped after");
    expect(r.coverage()[0]).toEqual([{ from: deployBlock, to: 67_059_630n }]);
    expect(r.parked()).toEqual(t.pin);
    expect(countPools(r.db, target)).toBe(2);
    expect(await r.run()).toMatchObject({ status: "completed", resumed: true, from: 67_059_631n, pages: 2, inserted: 4 });
    expect(r.coverage()).toEqual([whole, []]);
  });
  it("stops incomplete at a rejected row, with nothing of that page committed", async () => {
    const t = setup(polygonV4, [SCANNED_V4.first, { ...SCANNED_V4.second, tickSpacing: 10 }, SCANNED_V4.dynamic], { pageRows: 1 });
    const r = registry(t);
    expect(await r.run()).toMatchObject({ status: "incomplete", pages: 2, seen: 2, inserted: 1, rejected: 1 });
    expect(r.coverage()[0]).toEqual([{ from: deployBlock, to: 67_012_640n }]);
    expect(countPools(r.db, target)).toBe(1);
    expect(r.parked()).toEqual(t.pin);
  });
  it("holds a v2 import to the factory's count at the pin", async () => {
    const v2 = findDiscoveryDeployment("POLYGON", "v2", "uniswap");
    const t = setup(v2, [SCANNED.uniswapV2]);
    const r = registry(t);
    await expect(r.run()).rejects.toThrow("final registry count check");
    const asked: bigint[] = [];
    expect(await r.run({ verify: async (pin) => { asked.push(pin.number); return false; } })).toMatchObject({ status: "unverified", inserted: 1 });
    expect(r.parked()).toEqual(t.pin);
    expect(await r.run({ verify: async () => true })).toMatchObject({ status: "up-to-date", resumed: true });
    expect(asked).toEqual([SCANNED_TO]); expect(r.parked()).toBeNull();
  });
});
