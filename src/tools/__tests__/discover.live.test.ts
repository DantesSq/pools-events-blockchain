import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb } from "@/tracker/db/open";
import { recordCoverage } from "@/tracker/db/repositories/coverage";
import { setCursor } from "@/tracker/db/repositories/cursors";
import { upsertPools } from "@/tracker/db/repositories/pools";
import { recordedV4, v4 } from "@/tracker/discovery/__tests__/creation-fixtures";
import { decodeCreationLog } from "@/tracker/discovery/creation-logs";
import { discoveryLogStreamId, discoveryPinStreamId, discoveryStreamId } from "@/tracker/discovery/run";

const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const root = resolve(import.meta.dir, "../../..");

live("Phase 3d discovery CLI — live", () => {
  it("resumes after budget stops and completes a pinned fixture-block rescan", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "discovery-cli-live-"));
    const fixtureCwd = mkdtempSync(join(tmpdir(), "discovery-cli-fixture-live-"));
    const startedAt = new Date().toISOString();
    const runs: { code: number; stdout: string; stderr: string; report: any }[] = [];
    let status = "failed";
    async function invoke(directory: string, maxRequests: number) {
      const child = Bun.spawn([process.execPath, "--no-env-file", join(root, "src/tools/discover.ts"),
        "ETH", "v4", "uniswap", "--source=logs", "--rescan", `--max-requests=${maxRequests}`, "--max-seconds=45"], {
        cwd: directory, env: { ...process.env, TRACKER_LIVE: "1" }, stdout: "pipe", stderr: "pipe",
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 75_000);
      try {
        const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        const reportName = readdirSync(join(directory, "data")).filter((name) => name.endsWith(".json")).sort().at(-1)!;
        const report = JSON.parse(readFileSync(join(directory, "data", reportName), "utf8"));
        const run = { code, stdout, stderr, report }; runs.push(run);
        console.log(`[discovery-cli-test] run ${runs.length}: ${report.status}, ${report.sent} requests, ${report.registryCount} pools`);
        return run;
      } finally { clearTimeout(timeout); }
    }
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { code, report } = await invoke(cwd, 7);
        expect(code).toBe(2);
        expect(report).toMatchObject({ status: "stopped", stopReason: "request-budget", sent: 7, subgraphRequests: 0 });
        expect(report.parkedPin).not.toBeNull();
        expect(report.progress.pages).toBeGreaterThan(0);
        expect(report.logCoverage).toHaveLength(1);
        expect(report.logCoverage[0].from).toBe(String(v4.deployBlock));
        expect(report.registryCount).toBeGreaterThan(0);
        if (attempt === 1) {
          expect(report.parkedPin).toEqual(runs[0]!.report.parkedPin);
          expect(BigInt(report.logCoverage[0].to)).toBeGreaterThan(BigInt(runs[0]!.report.logCoverage[0].to));
        }
      }

      const { log } = recordedV4[0]!;
      const expected = decodeCreationLog(v4, log).record;
      const db = openTrackerDb(join(fixtureCwd, "data/ETH.db")); migrate(db);
      try {
        upsertPools(db, [{ ...expected, source: "subgraph" }]);
        // Synthetic prefix coverage confines this test to one recorded block, not a full rescan.
        recordCoverage(db, discoveryLogStreamId(v4.target), { from: v4.deployBlock, to: log.blockNumber - 1n });
        recordCoverage(db, discoveryStreamId(v4.target), { from: v4.deployBlock, to: log.blockNumber });
        setCursor(db, discoveryPinStreamId(v4.target, "logs"), { number: log.blockNumber, hash: log.blockHash });
      } finally { db.close(); }
      const { code, report } = await invoke(fixtureCwd, 20);
      expect(code).toBe(0);
      expect(report).toMatchObject({ status: "completed", subgraphRequests: 0, parkedPin: null, flagged: 0,
        result: { resumed: true, from: String(log.blockNumber), rejected: 0, flagged: 0,
          pin: { number: String(log.blockNumber), hash: log.blockHash } } });
      expect(report.result.seen).toBeGreaterThan(0);
      expect(report.registryCount).toBe(report.result.seen);
      expect(report.sent).toBeLessThanOrEqual(20);
      const read = openTrackerDb(join(fixtureCwd, "data/ETH.db"), { readonly: true });
      try {
        expect(read.query("SELECT token0, token1, fee, tick_spacing, hooks, source, status FROM pools WHERE pool_id = ?").get(expected.poolId))
          .toEqual({ token0: expected.token0, token1: expected.token1, fee: expected.fee, tick_spacing: expected.tickSpacing,
            hooks: expected.hooks, source: "subgraph", status: "registered" });
      } finally { read.close(); }
      status = "passed";
    } finally {
      try {
        const path = join(root, "data", `3d-discovery-cli.ETH.${startedAt.replace(/[:.]/g, "-")}.json`);
        mkdirSync(join(root, "data"), { recursive: true });
        writeFileSync(path, JSON.stringify({ chain: "ETH", stage: "3d", status, startedAt,
          finishedAt: new Date().toISOString(), totalRequestLimit: 34,
          scope: "Two 7-request resume runs and a 20-request fixture-block rescan; 45 seconds per run; temporary databases only",
          runs }, null, 2) + "\n");
        console.log(`[discovery-cli-test] ${status}; report: ${path}`);
      } finally { rmSync(cwd, { recursive: true, force: true }); rmSync(fixtureCwd, { recursive: true, force: true }); }
    }
  }, 240_000);
});
