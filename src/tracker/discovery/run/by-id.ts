import { recordCoverage } from "../../db/repositories/coverage";
import { deleteCursor, setCursor } from "../../db/repositories/cursors";
import { maxPoolId, upsertPools } from "../../db/repositories/pools";
import type { IdOrderedSource } from "../types";
import type { DiscoveryRunOptions, DiscoveryRunResult, PreparedRun } from "./types";

export async function runById(options: DiscoveryRunOptions, source: IdOrderedSource, prepared: PreparedRun): Promise<DiscoveryRunResult> {
  const { db, target, onPage, verify } = options;
  const { pin, parked, gaps, coverageStream, pinStream, result } = prepared;
  const firstGap = gaps[0];
  if (!firstGap) {
    deleteCursor(db, pinStream);
    return { ...result, status: "up-to-date" };
  }

  // ID ordering requires scanning from the first gap to the pin; upserts absorb covered overlaps.
  result.from = firstGap.from;
  if (!parked) setCursor(db, pinStream, pin);
  const scope = { chain: target.chain, family: target.family, sourceAddress: target.sourceAddress };
  let after = parked ? maxPoolId(db, scope, source.id, result.from) ?? undefined : undefined;

  for (;;) {
    const page = await source.page({ from: result.from, pin, after });
    if (!page) break;
    result.inserted += upsertPools(db, page.records);
    result.pages += 1;
    result.seen += page.records.length + page.rejected;
    result.rejected += page.rejected;
    onPage?.({ pages: result.pages, seen: result.seen, cursor: page.cursor });
    if (page.last) break;
    after = page.cursor;
  }

  // Rejections expose holes directly; final verification also catches silently omitted rows.
  if (result.rejected > 0) result.status = "incomplete";
  else if (verify && !(await verify(pin))) result.status = "unverified";

  db.transaction(() => {
    if (result.status === "completed") recordCoverage(db, coverageStream, { from: result.from, to: pin.number });
    // A repaired run must verify again at the same pin before claiming coverage.
    if (result.status !== "unverified") deleteCursor(db, pinStream);
  })();
  return result;
}
