import type { Address } from "viem";
import type { TrackerDb } from "../db/open";
import { listPoolsBetween, listPoolsByTokens, listPoolsByTokensSince, registryVersion, tokenPairPool, tokensOnMorePoolsThan,
  type PoolScope, type TokenPairPool } from "../db/repositories/pools";
import { readRegistryCopy, registryRowKey, saveRegistryCopy } from "../db/repositories/registry-copies";
import type { TipPools } from "../discovery/tip-pools";

/**
 * A token newly in the set on more of the chain's pools than this has the family walked instead.
 * Its pools are read one by one through the token index, about 30 µs each on BASE's 13 GB registry
 * (298,097 in 10 s on a laptop, 2026-12-20), where the walk reads a family's rows in their order.
 * Five tokens are above it on BASE and none on ARBITRUM, and a hub joins at the start alone. The
 * limit is one token's: many joining at once are not added up.
 */
export const WALK_ABOVE_POOLS = 100_000;

export type RegistryPoolsOptions = {
  /** the file of every pool: the tracker's own, or the registry's on a chain with `separateRegistry` */
  registry: TrackerDb;
  scope: Pick<PoolScope, "chain" | "family">;
  tip?: Pick<TipPools, "pools">;
  /** the tracker's file when the registry is apart (D82): it keeps a copy of the answer, which a start reads instead of walking */
  copy?: TrackerDb;
  walkAbovePools?: number;
  log?: Pick<Console, "warn">;
};

/**
 * One family's pools between whitelisted tokens: the registry's, as `listPoolsByTokens` gives them,
 * and the new ones `tip` holds until discovery commits them (D53). Every step asks, and that query
 * reads every pool of the family, seconds on the VPS (D52) and 20 s for BASE's v4, so it runs for
 * the first token set alone. After it the answer is kept up from what changed (D82): the pools of
 * the tokens newly in the set, read through the token indexes, without those of the tokens that
 * left, and with the rows added since, as pools are only ever added. With `copy` even the first set
 * is read from the copy, and the registry only for what changed since the copy was saved.
 */
export class RegistryPools {
  private readonly registry: TrackerDb;
  private readonly copy: TrackerDb | undefined;
  private readonly scope: Pick<PoolScope, "chain" | "family">;
  private readonly tip: Pick<TipPools, "pools"> | undefined;
  private readonly walkAbovePools: number;
  private readonly log: Pick<Console, "warn">;
  private tokens: ReadonlySet<Address> | undefined;
  private version = 0;
  private stored = new Map<string, TokenPairPool>();

  constructor(options: RegistryPoolsOptions) {
    this.registry = options.registry;
    this.copy = options.copy;
    this.scope = options.scope;
    this.tip = options.tip;
    this.walkAbovePools = options.walkAbovePools ?? WALK_ABOVE_POOLS;
    this.log = options.log ?? console;
  }

  byTokens(tokens: Iterable<Address>): readonly TokenPairPool[] {
    const listed = new Set([...tokens].map((token) => token.toLowerCase() as Address));
    if (this.tokens === undefined && this.copy) this.restore(this.copy);
    this.refresh(listed);
    const tip = (this.tip?.pools(this.scope.family) ?? []).filter((record) => record.chain === this.scope.chain &&
      listed.has(record.token0) && listed.has(record.token1) && !this.stored.has(poolKey(record)));
    return [...this.stored.values(), ...tip.map(tokenPairPool)];
  }

  /** Takes up the copy as if this instance had read it, so the refresh reads only what changed since. */
  private restore(copy: TrackerDb): void {
    const copied = readRegistryCopy(copy, this.scope);
    if (!copied) return;
    if (registryRowKey(this.registry, copied.version) !== copied.versionPool) {
      this.log.warn(`[registry] ${this.scope.chain} ${this.scope.family}: the registry holds another pool at row ${copied.version} than when it was copied (a VACUUM renumbers rows), so it is walked again`);
      return;
    }
    this.stored = new Map(listPoolsByTokens(copy, this.scope, copied.tokens).map((pool) => [poolKey(pool), pool]));
    this.tokens = copied.tokens;
    this.version = copied.version;
  }

  private refresh(listed: ReadonlySet<Address>): void {
    // Read before the rows: one that another process adds in between is read twice, never missed.
    const version = registryVersion(this.registry);
    const before = this.tokens;
    const joined = before ? [...listed].filter((token) => !before.has(token)) : [];
    const left = before !== undefined && before.size + joined.length !== listed.size;
    const walked = !before || this.walksFor(joined) ? listPoolsByTokens(this.registry, this.scope, listed) : undefined;
    // both reads when both moved: the rows since are searched for every listed token, a joined one's pools at any age
    const read = walked ?? [
      ...(version !== this.version ? listPoolsByTokensSince(this.registry, this.scope, listed, this.version) : []),
      ...(joined.length > 0 ? listPoolsBetween(this.registry, this.scope, joined, listed) : []),
    ];
    const added = new Map(read.filter((pool) => !this.stored.has(poolKey(pool))).map((pool) => [poolKey(pool), pool]));
    // saved before this instance moves, so a failed save leaves both as they were and the next step tries again
    if (this.copy && (!before || joined.length > 0 || left || version !== this.version)) {
      saveRegistryCopy(this.copy, this.registry, this.scope, { pools: [...added.values()], tokens: listed, previous: before, version });
    }
    if (walked) {
      this.stored = new Map(walked.map((pool) => [poolKey(pool), pool]));
    } else {
      if (left) this.dropUnlisted(listed);
      for (const [key, pool] of added) this.stored.set(key, pool);
    }
    this.tokens = listed;
    this.version = version;
  }

  private walksFor(joined: readonly Address[]): boolean {
    return joined.length > 0 && tokensOnMorePoolsThan(this.registry, this.scope.chain, joined, this.walkAbovePools).length > 0;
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
