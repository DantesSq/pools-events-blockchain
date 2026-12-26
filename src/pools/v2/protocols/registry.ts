import type { NormalizedChain } from "@/types/chains";
import type { V2Deployment } from "../core/types";
import type { V2Protocol } from "./protocol";
import { AERODROME_V2 } from "./aerodrome/protocol";
import { CAMELOT_V2 } from "./camelot/protocol";
import { KAYEN_V2 } from "./kayen/protocol";
import { PANCAKESWAP_V2 } from "./pancakeswap/protocol";
import { QUICKSWAP_V2 } from "./quickswap/protocol";
import { RAMSES_V2 } from "./ramses/protocol";
import { SUSHISWAP_V2 } from "./sushiswap/protocol";
import { UNISWAP_V2 } from "./uniswap/protocol";

/**
 * Every constant-product fork this layer knows about.
 *
 * Registering a protocol here is the LAST step of adding one, and it is also what enrols it in the
 * conformance suite — that suite iterates this object, so a new entry is automatically checked
 * against the chain for CREATE2 round-trips, address liveness, and a fee that reproduces its own
 * router's `getAmountsOut`. There is no way to add a protocol and forget to test it.
 *
 * Keys are dexIds from the repo's existing vocabulary (see `connectors/dex/discovery/dex-registry`),
 * so a DexScreener `dexId` can be looked up directly.
 */
export const V2_PROTOCOLS = {
  uniswap: UNISWAP_V2,
  pancakeswap: PANCAKESWAP_V2,
  sushiswap: SUSHISWAP_V2,
  aerodrome: AERODROME_V2,
  quickswap: QUICKSWAP_V2,
  camelot: CAMELOT_V2,
  ramses: RAMSES_V2,
  kayen: KAYEN_V2,
} as const satisfies Record<string, V2Protocol>;

export type V2ProtocolId = keyof typeof V2_PROTOCOLS;

/** A protocol paired with one of its chain deployments — what every reader/writer call needs. */
export interface V2Venue {
  protocol: V2Protocol;
  deployment: V2Deployment;
}

export function isV2ProtocolId(id: string): id is V2ProtocolId {
  return id in V2_PROTOCOLS;
}

export function getV2Protocol(id: string): V2Protocol {
  const protocol = (V2_PROTOCOLS as Record<string, V2Protocol>)[id];
  if (!protocol) {
    throw new Error(`unknown v2 protocol "${id}" — known: ${Object.keys(V2_PROTOCOLS).join(", ")}`);
  }
  return protocol;
}

/**
 * Resolve (protocol, chain) to everything needed to talk to it.
 *
 * Throws rather than returning undefined, and names what IS deployed. The realistic mistake this
 * catches is not a typo: PancakeSwap has a v3 on BASE but no v2, and Aerodrome exists only on BASE,
 * so "this fork is on this chain" is a genuinely wrong assumption that a silent undefined would
 * carry several calls further — against a live wallet.
 */
export function resolveV2Venue(id: string, chain: NormalizedChain): V2Venue {
  const protocol = getV2Protocol(id);
  const deployment = protocol.chains[chain];
  if (!deployment) {
    throw new Error(
      `${protocol.id} v2 is not deployed on ${chain} in this registry — ` +
        `available: ${Object.keys(protocol.chains).join(", ") || "none"}`
    );
  }
  return { protocol, deployment };
}

/** Every (protocol, deployment) pair — the conformance suite's table. */
export function allV2Venues(): V2Venue[] {
  return Object.values(V2_PROTOCOLS).flatMap((protocol) =>
    Object.values(protocol.chains).map((deployment) => ({ protocol, deployment }))
  );
}

/** Convenience for the Solidly branch, which is the only place `stable` is ever meaningful. */
export function isSolidly(venue: V2Venue): boolean {
  return venue.protocol.flavor === "solidly";
}
