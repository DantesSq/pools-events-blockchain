import { describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareNewestCheckpoints, expectConformant } from "./checkpoint-conformance";
import { copyDatabases, dropCheckpoints, integrity, root, runTracker } from "./live-fixture";

/**
 * The runner end to end on real data, v2, v4 and v3 together: a snapshot run, then a restarted run
 * that restores every family's checkpoint, replays the logs after it and follows the head until its
 * time budget stops it. Every pair in the final v2 checkpoint must equal `getReserves` at that
 * checkpoint's block, and every pool in the final v4 and v3 checkpoints must equal StateView or its
 * own contract at its block, band tick by band tick. The eligible v3 pools the checkpoint does not
 * hold must all be ones never initialized (D43). Both runs take Binance's listed tokens as targets.
 * Gate: TRACKER_LIVE=1; disposable database copies; about 30 minutes, at most 4,300 requests.
 */
const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const flags = ["ETH", "--binance-targets"];
const snapshotRun = { requests: 1_200, seconds: 600 };
const followRun = { requests: 1_600, seconds: 900 };
const conformanceRequests = 1_500;
// if the Binance list did not load, only the manual list's few pools are tracked: not worth the long run
const minPairs = 500;
const minPools = 5_000;
const minV3Pools = 1_000;

function requestsByMethod(report: { endpoints: { requestsByMethod: Record<string, number> }[] }) {
  const totals: Record<string, number> = {};
  for (const endpoint of report.endpoints) {
    for (const [method, count] of Object.entries(endpoint.requestsByMethod)) totals[method] = (totals[method] ?? 0) + count;
  }
  return totals;
}

live("runner conformance, v2, v4 and v3 — live", () => {
  it("state replayed from logs across a restart equals the chain at each family's final checkpoint", async () => {
    const cwd = copyDatabases("tracker-conformance-");
    const path = join(root, "data", `runner-conformance.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
    // filled stage by stage and written however the test ends, so a failure keeps what was measured
    const report: Record<string, unknown> = { temporaryDatabases: true };
    try {
      // the real database holds the checkpoints of earlier runs; this test starts every family from a snapshot
      dropCheckpoints(cwd);
      const first = await runTracker(cwd, [...flags, "--once", `--max-requests=${snapshotRun.requests}`, `--max-seconds=${snapshotRun.seconds}`], (snapshotRun.seconds + 30) * 1000);
      report.snapshotRun = first.report;
      if (first.code !== 0) console.error(first.stdout, first.stderr);
      expect(first.code).toBe(0);
      expect(first.report.lastStep.kind).toBe("snapshotted");
      expect(first.report.lastStep.pairs.admitted).toBeGreaterThan(minPairs);
      expect(first.report.lastV4Steps[0].step.kind).toBe("snapshotted");
      expect(first.report.lastV4Steps[0].pools).toBeGreaterThan(minPools);
      expect(first.report.lastV3Step.step.kind).toBe("snapshotted");
      expect(first.report.lastV3Step.pools).toBeGreaterThan(minV3Pools);

      const second = await runTracker(cwd, [...flags, `--max-requests=${followRun.requests}`, `--max-seconds=${followRun.seconds}`], (followRun.seconds + 30) * 1000);
      report.followRun = second.report;
      report.failedCycles = { snapshotRun: first.report.failedCycles, followRun: second.report?.failedCycles, lastError: second.report?.lastCycleError ?? first.report.lastCycleError };
      if (second.report?.status !== "stopped") console.error(second.stdout, second.stderr);
      expect(second.report.status).toBe("stopped");
      expect(second.stdout).toContain("cycle 1: v2 restored");
      expect(second.stdout).toContain("cycle 1: v4 restored");
      expect(second.stdout).toContain("cycle 1: v3 restored");

      const snapshotBlocks = {
        v2: BigInt(first.report.lastStep.cursor.number),
        v4: BigInt(first.report.lastV4Steps[0].step.cursor.number),
        v3: BigInt(first.report.lastV3Step.step.cursor.number),
      };
      const checked = await compareNewestCheckpoints(cwd, { maxRequests: conformanceRequests, snapshotBlocks, report });
      const { v2, v4, v3 } = checked;
      const blocksFollowed = v2.cursor.number - snapshotBlocks.v2;
      report.requests = { snapshotRun: first.report.sent, followRun: second.report.sent, followRunCycles: second.report.cycles,
        followRunPerBlock: Number((second.report.sent / Number(blocksFollowed)).toFixed(2)),
        snapshotRunByMethod: requestsByMethod(first.report), followRunByMethod: requestsByMethod(second.report) };
      console.log(`[runner conformance] v2: ${v2.pairs} pairs at ${v2.cursor.number} (${blocksFollowed} blocks after the snapshot), ${v2.changedByLogs} changed by Sync, ${v2.mismatches.length} mismatches. ` +
        `v4: ${v4.comparedPools} pools at ${v4.cursor.number}, ${v4.changedByLogs} changed by logs, ${v4.mismatches.length} mismatches, ${v4.unread.length} unread, checkpoint ${(v4.checkpointBytes / 1e6).toFixed(1)} MB. ` +
        `v3: ${v3.comparedPools} pools at ${v3.cursor.number}, ${v3.changedByLogs} changed by logs, ${v3.mismatches.length} mismatches, ${v3.unread.length} unread, ` +
        `${v3.uninitialized.length} left out never initialized, checkpoint ${(v3.checkpointBytes / 1e6).toFixed(1)} MB. ` +
        `Requests: snapshot run ${first.report.sent}, follow run ${second.report.sent} over ${second.report.cycles} cycles, conformance ${checked.requests}; ` +
        `failed cycles ${first.report.failedCycles} + ${second.report.failedCycles}; ${path}`);

      // the newest checkpoint of each family is the one the follow run saved on its way out
      expect({ number: String(v2.cursor.number), hash: v2.cursor.hash }).toEqual(second.report.finalCheckpoint);
      expect({ number: String(v4.cursor.number), hash: v4.cursor.hash }).toEqual(second.report.finalV4Checkpoints[0].cursor);
      expect({ number: String(v3.cursor.number), hash: v3.cursor.hash }).toEqual(second.report.finalV3Checkpoint);
      expectConformant(checked);
      expect(integrity(join(cwd, "data/ETH.db"))).toEqual([{ integrity_check: "ok" }]);
    } finally {
      writeFileSync(path, JSON.stringify(report, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      rmSync(cwd, { recursive: true, force: true });
    }
  }, (snapshotRun.seconds + followRun.seconds + 600) * 1000);
});
