import { Q96 } from "./tick-math";

/**
 * Exact swap arithmetic — Uniswap's `SqrtPriceMath.sol` and `SwapMath.sol` in Q96 BigInt.
 *
 * WHY THIS EXISTS. `connectors/dex/math/tick-walk.ts` already implements this model in float, and
 * says so: "precisely the pool contract's own SwapMath loop (float instead of Q96 fixed-point:
 * ~1e-6 relative error, irrelevant for signal-grade estimates)". That is the right call for ranking
 * spreads across thousands of pools. It is the wrong call for deciding whether to send a swap: at
 * 1e-6 you cannot tell a profitable rebalance from an unprofitable one, and you cannot compare a
 * local quote against QuoterV2 to know your model is right.
 *
 * In exact integers you can. Every function here matches the EVM bit for bit, which is what makes
 * the whole thing testable against QuoterV2 as a reference implementation.
 *
 * ROUNDING IS THE ENTIRE GAME. Solidity's integer division truncates, and the pool deliberately
 * rounds each quantity in the direction that favours the POOL — amounts in round up, amounts out
 * round down. Get a single rounding direction backwards and you are off by one wei per step, which
 * compounds across tick crossings and silently diverges from the chain. Each helper below states
 * which way it rounds and why.
 */

const MAX_UINT160 = (1n << 160n) - 1n;

/** Ceiling division. Solidity spells this `(a + b - 1) / b`; the pool uses it wherever it must not
 *  under-charge the trader. */
function divRoundingUp(a: bigint, b: bigint): bigint {
  return a / b + (a % b > 0n ? 1n : 0n);
}

/** `mulDiv` rounding UP — `FullMath.mulDivRoundingUp`. */
function mulDivRoundingUp(a: bigint, b: bigint, denominator: bigint): bigint {
  return divRoundingUp(a * b, denominator);
}

/**
 * Δtoken0 between two prices, for `liquidity`.
 *
 * `amount0 = L · (√b − √a) / (√a · √b)`, i.e. `L · Δ√P / (√a·√b)`.
 * Rounds up when the caller is paying it in, down when receiving it out.
 */
export function getAmount0Delta(
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  liquidity: bigint,
  roundUp: boolean
): bigint {
  let [a, b] = sqrtRatioAX96 > sqrtRatioBX96 ? [sqrtRatioBX96, sqrtRatioAX96] : [sqrtRatioAX96, sqrtRatioBX96];
  const numerator1 = liquidity << 96n;
  const numerator2 = b - a;
  if (a <= 0n) throw new Error("getAmount0Delta: sqrtRatio must be > 0");

  return roundUp
    ? divRoundingUp(mulDivRoundingUp(numerator1, numerator2, b), a)
    : (numerator1 * numerator2) / b / a;
}

/**
 * Δtoken1 between two prices, for `liquidity`.
 *
 * `amount1 = L · (√b − √a)` — no division by a price, so it is the simpler of the two.
 */
export function getAmount1Delta(
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  liquidity: bigint,
  roundUp: boolean
): bigint {
  const [a, b] = sqrtRatioAX96 > sqrtRatioBX96 ? [sqrtRatioBX96, sqrtRatioAX96] : [sqrtRatioAX96, sqrtRatioBX96];
  return roundUp ? mulDivRoundingUp(liquidity, b - a, Q96) : (liquidity * (b - a)) / Q96;
}

/**
 * Next √P after adding `amount` of token0.
 *
 * Derived from the invariant rather than the naive `L/(L/√P + amount)`: the algebraic form
 * `L·√P / (L + amount·√P)` overflows for large amounts, so the pool uses
 * `(L << 96) / ((L << 96)/√P + amount)` when the product fits and falls back otherwise. Adding
 * token0 pushes price DOWN.
 */
function getNextSqrtPriceFromAmount0RoundingUp(
  sqrtPX96: bigint,
  liquidity: bigint,
  amount: bigint,
  add: boolean
): bigint {
  if (amount === 0n) return sqrtPX96;
  const numerator1 = liquidity << 96n;

  if (add) {
    const product = amount * sqrtPX96;
    if (product / amount === sqrtPX96) {
      const denominator = numerator1 + product;
      if (denominator >= numerator1) return mulDivRoundingUp(numerator1, sqrtPX96, denominator);
    }
    return divRoundingUp(numerator1, numerator1 / sqrtPX96 + amount);
  }

  const product = amount * sqrtPX96;
  if (!(product / amount === sqrtPX96 && numerator1 > product)) {
    throw new Error("getNextSqrtPriceFromAmount0: removal exceeds reserves");
  }
  const denominator = numerator1 - product;
  return mulDivRoundingUp(numerator1, sqrtPX96, denominator);
}

/** Next √P after adding `amount` of token1: `√P + amount/L`. Adding token1 pushes price UP. */
function getNextSqrtPriceFromAmount1RoundingDown(
  sqrtPX96: bigint,
  liquidity: bigint,
  amount: bigint,
  add: boolean
): bigint {
  if (add) return sqrtPX96 + (amount << 96n) / liquidity;
  const quotient = mulDivRoundingUp(amount, Q96, liquidity);
  if (sqrtPX96 <= quotient) throw new Error("getNextSqrtPriceFromAmount1: removal exceeds reserves");
  return sqrtPX96 - quotient;
}

/** Next √P given an exact INPUT. Rounds so the price moves at least as far as the input warrants. */
export function getNextSqrtPriceFromInput(
  sqrtPX96: bigint,
  liquidity: bigint,
  amountIn: bigint,
  zeroForOne: boolean
): bigint {
  if (sqrtPX96 <= 0n || liquidity <= 0n) throw new Error("getNextSqrtPriceFromInput: bad state");
  const next = zeroForOne
    ? getNextSqrtPriceFromAmount0RoundingUp(sqrtPX96, liquidity, amountIn, true)
    : getNextSqrtPriceFromAmount1RoundingDown(sqrtPX96, liquidity, amountIn, true);
  if (next > MAX_UINT160) throw new Error("getNextSqrtPriceFromInput: overflow");
  return next;
}

/** Next √P given an exact OUTPUT. */
export function getNextSqrtPriceFromOutput(
  sqrtPX96: bigint,
  liquidity: bigint,
  amountOut: bigint,
  zeroForOne: boolean
): bigint {
  if (sqrtPX96 <= 0n || liquidity <= 0n) throw new Error("getNextSqrtPriceFromOutput: bad state");
  return zeroForOne
    ? getNextSqrtPriceFromAmount1RoundingDown(sqrtPX96, liquidity, amountOut, false)
    : getNextSqrtPriceFromAmount0RoundingUp(sqrtPX96, liquidity, amountOut, false);
}

export interface SwapStep {
  sqrtRatioNextX96: bigint;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
}

/**
 * One step of a swap within a single liquidity region — `SwapMath.computeSwapStep`.
 *
 * Either the step consumes all remaining input/output and stops short of `sqrtRatioTargetX96`, or it
 * reaches the target and the caller crosses a tick and calls again with the new liquidity.
 *
 * `feePips` is the pool's fee in hundredths of a bip (2500 = 0.25%), matching `pool.fee()`.
 *
 * The fee subtlety worth knowing: when the step reaches the target, the fee is charged on the
 * amountIn actually used; when it does NOT reach the target, the fee is whatever is left over
 * (`amountRemaining − amountIn`), not a recomputed percentage. Recomputing there is the classic
 * off-by-a-few-wei bug that makes a local quote drift from the chain.
 */
export function computeSwapStep(
  sqrtRatioCurrentX96: bigint,
  sqrtRatioTargetX96: bigint,
  liquidity: bigint,
  amountRemaining: bigint,
  feePips: number
): SwapStep {
  const zeroForOne = sqrtRatioCurrentX96 >= sqrtRatioTargetX96;
  const exactIn = amountRemaining >= 0n;
  const FEE_DENOM = 1_000_000n;
  const fee = BigInt(feePips);

  let sqrtRatioNextX96: bigint;
  let amountIn = 0n;
  let amountOut = 0n;

  if (exactIn) {
    // Fee comes off the input BEFORE it moves the price — the pool keeps it either way.
    const amountRemainingLessFee = (amountRemaining * (FEE_DENOM - fee)) / FEE_DENOM;
    amountIn = zeroForOne
      ? getAmount0Delta(sqrtRatioTargetX96, sqrtRatioCurrentX96, liquidity, true)
      : getAmount1Delta(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, true);

    sqrtRatioNextX96 =
      amountRemainingLessFee >= amountIn
        ? sqrtRatioTargetX96
        : getNextSqrtPriceFromInput(sqrtRatioCurrentX96, liquidity, amountRemainingLessFee, zeroForOne);
  } else {
    amountOut = zeroForOne
      ? getAmount1Delta(sqrtRatioTargetX96, sqrtRatioCurrentX96, liquidity, false)
      : getAmount0Delta(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, false);

    sqrtRatioNextX96 =
      -amountRemaining >= amountOut
        ? sqrtRatioTargetX96
        : getNextSqrtPriceFromOutput(sqrtRatioCurrentX96, liquidity, -amountRemaining, zeroForOne);
  }

  const max = sqrtRatioTargetX96 === sqrtRatioNextX96;

  if (zeroForOne) {
    amountIn = max && exactIn ? amountIn : getAmount0Delta(sqrtRatioNextX96, sqrtRatioCurrentX96, liquidity, true);
    amountOut = max && !exactIn ? amountOut : getAmount1Delta(sqrtRatioNextX96, sqrtRatioCurrentX96, liquidity, false);
  } else {
    amountIn = max && exactIn ? amountIn : getAmount1Delta(sqrtRatioCurrentX96, sqrtRatioNextX96, liquidity, true);
    amountOut = max && !exactIn ? amountOut : getAmount0Delta(sqrtRatioCurrentX96, sqrtRatioNextX96, liquidity, false);
  }

  // Never hand back more than was asked for on an exact-output swap.
  if (!exactIn && amountOut > -amountRemaining) amountOut = -amountRemaining;

  const feeAmount =
    exactIn && sqrtRatioNextX96 !== sqrtRatioTargetX96
      ? // Did not reach the target: the fee is the remainder, NOT a recomputed percentage.
        amountRemaining - amountIn
      : mulDivRoundingUp(amountIn, fee, FEE_DENOM - fee);

  return { sqrtRatioNextX96, amountIn, amountOut, feeAmount };
}
