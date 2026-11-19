import type { Address } from "viem";
import type { DiscoveryDeployment } from "../../discovery/targets";
import type { BlockRef, RegistryRecord } from "../../discovery/types";
import { discoveryLogStreamId, discoveryStreamId } from "../../discovery/run/streams";
import { findGaps } from "../../logs/intervals";
import type { TrackerDb } from "../open";
import { countCensusPools, countUndatedCensusPools, listCensusPools, type StoredCensusPool } from "./census";
import { getCoverage, recordCoverage } from "./coverage";
import { getCursor } from "./cursors";
import { countPools, fillCreatedBlocks, upsertPools } from "./pools";

export type CensusImportResult = {
  /** `incremental` inserted only rows created after the registry's coverage; `full` walked the whole factory */
  mode: "incremental" | "full";
  inserted: number;
  /** registry rows that had no creation block and received the census's */
  dated: number;
  /** registry rows whose stored creation block differs from the census's; left untouched */
  disagreeing: RegistryRecord["poolId"][];
};

/** Project a completed census into a registered factory. A census row still undated stays undated here. */
export function importV2Census(options: {
  db: TrackerDb;
  census: TrackerDb;
  deployment: DiscoveryDeployment;
  pin: BlockRef;
  onChainCount: bigint;
}): CensusImportResult {
  const { db, census, deployment, pin, onChainCount } = options;
  const { target, deployBlock } = deployment;
  if (target.family !== "v2") throw new Error("V2 census import requires a v2 deployment");
  const coverage = getCoverage(census, "census:v2:pair-created");
  if (getCursor(census, "census:v2:pair-created:pin") ||
    findGaps(coverage, { from: deployBlock, to: pin.number }).length ||
    coverage.some((range) => range.to > pin.number)) {
    throw new Error("Census must be complete exactly through the verified pin before import");
  }
  const factory = target.sourceAddress as Address;
  const censusCount = countCensusPools(census, factory);
  if (BigInt(censusCount) !== onChainCount) {
    throw new Error(`${target.protocol}: census count ${censusCount} differs from pinned factory count ${onChainCount}`);
  }

  return db.transaction(() => {
    const registryCoverage = getCoverage(db, discoveryStreamId(target)).find((range) => range.from <= deployBlock);
    // Undated rows have no block to filter by; only a full walk can reach them.
    const incremental = registryCoverage !== undefined && countUndatedCensusPools(census, factory) === 0;
    let result = incremental
      ? project(db, target, listCensusPools(census, factory, registryCoverage.to), "incremental")
      : project(db, target, listCensusPools(census, factory), "full");
    // A registry that fell behind for any other reason repairs itself instead of stopping the runner.
    if (result.mode === "incremental" && BigInt(countPools(db, target)) !== onChainCount) {
      const repaired = project(db, target, listCensusPools(census, factory), "full");
      result = { ...repaired, inserted: result.inserted + repaired.inserted };
    }
    // Undated rows cannot support historical counts; this check is at the census pin.
    if (BigInt(countPools(db, target)) !== onChainCount) throw new Error(`${target.protocol}: registry contains pools outside the census`);
    recordCoverage(db, discoveryStreamId(target), { from: deployBlock, to: pin.number });
    recordCoverage(db, discoveryLogStreamId(target), { from: deployBlock, to: pin.number });
    return result;
  })();
}

function project(
  db: TrackerDb,
  target: DiscoveryDeployment["target"],
  pools: readonly StoredCensusPool[],
  mode: CensusImportResult["mode"]
): CensusImportResult {
  const records: RegistryRecord[] = pools.map((pool) => ({
    ...target, poolId: pool.pair, token0: pool.token0, token1: pool.token1,
    fee: null, tickSpacing: null, hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null,
    createdBlock: pool.blockNumber, source: "logs",
  }));
  const inserted = upsertPools(db, records);
  const { filled, disagreeing } = fillCreatedBlocks(db, target, pools.flatMap((pool) =>
    pool.blockNumber === null ? [] : [{ poolId: pool.pair, createdBlock: pool.blockNumber }]));
  return { mode, inserted, dated: filled, disagreeing };
}
