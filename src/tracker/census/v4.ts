import { INITIALIZE_EVENT } from "@/pools/v4/core/events";
import { allV4Venues } from "@/pools/v4/protocols/registry";
import { commitV4CensusPage, type V4CensusPool } from "../db/repositories/census-v4";
import { normalizeAddress } from "../discovery/creation-logs/shared";
import { decodeInitialize } from "../discovery/creation-logs/v4/initialize";
import { runCreationCensus, type CensusOptions, type CensusResult } from "./scan";

/**
 * Collect Initialize candidates across all emitters. Derive and verify every PoolId, including topics[1].
 * Metadata and scanned ranges are durable; chain identity comes from the dedicated database file.
 * An unknown manager remains a candidate even when its event and pool key are internally consistent.
 */
export function runV4Discovery(options: CensusOptions): Promise<CensusResult> {
  return runCreationCensus<V4CensusPool>(options, {
    streamId: "census:v4:initialize", event: INITIALIZE_EVENT, emitterLabel: "manager",
    knownEmitters: new Set(allV4Venues().filter((venue) => venue.deployment.chain === options.config.chain)
      .map((venue) => normalizeAddress(venue.deployment.poolManager))),
    decode: (log) => ({ manager: normalizeAddress(log.address), ...decodeInitialize(log) }),
    identity: (pool) => ({ emitter: pool.manager, id: pool.poolId }),
    // The verified ID commits to every pool-key field; hook classification is derived from that key.
    same: (a, b) => a.poolId === b.poolId,
    commit: commitV4CensusPage,
  });
}
