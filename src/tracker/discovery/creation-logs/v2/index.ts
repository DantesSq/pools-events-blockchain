import type { Address } from "viem";
import { resolveV2Venue, type V2Venue } from "@/pools/v2/protocols/registry";
import { decodePairCreated } from "@/pools/v2/protocols/univ2-events";
import type { DiscoveryDeployment } from "../../targets";
import type { RegistryRecord } from "../../types";
import { assertNever, normalizeAddress, type CreationLog, type DecodedCreation } from "../shared";

export function decodeV2Creation(deployment: DiscoveryDeployment, log: CreationLog): DecodedCreation {
  const venue = resolveV2Venue(deployment.target.protocol, deployment.target.chain);
  const { flavor } = venue.protocol;

  switch (flavor) {
    case "univ2":
    case "camelot":
      return decodeSinglePairCreation(deployment, venue, log);
    case "solidly":
      return decodeSolidlyCreation(deployment, venue, log);
    default: return assertNever(flavor);
  }
}

function matchesDerivedAddress(venue: V2Venue, token0: Address, token1: Address, pool: Address, stable?: boolean): boolean {
  if (venue.protocol.matchesPairAddress) {
    return venue.protocol.matchesPairAddress(venue.deployment, token0, token1, pool, stable);
  }
  return normalizeAddress(venue.protocol.pairAddress(venue.deployment, token0, token1, stable)) === pool;
}

function decodeSinglePairCreation(deployment: DiscoveryDeployment, venue: V2Venue, log: CreationLog): DecodedCreation {
  const decoded = venue.protocol.decodePairCreated
    ? venue.protocol.decodePairCreated(log, deployment.creationEvent.event)
    : (() => {
        const { token0, token1, pair, pairCount } = decodePairCreated(log, deployment.creationEvent.event);
        return { token0, token1, pool: pair, pairCount };
      })();
  return { pairCount: decoded.pairCount, record: uniV2PairRecord(deployment, venue, { token0: decoded.token0, token1: decoded.token1, pair: decoded.pool }, log.blockNumber) };
}

/** A single-pool-per-pair v2 (UniV2 or Camelot) pair as its registry record, once its address is the registered factory's CREATE2 of its tokens. */
export function uniV2PairRecord(
  deployment: DiscoveryDeployment,
  venue: V2Venue,
  created: { token0: Address; token1: Address; pair: Address },
  createdBlock: bigint,
): RegistryRecord {
  const { target } = deployment;
  const { token0, token1, pair } = created;
  if (normalizeAddress(venue.deployment.factory) !== target.sourceAddress) {
    throw new Error("Creation decoder requires the registered UniV2 factory");
  }
  if (!matchesDerivedAddress(venue, token0, token1, pair)) {
    throw new Error("PairCreated address differs from the registered CREATE2 derivation");
  }
  return creationRecord(target, pair, token0, token1, createdBlock);
}

/**
 * The record has no field for `stable`, and needs none (D71): the flag is in the CREATE2 salt, so
 * the tokens and the address give it back (`solidlyStableOf`).
 */
function decodeSolidlyCreation(deployment: DiscoveryDeployment, venue: V2Venue, log: CreationLog): DecodedCreation {
  const { target, creationEvent } = deployment;
  if (normalizeAddress(venue.deployment.factory) !== target.sourceAddress) {
    throw new Error("Creation decoder requires the registered Solidly factory");
  }
  if (!venue.protocol.decodePairCreated) {
    throw new Error(`Solidly protocol "${venue.protocol.id}" must declare decodePairCreated`);
  }
  const { token0, token1, stable, pool, pairCount } = venue.protocol.decodePairCreated(log, creationEvent.event);
  if (typeof stable !== "boolean") {
    throw new Error("Solidly creation event did not decode a boolean stable flag");
  }
  if (!matchesDerivedAddress(venue, token0, token1, pool, stable)) {
    throw new Error("PoolCreated address differs from the registered CREATE2 derivation");
  }
  return { pairCount, record: creationRecord(target, pool, token0, token1, log.blockNumber) };
}

function creationRecord(target: DiscoveryDeployment["target"], poolId: Address, token0: Address, token1: Address, createdBlock: bigint): RegistryRecord {
  return {
    chain: target.chain,
    family: "v2",
    protocol: target.protocol,
    sourceAddress: target.sourceAddress,
    poolId,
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
