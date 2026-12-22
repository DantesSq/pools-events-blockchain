import type { AlgebraPoolCreated } from "@/pools/algebra/core/types";
import type { AlgebraVenue } from "@/pools/algebra/protocols/protocol";
import { algebraVenueBySourceId } from "@/pools/algebra/protocols/registry";
import type { DiscoveryDeployment } from "../../targets";
import type { RegistryRecord } from "../../types";
import { normalizeAddress, type CreationLog, type DecodedCreation } from "../shared";

export function decodeAlgebraCreation(deployment: DiscoveryDeployment, log: CreationLog): DecodedCreation {
  const venue = registeredAlgebraVenue(deployment);
  return { record: algebraPoolRecord(deployment, venue, venue.protocol.decodePoolCreated(log), log.blockNumber) };
}

export function registeredAlgebraVenue(deployment: DiscoveryDeployment): AlgebraVenue {
  const venue = algebraVenueBySourceId(deployment.target.chain, deployment.target.sourceAddress);
  if (!venue) throw new Error("Creation decoder requires a registered algebra factory");
  return venue;
}

/**
 * An Algebra pool as its registry record, verified against the registered CREATE2 derivation
 * (`poolDeployer`, `initCodeHash`, `keccak256(abi.encode(token0, token1))`).
 *
 * Unlike Uniswap V3, Algebra's `Pool` creation event carries neither `fee` nor `tickSpacing`
 * (both are mutable on-chain and read live in `readAlgebraSnapshot`), so both are `null` here.
 */
export function algebraPoolRecord(
  deployment: DiscoveryDeployment,
  venue: AlgebraVenue,
  created: AlgebraPoolCreated,
  createdBlock: bigint,
): RegistryRecord {
  const { target } = deployment;
  const { protocol } = venue;
  const { token0, token1, pool } = created;
  if (normalizeAddress(protocol.poolAddress(venue.deployment, token0, token1)) !== pool) {
    throw new Error("Algebra Pool address differs from the registered CREATE2 derivation");
  }
  return {
    chain: target.chain,
    family: "algebra",
    protocol: target.protocol,
    sourceAddress: target.sourceAddress,
    poolId: pool,
    token0,
    token1,
    fee: null,
    tickSpacing: null,
    hooks: null,
    hookFlags: null,
    isDynamicFee: null,
    hookClass: null,
    createdBlock,
    source: "logs",
  };
}
