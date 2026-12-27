import type { NormalizedChain } from "@/types/chains";
import type { V3Deployment } from "../core/types";
import type { V3Protocol, V3Venue } from "./protocol";
import { AERODROME_SLIPSTREAM } from "./aerodrome/protocol";
import { AGNI_V3 } from "./agni/protocol";
import { FLUXION_V3 } from "./fluxion/protocol";
import { KAYEN_V3 } from "./kayen/protocol";
import { KUBLERX_V3 } from "./kublerx/protocol";
import { PANCAKESWAP_V3 } from "./pancakeswap/protocol";
import { RAMSES_V2_CL, RAMSES_V3 } from "./ramses/protocol";
import { SUSHISWAP_V3 } from "./sushiswap/protocol";
import { UNISWAP_V3 } from "./uniswap/protocol";

/**
 * Every v3 fork this layer knows about.
 *
 * Registering a protocol here is the LAST step of adding one
 *
 * Keys are dexIds from the repo's existing vocabulary (see connectors/dex/discovery/dex-registry),
 * so a DexScreener `dexId` can be looked up directly. Note `aerodrome` here means Slipstream, its
 * concentrated-liquidity product — Aerodrome's Solidly-style volatile/stable pairs are a v2 shape
 * and live under `pools/v2` instead. DexScreener labels both "aerodrome".
 */
// export const V3_PROTOCOLS = {
//   uniswap: UNISWAP_V3
// } as const satisfies Record<string, V3Protocol>;
export const V3_PROTOCOLS: readonly V3Protocol[] = [UNISWAP_V3, SUSHISWAP_V3, PANCAKESWAP_V3, RAMSES_V2_CL, RAMSES_V3, KAYEN_V3, AGNI_V3, FLUXION_V3, KUBLERX_V3, AERODROME_SLIPSTREAM];

// V3Venue lives next to the accessors that interpret it (venuePoolKeys / venueTickSpacingFor);
// re-exported here so no import site had to move.
export type { V3Venue } from "./protocol";

/**
 * Described-but-NOT-registered deployments: the candidate lane.
 *
 * A candidate is visible to the conformance suite (via `allV3ConformanceVenues`) and to nothing
 * else — `buildFactoryIndex`, admission and the bulk adapters never see it, so its pools stay in
 * quarantine while every conformance gate runs against the real deployment descriptor. Promotion
 * is then a two-line change: move the deployment into its protocol's `chains` entry and delete it
 * here. An explicit test asserts no candidate's factory ever appears in the factory index.
 */
export const V3_CANDIDATE_VENUES: readonly V3Venue[] = [
];

export function getV3Protocol(id: string): V3Protocol {
  const protocol = V3_PROTOCOLS.find(p=>p.id === id);

  if (!protocol) {
    throw new Error(`unknown v3 protocol "${id}" — known: ${Object.keys(V3_PROTOCOLS).join(", ")}`);
  }
  return protocol;
}

/** `resolveV3Venue`'s core, taking the protocol id — the seam that lets a test exercise the
 *  ambiguity branch with a synthetic two-deployment protocol before any real one exists. */
export function resolveV3Venue(id: string, chain: NormalizedChain): V3Venue {
  const protocol = getV3Protocol(id)

  const deployments = protocol.chains[chain];
  if (!deployments) {
    throw new Error(
      `${protocol.id} v3 is not deployed on ${chain} in this registry — ` +
        `available: ${Object.keys(protocol.chains).join(", ") || "none"}`
    );
  }
  if (deployments.length > 1) {
    throw new Error(
      `${protocol.id} v3 has ${deployments.length} deployments on ${chain} — ` +
        `(protocol, chain) does not name one. Factories: ` +
        `${deployments.map((d) => d.factory).join(", ")}. ` +
        `Resolve by canonical factory with v3VenueBySourceId(chain, sourceId).`
    );
  }
  return { protocol, deployment: deployments[0]! };
}

/**
 * THE production resolver: canonical source id -> venue.
 *
 * Keyed on (chain, lowercased canonical FACTORY) — factory role only, never the deployer, because
 * `canonicalSourceId` is by definition `deployment.factory` (see `cache/sources.ts`). Chain is
 * part of the key because factory addresses genuinely collide across chains: PancakeSwap's V3
 * factory is the same address on BASE and BSC.
 *
 * EXACTLY-ONE semantics, fail closed: zero matches -> null; one -> the venue; MORE than one ->
 * null, never "first wins". Two registered deployments sharing one (chain, factory) is a registry
 * corruption — a separate uniqueness test forbids it — and resolving through corruption would
 * price pools against an arbitrarily-ordered sibling.
 *
 * Returns null rather than throwing: every caller has a safe fail-closed answer (skip the pool,
 * count it, fall back to dynamic cadence).
 *
 * `venues` is the test/staging seam; production omits it and gets the registered registry.
 */
export function v3VenueBySourceId(
  chain: NormalizedChain,
  sourceId: string,
  venues: readonly V3Venue[] = allV3Venues()
): V3Venue | null {
  const wanted = sourceId.toLowerCase();
  const matches = venues.filter(
    (v) => v.deployment.chain === chain && v.deployment.factory.toLowerCase() === wanted
  );
  return matches.length === 1 ? matches[0]! : null;
}

/** Every (protocol, deployment) pair — every deployment of every chain, flattened. */
export function allV3Venues(): V3Venue[] {
  return Object.values(V3_PROTOCOLS).flatMap((protocol) =>
    Object.values(protocol.chains).flatMap((deployments) =>
      deployments.map((deployment) => ({ protocol, deployment }))
    )
  );
}

/**
 * A name unique per DEPLOYMENT, for test titles and fixture matching. `${id}/${chain}` alone
 * collides the moment a protocol ships a second same-chain generation.
 */
export function v3VenueKey(venue: V3Venue): string {
  return `${venue.protocol.id}/${venue.deployment.chain}#${venue.deployment.factory.toLowerCase()}`;
}
