import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "@/tracker/db/open";
import type { TokenPairPool } from "@/tracker/db/repositories/pools";
import { connectorLinks, eligiblePools, otherSide, poolsTouching, targetsOf, type ConnectorLinks, type FamilyPool } from "@/tracker/whitelist/connector-links";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";

/** The connectors' links (D59), and `direct`: the pools between a target and a hub, followed today. */
export type Candidates = ConnectorLinks & { direct: FamilyPool[] };

export function findCandidates(db: TrackerDb, config: ChainConfig, whitelist: EffectiveWhitelist): Candidates {
  const direct = eligiblePools(poolsTouching(db, config, targetsOf(whitelist)), whitelist, config)
    .filter((pool) => whitelist.tokens.get(otherSide(pool, whitelist, "target")!)?.role === "hub");
  return { ...connectorLinks(db, config, whitelist), direct };
}

/** The pools between the wrapped native currency, or the native one in v4, and a stablecoin hub, followed today. */
export function nativeStablePools(db: TrackerDb, config: ChainConfig, whitelist: EffectiveWhitelist): FamilyPool[] {
  const natives = [...whitelist.tokens.values()].filter(({ address, aliasOf }) => aliasOf !== undefined || address === wrappedNative(config)).map(({ address }) => address);
  const stables = new Set([...whitelist.tokens.values()].filter(({ role, stablecoin }) => role === "hub" && stablecoin).map(({ address }) => address));
  return eligiblePools(poolsTouching(db, config, natives), whitelist, config).filter(({ token0, token1 }) =>
    (natives.includes(token0) && stables.has(token1)) || (natives.includes(token1) && stables.has(token0)));
}

export function wrappedNative(config: ChainConfig): Address {
  return config.wrappedNative.address.toLowerCase() as Address;
}

/** One pool's key across families and PoolManagers. */
export function poolKey(pool: Pick<FamilyPool, "family" | "sourceAddress" | "poolId">): string {
  return `${pool.family}:${pool.sourceAddress}:${pool.poolId}`;
}

/** The target of a pool with one target and one token that is not a target. */
export function targetOf(pool: Pick<TokenPairPool, "token0" | "token1">, whitelist: EffectiveWhitelist): Address {
  return otherSide(pool, whitelist, "target") === pool.token0 ? pool.token1 : pool.token0;
}
