import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openTrackerDb } from "@/tracker/db/open";
import { v2 } from "@/tracker/discovery/__tests__/creation-fixtures";

const root = resolve(import.meta.dir, "../../..");
const script = join(root, "src/tools/census.ts");
const preload = join(root, "src/tools/__fixtures__/census-rpc.ts");
const directories: string[] = [];
const defaults = ["ETH", "v2", "--max-requests=100", "--max-seconds=20"];

afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function directory() {
  const path = mkdtempSync(join(tmpdir(), "census-cli-")); directories.push(path); return path;
}

async function run(args = defaults, scenario = "success", cwd = directory()) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", preload, script, ...args], {
    cwd, env: { ...process.env, TRACKER_LIVE: "0", CENSUS_TEST_SCENARIO: scenario }, stdout: "pipe", stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const reports = existsSync(join(cwd, "data")) ? readdirSync(join(cwd, "data")).filter((name) => name.endsWith(".json")) : [];
    const reportPath = reports.map((name) => join(cwd, "data", name)).sort().at(-1);
    const report = reportPath ? JSON.parse(readFileSync(reportPath, "utf8")) : undefined;
    const audit = existsSync(join(cwd, "rpc-audit.jsonl"))
      ? readFileSync(join(cwd, "rpc-audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    return { cwd, code, stdout, stderr, report, audit, reports };
  } finally { clearTimeout(timeout); }
}

describe("census CLI arguments", () => {
  it("prints help without a database, report or RPC", async () => {
    const t = await run(["--help"]);
    expect(t.code).toBe(0); expect(t.stdout).toContain("--max-requests");
    expect(readdirSync(t.cwd)).toEqual([]);
  });

  const invalid = [[], ["ETH", "v2"], ["ETH", "v3", ...defaults.slice(2)],
    ["ETH", "v2", "--max-requests=10", "--max-requests=20"],
    ["ETH", "v2", "--max-requests=10", "--unknown=20"],
    ["ETH", "v2", "--max-requests=0", "--max-seconds=20"],
    ["ETH", "v2", "--max-requests=-1", "--max-seconds=20"],
    ["ETH", "v2", "--max-requests=1.5", "--max-seconds=20"],
    ["ETH", "v2", "--max-requests=1e3", "--max-seconds=20"],
    ["ETH", "v2", "--max-requests=9007199254740992", "--max-seconds=20"],
    ["ETH", "v2", "--max-requests=10", "--max-seconds=9007199254740991"],
    ["NO_SUCH_CHAIN", "v2", ...defaults.slice(2)], [...defaults, "extra"],
  ];
  for (const args of invalid) it(`rejects ${JSON.stringify(args)} without side effects`, async () => {
    const t = await run(args);
    expect(t.code).toBe(1); expect(t.stderr.length).toBeGreaterThan(0);
    expect(readdirSync(t.cwd)).toEqual([]);
  });
});

describe("census CLI execution", () => {
  it("collects v4 metadata in its own table and resumes coverage", async () => {
    const args = ["ETH", "v4", ...defaults.slice(2)];
    const first = await run(args);
    expect(first.code).toBe(0);
    expect(first.report).toMatchObject({ family: "v4", stage: "3h", result: { pages: 2, inserted: 2 }, parkedPin: null });
    const db = openTrackerDb(join(first.cwd, "data/ETH.census.db"), { readonly: true });
    try {
      expect(db.query("SELECT * FROM census_v4_pools").all()).toHaveLength(2);
      const fields = db.query("PRAGMA table_info(census_v4_pools)").all().map((row: any) => row.name);
      expect(fields).not.toContain("chain"); expect(fields).not.toContain("created_block");
      expect(fields).not.toContain("transaction_hash");
      expect(db.query("SELECT * FROM census_pools").all()).toEqual([]);
    } finally { db.close(); }
    const resumed = await run(args, "success", first.cwd);
    expect(resumed.code).toBe(0); expect(resumed.report.result.pages).toBe(0);
  });
  it("writes the per-chain census and a report whose request count matches actual RPC sends", async () => {
    const t = await run(["ETH", "v2", "--max-seconds=20", "--max-requests=100"]);
    expect(t.code).toBe(0); expect(t.stderr).toBe("");
    expect(t.report).toMatchObject({ chain: "ETH", family: "v2", stage: "3d", status: "completed",
      fromBlock: v2.deployBlock.toString(), earliestRegisteredProtocol: "uniswap", parkedPin: null,
      result: { pages: 2, seen: 2, inserted: 2, rejected: 0 },
      coverage: [{ from: v2.deployBlock.toString(), to: (v2.deployBlock + 9n).toString() }] });
    expect(t.report.sent).toBe(t.audit.length);
    expect(t.audit.filter((entry) => entry.method === "eth_getLogs")).toHaveLength(2);
    expect(existsSync(join(t.cwd, "data/ETH.db"))).toBe(false);
    const db = openTrackerDb(join(t.cwd, "data/ETH.census.db"), { readonly: true });
    try {
      expect(db.query("SELECT name FROM schema_migrations ORDER BY id").all()).toEqual([{ name: "census-init" }, { name: "census-creation-position" }]);
      expect(db.query("SELECT * FROM census_pools").all()).toHaveLength(2);
      expect(db.query("PRAGMA table_info(census_pools)").all().map((column: any) => column.name))
        .toEqual(["factory", "pair", "token0", "token1", "block_number", "log_index"]);
    } finally { db.close(); }
  });

  it("--redate re-reads a completed census to recover positions, and is a plain scan once none are missing", async () => {
    const first = await run();
    const path = join(first.cwd, "data/ETH.census.db");
    const strip = openTrackerDb(path);
    strip.exec("UPDATE census_pools SET block_number = NULL, log_index = NULL");
    strip.close();

    const plain = await run(defaults, "success", first.cwd);
    expect(plain.report).toMatchObject({ status: "up-to-date", undatedPools: 2 });

    const redated = await run([...defaults, "--redate"], "success", first.cwd);
    expect(redated.code).toBe(0);
    expect(redated.report).toMatchObject({ status: "completed", undatedPools: 0, parkedPin: null, result: { pages: 2, inserted: 0 } });
    const db = openTrackerDb(path, { readonly: true });
    try {
      expect(db.query("SELECT COUNT(*) AS n FROM census_pools WHERE block_number >= ? AND log_index >= 0").get(v2.deployBlock)).toEqual({ n: 2 });
    } finally { db.close(); }

    const again = await run([...defaults, "--redate"], "success", first.cwd);
    expect(again.report).toMatchObject({ status: "up-to-date", result: { pages: 0 } });
  });

  it("rejects --redate for v4", async () => {
    expect((await run(["ETH", "v4", ...defaults.slice(2), "--redate"])).code).toBe(1);
  });

  it("does not query logs again when the same range is already complete", async () => {
    const first = await run(); const second = await run(defaults, "success", first.cwd);
    expect(second.code).toBe(0);
    expect(second.report).toMatchObject({ status: "up-to-date", result: { pages: 0, inserted: 0 }, parkedPin: null });
    expect(second.audit.slice(first.audit.length).some((entry) => entry.method === "eth_getLogs")).toBe(false);
    expect(second.reports).toHaveLength(2);
  });

  it("enforces a request budget across batch members and resumes the committed prefix", async () => {
    const first = await run(["ETH", "v2", "--max-requests=7", "--max-seconds=20"]);
    expect(first.code).toBe(2); expect(first.audit).toHaveLength(7);
    expect(first.report).toMatchObject({ status: "stopped", stopReason: "request-budget", sent: 7,
      progress: { pages: 1, inserted: 1 }, parkedPin: { number: (v2.deployBlock + 9n).toString() },
      coverage: [{ from: v2.deployBlock.toString(), to: (v2.deployBlock + 4n).toString() }] });
    const resumed = await run(defaults, "success", first.cwd);
    expect(resumed.code).toBe(0);
    expect(resumed.report).toMatchObject({ status: "completed", parkedPin: null,
      result: { resumed: true, from: (v2.deployBlock + 5n).toString(), pages: 1, inserted: 1 } });
  });

  it("counts failed RPC attempts toward the budget while failing over", async () => {
    const t = await run(defaults, "failover");
    expect(t.code).toBe(0); expect(t.report.sent).toBe(t.audit.length);
    expect(new Set(t.audit.filter((entry) => entry.method === "eth_getLogs").map((entry) => entry.endpoint)).size).toBe(2);
    expect(t.report.endpoints.some((entry: any) => entry.errorsByKind["behind-head"] > 0)).toBe(true);
  });

  it("stops after an in-flight request exceeds the time budget, leaving the page uncovered", async () => {
    const t = await run(["ETH", "v2", "--max-requests=100", "--max-seconds=1"], "time-budget");
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "stopped", stopReason: "time-budget", coverage: [] });
    expect(t.report.parkedPin).not.toBeNull(); expect(t.report.sent).toBe(t.audit.length);
  });

  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    it(`handles ${signal} with a saved report and the earlier page intact`, async () => {
      const t = await run(defaults, signal);
      expect(t.code).toBe(code);
      expect(t.report).toMatchObject({ status: "stopped", stopReason: signal, progress: { pages: 1, inserted: 1 },
        coverage: [{ from: v2.deployBlock.toString(), to: (v2.deployBlock + 4n).toString() }] });
      expect(t.report.parkedPin).not.toBeNull(); expect(t.report.sent).toBe(t.audit.length);
      expect(t.stderr).toContain("stopping new RPC requests");
    });
  }

  it("reports a rejected page as incomplete and retains its pin", async () => {
    const t = await run(defaults, "invalid-log");
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "incomplete", coverage: [], result: { inserted: 0, rejected: 1 } });
    expect(t.report.parkedPin).not.toBeNull(); expect(t.stderr).toContain("REJECTED");
  });

  it("raises the stuck-stream alert and saves the error kind", async () => {
    const t = await run(defaults, "stuck-stream");
    expect(t.code).toBe(2); expect(t.stderr).toContain("ALERT");
    expect(t.report).toMatchObject({ status: "failed", failure: { kind: "stuck-stream" }, coverage: [] });
    expect(t.report.parkedPin).not.toBeNull(); expect(t.report.sent).toBe(t.audit.length);
  });

  it("reports completion with counted unknown-factory rejections", async () => {
    const t = await run(defaults, "invalid-unknown");
    expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ status: "completed", parkedPin: null, result: { pages: 2, inserted: 0, rejected: 2 } });
    expect(t.report.coverage).toHaveLength(1); expect(t.stderr).toContain("SKIPPED unknown factory");
  });

  it("records a changed pin without clearing it or marking the page covered", async () => {
    const t = await run(defaults, "head-moved");
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "failed", failure: { kind: "head-moved" }, coverage: [] });
    expect(t.report.parkedPin).not.toBeNull();
  });
});
