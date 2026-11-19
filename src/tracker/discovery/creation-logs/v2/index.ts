import { resolveV2Venue, type V2Venue } from "@/pools/v2/protocols/registry";
import type { DiscoveryDeployment } from "../../targets";
import { assertNever, normalizeAddress, type CreationLog, type DecodedCreation } from "../shared";
import { decodePairCreated } from "@/pools/v2/protocols/univ2-events";

export function decodeV2Creation(deployment: DiscoveryDeployment, log: CreationLog): DecodedCreation {
  const venue = resolveV2Venue(deployment.target.protocol, deployment.target.chain);
  const { flavor } = venue.protocol;

  switch (flavor) {
    case "univ2": return decodeUniV2Creation(deployment, venue, log);
    case "solidly": throw new Error("Solidly creation logs are not supported yet");
    default: return assertNever(flavor);
  }
}

function decodeUniV2Creation(deployment: DiscoveryDeployment, venue: V2Venue, log: CreationLog): DecodedCreation {
  const { target, creationEvent } = deployment;
  if (normalizeAddress(venue.deployment.factory) !== target.sourceAddress) {
    throw new Error("Creation decoder requires the registered UniV2 factory");
  }
  const { token0, token1, pair, pairCount } = decodePairCreated(log, creationEvent.event);
  if (normalizeAddress(venue.protocol.pairAddress(venue.deployment, token0, token1)) !== pair) {
    throw new Error("PairCreated address differs from the registered CREATE2 derivation");
  }
  return {
    pairCount,
    record: {
      chain: target.chain,
      family: "v2",
      protocol: target.protocol,
      sourceAddress: target.sourceAddress,
      poolId: pair,
      token0,
      token1,
      fee: null,
      tickSpacing: null,
      hooks: null,
      hookFlags: null,
      isDynamicFee: null,
      hookClass: null,
      createdBlock: log.blockNumber,
      source: "logs",
    },
  };
}
