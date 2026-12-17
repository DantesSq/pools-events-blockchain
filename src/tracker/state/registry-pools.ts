import type { Address } from "viem";
import type { TrackerDb } from "../db/open";
import { listPoolsByTokens, listPoolsByTokensSince, registryVersion, tokenPairPool, type PoolScope, type TokenPairPool } from "../db/repositories/pools";
import type { TipPools } from "../discovery/tip-pools";

/**
 * One family's pools between whitelisted tokens: the registry's, as `listPoolsByTokens` gives them,
 * and the new ones `tip` holds until discovery commits them (D53). Every step asks, and that query
 * reads every pool of the family, seconds a cycle on the VPS (D52), so it runs only for another
 * token set. Pools are only ever added: after that, only the rows added since are read.
 */
export class RegistryPools {
  private readonly db: TrackerDb;
  private readonly scope: Pick<PoolScope, "chain" | "family">;
  private readonly tip: Pick<TipPools, "pools"> | undefined;
  private tokens: string | undefined;
  private version = 0;
  private stored = new Map<string, TokenPairPool>();

  constructor(db: TrackerDb, scope: Pick<PoolScope, "chain" | "family">, tip?: Pick<TipPools, "pools">) {
    this.db = db;
    this.scope = scope;
    this.tip = tip;
  }

  byTokens(tokens: Iterable<Address>): readonly TokenPairPool[] {
    const list = [...new Set([...tokens].map((token) => token.toLowerCase() as Address))].sort();
    this.refresh(list);
    const listed = new Set(list);
    const tip = (this.tip?.pools(this.scope.family) ?? []).filter((record) => record.chain === this.scope.chain &&
      listed.has(record.token0) && listed.has(record.token1) && !this.stored.has(poolKey(record)));
    return [...this.stored.values(), ...tip.map(tokenPairPool)];
  }

  private refresh(list: readonly Address[]): void {
    const tokens = list.join(",");
    // Read before the rows: one that another process adds in between is read twice, never missed.
    const version = registryVersion(this.db);
    if (tokens !== this.tokens) {
      this.stored = new Map(listPoolsByTokens(this.db, this.scope, list).map((pool) => [poolKey(pool), pool]));
    } else if (version !== this.version) {
      for (const pool of listPoolsByTokensSince(this.db, this.scope, list, this.version)) this.stored.set(poolKey(pool), pool);
    }
    this.tokens = tokens;
    this.version = version;
  }
}

/** A v4 id is unique only under its PoolManager. */
function poolKey({ sourceAddress, poolId }: Pick<TokenPairPool, "sourceAddress" | "poolId">): string {
  return `${sourceAddress}:${poolId}`;
}
