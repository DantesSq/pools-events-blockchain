import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "@/tracker/db/open";
import { listPoolsTouching, type TokenPairPool } from "@/tracker/db/repositories/pools";
import { stateFamilies } from "@/tracker/runner/state-families";
import { selectEligible, trackedTokens } from "@/tracker/v2/selection";
import { selectV3Eligible } from "@/tracker/v3/selection";
import { selectV4Eligible } from "@/tracker/v4/selection";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";

export type Family = "v2" | "v3" | "v4";
export type ProbePool = TokenPairPool & { family: Family };

/**
 * The pools a connector would bring in, chosen by the tracker's own rules as if every candidate
 * were whitelisted:
 * - `direct`: a target with a hub, followed today;
 * - `targetLinks`: a target with a candidate X, a token the whitelist neither holds nor denies;
 * - `hubLinks`: a candidate with a hub.
 * A candidate is kept only with both links: without a hub link there is no route.
 */
export type Candidates = { connectors: Set<Address>; direct: ProbePool[]; targetLinks: ProbePool[]; hubLinks: ProbePool[] };

export function findCandidates(db: TrackerDb, config: ChainConfig, whitelist: EffectiveWhitelist): Candidates {
  const targets = [...whitelist.tokens.values()].filter(({ role, aliasOf }) => role === "target" && !aliasOf).map(({ address }) => address);
  const touching = poolsTouching(db, config, targets);
  const outside = new Set<Address>();
  for (const pool of touching) {
    const other = otherSide(pool, whitelist, "target");
    if (other && !whitelist.tokens.has(other) && !whitelist.denied.has(other)) outside.add(other);
  }
  const probe = withConnectors(whitelist, outside);
  const hubLinked = eligiblePools(poolsTouching(db, config, outside), probe, config)
    .filter((pool) => otherSide(pool, whitelist, "hub") !== undefined && outside.has(otherSide(pool, whitelist, "hub")!));
  const withHub = new Set(hubLinked.map((pool) => otherSide(pool, whitelist, "hub")!));
  const targetLinks = eligiblePools(touching, probe, config).filter((pool) => withHub.has(otherSide(pool, whitelist, "target")!));
  const connectors = new Set(targetLinks.map((pool) => otherSide(pool, whitelist, "target")!));
  return {
    connectors,
    direct: eligiblePools(touching, whitelist, config).filter((pool) => whitelist.tokens.get(otherSide(pool, whitelist, "target")!)?.role === "hub"),
    targetLinks,
    hubLinks: hubLinked.filter((pool) => connectors.has(otherSide(pool, whitelist, "hub")!)),
  };
}

/** The pools between the wrapped native currency, or the native one in v4, and a stablecoin hub, followed today. */
export function nativeStablePools(db: TrackerDb, config: ChainConfig, whitelist: EffectiveWhitelist): ProbePool[] {
  const natives = [...whitelist.tokens.values()].filter(({ address, aliasOf }) => aliasOf !== undefined || address === wrappedNative(config)).map(({ address }) => address);
  const stables = new Set([...whitelist.tokens.values()].filter(({ role, stablecoin }) => role === "hub" && stablecoin).map(({ address }) => address));
  return eligiblePools(poolsTouching(db, config, natives), whitelist, config).filter(({ token0, token1 }) =>
    (natives.includes(token0) && stables.has(token1)) || (natives.includes(token1) && stables.has(token0)));
}

export function wrappedNative(config: ChainConfig): Address {
  return config.wrappedNative.address.toLowerCase() as Address;
}

/** One pool's key across families and PoolManagers. */
export function poolKey(pool: Pick<ProbePool, "family" | "sourceAddress" | "poolId">): string {
  return `${pool.family}:${pool.sourceAddress}:${pool.poolId}`;
}

/** The whitelist with these tokens added as connectors, as the tracker would hold them. */
export function withConnectors(whitelist: EffectiveWhitelist, connectors: Iterable<Address>): EffectiveWhitelist {
  const tokens = new Map(whitelist.tokens);
  for (const address of connectors) tokens.set(address, { address, role: "connector", sources: ["connectors-probe"] });
  return { tokens, denied: whitelist.denied };
}

/** The pool's token across from one whose role is `role`; undefined when neither or both have it. */
export function otherSide(pool: Pick<TokenPairPool, "token0" | "token1">, whitelist: EffectiveWhitelist, role: "target" | "hub"): Address | undefined {
  const first = whitelist.tokens.get(pool.token0)?.role === role;
  const second = whitelist.tokens.get(pool.token1)?.role === role;
  if (first === second) return undefined;
  return first ? pool.token1 : pool.token0;
}

/** The target of a pool with one target and one token that is not a target. */
export function targetOf(pool: Pick<TokenPairPool, "token0" | "token1">, whitelist: EffectiveWhitelist): Address {
  return otherSide(pool, whitelist, "target") === pool.token0 ? pool.token1 : pool.token0;
}

function poolsTouching(db: TrackerDb, config: ChainConfig, tokens: Iterable<Address>): ProbePool[] {
  const list = [...tokens];
  return familiesOf(config).flatMap((family) => listPoolsTouching(db, { chain: config.chain, family }, list).map((pool) => ({ ...pool, family })));
}

/** The pools the tracker would follow under this whitelist, by each family's own rule. */
function eligiblePools(pools: readonly ProbePool[], whitelist: EffectiveWhitelist, config: ChainConfig): ProbePool[] {
  const { v4 } = stateFamilies(config.chain, { v4: true, v3: true });
  const v2 = selectEligible(pools.filter(({ family }) => family === "v2"), trackedTokens(whitelist));
  const v3 = selectV3Eligible(pools.filter(({ family }) => family === "v3"), whitelist, config.chain);
  const v4Pools = pools.filter(({ family }) => family === "v4");
  // the registry holds lowercase addresses, the deployment a checksummed one
  const v4Ids = new Set(v4.flatMap(({ poolManager }) => [...selectV4Eligible(v4Pools, whitelist, poolManager.toLowerCase() as Address).keys()]));
  return pools.filter(({ family, poolId }) => family === "v2" ? v2.has(poolId) : family === "v3" ? v3.has(poolId) : v4Ids.has(poolId));
}

function familiesOf(config: ChainConfig): Family[] {
  const { v4, v3 } = stateFamilies(config.chain, { v4: true, v3: true });
  return ["v2", ...(v3 ? ["v3" as const] : []), ...(v4.length > 0 ? ["v4" as const] : [])];
}
