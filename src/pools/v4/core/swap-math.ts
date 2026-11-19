import { Q96 } from "./tick-math";

/**
 * Exact swap arithmetic for the V4 family — Uniswap v4-core's `SqrtPriceMath.sol`,
 * `SwapMath.sol` and `ProtocolFeeLibrary.sol` in Q96 BigInt.
 *
 * THIS IS NOT THE V3 FILE RENAMED. Three things are genuinely v4:
 *
 *   1. THE SIGN CONVENTION FLIPPED. v3's `computeSwapStep` takes `amountRemaining >= 0` to mean
 *      exact-input; v4-core takes `amountRemaining < 0` to mean exact-input (the user's
 *      specified amount is negative when they pay it). This port keeps v4's convention so it
 *      can be reviewed against v4-core line by line — a caller porting v3 habits will get
 *      exact-OUTPUT semantics by accident, which is why `computeSwapStep` here asserts a
 *      nonzero amount and the walker owns the negation.
 *
 *   2. THE FEE IS DIRECTIONAL AND COMPOSED. A v4 pool charges
 *      `calculateSwapFee(directionalProtocolFee, lpFee)` where the protocol fee is the
 *      direction's 12-bit half of the packed `protocolFee` and the LP fee applies to the
 *      REMAINDER after the protocol's cut — `pf + lp − pf·lp/1e6`, not `pf + lp`. The float
 *      half's sum overstates the fee; this file is where the exact composition lives.
 *
 *   3. THE 100% FEE SPECIAL CASE. `feePips == MAX_SWAP_FEE` makes the input-fee formula divide
 *      by zero; v4-core special-cases it (`feeAmount = amountIn`), and an exact-output swap at
 *      100% fee is unquotable (the pool reverts with `InvalidFeeForExactOut`).
 *
 * `SqrtPriceMath` itself is numerically identical to v3's — same formulas, same
 * pool-favouring rounding (amounts in round UP, amounts out round DOWN). Those helpers are
 * copies, kept family-owned per `src/pools/README.md`.
 *
 * The certification oracle for this file is the V4Quoter differential suite
 * (`tracker/v4/__tests__/v4-conformance.live.test.ts`), NOT the v3 tests: v3 parity holds only at `protocolFee == 0`.
 */

const MAX_UINT160 = (1n << 160n) - 1n;

/** v4-core `SwapMath.MAX_SWAP_FEE` — 100% in pips. */
export const MAX_SWAP_FEE = 1_000_000;

/* ------------------------------------------------------------- ProtocolFeeLibrary */

/** Cap on each 12-bit directional half — 0.1% (v4-core `MAX_PROTOCOL_FEE`). */
export const MAX_PROTOCOL_FEE = 1000;

/** The fee taken when selling token0 (price moves down): bits 0-11 of the packed value. */
export function getZeroForOneFee(protocolFee: number): number {
  return protocolFee & 0xfff;
}

/** The fee taken when selling token1 (price moves up): bits 12-23 of the packed value. */
export function getOneForZeroFee(protocolFee: number): number {
  return protocolFee >> 12;
}

/**
 * v4-core `ProtocolFeeLibrary.calculateSwapFee`: the total fee pips a swap pays when the
 * protocol takes `protocolFee` (ONE direction's half, ≤ 1000) and LPs take `lpFee`.
 *
 * `pf + lp − pf·lp/1e6`, floor — the protocol fee is charged on the whole input first and the
 * LP fee on what remains, so the naive sum double-counts the overlap. The subtraction term is
 * at most 1000·1e6/1e6 = 1000, so the result never exceeds MAX_SWAP_FEE when the inputs are in
 * range.
 */
export function calculateSwapFee(protocolFee: number, lpFee: number): number {
  return protocolFee + lpFee - Math.floor((protocolFee * lpFee) / MAX_SWAP_FEE);
}

/**
 * The effective fee for one swap direction from the RAW packed slot0 values — the composition
 * the pool itself performs at the top of `Pool.swap`. `protocolFee == 0` short-circuits to the
 * LP fee alone, exactly as v4-core does (not just an optimisation: it skips the floor).
 */
export function effectiveSwapFee(protocolFeePacked: number, lpFee: number, zeroForOne: boolean): number {
  const pf = zeroForOne ? getZeroForOneFee(protocolFeePacked) : getOneForZeroFee(protocolFeePacked);
  return pf === 0 ? lpFee : calculateSwapFee(pf, lpFee);
}

/* ------------------------------------------------------------- SqrtPriceMath (== v3 values) */

/** Ceiling division — wherever the pool must not under-charge the trader. */
function divRoundingUp(a: bigint, b: bigint): bigint {
  return a / b + (a % b > 0n ? 1n : 0n);
}

/** `mulDiv` rounding UP — `FullMath.mulDivRoundingUp`. */
function mulDivRoundingUp(a: bigint, b: bigint, denominator: bigint): bigint {
  return divRoundingUp(a * b, denominator);
}

/** Δtoken0 between two prices for `liquidity` — `L · Δ√P / (√a·√b)`. */
export function getAmount0Delta(
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  liquidity: bigint,
  roundUp: boolean
): bigint {
  const [a, b] = sqrtRatioAX96 > sqrtRatioBX96 ? [sqrtRatioBX96, sqrtRatioAX96] : [sqrtRatioAX96, sqrtRatioBX96];
  const numerator1 = liquidity << 96n;
  const numerator2 = b - a;
  if (a <= 0n) throw new Error("getAmount0Delta: sqrtRatio must be > 0");

  return roundUp
    ? divRoundingUp(mulDivRoundingUp(numerator1, numerator2, b), a)
    : (numerator1 * numerator2) / b / a;
}

/** Δtoken1 between two prices for `liquidity` — `L · Δ√P`. */
export function getAmount1Delta(
  sqrtRatioAX96: bigint,
  sqrtRatioBX96: bigint,
  liquidity: bigint,
  roundUp: boolean
): bigint {
  const [a, b] = sqrtRatioAX96 > sqrtRatioBX96 ? [sqrtRatioBX96, sqrtRatioAX96] : [sqrtRatioAX96, sqrtRatioBX96];
  return roundUp ? mulDivRoundingUp(liquidity, b - a, Q96) : (liquidity * (b - a)) / Q96;
}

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

/** Next √P given an exact INPUT. */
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

/* ------------------------------------------------------------- SwapMath */

export interface SwapStep {
  sqrtRatioNextX96: bigint;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
}

/**
 * One step within a single liquidity region — v4-core `SwapMath.computeSwapStep`, ported
 * branch for branch.
 *
 * V4 SIGN CONVENTION: `amountRemaining < 0` is EXACT-INPUT (the trader pays |amountRemaining|),
 * `amountRemaining > 0` is exact-output. Zero is a caller bug (the pool reverts on it) and
 * throws here rather than returning a zero step that would silently terminate a walk.
 *
 * `feePips` is the EFFECTIVE swap fee for this direction — `effectiveSwapFee(...)`, never the
 * raw lpFee when a protocol fee is set.
 *
 * Fee rules, verbatim from v4-core:
 *   exact-in, target reached:  fee = ceil(amountIn · f / (1e6 − f)), or amountIn itself at 100%
 *   exact-in, stopped short:   fee = |amountRemaining| − amountIn   (the remainder, never a %)
 *   exact-out (any):           fee = ceil(amountIn · f / (1e6 − f)) — 100% is unquotable and throws
 */
export function computeSwapStep(
  sqrtRatioCurrentX96: bigint,
  sqrtRatioTargetX96: bigint,
  liquidity: bigint,
  amountRemaining: bigint,
  feePips: number
): SwapStep {
  if (amountRemaining === 0n) throw new Error("computeSwapStep: amountRemaining must be nonzero (v4 sign convention: negative = exact-in)");
  const zeroForOne = sqrtRatioCurrentX96 >= sqrtRatioTargetX96;
  const exactIn = amountRemaining < 0n;
  const FEE_DENOM = BigInt(MAX_SWAP_FEE);
  const fee = BigInt(feePips);

  let sqrtRatioNextX96: bigint;
  let amountIn: bigint;
  let amountOut: bigint;
  let feeAmount: bigint;

  if (exactIn) {
    // FullMath.mulDiv floors, exactly as v4-core: the fee is carved off the input first.
    const amountRemainingLessFee = (-amountRemaining * (FEE_DENOM - fee)) / FEE_DENOM;
    amountIn = zeroForOne
      ? getAmount0Delta(sqrtRatioTargetX96, sqrtRatioCurrentX96, liquidity, true)
      : getAmount1Delta(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, true);

    if (amountRemainingLessFee >= amountIn) {
      // amountIn is capped by the target price.
      sqrtRatioNextX96 = sqrtRatioTargetX96;
      feeAmount = feePips === MAX_SWAP_FEE
        ? amountIn // 100% fee: everything the step consumed IS the fee
        : mulDivRoundingUp(amountIn, fee, FEE_DENOM - fee);
    } else {
      // The input runs out inside this region.
      amountIn = amountRemainingLessFee;
      sqrtRatioNextX96 = getNextSqrtPriceFromInput(sqrtRatioCurrentX96, liquidity, amountRemainingLessFee, zeroForOne);
      // The remainder IS the fee — recomputing a percentage here is the classic wei-drift bug.
      feeAmount = -amountRemaining - amountIn;
    }
    amountOut = zeroForOne
      ? getAmount1Delta(sqrtRatioNextX96, sqrtRatioCurrentX96, liquidity, false)
      : getAmount0Delta(sqrtRatioCurrentX96, sqrtRatioNextX96, liquidity, false);
  } else {
    if (feePips === MAX_SWAP_FEE) {
      // The pool itself reverts (`InvalidFeeForExactOut`) before ever reaching SwapMath.
      throw new Error("computeSwapStep: exact-output at 100% fee is unquotable");
    }
    amountOut = zeroForOne
      ? getAmount1Delta(sqrtRatioTargetX96, sqrtRatioCurrentX96, liquidity, false)
      : getAmount0Delta(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, false);

    if (amountRemaining >= amountOut) {
      sqrtRatioNextX96 = sqrtRatioTargetX96;
    } else {
      amountOut = amountRemaining;
      sqrtRatioNextX96 = getNextSqrtPriceFromOutput(sqrtRatioCurrentX96, liquidity, amountOut, zeroForOne);
    }
    amountIn = zeroForOne
      ? getAmount0Delta(sqrtRatioNextX96, sqrtRatioCurrentX96, liquidity, true)
      : getAmount1Delta(sqrtRatioCurrentX96, sqrtRatioNextX96, liquidity, true);
    feeAmount = mulDivRoundingUp(amountIn, fee, FEE_DENOM - fee);
  }

  return { sqrtRatioNextX96, amountIn, amountOut, feeAmount };
}
