import type { Address } from "viem";
import type { TrackerDb } from "../db/open";
import { listPoolsByTokens, registryVersion, type PoolScope, type TokenPairPool } from "../db/repositories/pools";

/**
 * One family's registry pools between whitelisted tokens, as `listPoolsByTokens` gives them, read
 * again only when the answer can differ: the token set changed or a pool was added. Every step
 * asks, and the query reads every pool of the family, seconds a cycle on the VPS (D52).
 */
export class RegistryPools {
  private readonly db: TrackerDb;
  private readonly scope: Pick<PoolScope, "chain" | "family">;
  private key: string | undefined;
  private pools: readonly TokenPairPool[] = [];

  constructor(db: TrackerDb, scope: Pick<PoolScope, "chain" | "family">) {
    this.db = db;
    this.scope = scope;
  }

  byTokens(tokens: Iterable<Address>): readonly TokenPairPool[] {
    const list = [...new Set([...tokens].map((token) => token.toLowerCase() as Address))].sort();
    const key = `${registryVersion(this.db)}:${list.join(",")}`;
    if (key !== this.key) {
      this.pools = listPoolsByTokens(this.db, this.scope, list);
      this.key = key;
    }
    return this.pools;
  }
}
