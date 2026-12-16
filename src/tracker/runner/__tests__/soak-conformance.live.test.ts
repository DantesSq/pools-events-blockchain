import { describe, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BINANCE_SOURCE_ID } from "@/sources/types";
import { compareNewestCheckpoints, expectConformant } from "./checkpoint-conformance";
import { copyDatabases, root } from "./live-fixture";

/**
 * After a soak run of the runner on the real database: every family's newest checkpoint must equal
 * the chain at its block, as in the runner's live check, but no runner runs here. It reads a
 * disposable copy, so run it after the soak has stopped; a runner still writing would move the
 * checkpoints under it. Each family's snapshot block is taken as the oldest block its states hold.
 * TRACKER_TARGETS names the sources the run took its targets from (`cex` after `--cex-targets`,
 * `cex,bridges` with `--bridge-targets` too), comma-separated, `binance` by default: another source's stored rows would widen the pools compared.
 * Gate: TRACKER_LIVE=1; 5 minutes for the Binance list, more for the CEX one, at most 6,000 requests.
 */
const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const maxRequests = 6_000;
const targetSources = (process.env.TRACKER_TARGETS ?? BINANCE_SOURCE_ID).split(",");

live("soak conformance — live", () => {
  it("every family's newest checkpoint in the real database equals the chain at its block", async () => {
    const startedAt = Date.now();
    const cwd = copyDatabases("tracker-soak-conformance-");
    console.log(`[soak conformance] database copied in ${Math.round((Date.now() - startedAt) / 1000)} s`);
    const path = join(root, "data", `soak-conformance.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
    const report: Record<string, unknown> = { temporaryDatabases: true, maxRequests, targetSources };
    // a timed-out test never reaches `finally`, so the report is also saved as it goes
    const progress = setInterval(saveProgress, 60_000, path, report, startedAt);
    try {
      const checked = await compareNewestCheckpoints(cwd, { maxRequests, targetSources, report }).catch((error: unknown) => shortFailure(error, report));
      const { v2, v4, v3 } = checked;
      console.log(`[soak conformance] v2: ${v2.pairs} pairs at ${v2.cursor.number}, ${v2.changedByLogs} changed since ${v2.snapshotBlock}, ${v2.mismatches.length} mismatches. ` +
        `v4: ${v4.comparedPools} pools at ${v4.cursor.number}, ${v4.changedByLogs} changed since ${v4.snapshotBlock}, ${v4.mismatches.length} mismatches, ${v4.unread.length} unread. ` +
        `v3: ${v3.comparedPools} pools at ${v3.cursor.number}, ${v3.changedByLogs} changed since ${v3.snapshotBlock}, ${v3.mismatches.length} mismatches, ${v3.unread.length} unread, ` +
        `${v3.uninitialized.length} left out never initialized. ${checked.requests} requests; ${path}`);
      expectConformant(checked);
    } finally {
      clearInterval(progress);
      saveReport(path, report);
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 2_400_000);
});

function saveReport(path: string, report: Record<string, unknown>) {
  writeFileSync(path, JSON.stringify(report, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
}

/**
 * Without its `cause`: bun prints the whole chain, and viem's error holds the request body, about
 * 90,000 characters for one 256-call page. The message names every endpoint tried and the last failure.
 */
function shortFailure(error: unknown, report: Record<string, unknown>): never {
  const message = error instanceof Error ? error.message : String(error);
  report.failure = message;
  throw new Error(message);
}

function saveProgress(path: string, report: Record<string, unknown>, startedAt: number) {
  saveReport(path, report);
  const budget = report.conformanceBudget as { sent: number } | undefined;
  console.log(`[soak conformance] ${Math.round((Date.now() - startedAt) / 1000)} s: ${budget?.sent ?? 0} requests; ${path}`);
}
