import type { Address } from "viem";
import type { TokenPairPool } from "../../db/repositories/pools";
import type { PoolId } from "../../state/undo-journal";

/** the tracking rule: both tokens in S, nothing about depth — floors gate connector derivation, not tracking */
export function selectEligible(pools: Iterable<TokenPairPool>, tracked: ReadonlySet<Address>): Set<PoolId> {
  const eligible = new Set<PoolId>();
  for (const pool of pools) {
    if (tracked.has(pool.token0) && tracked.has(pool.token1)) eligible.add(pool.poolId);
  }
  return eligible;
}
