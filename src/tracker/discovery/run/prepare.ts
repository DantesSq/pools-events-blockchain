import { getCoverage } from "../../db/repositories/coverage";
import { getCursor } from "../../db/repositories/cursors";
import { findGaps } from "../../logs/intervals";
import { discoveryStreamId, discoveryLogStreamId, discoveryPinStreamId } from "./streams";
import type { DiscoveryRunOptions, DiscoveryRunResult, PreparedRun } from "./types";

export async function prepareRun(options: DiscoveryRunOptions): Promise<PreparedRun> {
  const { db, source, target, deployBlock, rescan = false, verify } = options;
  const blockOrdered = source.id === "logs";
  if (rescan && (!blockOrdered || options.fromIndexer)) throw new Error("Rescan requires a log discovery source on the chain's own endpoints");
  if (blockOrdered && target.family === "v2" && !verify) throw new Error("V2 log discovery requires a final registry count check");

  const coverageStream = discoveryStreamId(target);
  const logCoverageStream = discoveryLogStreamId(target);
  const pinStream = discoveryPinStreamId(target, source.id);
  const parked = getCursor(db, pinStream);
  const pin = parked ?? await source.pin();
  const result: DiscoveryRunResult = {
    status: "completed",
    pin,
    from: deployBlock,
    resumed: parked !== null,
    pages: 0,
    seen: 0,
    inserted: 0,
    rejected: 0,
    flagged: 0,
  };
  const gaps = findGaps(getCoverage(db, rescan ? logCoverageStream : coverageStream), { from: deployBlock, to: pin.number });

  return { pin, parked, gaps, coverageStream, logCoverageStream, pinStream, result };
}
