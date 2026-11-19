import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CENSUS_V2_MIGRATIONS } from "@/tracker/db/migrations/census/003-creation-position";
import { openTrackerDb } from "@/tracker/db/open";
import { v2 } from "@/tracker/discovery/__tests__/creation-fixtures";

const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const root = resolve(import.meta.dir, "../../..");

live("Phase 3d census CLI — live", () => {
  it("saves a budget-stop report and resumes its parked pin on the next invocation", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "census-cli-live-"));
    const startedAt = new Date().toISOString();
    const runs: { code: number; stdout: string; stderr: string; report: any }[] = [];
    let status = "failed";
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const child = Bun.spawn([process.execPath, "--no-env-file", join(root, "src/tools/census.ts"),
          "ETH", "v2", "--max-requests=7", "--max-seconds=30"], {
          cwd, env: { ...process.env, TRACKER_LIVE: "1" }, stdout: "pipe", stderr: "pipe",
        });
        const timeout = setTimeout(() => child.kill("SIGKILL"), 75_000);
        let code: number, stdout: string, stderr: string;
        try {
          [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        } finally { clearTimeout(timeout); }
        const reportName = readdirSync(join(cwd, "data")).filter((name) => name.endsWith(".json")).sort().at(-1)!;
        const report = JSON.parse(readFileSync(join(cwd, "data", reportName), "utf8"));
        runs.push({ code, stdout, stderr, report });
        expect(code).toBe(2);
        expect(report).toMatchObject({ status: "stopped", stopReason: "request-budget", sent: 7,
          fromBlock: v2.deployBlock.toString(), earliestRegisteredProtocol: "uniswap" });
        expect(report.parkedPin).not.toBeNull();
        expect(report.progress.pages).toBeGreaterThan(0);
        expect(report.coverage).toHaveLength(1);
        expect(report.coverage[0].from).toBe(v2.deployBlock.toString());
        if (attempt === 1) {
          expect(report.parkedPin).toEqual(runs[0]!.report.parkedPin);
          expect(BigInt(report.coverage[0].to)).toBeGreaterThan(BigInt(runs[0]!.report.coverage[0].to));
        }
        const db = openTrackerDb(join(cwd, "data/ETH.census.db"), { readonly: true });
        try {
          // whatever the v2 census currently needs: a literal list went stale when a migration was added
          expect(db.query("SELECT name FROM schema_migrations ORDER BY id").all()).toEqual(CENSUS_V2_MIGRATIONS.map(({ name }) => ({ name })));
          const count = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM census_pools").get()!.count;
          expect(count).toBeGreaterThan(0);
        } finally { db.close(); }
        console.log(`[census-cli-test] run ${attempt + 1}: ${report.sent} requests, coverage through ${report.coverage[0].to}`);
      }
      status = "passed";
    } finally {
      try {
        const path = join(root, "data", `3d-census-cli.ETH.${startedAt.replace(/[:.]/g, "-")}.json`);
        mkdirSync(join(root, "data"), { recursive: true });
        writeFileSync(path, JSON.stringify({ chain: "ETH", stage: "3d", status, startedAt,
          finishedAt: new Date().toISOString(), totalRequestLimit: 14,
          scope: "Two CLI invocations in a temporary directory; 7 RPC requests and 30 seconds each; temporary database removed afterward",
          runs }, null, 2) + "\n");
        console.log(`[census-cli-test] ${status}; report: ${path}`);
      } finally { rmSync(cwd, { recursive: true, force: true }); }
    }
  }, 160_000);
});
