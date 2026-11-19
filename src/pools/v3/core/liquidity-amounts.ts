/**
 * Exact liquidity ↔ token-amount conversion (Uniswap V3 LiquidityAmounts.sol, BigInt).
 *
 * This is the piece that turns "I want to deposit X NVDAB and Y USDT between ticks A and B"
 * into the liquidity value the contract will accept, and back again. Everything about position
 * sizing, re-ranging and PnL depends on it being exact — see the header of ./tick-math for why
 * the repo's existing float math cannot be used here.
 */

import { Q96 } from "./tick-math";

/** amount0 = L * (sqrtB - sqrtA) / (sqrtA * sqrtB), rounded down */
export function getAmount0ForLiquidity(
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  liquidity: bigint
): bigint {
  if (sqrtRatioAX96 > sqrtRatioBX96) [sqrtRatioAX96, sqrtRatioBX96] = [sqrtRatioBX96, sqrtRatioAX96];
  if (sqrtRatioAX96 <= 0n) throw new Error("sqrtRatioAX96 must be > 0");
  return ((liquidity << 96n) * (sqrtRatioBX96 - sqrtRatioAX96)) / sqrtRatioBX96 / sqrtRatioAX96;
}

/** amount1 = L * (sqrtB - sqrtA), rounded down */
export function getAmount1ForLiquidity(
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  liquidity: bigint
): bigint {
  if (sqrtRatioAX96 > sqrtRatioBX96) [sqrtRatioAX96, sqrtRatioBX96] = [sqrtRatioBX96, sqrtRatioAX96];
  return (liquidity * (sqrtRatioBX96 - sqrtRatioAX96)) / Q96;
}

/** Token amounts a position of `liquidity` holds right now, given the pool's current price. */
export function getAmountsForLiquidity(
  sqrtRatioX96: bigint,
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  liquidity: bigint
): { amount0: bigint; amount1: bigint } {
  if (sqrtRatioAX96 > sqrtRatioBX96) [sqrtRatioAX96, sqrtRatioBX96] = [sqrtRatioBX96, sqrtRatioAX96];

  if (sqrtRatioX96 <= sqrtRatioAX96) {
    // price below the range → entirely token0
    return {
      amount0: getAmount0ForLiquidity(sqrtRatioAX96, sqrtRatioBX96, liquidity),
      amount1: 0n,
    };
  }
  if (sqrtRatioX96 < sqrtRatioBX96) {
    // in range → both sides
    return {
      amount0: getAmount0ForLiquidity(sqrtRatioX96, sqrtRatioBX96, liquidity),
      amount1: getAmount1ForLiquidity(sqrtRatioAX96, sqrtRatioX96, liquidity),
    };
  }
  // price above the range → entirely token1
  return {
    amount0: 0n,
    amount1: getAmount1ForLiquidity(sqrtRatioAX96, sqrtRatioBX96, liquidity),
  };
}

export function getLiquidityForAmount0(
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  amount0: bigint
): bigint {
  if (sqrtRatioAX96 > sqrtRatioBX96) [sqrtRatioAX96, sqrtRatioBX96] = [sqrtRatioBX96, sqrtRatioAX96];
  const intermediate = (sqrtRatioAX96 * sqrtRatioBX96) / Q96;
  return (amount0 * intermediate) / (sqrtRatioBX96 - sqrtRatioAX96);
}

export function getLiquidityForAmount1(
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  amount1: bigint
): bigint {
  if (sqrtRatioAX96 > sqrtRatioBX96) [sqrtRatioAX96, sqrtRatioBX96] = [sqrtRatioBX96, sqrtRatioAX96];
  return (amount1 * Q96) / (sqrtRatioBX96 - sqrtRatioAX96);
}

/**
 * Maximum liquidity obtainable from a budget of both tokens.
 *
 * In range this takes the MIN of the two single-sided answers — that is what makes one side
 * the binding constraint and leaves the other partially unspent. The caller decides whether to
 * swap the remainder or accept the leftover.
 */
export function getLiquidityForAmounts(
  sqrtRatioX96: bigint,
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  amount0: bigint,
  amount1: bigint
): bigint {
  if (sqrtRatioAX96 > sqrtRatioBX96) [sqrtRatioAX96, sqrtRatioBX96] = [sqrtRatioBX96, sqrtRatioAX96];

  if (sqrtRatioX96 <= sqrtRatioAX96) {
    return getLiquidityForAmount0(sqrtRatioAX96, sqrtRatioBX96, amount0);
  }
  if (sqrtRatioX96 < sqrtRatioBX96) {
    const l0 = getLiquidityForAmount0(sqrtRatioX96, sqrtRatioBX96, amount0);
    const l1 = getLiquidityForAmount1(sqrtRatioAX96, sqrtRatioX96, amount1);
    return l0 < l1 ? l0 : l1;
  }
  return getLiquidityForAmount1(sqrtRatioAX96, sqrtRatioBX96, amount1);
}

/**
 * Split a USD budget into the token0/token1 amounts a range needs, in the pool's own ratio.
 *
 * Returns the raw amounts to hold BEFORE minting. `price0Usd`/`price1Usd` are plain floats
 * because they only set the split — the amounts themselves stay exact BigInt through mint.
 */
export function budgetToAmounts(params: {
  budgetUsd: number;
  sqrtRatioX96: bigint;
  sqrtRatioAX96: bigint;
  sqrtRatioBX96: bigint;
  decimals0: number;
  decimals1: number;
  price0Usd: number;
  price1Usd: number;
}): { amount0: bigint; amount1: bigint; liquidity: bigint } {
  const {
    budgetUsd,
    sqrtRatioX96,
    sqrtRatioAX96,
    sqrtRatioBX96,
    decimals0,
    decimals1,
    price0Usd,
    price1Usd,
  } = params;

  // Price one unit of liquidity, then scale the budget onto it. Using a large probe keeps the
  // integer division from quantising the ratio.
  const PROBE = 10n ** 24n;
  const { amount0: a0, amount1: a1 } = getAmountsForLiquidity(
    sqrtRatioX96,
    sqrtRatioAX96,
    sqrtRatioBX96,
    PROBE
  );

  const usdPerProbe =
    (Number(a0) / 10 ** decimals0) * price0Usd + (Number(a1) / 10 ** decimals1) * price1Usd;
  if (usdPerProbe <= 0) {
    throw new Error("range prices to zero USD — check the range and the USD prices");
  }

  // Quantise the scale finely enough that it never bounds the result. At 1e6 the step is
  // relative to usdPerProbe (~$146k for a 2% band on this pool), so a $10 budget landed ~1.5%
  // off. 1e12 puts the error below a part in a billion at every realistic size, and the guard
  // keeps `scale * PRECISION` inside Number's exact-integer range for absurd budgets.
  const PRECISION = 1e12;
  const scale = budgetUsd / usdPerProbe;
  const scaled = scale * PRECISION;
  if (!Number.isFinite(scaled) || scaled > Number.MAX_SAFE_INTEGER) {
    throw new Error(
      `budget ${budgetUsd} is too large to size against this range (scale ${scale}) — split it`
    );
  }
  const liquidity = (PROBE * BigInt(Math.floor(scaled))) / BigInt(PRECISION);

  const { amount0, amount1 } = getAmountsForLiquidity(
    sqrtRatioX96,
    sqrtRatioAX96,
    sqrtRatioBX96,
    liquidity
  );

  return { amount0, amount1, liquidity };
}

/**
 * Uncollected fees for a position, from the pool's fee-growth accumulators.
 *
 * `tokensOwed` on the NFT is only refreshed when the position is touched, so it is stale
 * between actions. This computes the live number the way the pool itself would.
 * All arithmetic is mod 2^256 — the accumulators are designed to overflow and the
 * subtraction still yields the right delta, so the masking is load-bearing, not defensive.
 */
export function computeUncollectedFees(params: {
  liquidity: bigint;
  feeGrowthInside0LastX128: bigint;
  feeGrowthInside1LastX128: bigint;
  feeGrowthInside0X128: bigint;
  feeGrowthInside1X128: bigint;
}): { fees0: bigint; fees1: bigint } {
  const MASK = (1n << 256n) - 1n;
  const Q128 = 1n << 128n;

  const d0 = (params.feeGrowthInside0X128 - params.feeGrowthInside0LastX128) & MASK;
  const d1 = (params.feeGrowthInside1X128 - params.feeGrowthInside1LastX128) & MASK;

  return {
    fees0: (d0 * params.liquidity) / Q128,
    fees1: (d1 * params.liquidity) / Q128,
  };
}

/**
 * feeGrowthInside for a range, from the global accumulator and the two boundary ticks.
 * Mirrors Pool.sol's _getFeeGrowthInside; the mod-2^256 wrapping is intentional.
 */
export function getFeeGrowthInside(params: {
  tickCurrent: number;
  tickLower: number;
  tickUpper: number;
  feeGrowthGlobal0X128: bigint;
  feeGrowthGlobal1X128: bigint;
  lowerFeeGrowthOutside0X128: bigint;
  lowerFeeGrowthOutside1X128: bigint;
  upperFeeGrowthOutside0X128: bigint;
  upperFeeGrowthOutside1X128: bigint;
}): { feeGrowthInside0X128: bigint; feeGrowthInside1X128: bigint } {
  const MASK = (1n << 256n) - 1n;
  const {
    tickCurrent,
    tickLower,
    tickUpper,
    feeGrowthGlobal0X128,
    feeGrowthGlobal1X128,
    lowerFeeGrowthOutside0X128,
    lowerFeeGrowthOutside1X128,
    upperFeeGrowthOutside0X128,
    upperFeeGrowthOutside1X128,
  } = params;

  const below0 =
    tickCurrent >= tickLower
      ? lowerFeeGrowthOutside0X128
      : (feeGrowthGlobal0X128 - lowerFeeGrowthOutside0X128) & MASK;
  const below1 =
    tickCurrent >= tickLower
      ? lowerFeeGrowthOutside1X128
      : (feeGrowthGlobal1X128 - lowerFeeGrowthOutside1X128) & MASK;

  const above0 =
    tickCurrent < tickUpper
      ? upperFeeGrowthOutside0X128
      : (feeGrowthGlobal0X128 - upperFeeGrowthOutside0X128) & MASK;
  const above1 =
    tickCurrent < tickUpper
      ? upperFeeGrowthOutside1X128
      : (feeGrowthGlobal1X128 - upperFeeGrowthOutside1X128) & MASK;

  return {
    feeGrowthInside0X128: (feeGrowthGlobal0X128 - below0 - above0) & MASK,
    feeGrowthInside1X128: (feeGrowthGlobal1X128 - below1 - above1) & MASK,
  };
}
