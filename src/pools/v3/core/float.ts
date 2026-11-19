import { sqrtRatioToPrice } from "./tick-math";
import type { V3PoolState } from "./types";

/**
 * The float bridge between this layer and `connectors/dex/math`.
 *
 * WHY BOTH EXIST. The scanner prices thousands of pools per sweep and only needs a number good
 * enough to rank spreads, so it uses float and is right to. This layer derives MINT AMOUNTS, where
 * float's ~1e-6 relative error against a pool holding ~7.7e22 of liquidity is a drifted amount0 /
 * amount1 ratio — a reverted or mis-sized position. Neither is wrong; they answer different
 * questions.
 *
 * What this file provides is the one formula both need, expressed once, so the two layers can never
 * disagree about what a pool's price IS.
 *
 * SCOPE: spot price only. The full `PoolMath` contract (estimateSwap / estimateDepth) is NOT
 * implemented here — those walk tick liquidity and belong with the scanner's RuntimePool shape.
 * Porting them is deliberately deferred rather than half-done: see resolve/README.md.
 */

export interface SpotPrices {
  token1PerToken0: number;
  token0PerToken1: number;
}

/** Both directions, or null on a zero/degenerate price. Matches connectors' SpotPrices shape. */
export function spotPrices(
  state: Pick<V3PoolState, "sqrtPriceX96">,
  decimals0: number,
  decimals1: number
): SpotPrices | null {
  const p = sqrtRatioToPrice(state.sqrtPriceX96, decimals0, decimals1);
  if (!(p > 0) || !Number.isFinite(p)) return null;
  return { token1PerToken0: p, token0PerToken1: 1 / p };
}
