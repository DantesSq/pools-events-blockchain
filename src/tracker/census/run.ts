import { allV2Venues } from "@/pools/v2/protocols/registry";
import { UNIV2_PAIR_CREATED_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { commitCensusPage, type CensusPool } from "../db/repositories/census";
import { normalizeAddress } from "../discovery/creation-logs/shared";
import { decodePairCreated } from "@/pools/v2/protocols/univ2-events";
import { runCreationCensus, type CensusOptions, type CensusResult } from "./scan";

export type V2DiscoveryResult = CensusResult;

/**
 * Collect UniV2 candidates from every emitter: factory/pair/token tuples, creation position, coverage.
 * Solidly uses a different event. Unknown candidates are not verified deployments; the first claim wins.
 * Known-factory conflicts stop the page. A parked pin resumes only its missing ranges after a crash.
 */
export function runV2Discovery(options: CensusOptions): Promise<V2DiscoveryResult> {
  return runCreationCensus<CensusPool>(options, {
    streamId: "census:v2:pair-created", event: UNIV2_PAIR_CREATED_EVENT, emitterLabel: "factory",
    knownEmitters: new Set(allV2Venues().filter((venue) => venue.deployment.chain === options.config.chain)
      .map((venue) => normalizeAddress(venue.deployment.factory))),
    decode(log) {
      const { pair, token0, token1 } = decodePairCreated(log);
      return { factory: normalizeAddress(log.address), pair, token0, token1, blockNumber: log.blockNumber, logIndex: log.logIndex };
    },
    identity: (pool) => ({ emitter: pool.factory, id: pool.pair }),
    same: (a, b) => a.token0 === b.token0 && a.token1 === b.token1,
    commit: commitCensusPage,
  });
}
