import type { NormalizedChain } from "@/types/chains";
import type { V4Deployment } from "../core/types";
import type { V4Protocol } from "./protocol";
import { UNISWAP_V4 } from "./uniswap/protocol";

/**
 * Every v4 protocol this layer knows about.
 *
 * Registering a protocol here is the LAST step of adding one, and it is also what enrols it in
 * the conformance suite — that suite iterates `allV4Venues()`, so a new entry is automatically
 * checked against the chain for code presence, lens→manager binding and quoter binding. There is
 * no way to add a protocol and forget to test it.
 *
 * Ids are dexIds from the repo's existing vocabulary. Pancake Infinity and the other v4-alikes
 * will be SEPARATE entries when they arrive — different singleton, different periphery, different
 * poolId namespace (see `protocol.ts`).
 */
export const V4_PROTOCOLS: readonly V4Protocol[] = [UNISWAP_V4];

/** A protocol paired with ONE of its chain deployments — what every reader call needs. */
export interface V4Venue {
  protocol: V4Protocol;
  deployment: V4Deployment;
}

/**
 * Resolve (protocolId, chain) to everything needed to talk to it — the SINGLE-deployment
 * convenience, with v3's exact semantics.
 *
 * Throws rather than returning undefined, and names what IS deployed: a missing deployment is
 * almost always a typo or an unported chain. ALSO throws when the pair is AMBIGUOUS — a protocol
 * with two same-chain deployments has no "the" deployment, and silently taking the first would
 * key every read to whichever entry happens to be declared first. Production code resolves by
 * canonical manager instead: `v4VenueBySourceId`.
 */
export function resolveV4Venue(id: string, chain: NormalizedChain): V4Venue {
  const protocol = V4_PROTOCOLS.find((p) => p.id === id);
  if (!protocol) {
    throw new Error(
      `unknown v4 protocol "${id}" — known: ${V4_PROTOCOLS.map((p) => p.id).join(", ")}`
    );
  }
  const deployments = protocol.chains[chain];
  if (!deployments) {
    throw new Error(
      `${protocol.id} v4 is not deployed on ${chain} in this registry — ` +
        `available: ${Object.keys(protocol.chains).join(", ") || "none"}`
    );
  }
  if (deployments.length > 1) {
    throw new Error(
      `${protocol.id} v4 has ${deployments.length} deployments on ${chain} — ` +
        `(protocol, chain) does not name one. Managers: ` +
        `${deployments.map((d) => d.poolManager).join(", ")}. ` +
        `Resolve by canonical manager with v4VenueBySourceId(chain, sourceId).`
    );
  }
  return { protocol, deployment: deployments[0]! };
}

/** Every (protocol, deployment) pair — every deployment of every chain, flattened. */
export function allV4Venues(): V4Venue[] {
  return V4_PROTOCOLS.flatMap((protocol) =>
    Object.values(protocol.chains).flatMap((deployments) =>
      deployments.map((deployment) => ({ protocol, deployment }))
    )
  );
}

const indexKey = (chain: NormalizedChain, manager: string) => `${chain}:${manager.toLowerCase()}`;

/**
 * Every (chain, POOL MANAGER) the registry knows. THROWS on a collision at build: two registered
 * deployments sharing one (chain, manager) is registry corruption — the same poolId namespace
 * claimed twice — and resolving through corruption would price pools against an arbitrarily-
 * ordered sibling. Chain is part of the key because manager addresses can collide across chains
 * (the same deployer/nonce trick that gives v3 its cross-chain factory collisions).
 *
 * Built fresh on demand, exactly as v3's factory index is: no import-order hazard, no stale copy,
 * and the venue list is injectable so a test can exercise the collision branch before any real
 * one exists.
 */
export function buildV4ManagerIndex(
  venues: readonly V4Venue[] = allV4Venues()
): Map<string, V4Venue> {
  const index = new Map<string, V4Venue>();
  for (const venue of venues) {
    const key = indexKey(venue.deployment.chain, venue.deployment.poolManager);
    const existing = index.get(key);
    if (existing) {
      throw new Error(
        `v4 registry corruption: (${venue.deployment.chain}, ${venue.deployment.poolManager}) ` +
          `is claimed by both "${existing.protocol.id}" and "${venue.protocol.id}" — ` +
          `one PoolManager cannot belong to two protocols`
      );
    }
    index.set(key, venue);
  }
  return index;
}

/**
 * THE production resolver: canonical source id -> venue.
 *
 * `sourceId` is the POOL MANAGER address, lowercased wherever it is used as a key — the singleton
 * every pool lives in and the emitter of every log. EXACTLY-ONE semantics, fail closed: zero
 * matches -> null (safe for every caller: skip the pool, count it); a (chain, manager) collision
 * throws in `buildV4ManagerIndex` before any lookup can be served from it.
 */
export function v4VenueBySourceId(
  chain: NormalizedChain,
  sourceId: string,
  venues: readonly V4Venue[] = allV4Venues()
): V4Venue | null {
  return buildV4ManagerIndex(venues).get(indexKey(chain, sourceId)) ?? null;
}

/**
 * The float path's convenience: "the" v4 deployment on a chain, in today's single-protocol world.
 *
 * Null when no protocol declares the chain — the float path skips v4 pools there, exactly as it
 * did when the chain config carried no stateView (CITREA / HYPEREVM work that way). THROWS the
 * moment two deployments claim one chain: at that point "the" deployment stops existing and every
 * caller of this function must move to `v4VenueBySourceId` — picking one silently would read one
 * protocol's poolIds through another's lens.
 */
export function v4DeploymentFor(chain: NormalizedChain): V4Deployment | null {
  const matches = allV4Venues().filter((v) => v.deployment.chain === chain);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(
      `${matches.length} v4 deployments declare ${chain} ` +
        `(${matches.map((v) => `${v.protocol.id}#${v.deployment.poolManager}`).join(", ")}) — ` +
        `"the" deployment does not exist; resolve by manager with v4VenueBySourceId`
    );
  }
  return matches[0]!.deployment;
}

/**
 * A name unique per DEPLOYMENT, for test titles and fixture matching. `${id}/${chain}` alone
 * collides the moment a protocol ships a second same-chain generation.
 */
export function v4VenueKey(venue: V4Venue): string {
  return `${venue.protocol.id}/${venue.deployment.chain}#${venue.deployment.poolManager.toLowerCase()}`;
}
