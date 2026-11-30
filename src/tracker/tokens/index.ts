import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import { NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import type { TrackerDb } from "../db/open";
import { listTokens, storeTokens } from "../db/repositories/tokens";
import type { BlockRef } from "../discovery/types";
import type { RpcPool } from "../providers/pool";
import { readTokenMetadata, type TokenMetadata } from "./read";

export type { TokenMetadata } from "./read";

/** two calls each: the 256 calls an endpoint without a measured limit has been shown to answer */
const TOKENS_PER_READ = 128;

export type TokenCatalogOptions = {
  db: TrackerDb;
  pool: RpcPool;
  config: Pick<ChainConfig, "chain" | "multicall3" | "wrappedNative">;
};

/**
 * Decimals and symbols of the whitelisted tokens, read from the chain once and kept in the
 * database: neither changes. A token that does not answer is remembered until the next start only,
 * as an exchange may list a contract before it is deployed.
 */
export class TokenCatalog {
  private readonly options: TokenCatalogOptions;
  private readonly known: Map<Address, TokenMetadata>;
  private readonly silent = new Set<Address>();

  constructor(options: TokenCatalogOptions) {
    const { db, config } = options;
    this.options = options;
    this.known = listTokens(db, config.chain);
    // the native currency is not a contract; it is its wrapped token one to one
    this.known.set(NATIVE_CURRENCY, { decimals: config.wrappedNative.decimals, symbol: config.wrappedNative.symbol });
  }

  get(token: Address): TokenMetadata | undefined {
    return this.known.get(token);
  }

  get size(): number {
    return this.known.size;
  }

  get unreadable(): Address[] {
    return [...this.silent];
  }

  /** Reads what is not known yet, and stores each read before the next: a failed one costs only itself. */
  async update(tokens: Iterable<Address>, at: Readonly<BlockRef>): Promise<{ found: number; unreadable: number }> {
    const { db, pool, config } = this.options;
    const missing = [...tokens].filter((token) => !this.known.has(token) && !this.silent.has(token));
    let found = 0;
    let unreadable = 0;

    for (let from = 0; from < missing.length; from += TOKENS_PER_READ) {
      const reads = await readTokenMetadata(pool, config.multicall3, missing.slice(from, from + TOKENS_PER_READ), at);
      storeTokens(db, config.chain, reads.found);
      for (const [token, metadata] of reads.found) this.known.set(token, metadata);
      for (const token of reads.unreadable) this.silent.add(token);
      found += reads.found.size;
      unreadable += reads.unreadable.length;
    }
    return { found, unreadable };
  }
}
