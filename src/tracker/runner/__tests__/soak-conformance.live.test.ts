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
 * TRACKER_TARGETS names the sources the run took its targets from (`cex` after `--cex-targets`),
 * comma-separated, `binance` by default: another source's stored rows would widen the pools compared.
 * Gate: TRACKER_LIVE=1; 5 minutes for the Binance list, more for the CEX one, at most 6,000 requests.
 */
const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const maxRequests = 6_000;
const targetSources = (process.env.TRACKER_TARGETS ?? BINANCE_SOURCE_ID).split(",");

live("soak conformance — live", () => {
  it("every family's newest checkpoint in the real database equals the chain at its block", async () => {
    const cwd = copyDatabases("tracker-soak-conformance-");
    const path = join(root, "data", `soak-conformance.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`);
    const report: Record<string, unknown> = { temporaryDatabases: true, maxRequests, targetSources };
    try {
      const checked = await compareNewestCheckpoints(cwd, { maxRequests, targetSources, report });
      const { v2, v4, v3 } = checked;
      console.log(`[soak conformance] v2: ${v2.pairs} pairs at ${v2.cursor.number}, ${v2.changedByLogs} changed since ${v2.snapshotBlock}, ${v2.mismatches.length} mismatches. ` +
        `v4: ${v4.comparedPools} pools at ${v4.cursor.number}, ${v4.changedByLogs} changed since ${v4.snapshotBlock}, ${v4.mismatches.length} mismatches, ${v4.unread.length} unread. ` +
        `v3: ${v3.comparedPools} pools at ${v3.cursor.number}, ${v3.changedByLogs} changed since ${v3.snapshotBlock}, ${v3.mismatches.length} mismatches, ${v3.unread.length} unread, ` +
        `${v3.uninitialized.length} left out never initialized. ${checked.requests} requests; ${path}`);
      expectConformant(checked);
    } finally {
      writeFileSync(path, JSON.stringify(report, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 2_400_000);
});
