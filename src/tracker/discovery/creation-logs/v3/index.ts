import { venueTickSpacingFor, type V3PoolCreated, type V3Venue } from "@/pools/v3/protocols/protocol";
import { v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import type { DiscoveryDeployment } from "../../targets";
import type { RegistryRecord } from "../../types";
import { normalizeAddress, type CreationLog, type DecodedCreation } from "../shared";

export function decodeV3Creation(deployment: DiscoveryDeployment, log: CreationLog): DecodedCreation {
  const venue = registeredV3Venue(deployment);
  return { record: v3PoolRecord(deployment, venue, venue.protocol.decodePoolCreated(log), log.blockNumber) };
}

export function registeredV3Venue(deployment: DiscoveryDeployment): V3Venue {
  const venue = v3VenueBySourceId(deployment.target.chain, deployment.target.sourceAddress);
  if (!venue) throw new Error("Creation decoder requires a registered v3 factory");
  return venue;
}

/** A v3 pool as its registry record, once its spacing is its tier's and its address the registered CREATE2: a log's pool, or one somebody else read. */
export function v3PoolRecord(deployment: DiscoveryDeployment, venue: V3Venue, created: V3PoolCreated, createdBlock: bigint): RegistryRecord {
  const { target } = deployment;
  const { protocol } = venue;
  const { token0, token1, pool, poolKey, tickSpacing } = created;
  if (tickSpacing !== venueTickSpacingFor(venue, poolKey)) {
    throw new Error("PoolCreated tick spacing differs from the registered pool key");
  }
  if (normalizeAddress(protocol.poolAddress(venue.deployment, token0, token1, poolKey)) !== pool) {
    throw new Error("PoolCreated address differs from the registered CREATE2 derivation");
  }
  return {
    chain: target.chain,
    family: "v3",
    protocol: target.protocol,
    sourceAddress: target.sourceAddress,
    poolId: pool,
    token0,
    token1,
    fee: protocol.feeIsDynamic ? null : poolKey,
    tickSpacing,
    hooks: null,
    hookFlags: null,
    isDynamicFee: null,
    hookClass: null,
    createdBlock,
    source: "logs",
  };
}
