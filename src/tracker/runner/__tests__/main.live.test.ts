import { describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { copyDatabases, integrity, root, runTracker } from "./live-fixture";

const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;

live("runner — live", () => {
  it("runs head discovery on a disposable copy of the registry", async () => {
    const cwd = copyDatabases("tracker-live-");
    try {
      const run = await runTracker(cwd, ["ETH", "--discovery-only", "--once", "--max-requests=120", "--max-seconds=120"], 150_000);
      expect(run.report).toBeDefined();
      const path = join(root, "data", `3g-live.${new Date().toISOString().replaceAll(":", "-")}.json`);
      writeFileSync(path, JSON.stringify({ ...run.report, temporaryDatabases: true, exitCode: run.code }, null, 2) + "\n");
      console.log(`[3g live] ${run.report.status}; ${run.report.sent} RPC requests; ${path}`);
      if (run.code !== 0) console.error(run.stdout, run.stderr);
      expect(run.code).toBe(0);
      expect(run.report.status).toBe("completed");
      expect(run.report.cycles).toBe(1);
      expect(run.report.sent).toBeLessThanOrEqual(120);
      // a copy far behind the head reports `waiting` until `discover` catches it up; nothing may be withheld
      expect(run.report.lastCycle.deployments.every((result: { status: string }) => result.status !== "incomplete")).toBe(true);
      expect(integrity(join(cwd, "data/ETH.db"))).toEqual([{ integrity_check: "ok" }]);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 170_000);

  it("tracks v2 state on disposable copies: snapshots every eligible pair at head, then restores it", async () => {
    const cwd = copyDatabases("tracker-live-full-");
    try {
      const args = ["ETH", "--once", "--max-requests=250", "--max-seconds=180"];
      const first = await runTracker(cwd, args, 200_000);
      const second = await runTracker(cwd, args, 200_000);
      const path = join(root, "data", `4f-live.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
      writeFileSync(path, JSON.stringify({ temporaryDatabases: true,
        first: { exitCode: first.code, ...first.report }, second: { exitCode: second.code, ...second.report } }, null, 2) + "\n");
      console.log(`[4f live] first: ${first.report?.lastStep?.kind}, ${first.report?.sent} requests; ` +
        `second: ${second.report?.lastStep?.kind}, ${second.report?.sent} requests; ${path}`);
      if (first.code !== 0 || second.code !== 0) console.error(first.stdout, first.stderr, second.stdout, second.stderr);

      expect(first.code).toBe(0);
      expect(first.report.lastStep).toMatchObject({ kind: "snapshotted", reason: "start", pairs: { resynced: 0, evicted: 0, failed: [] } });
      expect(first.report.lastStep.pairs.eligible).toBeGreaterThan(0);
      expect(first.report.lastStep.pairs.admitted).toBe(first.report.lastStep.pairs.eligible);
      expect(first.report.finalCheckpoint).toEqual(first.report.lastStep.checkpoint);

      expect(second.code).toBe(0);
      expect(second.report.lastStep).toMatchObject({ kind: "restored", reason: "start", cursor: first.report.finalCheckpoint });
      for (const run of [first, second]) expect(run.report.sent).toBeLessThanOrEqual(250);
      expect(integrity(join(cwd, "data/ETH.db"))).toEqual([{ integrity_check: "ok" }]);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 420_000);
});
