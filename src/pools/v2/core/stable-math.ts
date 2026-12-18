// from `./constants`, not `./abi`, which reaches viem: the Redis client a consumer copies imports this file
import { FEE_DENOMINATOR } from "./constants";

/**
 * Solidly's curve, ported bit-for-bit from `Pool.sol`.
 *
 * A Solidly fork is NOT "UniV2 with a flag". It runs two different curves out of one contract:
 *
 *   volatile  x·y = k          — same shape as UniV2, but the fee is deducted from `amountIn`
 *                                BEFORE the curve, truncating once more than UniV2's fused form.
 *                                The results differ by a wei or two, which is enough to break an
 *                                exact `amountOutMinimum`.
 *   stable    x³y + y³x = k    — no closed-form inverse at all; the contract Newton-solves it.
 *
 * WHY IT IS COPIED RATHER THAN DERIVED. The correct answer is not the mathematical one, it is
 * whatever the contract computes — including its intermediate `/1e18` truncations, its 255-iteration
 * cap, and one genuine wart faithfully preserved below. A "cleaner" implementation that is
 * mathematically equivalent will disagree with `getAmountsOut` in the last few wei, and a quote that
 * disagrees with the router in the optimistic direction is a reverted swap.
 *
 * ⚠️ THE WART. Inside `_get_y`, the contract calls `_k(x0, y + 1)` with values that have ALREADY been
 * scaled to 1e18 — and `_k` scales them again by `decimals0`/`decimals1`. That is a bug in the
 * original Solidly code that every fork inherited, it is unreachable on most inputs, and it is
 * reproduced here on purpose. Fixing it would make this file disagree with the chain.
 *
 * Everything here is decimal-normalised to 1e18 internally. That is not cosmetic: the stable
 * invariant is only meaningful between comparable magnitudes, so a USDC(6)/DAI(18) pool priced
 * without the normalisation is off by 1e12.
 */

const E18 = 10n ** 18n;

/**
 * The chain would REVERT on this input — the trade cannot execute, we simply failed to compute it.
 *
 * Solidity 0.8 checks unsigned arithmetic and panics on underflow; BigInt happily goes negative and
 * keeps iterating, converging on a plausible number for an input the pool would refuse. Nothing
 * observed today crosses these boundaries, but "not reached at the sizes we tried" is not the same
 * as "cannot be reached" — the guards below make the parity structural instead of empirical.
 */
export class SolidlyUnquotableError extends Error {
  constructor(
    readonly reason:
      | "get_y-underflow"
      | "amount-out-underflow"
      | "no-convergence"
      | "overflow",
    detail: string
  ) {
    super(`solidly: ${reason} — ${detail}`);
    this.name = "SolidlyUnquotableError";
  }
}

const MAX_UINT256 = (1n << 256n) - 1n;

/**
 * Solidity computes every intermediate in uint256 and PANICS if one exceeds it. BigInt does not,
 * so each product has to be bounded explicitly or we compute happily past a value the chain refuses.
 *
 * This is not theoretical. `_get_y`'s `dy == 0` branch calls `_k(x0, y + 1)` with arguments that are
 * ALREADY 1e18-scaled, and `_k` scales them again by `1e18 / decimals`. On a 6-decimal quote that
 * multiplies y by 1e12 before raising it to the fourth power. Measured on the live Aerodrome
 * WETH/USDC stable pool at block 49627266, a 1e12 wei input overflows uint256 by **142,198,330x** —
 * the pool reverts, and without this guard we returned a confident 1905.
 */
function u256(v: bigint, what: string): bigint {
  if (v > MAX_UINT256) {
    throw new SolidlyUnquotableError("overflow", `${what} exceeds uint256 (${v})`);
  }
  return v;
}

/** `Pool._k` — the invariant. Volatile is plain `x·y`; stable is `x³y + y³x`, decimal-normalised. */
function invariant(x: bigint, y: bigint, stable: boolean, dec0: bigint, dec1: bigint): bigint {
  if (!stable) return u256(x * y, "_k volatile x*y");
  const _x = u256(x * E18, "_k x*1e18") / dec0;
  const _y = u256(y * E18, "_k y*1e18") / dec1;
  const _a = u256(_x * _y, "_k _x*_y") / E18;
  const _b = u256(_x * _x, "_k _x*_x") / E18 + u256(_y * _y, "_k _y*_y") / E18;
  return u256(_a * _b, "_k _a*_b") / E18;
}

/** `Pool._f` — the stable invariant on values already normalised to 1e18. */
function f(x0: bigint, y: bigint): bigint {
  const _a = u256(x0 * y, "_f x0*y") / E18;
  const _b = u256(x0 * x0, "_f x0*x0") / E18 + u256(y * y, "_f y*y") / E18;
  return u256(_a * _b, "_f _a*_b") / E18;
}

/** `Pool._d` — ∂f/∂y, the Newton step's denominator. */
function d(x0: bigint, y: bigint): bigint {
  const yy = u256(y * y, "_d y*y") / E18;
  const left = u256(u256(3n * x0, "_d 3*x0") * yy, "_d 3*x0*yy") / E18;
  const right = u256(u256(x0 * x0, "_d x0*x0") / E18 * x0, "_d x0^2*x0") / E18;
  return left + right;
}

/**
 * `Pool._get_y` — Newton's method for the y that restores the invariant.
 *
 * The 255-iteration cap and the `revert("!y")` are the contract's, kept so that an input the chain
 * would reject fails here too instead of returning a plausible number the swap will not honour.
 */
function getY(
  x0: bigint,
  xy: bigint,
  yStart: bigint,
  dec0: bigint,
  dec1: bigint
): bigint {
  let y = yStart;
  for (let i = 0; i < 255; i++) {
    const k = f(x0, y);
    const slope = d(x0, y);
    if (slope === 0n) {
      // Solidity panics on division by zero here; surfacing it beats returning a wrong y.
      throw new Error(`solidly _get_y: derivative is zero at y=${y}`);
    }
    if (k < xy) {
      let dy = ((xy - k) * E18) / slope;
      if (dy === 0n) {
        if (k === xy) return y;
        // The wart: x0 and y are 1e18-scaled, and _k scales them AGAIN. Faithful to the contract.
        if (invariant(x0, y + 1n, true, dec0, dec1) > xy) return y + 1n;
        dy = 1n;
      }
      y = y + dy;
    } else {
      let dy = ((k - xy) * E18) / slope;
      if (dy === 0n) {
        // `_f(x0, y - 1)` on chain: y == 0 underflows before _f is ever entered.
        if (y === 0n) {
          throw new SolidlyUnquotableError("get_y-underflow", "y - 1 with y = 0");
        }
        if (k === xy || f(x0, y - 1n) < xy) return y;
        dy = 1n;
      }
      if (dy > y) {
        throw new SolidlyUnquotableError("get_y-underflow", `dy ${dy} > y ${y}`);
      }
      y = y - dy;
    }
  }
  throw new SolidlyUnquotableError("no-convergence", "_get_y hit the 255-iteration cap");
}

export interface SolidlySwapParams {
  amountIn: bigint;
  /** which side is being sold — the curve is not symmetric once decimals differ */
  tokenInIsToken0: boolean;
  reserve0: bigint;
  reserve1: bigint;
  decimals0: number;
  decimals1: number;
  /** the pool's curve, fixed at creation. `false` still is NOT UniV2 — see the note above. */
  stable: boolean;
  /** from `factory.getFee(pool, stable)`, never a constant. Measured 5..200 on live Aerodrome pools. */
  feeBps: number;
}

/**
 * Exactly `Pool.getAmountOut`, both curves.
 *
 * Verified against `router.getAmountsOut` on live Aerodrome pools, stable and volatile, at several
 * sizes — the router calls straight through to this function, so it IS the reference.
 */
export function solidlyGetAmountOut(params: SolidlySwapParams): bigint {
  const { tokenInIsToken0, reserve0, reserve1, stable } = params;
  if (params.amountIn <= 0n) return 0n;
  if (reserve0 <= 0n || reserve1 <= 0n) {
    throw new Error(`insufficient liquidity: reserves ${reserve0}/${reserve1}`);
  }
  if (!Number.isInteger(params.feeBps) || params.feeBps < 0 || params.feeBps >= 10_000) {
    throw new Error(`fee ${params.feeBps} bps is not a valid Solidly fee`);
  }

  // The fee comes off the input FIRST and is then discarded — it never enters the curve. This is the
  // divergence from UniV2, which folds the fee into the curve's numerator and truncates once.
  let amountIn = params.amountIn - (params.amountIn * BigInt(params.feeBps)) / FEE_DENOMINATOR;

  if (!stable) {
    const [reserveIn, reserveOut] = tokenInIsToken0 ? [reserve0, reserve1] : [reserve1, reserve0];
    return (amountIn * reserveOut) / (reserveIn + amountIn);
  }

  const dec0 = 10n ** BigInt(params.decimals0);
  const dec1 = 10n ** BigInt(params.decimals1);

  // The invariant is computed from the RAW reserves — _k does its own scaling — and only then are
  // the reserves normalised. Reordering these two lines silently changes the answer.
  const xy = invariant(reserve0, reserve1, true, dec0, dec1);
  const r0 = (reserve0 * E18) / dec0;
  const r1 = (reserve1 * E18) / dec1;
  const [reserveA, reserveB] = tokenInIsToken0 ? [r0, r1] : [r1, r0];
  amountIn = tokenInIsToken0 ? (amountIn * E18) / dec0 : (amountIn * E18) / dec1;

  const yEnd = getY(amountIn + reserveA, xy, reserveB, dec0, dec1);
  if (yEnd > reserveB) {
    // `reserveB - _get_y(...)` on chain — an unsigned subtraction that panics rather than wrapping.
    throw new SolidlyUnquotableError(
      "amount-out-underflow",
      `_get_y returned ${yEnd} > reserveB ${reserveB}`
    );
  }
  const y = reserveB - yEnd;
  return (y * (tokenInIsToken0 ? dec1 : dec0)) / E18;
}

/**
 * The stable invariant, exposed for tests and diagnostics.
 *
 * Useful precisely because `x³y + y³x` has no closed-form inverse: the only way to check a stable
 * quote independently is to confirm the invariant did not shrink across it.
 */
export function solidlyInvariant(
  reserve0: bigint,
  reserve1: bigint,
  stable: boolean,
  decimals0: number,
  decimals1: number
): bigint {
  return invariant(reserve0, reserve1, stable, 10n ** BigInt(decimals0), 10n ** BigInt(decimals1));
}

/**
 * NO `solidlyGetAmountIn`, deliberately.
 *
 * `x³y + y³x = k` has no closed form for the input given a desired output, and the contract does not
 * offer one either — Aerodrome's router has `getAmountsOut` and no `getAmountsIn`. A binary search
 * over `solidlyGetAmountOut` would be easy to write and impossible to reconcile with any reference,
 * so exact-output swaps on a Solidly fork are simply not supported by this layer. `writer/router/`
 * only ever sells an exact input.
 */
