/**
 * Exact liquidity ↔ token-amount conversion (Uniswap V3 `LiquidityAmounts.sol`, BigInt),
 * shared across CLMM families.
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
    return {
      amount0: getAmount0ForLiquidity(sqrtRatioAX96, sqrtRatioBX96, liquidity),
      amount1: 0n,
    };
  }
  if (sqrtRatioX96 < sqrtRatioBX96) {
    return {
      amount0: getAmount0ForLiquidity(sqrtRatioX96, sqrtRatioBX96, liquidity),
      amount1: getAmount1ForLiquidity(sqrtRatioAX96, sqrtRatioX96, liquidity),
    };
  }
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
