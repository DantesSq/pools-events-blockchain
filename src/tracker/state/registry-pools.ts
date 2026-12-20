import type { Address } from "viem";
import type { TrackerDb } from "../db/open";
import { listPoolsBetween, listPoolsByTokens, listPoolsByTokensSince, registryVersion, tokenPairPool, tokensOnMorePoolsThan,
  type PoolScope, type TokenPairPool } from "../db/repositories/pools";
import type { TipPools } from "../discovery/tip-pools";

/**
 * A token newly in the set on more of the chain's pools than this has the family walked instead.
 * Its pools are read one by one through the token index, about 30 µs each on BASE's 13 GB registry
 * (298,097 in 10 s on a laptop, 2026-12-20), where the walk reads a family's rows in their order.
 * Five tokens are above it on BASE and none on ARBITRUM, and a hub joins at the start alone. The
 * limit is one token's: many joining at once are not added up.
 */
export const WALK_ABOVE_POOLS = 100_000;

/**
 * One family's pools between whitelisted tokens: the registry's, as `listPoolsByTokens` gives them,
 * and the new ones `tip` holds until discovery commits them (D53). Every step asks, and that query
 * reads every pool of the family, seconds on the VPS (D52) and 20 s for BASE's v4, so it runs for
 * the first token set alone. After it the answer is kept up from what changed (D82): the pools of
 * the tokens newly in the set, read through the token indexes, without those of the tokens that
 * left, and with the rows added since, as pools are only ever added.
 */
export class RegistryPools {
  private readonly db: TrackerDb;
  private readonly scope: Pick<PoolScope, "chain" | "family">;
  private readonly tip: Pick<TipPools, "pools"> | undefined;
  private readonly walkAbovePools: number;
  private tokens: ReadonlySet<Address> | undefined;
  private version = 0;
  private stored = new Map<string, TokenPairPool>();

  constructor(db: TrackerDb, scope: Pick<PoolScope, "chain" | "family">, tip?: Pick<TipPools, "pools">, walkAbovePools = WALK_ABOVE_POOLS) {
    this.db = db;
    this.scope = scope;
    this.tip = tip;
    this.walkAbovePools = walkAbovePools;
  }

  byTokens(tokens: Iterable<Address>): readonly TokenPairPool[] {
    const listed = new Set([...tokens].map((token) => token.toLowerCase() as Address));
    this.refresh(listed);
    const tip = (this.tip?.pools(this.scope.family) ?? []).filter((record) => record.chain === this.scope.chain &&
      listed.has(record.token0) && listed.has(record.token1) && !this.stored.has(poolKey(record)));
    return [...this.stored.values(), ...tip.map(tokenPairPool)];
  }

  private refresh(listed: ReadonlySet<Address>): void {
    // Read before the rows: one that another process adds in between is read twice, never missed.
    const version = registryVersion(this.db);
    const before = this.tokens;
    const joined = before ? [...listed].filter((token) => !before.has(token)) : [];
    if (!before || this.walksFor(joined)) {
      this.stored = new Map(listPoolsByTokens(this.db, this.scope, listed).map((pool) => [poolKey(pool), pool]));
    } else {
      if (before.size + joined.length !== listed.size) this.dropUnlisted(listed);
      // both reads when both moved: the rows since are searched for every listed token, a joined one's pools at any age
      if (version !== this.version) this.keep(listPoolsByTokensSince(this.db, this.scope, listed, this.version));
      if (joined.length > 0) this.keep(listPoolsBetween(this.db, this.scope, joined, listed));
    }
    this.tokens = listed;
    this.version = version;
  }

  private walksFor(joined: readonly Address[]): boolean {
    return joined.length > 0 && tokensOnMorePoolsThan(this.db, this.scope.chain, joined, this.walkAbovePools).length > 0;
  }

  private keep(pools: readonly TokenPairPool[]): void {
    for (const pool of pools) this.stored.set(poolKey(pool), pool);
  }

  private dropUnlisted(listed: ReadonlySet<Address>): void {
    for (const [key, { token0, token1 }] of this.stored) {
      if (!listed.has(token0) || !listed.has(token1)) this.stored.delete(key);
    }
  }
}

/** A v4 id is unique only under its PoolManager. */
function poolKey({ sourceAddress, poolId }: Pick<TokenPairPool, "sourceAddress" | "poolId">): string {
  return `${sourceAddress}:${poolId}`;
}
