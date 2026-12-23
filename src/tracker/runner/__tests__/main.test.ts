import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toHex } from "viem";
import { REDIS_SERVER, TestRedis } from "@/redis/__fixtures__/test-redis";
import { bansKey, epochKey, headMatch, parseEpoch, parseTokenTable, tokensKey } from "@/redis/contract";
import { FakeRedis } from "@/sources/cex/__fixtures__/fake-redis";
import { RECORDED_ROWS } from "@/sources/cex/__fixtures__/rows";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { recordCoverage } from "../../db/repositories/coverage";
import { listPoolBans } from "../../db/repositories/pool-bans";
import { listTokens } from "../../db/repositories/tokens";
import { WriterLock } from "../../db/writer-lock";
import { hash, v4 } from "../../discovery/__tests__/creation-fixtures";
import { discoveryStreamId } from "../../discovery/run/streams";
import { discoveryDeployments } from "../../discovery/targets";
import { HeadServer } from "../../logs/__tests__/head-server";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const script = resolve(import.meta.dir, "../../../main.ts");
const preload = join(import.meta.dir, "rpc-fixture.ts");
const defaults = ["ETH", "--discovery-only", "--once", "--max-requests=100", "--max-seconds=10"];
/** the fixture's discovery pin */
const pin = v4.deployBlock + 100n;

/**
 * A registry covered to one block before the pin for every registered deployment but v3, which
 * stays uncovered and so `waiting`, as it is until its backfill.
 */
function seeded(file = "ETH.db"): string {
  const cwd = mkdtempSync(join(tmpdir(), "tracker-cli-"));
  directories.push(cwd);
  mkdirSync(join(cwd, "data"));
  const db = openTrackerDb(join(cwd, "data", file));
  try {
    migrate(db);
    for (const { target, deployBlock } of discoveryDeployments("ETH")) {
      if (target.family !== "v3") recordCoverage(db, discoveryStreamId(target), { from: deployBlock, to: pin - 1n });
    }
  } finally { db.close(); }
  return cwd;
}

function emptyDirectory(): string {
  const cwd = mkdtempSync(join(tmpdir(), "tracker-cli-"));
  directories.push(cwd);
  return cwd;
}

const statuses = (report: { lastCycle: { deployments: { family: string; protocol: string; status: string; inserted: number }[] } }) =>
  Object.fromEntries(report.lastCycle.deployments.map(({ family, protocol, status, inserted }) => [`${family}:${protocol}`, [status, inserted]]));

/** port 1 refuses: no test may reach a real cex or dex Redis */
const NO_REDIS = "redis://127.0.0.1:1";

async function run(args = defaults, scenario = "success", directory?: string, cexRedis = NO_REDIS, dexRedis = NO_REDIS, env: Record<string, string> = {}) {
  const cwd = directory ?? seeded();
  const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", preload, script, ...args], {
    cwd, env: { ...process.env, TRACKER_LIVE: "0", RUNNER_TEST_SCENARIO: scenario, CEX_REDIS_URL: cexRedis, DEX_V3_REDIS_URL: dexRedis, ...env }, stdout: "pipe", stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const files = existsSync(join(cwd, "data")) ? readdirSync(join(cwd, "data")).filter((name) => name.endsWith(".json")).sort() : [];
    const report = files.length ? JSON.parse(readFileSync(join(cwd, "data", files.at(-1)!), "utf8")) : undefined;
    return { cwd, code, stdout, stderr, report };
  } finally { clearTimeout(timeout); }
}
describe("discovery-only runner", () => {
  it("help has no side effects", async () => {
    const t = await run(["--help"], "success", emptyDirectory());
    expect(t.code).toBe(0); expect(t.stdout).toContain("--discovery-only");
    expect(readdirSync(t.cwd)).toEqual([]);
  });
  it("discovers every registered deployment in one page and resumes without re-reading covered blocks", async () => {
    const first = await run();
    expect(first.stderr).toBe(""); expect(first.code).toBe(0);
    expect(first.report).toMatchObject({ status: "completed", cycles: 1, lastCycle: { pages: 1 } });
    expect(statuses(first.report)).toEqual({ "v2:uniswap": ["committed", 1], "v2:pancakeswap": ["committed", 0],
      "v2:sushiswap": ["committed", 0], "v3:uniswap": ["waiting", 0], "v3:sushiswap": ["waiting", 0], "v3:pancakeswap": ["waiting", 0],
      "v4:uniswap": ["committed", 1] });
    expect(first.stdout).toContain("discovery 2 new; waiting v3:uniswap");
    const second = await run(defaults, "success", first.cwd);
    expect(second.code).toBe(0);
    expect(second.report.lastCycle.pages).toBe(0);
    expect(statuses(second.report)).toEqual({ "v2:uniswap": ["up-to-date", 0], "v2:pancakeswap": ["up-to-date", 0],
      "v2:sushiswap": ["up-to-date", 0], "v3:uniswap": ["waiting", 0], "v3:sushiswap": ["waiting", 0], "v3:pancakeswap": ["waiting", 0],
      "v4:uniswap": ["up-to-date", 0] });
  });
  it("withholds a factory whose count differs from the chain and keeps running", async () => {
    const t = await run(defaults, "bad-count");
    expect(t.code).toBe(0);
    expect(statuses(t.report)).toMatchObject({ "v2:uniswap": ["incomplete", 0], "v4:uniswap": ["committed", 1] });
    expect(t.stdout).toContain("incomplete v2:uniswap");
    expect(t.stderr).toContain("withheld");
  });
  it("on an uncovered registry leaves old deployments to the discover tool and reads a recent one from its deploy block", async () => {
    const t = await run(defaults, "success", emptyDirectory());
    expect(t.code).toBe(0);
    // the fixture's pin is 101 blocks after the PoolManager's deploy block: within the lag, so no backfill is needed
    expect(statuses(t.report)).toEqual({ "v2:uniswap": ["waiting", 0], "v2:pancakeswap": ["waiting", 0],
      "v2:sushiswap": ["waiting", 0], "v3:uniswap": ["waiting", 0], "v3:sushiswap": ["waiting", 0], "v3:pancakeswap": ["waiting", 0],
      "v4:uniswap": ["committed", 1] });
    expect(t.report.lastCycle.deployments.at(-1).range).toEqual({ from: v4.deployBlock.toString(), to: pin.toString() });
  });
  it("refuses to start while another process writes its database, and starts once that one is gone", async () => {
    const cwd = seeded();
    const other = new WriterLock(join(cwd, "data/ETH.db"));
    try {
      const t = await run(defaults, "success", cwd);
      expect(t.code).toBe(2);
      expect(t.report).toMatchObject({ status: "failed", cycles: 0 });
      expect(t.report.failure.message).toStartWith("Another process is writing data/ETH.db");
    } finally { other.release(); }
    const after = await run(defaults, "success", cwd);
    expect(after.code).toBe(0);
    expect(after.report).toMatchObject({ status: "completed", cycles: 1 });
  });
  it("enforces request budgets", async () => {
    const t = await run(defaults.map((value) => value === "--max-requests=100" ? "--max-requests=5" : value));
    expect(t.code).toBe(2); expect(t.report).toMatchObject({ status: "stopped", sent: 5, stopReason: "request-budget" });
  });
  it("handles SIGTERM and saves its report", async () => {
    const t = await run(defaults, "SIGTERM");
    expect(t.code).toBe(143); expect(t.report).toMatchObject({ status: "stopped", stopReason: "SIGTERM" });
  });
  it("polls repeatedly until its time budget expires", async () => {
    const t = await run(["ETH", "--discovery-only", "--max-requests=10000", "--max-seconds=1"]);
    expect(t.code).toBe(2);
    expect(t.report).toMatchObject({ status: "stopped", stopReason: "time-budget" });
    expect(t.report.cycles).toBeGreaterThan(1);
    expect(t.report.metrics.streams.find((stream: { streamId: string }) => stream.streamId === "head").polls).toBeGreaterThan(1);
  });
  for (const [scenario, title] of [["late-block", "a block that is late"], ["lagging-head", "a block a lagging endpoint does not have"]]) {
    it(`asks every second for ${title}, without stepping the head it already has again`, async () => {
      const t = await run(["ETH", "--discovery-only", "--max-requests=10000", "--max-seconds=3"], scenario);
      expect(t.code).toBe(2);
      expect(t.report).toMatchObject({ status: "stopped", stopReason: "time-budget", cycles: 1 });
      const polls = t.report.metrics.streams.find((stream: { streamId: string }) => stream.streamId === "head").polls;
      // a wait of pollIntervalMs (10 ms in the fixture) would make hundreds
      expect(polls).toBeGreaterThanOrEqual(3);
      expect(polls).toBeLessThanOrEqual(6);
    }, 15_000);
  }
  it("tries again on the next cycle after one that failed on its endpoints", async () => {
    const t = await run(defaults, "rate-limited-first-cycle");
    expect(t.code).toBe(0);
    expect(t.stderr).toContain("cycle failed, the next one tries again");
    expect(t.report).toMatchObject({ status: "completed", failedCycles: 1 });
    expect(statuses(t.report)).toMatchObject({ "v2:uniswap": ["committed", 1], "v4:uniswap": ["committed", 1] });
    expect(t.report.lastCycleError).toContain("endpoint failed");
    expect(t.report.failure).toBeUndefined();
    expect(t.stderr).toContain("every logs endpoint failed; trying them again in");
  }, 15_000);
  it("alerts on a stuck stream", async () => {
    const t = await run(defaults, "stuck-stream");
    expect(t.code).toBe(2); expect(t.stderr).toContain("ALERT");
    expect(t.report.failure.kind).toBe("stuck-stream");
  });
});

const APART = { RUNNER_TEST_SEPARATE_REGISTRY: "1" };

function rows(path: string, table: string): number {
  const db = openTrackerDb(path, { readonly: true });
  try { return db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n; }
  finally { db.close(); }
}

describe("with the registry in a file of its own (D82)", () => {
  const full = ["ETH", "--once", "--max-requests=200", "--max-seconds=10"];
  it("discovers into the registry's file and leaves the tracker's without pools", async () => {
    const cwd = seeded("ETH.registry.db");
    const t = await run(defaults, "success", cwd, NO_REDIS, NO_REDIS, APART);
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    expect(statuses(t.report)).toMatchObject({ "v2:uniswap": ["committed", 1], "v4:uniswap": ["committed", 1] });
    expect(rows(join(cwd, "data/ETH.registry.db"), "pools")).toBe(2);
    expect(rows(join(cwd, "data/ETH.db"), "pools")).toBe(0);
  });
  it("refuses to start without the registry's file, and creates no database", async () => {
    const cwd = emptyDirectory();
    mkdirSync(join(cwd, "data"));
    const t = await run(defaults, "success", cwd, NO_REDIS, NO_REDIS, APART);
    expect(t.code).toBe(2);
    expect(t.report.failure.message).toBe("data/ETH.registry.db is missing: ETH keeps its registry in a file of its own (D82)");
    expect(readdirSync(join(cwd, "data")).filter((name) => !name.endsWith(".json"))).toEqual([]);
  });
  it("keeps the tracker's tables in its own file and discovery's in the registry's, and restores the next run from the tracker's", async () => {
    const cwd = seeded("ETH.registry.db");
    const first = await run(full, "success", cwd, NO_REDIS, NO_REDIS, APART);
    expect(first.stderr).toBe(""); expect(first.code).toBe(0);
    const tracker = join(cwd, "data/ETH.db");
    const registry = join(cwd, "data/ETH.registry.db");
    // what the copy covers, for v2, v4 and v3
    expect(rows(tracker, "registry_copies")).toBe(3);
    for (const table of ["checkpoint_batches", "whitelist_entries", "tokens"]) {
      expect(rows(tracker, table)).toBeGreaterThan(0);
      expect(rows(registry, table)).toBe(0);
    }
    expect(rows(registry, "coverage")).toBeGreaterThan(0);
    expect(rows(tracker, "coverage")).toBe(0);
    expect(rows(registry, "registry_copies")).toBe(0);
    const second = await run(full, "success", cwd, NO_REDIS, NO_REDIS, APART);
    expect(second.stderr).toBe(""); expect(second.code).toBe(0);
    expect(second.report).toMatchObject({ lastStep: { kind: "restored", reason: "start" }, lastV3Step: { step: { kind: "restored" } },
      lastV4Steps: [{ step: { kind: "restored" } }] });
  });
});

// The fixture's only v2 pair holds tokens outside the manual list, so the stream tracks no pairs:
// these cover the runner's wiring; the workflow's own behaviour is covered by v2/__tests__/workflow.test.ts.
describe("full runner", () => {
  const full = ["ETH", "--once", "--max-requests=200", "--max-seconds=10"];
  const v2Only = [...full, "--no-v4", "--no-v3"];
  it("snapshots the v2 stream at head on its first run and restores that checkpoint on the next", async () => {
    const first = await run(v2Only);
    expect(first.stderr).toBe(""); expect(first.code).toBe(0);
    expect(first.report).toMatchObject({ status: "completed", discoveryOnly: false, cycles: 1,
      lastStep: { kind: "snapshotted", reason: "start", pairs: { eligible: 0 } } });
    expect(first.report.finalCheckpoint).toEqual(first.report.lastStep.checkpoint);
    const second = await run(v2Only, "success", first.cwd);
    expect(second.code).toBe(0);
    expect(second.report).toMatchObject({ lastStep: { kind: "restored", reason: "start", cursor: first.report.lastStep.cursor } });
  });
  it("reads the whitelisted tokens once, after the steps, and keeps them for the next run", async () => {
    const requests = (directory: string) => readFileSync(join(directory, "rpc-audit.jsonl"), "utf8").trim().split("\n")
      .filter((line) => JSON.parse(line).method === "eth_call").length;
    const first = await run(v2Only);
    // the manual list's 7 tokens, and the native currency, which is not asked for
    expect(first.report.tokens).toEqual({ known: 8, unreadable: [] });
    expect(first.stdout).toContain("cycle 1: tokens 7 read, 0 unreadable");
    expect(first.stdout.indexOf("v2 snapshotted")).toBeLessThan(first.stdout.indexOf("tokens 7 read"));
    const asked = requests(first.cwd);
    const second = await run(v2Only, "success", first.cwd);
    expect(second.report.tokens).toEqual({ known: 8, unreadable: [] });
    expect(second.stdout).not.toContain("tokens");
    // the second run's blocks are covered already: no factory count, and no token either
    expect(requests(first.cwd)).toBe(asked);
    const db = openTrackerDb(join(first.cwd, "data/ETH.db"));
    try {
      const weth = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
      expect(listTokens(db, "ETH").get(weth)).toEqual({ decimals: 18, symbol: "TOKEN" });
    } finally { db.close(); }
    const discoveryOnly = await run();
    expect(discoveryOnly.report.tokens).toBeUndefined();
  });
  it("reads the blocks after the discovery pin once for pools created there, and not with --discovery-only", async () => {
    const tipReads = (directory: string) => readFileSync(join(directory, "rpc-audit.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line)).filter(({ method, params }) => method === "eth_getLogs" &&
        params[0].fromBlock === toHex(pin + 1n) && params[0].toBlock === toHex(pin + 32n)).length;
    const t = await run(v2Only, "tip-pool");
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    expect(tipReads(t.cwd)).toBe(1);
    expect(t.stdout).toContain("cycle 1: 1 new pools held at the tip");
    const discoveryOnly = await run(defaults, "tip-pool");
    expect(discoveryOnly.code).toBe(0);
    expect(tipReads(discoveryOnly.cwd)).toBe(0);
  });
  it("steps v2, v4 and v3 by default, each from a snapshot at the same head", async () => {
    const t = await run(full);
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ status: "completed", v4: true, v3: true, lastStep: { kind: "snapshotted" },
      lastV4Steps: [{ step: { kind: "snapshotted" } }], lastV3Step: { step: { kind: "snapshotted" } } });
    expect(t.report.lastV4Steps[0].step.cursor).toEqual(t.report.lastStep.cursor);
    expect(t.report.lastV3Step.step.cursor).toEqual(t.report.lastStep.cursor);
    expect(t.stdout).toContain("no algebra deployment is registered, not tracked");
    expect(t.stdout).not.toContain("v4 deployment");
    expect(t.stdout).not.toContain("v3 deployment");
  });
  it("leaves v4 out with --no-v4, and otherwise snapshots a stream for the chain's PoolManager", async () => {
    const without = await run(v2Only);
    expect(without.report.lastV4Steps).toEqual([]);
    expect(without.stdout).not.toContain("v4 snapshotted");
    const t = await run([...full, "--no-v3"]);
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    // the fixture's only v4 pool holds tokens outside the manual list, so the stream tracks none
    expect(t.report).toMatchObject({ status: "completed", v4: true, lastStep: { kind: "snapshotted" },
      lastV4Steps: [{ poolManager: "0x000000000004444c5dc75cb358380d2e3de08a90", pools: 0, step: { kind: "snapshotted", reason: "start", pools: { eligible: 0 } } }] });
    expect(t.report.lastV4Steps[0].step.cursor).toEqual(t.report.lastStep.cursor);
    expect(t.report.finalV4Checkpoints).toEqual([{ poolManager: "0x000000000004444c5dc75cb358380d2e3de08a90", cursor: t.report.lastV4Steps[0].step.checkpoint }]);
    const second = await run([...full, "--no-v3"], "success", t.cwd);
    expect(second.code).toBe(0);
    expect(second.report.lastV4Steps[0].step).toMatchObject({ kind: "restored", reason: "start", cursor: t.report.lastV4Steps[0].step.cursor });
  });
  it("leaves v3 out with --no-v3, and otherwise snapshots the chain's v3 stream and restores it on the next run", async () => {
    const without = await run(v2Only);
    expect(without.report.lastV3Step).toBeUndefined();
    expect(without.report.finalV3Checkpoint).toBeUndefined();
    const t = await run([...full, "--no-v4"]);
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    // the fixture's registry holds no v3 pool, so the stream tracks none
    expect(t.report).toMatchObject({ status: "completed", v3: true, lastStep: { kind: "snapshotted" },
      lastV3Step: { pools: 0, step: { kind: "snapshotted", reason: "start", pools: { eligible: 0 } } } });
    expect(t.report.lastV3Step.step.cursor).toEqual(t.report.lastStep.cursor);
    expect(t.report.finalV3Checkpoint).toEqual(t.report.lastV3Step.step.checkpoint);
    expect(t.stdout).toContain("v3 snapshotted");
    // each family's step is timed in its own stream, and the cycle's sum against its slowest step in the runner's
    const timings = (id: string) => t.report.metrics.streams.find((stream: { streamId: string }) => stream.streamId === id).timings;
    expect(Object.keys(timings("state:v2"))).toEqual(["snapshotted"]);
    expect(Object.keys(timings("state:v3"))).toEqual(["snapshotted"]);
    expect(timings("runner")).toMatchObject({ "other:sequential": { count: 1 }, "other:slowest": { count: 1 } });
    expect(timings("runner")["other:slowest"].maxMs).toBeLessThanOrEqual(timings("runner")["other:sequential"].maxMs);
    const second = await run([...full, "--no-v4"], "success", t.cwd);
    expect(second.code).toBe(0);
    expect(second.report.lastV3Step.step).toMatchObject({ kind: "restored", reason: "start", cursor: t.report.lastV3Step.step.cursor });
  });
  it("with --cex-targets stops before its first cycle when there are no CEX tokens, and ends by itself once it has them", async () => {
    const without = await run([...v2Only, "--cex-targets"]);
    expect(without.code).toBe(2);
    expect(without.report).toMatchObject({ status: "failed", cycles: 0, failure: { message: "No CEX tokens for ETH: the first read was failed and none are stored" } });
    const redis = new FakeRedis(RECORDED_ROWS);
    try {
      const t = await run([...v2Only, "--cex-targets"], "success", undefined, redis.url);
      expect(t.code).toBe(0);
      expect(t.report).toMatchObject({ status: "completed", cexTargets: true, cycles: 1 });
      expect(t.stdout).toContain("[whitelist] cex: +1 -0 ~0");
      // the tokens it stored are enough for a start without cex
      const again = await run([...v2Only, "--cex-targets"], "success", t.cwd);
      expect(again.report).toMatchObject({ status: "completed" });
      expect(again.stderr).toContain("starting with the 2 tokens stored before");
    } finally { redis.stop(); }
  });
  it("with --bridge-targets runs on when there are no bridge tokens", async () => {
    const t = await run([...v2Only, "--bridge-targets"]);
    expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ status: "completed", bridgeTargets: true, cycles: 1 });
    expect(t.stderr).toContain("[whitelist] bridges: refresh failed");
  });
  it("with --publish runs on without a Redis, and ends by itself", async () => {
    const t = await run(["ETH", "--publish", "--max-requests=500", "--max-seconds=10"], "SIGTERM-second-cycle");
    expect(t.code).toBe(143);
    expect(t.report.familyFailures).toEqual({});
    expect(t.report).toMatchObject({ publish: true, cycles: 2, failedCycles: 0, lastStep: { kind: "polled" },
      published: { failures: 1, superseded: false, streams: [] } });
    expect(t.stderr).toContain("[redis] not published, trying again in 10 s");
    const without = await run(full);
    expect(without.report).toMatchObject({ publish: false });
    expect(without.report.published).toBeUndefined();
  });
  it.skipIf(!REDIS_SERVER)("with --publish writes each family's stream once it stands at the head, and withdraws the heads when stopped", async () => {
    const redis = new TestRedis();
    await redis.start();
    try {
      const t = await run(["ETH", "--publish", "--max-requests=500", "--max-seconds=10"], "SIGTERM-second-cycle", undefined, NO_REDIS, redis.url);
      expect(t.code).toBe(143);
      expect(t.report.published).toMatchObject({ failures: 0, superseded: false });
      expect(t.report.published.streams.map(({ stream, pools }: { stream: string; pools: number }) => [stream, pools]).sort())
        .toEqual([["v2", 0], ["v3", 0], ["v4:0x000000000004444c5dc75cb358380d2e3de08a90", 0]]);
      // a snapshot alone is not published: the second cycle's step is the first that read up to the head
      const changes = await redis.changes("ETH");
      expect(changes[0]?.kind).toBe("reset");
      expect(changes.slice(1).map((change) => (change.kind === "step" ? change.stream : change.kind)).sort())
        .toEqual(["v2", "v3", "v4:0x000000000004444c5dc75cb358380d2e3de08a90"]);
      expect(changes.map(({ seq }) => seq)).toEqual([0, 1, 2, 3]);
      expect(parseEpoch(await redis.get(epochKey("ETH")))?.epoch).toBe(t.report.published.epoch);
      expect(await redis.keys(headMatch("ETH"))).toEqual([]);
      // the runner hands the publisher its whitelist, and the table outlives the stop as the records do
      const table = parseTokenTable(await redis.get(tokensKey("ETH")));
      expect(table).toMatchObject({ epoch: t.report.published.epoch, rev: 1 });
      expect(table!.tokens.some(({ role }) => role === "hub")).toBe(true);
      expect(t.report.published.tokens).toEqual({ rev: 1, count: table!.tokens.length });
    } finally { await redis.stop(); }
  });
  it("with --bans runs on when the ban list cannot be read", async () => {
    const t = await run([...full, "--bans"]);
    expect(t.report).toMatchObject({ status: "completed", cycles: 1 });
    expect(t.stderr).toContain("[whitelist] bans: refresh failed, keeping the last known good set");
  });
  it.skipIf(!REDIS_SERVER)("with --bans reads the ban list a consumer left in the dex Redis: its token leaves the table, its pool is stored, and the list outlives the new epoch", async () => {
    const redis = new TestRedis();
    await redis.start();
    try {
      // ACX is a target of the manual list
      const acx = "0x44108f0223a3c3028f5fe7aec7f9bb2e66bef82f";
      const pool = { stream: "v2", id: `0x${"8c".repeat(20)}`, token: acx, reason: "token-refuses-pool", block: 1 };
      const list = JSON.stringify({ v: 1, complete: true, tokens: [{ address: acx, reason: "refuses-transfers", block: 1 }], pools: [pool] });
      await redis.ask("SET", bansKey("ETH"), list);
      const publish = ["ETH", "--publish", "--max-requests=500", "--max-seconds=10"];
      const off = await run(publish, "SIGTERM-second-cycle", undefined, NO_REDIS, redis.url);
      expect(parseTokenTable(await redis.get(tokensKey("ETH")))!.tokens.some(({ address }) => address === acx)).toBe(true);
      const on = await run([...publish, "--bans"], "SIGTERM-second-cycle", off.cwd, NO_REDIS, redis.url);
      expect(on.code).toBe(143);
      expect(on.stdout).toContain("[bans] ETH: 1 banned tokens, 1 banned pools");
      const table = parseTokenTable(await redis.get(tokensKey("ETH")));
      expect(table).toMatchObject({ epoch: on.report.published.epoch });
      expect(table!.tokens.some(({ address }) => address === acx)).toBe(false);
      expect(await redis.get(bansKey("ETH"))).toBe(list);
      const db = openTrackerDb(join(on.cwd, "data/ETH.db"));
      try { expect(listPoolBans(db, "ETH")).toEqual([pool] as never); } finally { db.close(); }
    } finally { await redis.stop(); }
  });
  it("saves a final checkpoint when a signal stops it", async () => {
    const t = await run(["ETH", "--no-v4", "--no-v3", "--max-requests=500", "--max-seconds=10"], "SIGTERM-second-cycle");
    expect(t.code).toBe(143);
    // the signal lands in the second cycle's head poll; with the head unchanged that cycle still steps, needing no request
    expect(t.report).toMatchObject({ status: "stopped", stopReason: "SIGTERM", cycles: 2, lastStep: { kind: "polled", poll: { kind: "processed" } } });
    expect(t.report.finalCheckpoint).toEqual(t.report.lastStep.poll.cursor);
  });
  it("on a chain with head sockets takes the head and every family's logs from one read a cycle, and ends by itself (D68)", async () => {
    const head = pin + 32n;
    const pushed = [head - 3n, head - 2n, head - 1n, head].map((number) => ({ number, hash: hash(`block:${number}`), parentHash: hash(`block:${number - 1n}`), timestamp: 1_000n }));
    const server = new HeadServer(pushed);
    process.env.RUNNER_TEST_HEAD_SOCKET = server.url;
    try {
      const t = await run(["ETH", "--max-requests=500", "--max-seconds=2"], "head-sockets");
      expect(t.report).toMatchObject({ status: "stopped", stopReason: "time-budget", failedCycles: 0, sockets: [{ open: true, heads: 4, losses: 0 }],
        lastStep: { kind: "polled", poll: { kind: "processed", head: { number: head.toString() } } },
        lastV4Steps: [{ step: { kind: "polled", poll: { kind: "processed" } } }], lastV3Step: { step: { kind: "polled", poll: { kind: "processed" } } } });
      const requests = readFileSync(join(t.cwd, "rpc-audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const logReads = requests.filter(({ method }) => method === "eth_getLogs");
      const tipReads = logReads.filter(({ params }) => params[0].toBlock === "latest");
      expect(tipReads.length).toBe(t.report.tipReads.reads);
      expect(t.report.cycles).toBeGreaterThan(1);
      // no block is read by its hash, no family asks for its own logs, and nobody asks for the latest block
      expect(logReads.some(({ params }) => params[0].blockHash)).toBe(false);
      expect(logReads.length - tipReads.length).toBeLessThanOrEqual(2);
      expect(requests.some(({ method, params }) => method === "eth_getBlockByNumber" && params[0] === "latest")).toBe(false);
    } finally {
      delete process.env.RUNNER_TEST_HEAD_SOCKET;
      server.stop();
    }
  });
  it("on such a chain without any socket asks for the headers itself, and ends by itself with --once", async () => {
    const t = await run(full, "head-sockets");
    expect(t.stderr).toBe(""); expect(t.code).toBe(0);
    expect(t.report).toMatchObject({ status: "completed", cycles: 1, sockets: [], tipReads: { reads: 1, windowReads: 1, confirmedByHttp: 1, confirmedBySocket: 0 } });
  });
});
