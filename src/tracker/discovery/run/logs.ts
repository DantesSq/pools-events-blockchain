import { recordCoverage } from "../../db/repositories/coverage";
import { deleteCursor, setCursor } from "../../db/repositories/cursors";
import { countDiscoveryDiscrepancies, flagDiscoveryDiscrepancies, upsertPools } from "../../db/repositories/pools";
import type { BlockOrderedSource } from "../types";
import type { DiscoveryRunOptions, DiscoveryRunResult, PreparedRun } from "./types";
import { validateLogPage } from "./validate-page";

export async function runLogs(options: DiscoveryRunOptions, source: BlockOrderedSource, prepared: PreparedRun): Promise<DiscoveryRunResult> {
  const { db, target, onPage, verify, fromIndexer = false, log = console } = options;
  const { pin, parked, gaps, coverageStream, logCoverageStream, pinStream, result } = prepared;
  const firstGap = gaps[0];

  if (!parked) setCursor(db, pinStream, pin);
  if (firstGap) result.from = firstGap.from;
  // A fully scanned parked run must still recheck its pin and final verification after a crash.
  else await source.checkPin(pin);

  for (const gap of gaps) {
    await source.checkPin(pin);
    let next = gap.from;
    while (next <= gap.to) {
      const page = await source.page({ from: next, to: gap.to, pin });
      const range = validateLogPage(page, target, { from: next, to: gap.to });
      result.pages++;
      result.seen += page.records.length + page.rejected;
      result.rejected += page.rejected;
      if (page.rejected > 0) return { ...result, status: "incomplete", flagged: countDiscoveryDiscrepancies(db, target) };

      const committed = db.transaction(() => {
        const flagged = target.family !== "v2" ? flagDiscoveryDiscrepancies(db, target, range, page.records) : [];
        const inserted = upsertPools(db, page.records);
        recordCoverage(db, coverageStream, range);
        if (!fromIndexer) recordCoverage(db, logCoverageStream, range);
        return { inserted, flagged };
      })();
      result.inserted += committed.inserted;
      for (const id of committed.flagged) log.warn(`[discovery] ${coverageStream}: registry discrepancy ${id}; retained and flagged`);
      next = range.to + 1n;
      onPage?.({ pages: result.pages, seen: result.seen, cursor: page.cursor });
    }
  }

  result.flagged = countDiscoveryDiscrepancies(db, target);
  if ((verify && !await verify(pin)) || result.flagged > 0) return { ...result, status: "unverified" };
  deleteCursor(db, pinStream);
  return { ...result, status: firstGap ? "completed" : "up-to-date" };
}
