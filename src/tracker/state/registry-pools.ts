import type { Address } from "viem";
import type { TrackerDb } from "../db/open";
import { listPoolsByTokens, registryVersion, tokenPairPool, type PoolScope, type TokenPairPool } from "../db/repositories/pools";
import type { TipPools } from "../discovery/tip-pools";

/**
 * One family's pools between whitelisted tokens: the registry's, as `listPoolsByTokens` gives them,
 * and the new ones `tip` holds until discovery commits them (D53). The registry is read again only
 * when the answer can differ: the token set changed or a pool was added. Every step asks, and the
 * query reads every pool of the family, seconds a cycle on the VPS (D52).
 */
export class RegistryPools {
  private readonly db: TrackerDb;
  private readonly scope: Pick<PoolScope, "chain" | "family">;
  private readonly tip: Pick<TipPools, "pools"> | undefined;
  private key: string | undefined;
  private pools: readonly TokenPairPool[] = [];

  constructor(db: TrackerDb, scope: Pick<PoolScope, "chain" | "family">, tip?: Pick<TipPools, "pools">) {
    this.db = db;
    this.scope = scope;
    this.tip = tip;
  }

  byTokens(tokens: Iterable<Address>): readonly TokenPairPool[] {
    const list = [...new Set([...tokens].map((token) => token.toLowerCase() as Address))].sort();
    const listed = new Set(list);
    const tip = (this.tip?.pools(this.scope.family) ?? [])
      .filter((record) => record.chain === this.scope.chain && listed.has(record.token0) && listed.has(record.token1));
    const key = `${registryVersion(this.db)}:${list.join(",")}:${tip.map(({ poolId }) => poolId).join(",")}`;
    if (key !== this.key) {
      const stored = listPoolsByTokens(this.db, this.scope, list);
      const storedIds = new Set(stored.map(({ sourceAddress, poolId }) => `${sourceAddress}:${poolId}`));
      this.pools = [...stored, ...tip.filter(({ sourceAddress, poolId }) => !storedIds.has(`${sourceAddress}:${poolId}`)).map(tokenPairPool)];
      this.key = key;
    }
    return this.pools;
  }
}
