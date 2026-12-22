import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import { CAMELOT_V3, CAMELOT_V4 } from "./camelot/protocol";
import { QUICKSWAP_V3 } from "./quickswap/protocol";
import type { AlgebraProtocol, AlgebraVenue } from "./protocol";

export const ALGEBRA_PROTOCOLS = {
  "camelot-v3": CAMELOT_V3,
  "camelot-v4": CAMELOT_V4,
  "quickswap-v3": QUICKSWAP_V3,
} as const satisfies Record<string, AlgebraProtocol>;

export type AlgebraProtocolId = keyof typeof ALGEBRA_PROTOCOLS;

export function isAlgebraProtocolId(id: string): id is AlgebraProtocolId {
  return Object.prototype.hasOwnProperty.call(ALGEBRA_PROTOCOLS, id);
}

export function getAlgebraProtocol(id: AlgebraProtocolId): AlgebraProtocol {
  return ALGEBRA_PROTOCOLS[id];
}

export function resolveAlgebraVenue(protocolId: string, chain: NormalizedChain): AlgebraVenue {
  if (!isAlgebraProtocolId(protocolId)) {
    throw new Error(`Unknown Algebra protocol "${protocolId}" — registered: ${Object.keys(ALGEBRA_PROTOCOLS).join(", ")}`);
  }
  const protocol = ALGEBRA_PROTOCOLS[protocolId];
  const deployment = protocol.deployments[chain];
  if (!deployment) {
    throw new Error(`Algebra protocol "${protocolId}" is not deployed on ${chain}`);
  }
  return { protocol, deployment };
}

export function allAlgebraVenues(): AlgebraVenue[] {
  const venues: AlgebraVenue[] = [];
  for (const protocol of Object.values(ALGEBRA_PROTOCOLS)) {
    for (const deployment of Object.values(protocol.deployments)) {
      if (deployment) venues.push({ protocol, deployment });
    }
  }
  return venues;
}

export function algebraVenueBySourceId(chain: NormalizedChain, factory: Address): AlgebraVenue | null {
  const needle = factory.toLowerCase();
  for (const protocol of Object.values(ALGEBRA_PROTOCOLS)) {
    const deployment = protocol.deployments[chain];
    if (deployment && deployment.factory.toLowerCase() === needle) {
      return { protocol, deployment };
    }
  }
  return null;
}
