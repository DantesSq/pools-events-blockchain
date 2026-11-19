import type { V2PairState } from "./types";

/**
 * The float bridge between this layer and `connectors/dex/math`, mirroring `../../v3/core/float.ts`.
 *
 * Same reason both exist: the scanner prices thousands of pairs per sweep and only needs a number
 * good enough to rank spreads; this layer sizes deposits and bounds swaps, where float's ~1e-6
 * relative error is a reverted transaction. Expressing the one shared formula here means the two
 * layers can never disagree about what a pair's price IS.
 *
 * SCOPE: mid price only, and only for the constant-product curve. There is deliberately no float
 * path for the Solidly stable curve — its price is the local slope of `x³y + y³x = k`, which is not
 * `reserve1/reserve0`, and offering a "close enough" version invites someone to quote a stable pool
 * with it. Stable pricing goes through `stable-math.ts`, exactly.
 */

export interface SpotPrices {
  token1PerToken0: number;
  token0PerToken1: number;
}

/**
 * Mid price of a constant-product pair, both directions, decimal-adjusted.
 *
 * This is the price at zero size. Any real trade pays `getAmountOut`, which is strictly worse; the
 * gap IS the price impact and it is not small on a shallow pair.
 */
export function spotPrices(
  state: Pick<V2PairState, "reserve0" | "reserve1">,
  decimals0: number,
  decimals1: number
): SpotPrices | null {
  if (state.reserve0 <= 0n || state.reserve1 <= 0n) return null;
  const r0 = Number(state.reserve0) / 10 ** decimals0;
  const r1 = Number(state.reserve1) / 10 ** decimals1;
  const p = r1 / r0;
  if (!(p > 0) || !Number.isFinite(p)) return null;
  return { token1PerToken0: p, token0PerToken1: 1 / p };
}
