import { zeroAddress, type Address } from "viem";
import type { TokenPairPool } from "../../db/repositories/pools";
import type { PoolId } from "../../state/undo-journal";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { bandWidth } from "../../clmm/band-width";
import { underFeeCap } from "../../clmm/fee-cap";
import type { V4SnapshotRequest } from "../snapshot";

/**
 * The v4 tracking rule: a pool of this PoolManager with no hooks contract whose both tokens are
 * whitelisted, the native currency included, and whose fee is under 50% (D60). Nothing about
 * depth: an empty pool is tracked like any other. Each pool comes with its tick spacing and band,
 * ready to be read.
 */
export function selectV4Eligible(
  pools: Iterable<TokenPairPool>,
  whitelist: EffectiveWhitelist,
  poolManager: Address,
): Map<PoolId, V4SnapshotRequest> {
  const eligible = new Map<PoolId, V4SnapshotRequest>();
  for (const pool of pools) {
    const token0 = whitelist.tokens.get(pool.token0);
    const token1 = whitelist.tokens.get(pool.token1);

    if (!token0 || !token1 || pool.sourceAddress !== poolManager || pool.tickSpacing === null) continue;

    if (!isHookEligible(pool.hooks)) continue
    // a hookless pool's fee is its key's, fixed for life
    if (pool.fee === null || !underFeeCap(pool.fee)) continue;
    // wrapping is always 1:1, so a pool between the native currency and its wrapped token prices nothing
    if (token0.aliasOf === token1.address || token1.aliasOf === token0.address) continue;
    
    eligible.set(pool.poolId, { poolId: pool.poolId, tickSpacing: pool.tickSpacing, band: bandWidth(token0, token1) });
  }
  return eligible;
}


function isHookEligible(hooks: Address | null): boolean {
  // For now - no hooks only
  if (hooks === zeroAddress) return true

  return false
}