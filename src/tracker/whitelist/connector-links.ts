import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { BanList } from "@/sources/bans";
import { AUTO_CONNECTOR_SOURCE_ID } from "@/sources/types";
import type { TrackerDb } from "../db/open";
import { listPoolsTouching, type TokenPairPool } from "../db/repositories/pools";
import { stateFamilies } from "../runner/state-families";
import { streamIdOf } from "@/redis/publisher";
import { selectEligible, trackedTokens } from "../v2/selection";
import { v2StreamScope } from "../v2/state";
import { selectV3Eligible } from "../v3/selection";
import { v3StreamScope } from "../v3/state";
import { selectV4Eligible } from "../v4/selection";
import { v4StreamScope } from "../v4/state";
import type { EffectiveWhitelist } from "./manager";

export type Family = "v2" | "v3" | "v4";
export type FamilyPool = TokenPairPool & { family: Family };

/**
 * D59: the tokens one tracked pool from a target and one from a hub, neither listed nor denied,
 * with those pools, chosen by the tracker's own rules as if every such token were whitelisted:
 * - `targetLinks`: a target with a connector;
 * - `hubLinks`: a connector with a hub.
 * A token with a target link alone is no connector: without a hub link there is no route.
 */
export type ConnectorLinks = { connectors: Set<Address>; targetLinks: FamilyPool[]; hubLinks: FamilyPool[] };

export function connectorLinks(db: TrackerDb, config: ChainConfig, whitelist: EffectiveWhitelist, bans?: Pick<BanList, "pools">): ConnectorLinks {
  const touching = poolsTouching(db, config, targetsOf(whitelist));
  const outside = new Set<Address>();
  for (const pool of touching) {
    const other = otherSide(pool, whitelist, "target");
    if (other && !whitelist.tokens.has(other) && !whitelist.denied.has(other)) outside.add(other);
  }
  const probe = withConnectors(whitelist, outside);
  const hubLinked = eligiblePools(poolsTouching(db, config, outside), probe, config, bans)
    .filter((pool) => otherSide(pool, whitelist, "hub") !== undefined && outside.has(otherSide(pool, whitelist, "hub")!));
  const withHub = new Set(hubLinked.map((pool) => otherSide(pool, whitelist, "hub")!));
  const targetLinks = eligiblePools(touching, probe, config, bans).filter((pool) => withHub.has(otherSide(pool, whitelist, "target")!));
  const connectors = new Set(targetLinks.map((pool) => otherSide(pool, whitelist, "target")!));
  return { connectors, targetLinks, hubLinks: hubLinked.filter((pool) => connectors.has(otherSide(pool, whitelist, "hub")!)) };
}

export function targetsOf(whitelist: EffectiveWhitelist): Address[] {
  return [...whitelist.tokens.values()].filter(({ role, aliasOf }) => role === "target" && !aliasOf).map(({ address }) => address);
}

/** The whitelist with these tokens added as connectors, as the tracker would hold them. */
export function withConnectors(whitelist: EffectiveWhitelist, connectors: Iterable<Address>): EffectiveWhitelist {
  const tokens = new Map(whitelist.tokens);
  for (const address of connectors) tokens.set(address, { address, role: "connector", sources: [AUTO_CONNECTOR_SOURCE_ID] });
  return { tokens, denied: whitelist.denied };
}

/** The pool's token across from one whose role is `role`; undefined when neither or both have it. */
export function otherSide(pool: Pick<TokenPairPool, "token0" | "token1">, whitelist: EffectiveWhitelist, role: "target" | "hub"): Address | undefined {
  const first = whitelist.tokens.get(pool.token0)?.role === role;
  const second = whitelist.tokens.get(pool.token1)?.role === role;
  if (first === second) return undefined;
  return first ? pool.token1 : pool.token0;
}

/** Every family's registry pools with either token in `tokens`. */
export function poolsTouching(db: TrackerDb, config: ChainConfig, tokens: Iterable<Address>): FamilyPool[] {
  const list = [...tokens];
  return familiesOf(config).flatMap((family) => listPoolsTouching(db, { chain: config.chain, family }, list).map((pool) => ({ ...pool, family })));
}

/** The pools the tracker would follow under this whitelist, by each family's own rule, the ban list's left out (D65). */
export function eligiblePools(pools: readonly FamilyPool[], whitelist: EffectiveWhitelist, config: ChainConfig, bans?: Pick<BanList, "pools">): FamilyPool[] {
  const { v4 } = stateFamilies(config.chain, { v4: true, v3: true });
  const { chain } = config;
  const v2 = selectEligible(pools.filter(({ family }) => family === "v2"), trackedTokens(whitelist), bans?.pools(streamIdOf(v2StreamScope(chain))));
  const v3 = selectV3Eligible(pools.filter(({ family }) => family === "v3"), whitelist, chain, bans?.pools(streamIdOf(v3StreamScope(chain))));
  const v4Pools = pools.filter(({ family }) => family === "v4");
  // the registry holds lowercase addresses, the deployment a checksummed one
  const managers = v4.map(({ poolManager }) => poolManager.toLowerCase() as Address);
  const v4Ids = new Set(managers.flatMap((manager) => [...selectV4Eligible(v4Pools, whitelist, manager, bans?.pools(streamIdOf(v4StreamScope(chain, manager)))).keys()]));
  return pools.filter(({ family, poolId }) => family === "v2" ? v2.has(poolId) : family === "v3" ? v3.has(poolId) : v4Ids.has(poolId));
}

function familiesOf(config: ChainConfig): Family[] {
  const { v4, v3 } = stateFamilies(config.chain, { v4: true, v3: true });
  return ["v2", ...(v3 ? ["v3" as const] : []), ...(v4.length > 0 ? ["v4" as const] : [])];
}
