import { venueTickSpacingFor } from "@/pools/v3/protocols/protocol";
import { v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import type { DiscoveryDeployment } from "../../targets";
import { normalizeAddress, type CreationLog, type DecodedCreation } from "../shared";

export function decodeV3Creation(deployment: DiscoveryDeployment, log: CreationLog): DecodedCreation {
  const { target } = deployment;
  const venue = v3VenueBySourceId(target.chain, target.sourceAddress);
  if (!venue) throw new Error("Creation decoder requires a registered v3 factory");
  const { protocol } = venue;

  const { token0, token1, pool, poolKey, tickSpacing } = protocol.decodePoolCreated(log);
  if (tickSpacing !== venueTickSpacingFor(venue, poolKey)) {
    throw new Error("PoolCreated tick spacing differs from the registered pool key");
  }
  if (normalizeAddress(protocol.poolAddress(venue.deployment, token0, token1, poolKey)) !== pool) {
    throw new Error("PoolCreated address differs from the registered CREATE2 derivation");
  }
  return {
    record: {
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
      createdBlock: log.blockNumber,
      source: "logs",
    },
  };
}
