import { sqrtRatioToPrice } from "./tick-math";
import type { V4PoolState } from "./types";

/**
 * The float bridge between this layer and `pools/math/` — same doctrine as `v3/core/float.ts`:
 * the ONE formula both the exact and the ranking layer need, expressed once per family, so the
 * two can never disagree about what a pool's price IS. Spot price only; swap estimation stays
 * in `pools/math/` (v4 rides `AlgebraMath` there — fee travels in state).
 */

export interface SpotPrices {
  token1PerToken0: number;
  token0PerToken1: number;
}

/** Both directions, or null on a zero/degenerate price. */
export function spotPrices(
  state: Pick<V4PoolState, "sqrtPriceX96">,
  decimals0: number,
  decimals1: number
): SpotPrices | null {
  const p = sqrtRatioToPrice(state.sqrtPriceX96, decimals0, decimals1);
  if (!(p > 0) || !Number.isFinite(p)) return null;
  return { token1PerToken0: p, token0PerToken1: 1 / p };
}
