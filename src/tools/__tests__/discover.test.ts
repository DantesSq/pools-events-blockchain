import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb } from "@/tracker/db/open";
import { recordCoverage } from "@/tracker/db/repositories/coverage";
import { upsertPools } from "@/tracker/db/repositories/pools";
import { WriterLock } from "@/tracker/db/writer-lock";
import { address, algebraPoolLog, initializeLog, pairLog, quickswapV3, v2, v3, v4 } from "@/tracker/discovery/__tests__/creation-fixtures";
import { scanFile, type ScanFixtureRow } from "@/tracker/discovery/__tests__/scan-file-fixtures";
import { decodeCreationLog } from "@/tracker/discovery/creation-logs";
import { discoveryStreamId } from "@/tracker/discovery/run";
import { findDiscoveryDeployment } from "@/tracker/discovery/targets";

const root = resolve(import.meta.dir, "../../..");
const script = join(root, "src/tools/discover.ts");
const preload = join(root, "src/tools/__fixtures__/discovery-rpc.ts");
const directories: string[] = [];
const defaults = ["ETH", "v4", "uniswap", "--source=logs", "--rescan", "--max-requests=100", "--max-seconds=20"];
const fakeKey = "offline-discovery-test-key";
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function directory() { const path = mkdtempSync(join(tmpdir(), "discovery-cli-")); directories.push(path); return path; }

async function run(args = defaults, scenario = "success", cwd = directory(), envioToken = "") {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", preload, script, ...args], {
    cwd, env: { ...process.env, TRACKER_LIVE: "0", GRAPH_API_KEY: fakeKey, ENVIO_TOKEN: envioToken,
      DISCOVERY_TEST_SCENARIO: scenario, DISCOVERY_TEST_FAMILY: args[1] ?? "v4", DISCOVERY_TEST_CHAIN: args[0] ?? "" },
    stdout: "pipe", stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const reports = existsSync(join(cwd, "data")) ? readdirSync(join(cwd, "data")).filter((name) => name.endsWith(".json")) : [];
    const reportPath = reports.map((name) => join(cwd, "data", name)).sort().at(-1);
    const report = reportPath ? JSON.parse(readFileSync(reportPath, "utf8")) : undefined;
    const audit = existsSync(join(cwd, "request-audit.jsonl"))
      ? readFileSync(join(cwd, "request-audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    expect(stdout + stderr + JSON.stringify(report)).not.toContain(fakeKey);
    expect(stdout + stderr + JSON.stringify(report)).not.toContain("gateway.thegraph.com");
    return { cwd, code, stdout, stderr, report, audit, reports };
  } finally { clearTimeout(timeout); }
}

/** One of the two pools the offline chain holds for the deployment (blocks +0 and +5), as another tool's scan would store it. */
function scannedRow(deployment: typeof v4, index: number): ScanFixtureRow {
  const blockNumber = deployment.deployBlock + BigInt(index * 5);
  const log = deployment.target.family === "v4" ? initializeLog({ blockNumber, currency1: address(index + 2) })
    : deployment.target.family === "algebra" ? algebraPoolLog({ deployment, blockNumber, token1: address(index + 2) })
    : pairLog({ blockNumber, token1: address(index + 2), pairCount: BigInt(index + 1) });
  const { record } = decodeCreationLog(deployment, log);
  return { pool: record.poolId, token0: record.token0, token1: record.token1, fee: record.fee, tickSpacing: record.tickSpacing,
    hooks: record.hooks, block: Number(blockNumber), logIndex: log.logIndex };
}

function scanned(deployment: typeof v4): ScanFixtureRow[] {
  return [scannedRow(deployment, 0), scannedRow(deployment, 1)];
}

/** A scan file on disk, outside the run's own folder. */
function scanPath(deployment: typeof v4, rows = scanned(deployment), scannedTo = deployment.deployBlock + 9n) {
  const path = join(directory(), "scan.db");
  scanFile(deployment, rows, { scannedTo, path }).close();
  return path;
}

describe("discovery CLI arguments", () => {
  it("prints help without requests or filesystem writes", async () => {
    const t = await run(["--help"]);
    expect(t.code).toBe(0); expect(t.stdout).toContain("--max-requests"); expect(readdirSync(t.cwd)).toEqual([]);
  });
  const invalid = [[], ["ETH", "v4", "uniswap"], ["ETH", "v5", "uniswap", ...defaults.slice(3)],
    // no v3 subgraph is declared
    ["ETH", "v3", "uniswap", "--source=subgraph", "--max-requests=100", "--max-seconds=20"],
    [...defaults, "--max-requests=10"], [...defaults, "--source=subgraph"], [...defaults, "--rescan"],
    [...defaults, "--unknown=1"], defaults.filter((flag) => !flag.startsWith("--max-seconds")),
    [...defaults, "--max-range=0"], [...defaults, "--max-range=5", "--max-range=6"],
    ...["0", "-1", "1.5", "1e3", "9007199254740992"].map((n) => [...defaults.slice(0, -2), `--max-requests=${n}`, "--max-seconds=20"]),
    [...defaults.slice(0, -2), "--max-requests=10", "--max-seconds=9007199254740991"],
    ["UNKNOWN", ...defaults.slice(1)], ["ETH", "v4", "unknown", ...defaults.slice(3)],
    defaults.map((flag) => flag === "--source=logs" ? "--source=subgraph" : flag),
  ];
  for (const args of invalid) it(`rejects ${JSON.stringify(args)} before side effects`, async () => {
    const t = await run(args);
    expect(t.code).toBe(1); expect(t.stderr.length).toBeGreaterThan(0); expect(readdirSync(t.cwd)).toEqual([]);
  });

  const budgets = ["--max-requests=100", "--max-seconds=20"];
  const hyperSyncRefusals: [string, string[], string][] = [
    ["a chain with no HyperSync address", ["ETH", "v4", "uniswap", "--source=hypersync", ...budgets], "offline-envio-token"],
    ["a run with no token", ["BASE", "v3", "uniswap", "--source=hypersync", ...budgets], ""],
    ["a log rescan", ["BASE", "v3", "uniswap", "--source=hypersync", "--rescan", ...budgets], "offline-envio-token"],
    ["two sources", ["BASE", "v3", "uniswap", "--source=hypersync", "--source=logs", ...budgets], "offline-envio-token"],
  ];
  for (const [name, args, token] of hyperSyncRefusals) it(`refuses HyperSync for ${name} before side effects`, async () => {
    const t = await run(args, "success", directory(), token);
    expect(t.code).toBe(1); expect(t.stderr.length).toBeGreaterThan(0); expect(readdirSync(t.cwd)).toEqual([]);
    expect(t.stdout + t.stderr).not.toContain("offline-envio-token");
  });
});

describe("discovery CLI HyperSync execution", () => {
  const token = "offline-envio-token";
  const baseV3 = findDiscoveryDeployment("BASE", "v3", "uniswap");
  const whole = [{ from: String(baseV3.deployBlock), to: String(baseV3.deployBlock + 9n) }];
  const args = ["BASE", "v3", "uniswap", "--source=hypersync", "--max-requests=200", "--max-seconds=20"];

  it("loads HyperSync's pages, samples them against the chain, and leaves log coverage for a rescan to earn", async () => {
    const t = await run(args, "success", directory(), token);
    expect(t.code).toBe(0); expect(t.stderr).toBe("");
    expect(t.report).toMatchObject({ chain: "BASE", family: "v3", mode: "hypersync", status: "completed", parkedPin: null,
      registryCount: 2, flagged: 0, hyperSyncRequests: 2, subgraphRequests: 0, coverage: whole, logCoverage: [],
      result: { pages: 2, seen: 2, inserted: 2, rejected: 0 } });
    expect(t.report.sampledWindows).toHaveLength(6);
    expect(t.report.sampledWindows.every((window: any) => !window.missing.length && !window.extra.length)).toBe(true);
    expect(t.report.sent).toBe(t.audit.length);
    expect(t.report.rpcRequests + t.report.hyperSyncRequests).toBe(t.report.sent);
    expect(t.audit.filter((entry) => entry.method === "hypersync_query")).toHaveLength(2);
    expect(t.stdout + JSON.stringify(t.report)).not.toContain(token);

    const rescan = await run(["BASE", "v3", "uniswap", "--source=logs", "--rescan", "--max-requests=200", "--max-seconds=20"], "success", t.cwd);
    expect(rescan.code).toBe(0);
    expect(rescan.report).toMatchObject({ mode: "logs", status: "completed", registryCount: 2, flagged: 0, hyperSyncRequests: 0,
      logCoverage: whole, result: { pages: 2, inserted: 0 } });
  });
  it("fails the run when a sampled window holds a pool HyperSync left out", async () => {
    const t = await run(args, "hypersync-missing", directory(), token);
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "unverified", registryCount: 1, logCoverage: [] });
    expect(t.report.sampledWindows.some((window: any) => window.missing.length === 1)).toBe(true);
  });
  it("stops between HyperSync answers at the time budget", async () => {
    const t = await run([...args.slice(0, -1), "--max-seconds=1"], "hypersync-slow", directory(), token);
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "stopped", stopReason: "time-budget", logCoverage: [] });
    expect(t.report.parkedPin).not.toBeNull(); expect(t.report.sent).toBe(t.audit.length);
  });
});

describe("discovery CLI log execution", () => {
  it("reports completed coverage, counts and the real number of RPC attempts", async () => {
    const t = await run();
    expect(t.code).toBe(0); expect(t.stderr).toBe("");
    expect(t.report).toMatchObject({ chain: "ETH", family: "v4", protocol: "uniswap", mode: "logs", rescan: true,
      stage: "3d", status: "completed", parkedPin: null, registryCount: 2, flagged: 0,
      result: { pages: 2, seen: 2, inserted: 2, rejected: 0, flagged: 0 },
      logCoverage: [{ from: String(v4.deployBlock), to: String(v4.deployBlock + 9n) }] });
    expect(t.report.coverage).toEqual(t.report.logCoverage);
    expect(t.report.sent).toBe(t.audit.length); expect(t.report.rpcRequests).toBe(t.audit.length);
    expect(t.report.subgraphRequests).toBe(0);
    expect(t.audit.filter((entry) => entry.method === "eth_getLogs")).toHaveLength(2);
    const second = await run(defaults, "success", t.cwd);
    expect(second.report).toMatchObject({ status: "up-to-date", result: { pages: 0, inserted: 0 } });
    expect(second.audit.slice(t.audit.length).some((entry) => entry.method === "eth_getLogs")).toBe(false);
  });

  it("reads pages of --max-range blocks in place of the chain's own limit, and says so in the report", async () => {
    // the fixture's endpoints serve 5 blocks of an address filter, and the pin is 10 blocks in
    expect((await run()).report.maxRange).toBe(10_000);
    const t = await run([...defaults, "--max-range=2"]);
    expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ status: "completed", maxRange: 2, result: { pages: 5, seen: 2, inserted: 2 } });
    expect(t.audit.filter((entry) => entry.method === "eth_getLogs")).toHaveLength(5);
    // a wider limit than an endpoint was measured at changes nothing: the measured range holds
    const wide = await run([...defaults, "--max-range=1000000"]);
    expect(wide.report).toMatchObject({ status: "completed", maxRange: 1_000_000, result: { pages: 2 } });
  });

  it("stops at a batch-member budget and resumes the same pin from committed coverage", async () => {
    const first = await run([...defaults.slice(0, -2), "--max-requests=7", "--max-seconds=20"]);
    expect(first.code).toBe(2); expect(first.audit).toHaveLength(7);
    expect(first.report).toMatchObject({ status: "stopped", stopReason: "request-budget", sent: 7,
      progress: { pages: 1 }, registryCount: 1,
      logCoverage: [{ from: String(v4.deployBlock), to: String(v4.deployBlock + 4n) }] });
    expect(first.report.parkedPin).not.toBeNull();
    const second = await run(defaults, "success", first.cwd);
    expect(second.code).toBe(0);
    expect(second.report).toMatchObject({ status: "completed", registryCount: 2, parkedPin: null,
      result: { resumed: true, pages: 1, inserted: 1, from: String(v4.deployBlock + 5n), pin: first.report.parkedPin } });
    expect(second.report.sent).toBe(second.audit.length - first.audit.length);
  });

  it("completes when the last necessary request exactly reaches the budget", async () => {
    const t = await run([...defaults.slice(0, -2), "--max-requests=9", "--max-seconds=20"]);
    expect(t.code).toBe(0); expect(t.audit).toHaveLength(9);
    expect(t.report).toMatchObject({ status: "completed", sent: 9, parkedPin: null, registryCount: 2 });
    expect(t.report.stopReason).toBeUndefined();
  });

  it("includes failed requests when the pool fails over", async () => {
    const t = await run(defaults, "failover");
    expect(t.code).toBe(0); expect(t.report.sent).toBe(t.audit.length);
    expect(new Set(t.audit.filter((entry) => entry.method === "eth_getLogs").map((entry) => entry.endpoint)).size).toBe(2);
  });
  it("lets an in-flight request finish but stops the next send after the deadline", async () => {
    const t = await run([...defaults.slice(0, -1), "--max-seconds=1"], "time-budget");
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "stopped", stopReason: "time-budget", logCoverage: [], registryCount: 0 });
    expect(t.report.parkedPin).not.toBeNull(); expect(t.report.sent).toBe(t.audit.length);
  });
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    it(`saves progress on ${signal} and closes the database`, async () => {
      const t = await run(defaults, signal);
      expect(t.code).toBe(code);
      expect(t.report).toMatchObject({ status: "stopped", stopReason: signal, progress: { pages: 1 }, registryCount: 1 });
      expect(t.report.parkedPin).not.toBeNull(); expect(t.report.sent).toBe(t.audit.length);
      const second = await run(defaults, "success", t.cwd); expect(second.code).toBe(0);
    });
  }
  for (const [scenario, kind] of [["head-moved", "head-moved"], ["stuck-stream", "stuck-stream"]] as const) {
    it(`reports ${scenario} without claiming coverage`, async () => {
      const t = await run(defaults, scenario);
      expect(t.code).toBe(2);
      expect(t.report).toMatchObject({ status: "failed", failure: { kind }, logCoverage: [], registryCount: 0 });
      expect(t.report.parkedPin).not.toBeNull();
      if (kind === "stuck-stream") expect(t.stderr).toContain("ALERT");
    });
  }
  it("refuses to run while another process writes the database, before any request", async () => {
    const cwd = directory();
    const other = new WriterLock(join(cwd, "data/ETH.db"));
    try {
      const t = await run(defaults, "success", cwd);
      expect(t.code).toBe(2); expect(t.audit).toEqual([]);
      expect(t.report).toMatchObject({ status: "failed", sent: 0, registryCount: null });
      expect(t.report.failure.message).toStartWith("Another process is writing data/ETH.db");
    } finally { other.release(); }
  });
  it("keeps a rejected page uncovered and saves the rejection count", async () => {
    const t = await run(defaults, "invalid-log");
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "incomplete", result: { rejected: 1 }, logCoverage: [], registryCount: 0 });
    expect(t.report.parkedPin).not.toBeNull();
  });
  it("rescans subgraph coverage, retains and flags discrepancies, and inserts missing pools", async () => {
    const cwd = directory(); const db = openTrackerDb(join(cwd, "data/ETH.db")); migrate(db);
    const first = decodeCreationLog(v4, initializeLog()).record;
    const extra = decodeCreationLog(v4, initializeLog({ currency1: address(99) })).record;
    upsertPools(db, [{ ...first, createdBlock: first.createdBlock! + 1n, source: "subgraph" }, { ...extra, source: "subgraph" }]);
    recordCoverage(db, discoveryStreamId(v4.target), { from: v4.deployBlock, to: v4.deployBlock + 9n }); db.close();
    const t = await run(defaults, "success", cwd);
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "unverified", flagged: 2, registryCount: 3, result: { pages: 2, inserted: 1 } });
    expect(t.report.parkedPin).not.toBeNull(); expect(t.report.logCoverage).toEqual(t.report.coverage);
    const read = openTrackerDb(join(cwd, "data/ETH.db"), { readonly: true });
    try {
      expect(read.query("SELECT created_block, source, status FROM pools WHERE pool_id = ?").get(first.poolId))
        .toEqual({ created_block: Number(v4.deployBlock + 1n), source: "subgraph", status: "discovery-mismatch" });
    } finally { read.close(); }
  });
});

describe("discovery CLI for v3", () => {
  const v3Args = ["ETH", "v3", "uniswap", "--max-requests=100", "--max-seconds=20"];
  it("scans PoolCreated logs by default, covers both streams and needs no contract reads", async () => {
    const t = await run(v3Args);
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    const covered = [{ from: String(v3.deployBlock), to: String(v3.deployBlock + 9n) }];
    expect(t.report).toMatchObject({ family: "v3", mode: "logs", status: "completed", registryCount: 2, flagged: 0,
      coverage: covered, logCoverage: covered, parkedPin: null, result: { inserted: 2, rejected: 0 } });
    expect(t.audit.some((entry: { method?: string }) => entry.method === "eth_call")).toBe(false);
  });
  it("keeps a rejected page uncovered", async () => {
    const t = await run(v3Args, "invalid-log");
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "incomplete", result: { rejected: 1 }, logCoverage: [], registryCount: 0 });
  });
});

describe("discovery CLI for algebra", () => {
  const budgets = ["--max-requests=100", "--max-seconds=20"];
  const whole = [{ from: String(quickswapV3.deployBlock), to: String(quickswapV3.deployBlock + 9n) }];

  it("scans the factory's Pool logs, covers both streams and needs no contract reads", async () => {
    const t = await run(["POLYGON", "algebra", "quickswap-v3", "--source=logs", ...budgets]);
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ chain: "POLYGON", family: "algebra", protocol: "quickswap-v3", mode: "logs", status: "completed",
      registryCount: 2, flagged: 0, coverage: whole, logCoverage: whole, parkedPin: null, result: { inserted: 2, rejected: 0 } });
    expect(t.audit.some((entry: { method?: string }) => entry.method === "eth_call")).toBe(false);
  });
  it("loads a scan file that files the factory under algebra, and samples it against the chain", async () => {
    const path = scanPath(quickswapV3);
    const t = await run(["POLYGON", "algebra", "quickswap-v3", `--scan-file=${path}`, ...budgets]);
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ chain: "POLYGON", family: "algebra", mode: "scan-file", scanFile: path, status: "completed",
      registryCount: 2, flagged: 0, coverage: whole, logCoverage: [], result: { seen: 2, inserted: 2, rejected: 0 } });
    expect(t.report.sampledWindows).toHaveLength(6);
    expect(t.report.sampledWindows.every((window: any) => !window.missing.length && !window.extra.length)).toBe(true);
  });
  it("loads HyperSync's pages on Polygon and samples them against the chain", async () => {
    const t = await run(["POLYGON", "algebra", "quickswap-v3", "--source=hypersync", ...budgets], "success", directory(), "offline-envio-token");
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ chain: "POLYGON", family: "algebra", mode: "hypersync", status: "completed", registryCount: 2, flagged: 0,
      hyperSyncRequests: 2, coverage: whole, logCoverage: [], result: { pages: 2, seen: 2, inserted: 2, rejected: 0 } });
    expect(t.report.sampledWindows).toHaveLength(6);
    expect(t.report.sampledWindows.every((window: any) => !window.missing.length && !window.extra.length)).toBe(true);
    expect(t.stdout + t.stderr + JSON.stringify(t.report)).not.toContain("offline-envio-token");
  });
  it("refuses a scan file that files the same factory under v3, before any request", async () => {
    const path = join(directory(), "scan.db");
    scanFile({ ...quickswapV3, target: { ...quickswapV3.target, family: "v3" } }, scanned(quickswapV3),
      { scannedTo: quickswapV3.deployBlock + 9n, path }).close();
    const t = await run(["POLYGON", "algebra", "quickswap-v3", `--scan-file=${path}`, ...budgets]);
    expect(t.code).not.toBe(0);
    expect(t.stdout + t.stderr).toContain("no single usable coverage row for algebra");
    expect(t.audit).toEqual([]);
  });
});

describe("discovery CLI existing verification paths", () => {
  const subgraphArgs = (family = "v4") => ["ETH", family, "uniswap", "--source=subgraph", "--max-requests=100", "--max-seconds=20"];
  it("keeps v2 log count verification pinned", async () => {
    const args = defaults.map((flag) => flag === "v4" ? "v2" : flag);
    const t = await run(args);
    expect(t.code).toBe(0);
    expect(t.report.exactCount).toEqual({ blockNumber: String(v2.deployBlock + 9n), onChain: "2", inRegistry: 2 });
    const second = await run(args, "success", t.cwd);
    expect(second.code).toBe(0); expect(second.report.exactCount).toEqual(t.report.exactCount);
  });
  it("counts subgraph retries and retains the sampled checks", async () => {
    const t = await run(subgraphArgs(), "subgraph-retry");
    expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ status: "completed", mode: "subgraph", registryCount: 2, subgraphRequests: 4 });
    expect(t.report.sampledWindows).toHaveLength(6);
    expect(t.report.sampledWindows.every((window: any) => !window.missing.length && !window.extra.length)).toBe(true);
    expect(t.report.sent).toBe(t.audit.length);
    expect(t.report.rpcRequests + t.report.subgraphRequests).toBe(t.report.sent);
  });
  it("stops GraphQL pagination at the shared budget without retrying the stop", async () => {
    const t = await run([...subgraphArgs().slice(0, -2), "--max-requests=4", "--max-seconds=20"]);
    expect(t.code).toBe(2); expect(t.audit).toHaveLength(4);
    expect(t.report).toMatchObject({ status: "stopped", stopReason: "request-budget", sent: 4, subgraphRequests: 2, coverage: [] });
    expect(t.report.parkedPin).not.toBeNull();
  });
  it("redacts the subgraph credential and URL in terminal and saved errors", async () => {
    const t = await run(subgraphArgs(), "subgraph-secret-error");
    expect(t.code).toBe(2); expect(t.report.status).toBe("failed");
    expect(t.report.subgraphRequests).toBe(6); expect(t.report.sent).toBe(6);
    expect(t.report.failure.message).toContain("<url>");
  });
  it("checks v2 counts even on an already-covered subgraph run", async () => {
    const first = await run(subgraphArgs("v2")); expect(first.code).toBe(0);
    const second = await run(subgraphArgs("v2"), "count-mismatch", first.cwd);
    expect(second.code).toBe(2);
    expect(second.report).toMatchObject({ status: "unverified", result: { status: "up-to-date" },
      exactCount: { onChain: "3", inRegistry: 2 }, sampledWindows: [] });
  });
  it("keeps a new subgraph import unverified and its pin parked when the v2 count fails", async () => {
    const t = await run(subgraphArgs("v2"), "count-mismatch");
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "unverified", coverage: [], sampledWindows: [], registryCount: 2,
      exactCount: { onChain: "3", inRegistry: 2 } });
    expect(t.report.parkedPin).not.toBeNull();
  });
});

describe("discovery CLI scan file execution", () => {
  const budgets = ["--max-requests=100", "--max-seconds=20"];
  const whole = [{ from: String(v4.deployBlock), to: String(v4.deployBlock + 9n) }];

  it("loads a scan file's pools, samples them against the chain, and leaves log coverage for a rescan to earn", async () => {
    const path = scanPath(v4);
    const t = await run(["ETH", "v4", "uniswap", `--scan-file=${path}`, ...budgets]);
    expect(t.code).toBe(0); expect(t.stderr).toBe("");
    expect(t.report).toMatchObject({ chain: "ETH", family: "v4", mode: "scan-file", scanFile: path, status: "completed", parkedPin: null,
      registryCount: 2, flagged: 0, subgraphRequests: 0, hyperSyncRequests: 0, coverage: whole, logCoverage: [],
      result: { pages: 1, seen: 2, inserted: 2, rejected: 0 } });
    expect(t.report.sampledWindows).toHaveLength(6);
    expect(t.report.sampledWindows.every((window: any) => !window.missing.length && !window.extra.length)).toBe(true);
    expect(t.report.sent).toBe(t.audit.length); expect(t.report.rpcRequests).toBe(t.report.sent);

    const rescan = await run(["ETH", "v4", "uniswap", "--source=logs", "--rescan", ...budgets], "success", t.cwd);
    expect(rescan.code).toBe(0);
    expect(rescan.report).toMatchObject({ mode: "logs", status: "completed", registryCount: 2, flagged: 0, logCoverage: whole,
      result: { pages: 2, inserted: 0 } });
  });
  it("fails the run when a sampled window holds a pool the scan left out", async () => {
    const t = await run(["ETH", "v4", "uniswap", `--scan-file=${scanPath(v4, scanned(v4).slice(0, 1))}`, ...budgets]);
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "unverified", registryCount: 1, logCoverage: [] });
    expect(t.report.sampledWindows.some((window: any) => window.missing.length === 1)).toBe(true);
  });
  it("stops at the block the scan reached, and a logs run reads only the blocks since", async () => {
    const reached = v4.deployBlock + 6n;
    const t = await run(["ETH", "v4", "uniswap", `--scan-file=${scanPath(v4, scanned(v4), reached)}`, ...budgets]);
    expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ status: "completed", registryCount: 2, logCoverage: [],
      coverage: [{ from: String(v4.deployBlock), to: String(reached) }], result: { pin: { number: String(reached) } } });

    const since = await run(["ETH", "v4", "uniswap", "--source=logs", ...budgets], "success", t.cwd);
    expect(since.code).toBe(0);
    expect(since.report).toMatchObject({ mode: "logs", status: "completed", registryCount: 2, coverage: whole,
      logCoverage: [{ from: String(reached + 1n), to: String(v4.deployBlock + 9n) }], result: { from: String(reached + 1n), inserted: 0 } });
    expect(since.audit.slice(t.audit.length).filter((entry) => entry.method === "eth_getLogs")).toHaveLength(1);
  });
  it("holds a v2 scan to the factory's count at the scan's last block", async () => {
    const args = ["ETH", "v2", "uniswap", `--scan-file=${scanPath(v2)}`, ...budgets];
    const t = await run(args);
    expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ mode: "scan-file", status: "completed", registryCount: 2, logCoverage: [],
      exactCount: { blockNumber: String(v2.deployBlock + 9n), onChain: "2", inRegistry: 2 } });
    const short = await run(args, "count-mismatch");
    expect(short.code).toBe(2);
    expect(short.report).toMatchObject({ status: "unverified", registryCount: 2, sampledWindows: [], exactCount: { onChain: "3", inRegistry: 2 } });
    expect(short.report.parkedPin).not.toBeNull();
  });

  const refusals: [string, () => string[]][] = [
    ["a log rescan", () => [`--scan-file=${scanPath(v4)}`, "--rescan"]],
    ["a second source", () => [`--scan-file=${scanPath(v4)}`, "--source=logs"]],
    ["two files", () => [`--scan-file=${scanPath(v4)}`, `--scan-file=${scanPath(v4)}`]],
    ["an empty path", () => ["--scan-file="]],
    ["a file that does not exist", () => [`--scan-file=${join(directory(), "missing.db")}`]],
    ["a file that holds another deployment", () => [`--scan-file=${scanPath(v2)}`]],
  ];
  for (const [name, flags] of refusals) it(`refuses a scan file with ${name} before side effects`, async () => {
    const t = await run(["ETH", "v4", "uniswap", ...flags(), ...budgets]);
    expect(t.code).toBe(1); expect(t.stderr.length).toBeGreaterThan(0); expect(readdirSync(t.cwd)).toEqual([]);
  });
});
