import type { Address } from "viem";
import { classifyHooks, hookFlags, isDynamicFee } from "@/pools/v4/core/hooks";
import type { TokenPairPool } from "../../db/repositories/pools";
import type { PoolId } from "../../state/undo-journal";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { bandWidth } from "../../clmm/band-width";
import { underFeeCap } from "../../clmm/fee-cap";
import type { V4SnapshotRequest } from "../snapshot";

/**
 * The v4 tracking rule: a pool of this PoolManager whose hooks, if any, leave its swaps to the
 * pool's own math (D61), whose both tokens are whitelisted, the native currency included, and whose
 * fee is under 50% (D60). Nothing about depth: an empty pool is tracked like any other. Each pool
 * comes with its tick spacing and band, ready to be read. `banned` are the ban list's pools of this
 * PoolManager (D65), which nobody can trade.
 */
export function selectV4Eligible(
  pools: Iterable<TokenPairPool>,
  whitelist: EffectiveWhitelist,
  poolManager: Address,
  banned: ReadonlySet<string> = new Set(),
): Map<PoolId, V4SnapshotRequest> {
  const eligible = new Map<PoolId, V4SnapshotRequest>();
  for (const pool of pools) {
    const token0 = whitelist.tokens.get(pool.token0);
    const token1 = whitelist.tokens.get(pool.token1);

    if (!token0 || !token1 || pool.sourceAddress !== poolManager || pool.tickSpacing === null) continue;
    if (banned.has(pool.poolId)) continue;
    // the dynamic-fee flag is above the cap, so a fee that passes is the pool key's, fixed for life
    if (pool.fee === null || !underFeeCap(pool.fee)) continue;
    if (pool.hooks === null || !swapIsThePools(pool.hooks, pool.fee)) continue;
    // wrapping is always 1:1, so a pool between the native currency and its wrapped token prices nothing
    if (token0.aliasOf === token1.address || token1.aliasOf === token0.address) continue;

    eligible.set(pool.poolId, { poolId: pool.poolId, tickSpacing: pool.tickSpacing, band: bandWidth(token0, token1) });
  }
  return eligible;
}

/**
 * D61: hooks that never touch the swap (class 0) or only run beside it (class 1). A class 1 hook may
 * still refuse a sender or move liquidity just before the swap; the consumer sees `hooks` and judges.
 */
function swapIsThePools(hooks: Address, fee: number): boolean {
  return classifyHooks(hookFlags(hooks), isDynamicFee(fee)) <= 1;
}