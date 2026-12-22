// Imports only pure math modules (no viem): the Redis client a consumer copies imports this file.
import { FEE_DENOMINATOR } from "./constants";
import { SolidlyUnquotableError } from "./stable-math";

/**
 * Classic Solidly v1 (`x³y + y³x = k`) and Camelot V2 swap math, verified bit-for-bit on Arbitrum
 * One against live `pair.getAmountOut` calls on 2026-12-22.
 *
 * WHY THIS IS SEPARATE FROM `stable-math.ts` (Aerodrome / Velodrome v2):
 *  - Classic Solidly v1 (Ramses V2, Camelot V2 stable) stops Newton's iteration when
 *    `|y - yPrev| <= 1` and evaluates `_f` as `x0*(y³)/1e18 + (x0³)*y/1e18`. Aerodrome's newer
 *    `Pool.sol` iterates until `dy == 0` with an extra `_k(x0, y+1)` check. On live Ramses V2
 *    stable pairs (`USDC.e/DAI`, `WETH/ARB`, `WETH/wstETH`, `WETH/RAM`) Aerodrome's solver
 *    diverges or fails to converge where Ramses returns an exact output; this solver matches
 *    10/10 live Ramses quotes and 8/8 live Camelot stable quotes with 0 wei error.
 *  - Camelot V2 uses a `100_000` fee denominator (`0.1` bps resolution) with directional fees
 *    (`token0FeePercent` / `token1FeePercent`), fuses the fee into `x·y = k` on volatile pairs
 *    (like UniV2, NOT Solidly's pre-deducted volatile formula), and pre-deducts the fee before
 *    classic Solidly v1's curve on stable pairs.
 */

const E18 = 10n ** 18n;
const MAX_UINT256 = (1n << 256n) - 1n;
export const CAMELOT_FEE_DENOMINATOR = 100_000n;

function u256(v: bigint, what: string): bigint {
  if (v > MAX_UINT256) {
    throw new SolidlyUnquotableError("overflow", `${what} exceeds uint256 (${v})`);
  }
  return v;
}

function kV1(x: bigint, y: bigint, dec0: bigint, dec1: bigint): bigint {
  const _x = u256(x * E18, "_k x*1e18") / dec0;
  const _y = u256(y * E18, "_k y*1e18") / dec1;
  const _a = u256(_x * _y, "_k _x*_y") / E18;
  const _b = u256(_x * _x, "_k _x*_x") / E18 + u256(_y * _y, "_k _y*_y") / E18;
  return u256(_a * _b, "_k _a*_b") / E18;
}

function fV1(x0: bigint, y: bigint): bigint {
  const yy = u256(y * y, "_f y*y") / E18;
  const yyy = u256(yy * y, "_f y^2*y") / E18;
  const left = u256(x0 * yyy, "_f x0*y^3") / E18;
  const xx = u256(x0 * x0, "_f x0*x0") / E18;
  const xxx = u256(xx * x0, "_f x0^2*x0") / E18;
  const right = u256(xxx * y, "_f x0^3*y") / E18;
  return u256(left + right, "_f left+right");
}

function dV1(x0: bigint, y: bigint): bigint {
  const yy = u256(y * y, "_d y*y") / E18;
  const left = u256(u256(3n * x0, "_d 3*x0") * yy, "_d 3*x0*y^2") / E18;
  const xx = u256(x0 * x0, "_d x0*x0") / E18;
  const right = u256(xx * x0, "_d x0^2*x0") / E18;
  return u256(left + right, "_d left+right");
}

function getYV1(x0: bigint, xy: bigint, yStart: bigint): bigint {
  let y = yStart;
  for (let i = 0; i < 255; i++) {
    const yPrev = y;
    const k = fV1(x0, y);
    const slope = dV1(x0, y);
    if (slope === 0n) {
      throw new Error(`solidly-v1 _get_y: derivative is zero at y=${y}`);
    }
    if (k < xy) {
      const dy = u256((xy - k) * E18, "_get_y (xy-k)*1e18") / slope;
      y = u256(y + dy, "_get_y y+dy");
    } else {
      const dy = u256((k - xy) * E18, "_get_y (k-xy)*1e18") / slope;
      if (dy > y) {
        throw new SolidlyUnquotableError("get_y-underflow", `dy ${dy} > y ${y}`);
      }
      y = y - dy;
    }
    if (y > yPrev) {
      if (y - yPrev <= 1n) return y;
    } else {
      if (yPrev - y <= 1n) return y;
    }
  }
  throw new SolidlyUnquotableError("no-convergence", "_get_y hit the 255-iteration cap");
}

function stableV1OutAfterFee(
  amountInAfterFee: bigint,
  tokenInIsToken0: boolean,
  reserve0: bigint,
  reserve1: bigint,
  decimals0: number,
  decimals1: number,
): bigint {
  const dec0 = 10n ** BigInt(decimals0);
  const dec1 = 10n ** BigInt(decimals1);
  const xy = kV1(reserve0, reserve1, dec0, dec1);
  const r0 = u256(reserve0 * E18, "r0*1e18") / dec0;
  const r1 = u256(reserve1 * E18, "r1*1e18") / dec1;
  const [reserveA, reserveB] = tokenInIsToken0 ? [r0, r1] : [r1, r0];
  const amountIn = tokenInIsToken0
    ? u256(amountInAfterFee * E18, "amt*1e18") / dec0
    : u256(amountInAfterFee * E18, "amt*1e18") / dec1;

  const yEnd = getYV1(u256(amountIn + reserveA, "x0"), xy, reserveB);
  if (yEnd > reserveB) {
    throw new SolidlyUnquotableError("amount-out-underflow", `_get_y returned ${yEnd} > reserveB ${reserveB}`);
  }
  const dy = reserveB - yEnd;
  return u256(dy * (tokenInIsToken0 ? dec1 : dec0), "dy*dec") / E18;
}

export interface SolidlyV1SwapParams {
  amountIn: bigint;
  tokenInIsToken0: boolean;
  reserve0: bigint;
  reserve1: bigint;
  decimals0: number;
  decimals1: number;
  stable: boolean;
  /** bips out of 10,000, from `factory.pairFee(pair)` */
  feeBps: number;
}

/** Classic Solidly v1 `Pair.getAmountOut` (Ramses V2): fee deducted first, volatile `x·y=k` or stable v1. */
export function solidlyV1GetAmountOut(params: SolidlyV1SwapParams): bigint {
  const { tokenInIsToken0, reserve0, reserve1, stable, feeBps } = params;
  if (params.amountIn <= 0n) return 0n;
  if (reserve0 <= 0n || reserve1 <= 0n) {
    throw new Error(`insufficient liquidity: reserves ${reserve0}/${reserve1}`);
  }
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) {
    throw new Error(`fee ${feeBps} bps is not a valid Solidly v1 fee`);
  }
  const amountInAfterFee = params.amountIn - (params.amountIn * BigInt(feeBps)) / FEE_DENOMINATOR;
  if (!stable) {
    const [reserveIn, reserveOut] = tokenInIsToken0 ? [reserve0, reserve1] : [reserve1, reserve0];
    return (amountInAfterFee * reserveOut) / (reserveIn + amountInAfterFee);
  }
  return stableV1OutAfterFee(amountInAfterFee, tokenInIsToken0, reserve0, reserve1, params.decimals0, params.decimals1);
}

export interface CamelotSwapParams {
  amountIn: bigint;
  tokenInIsToken0: boolean;
  reserve0: bigint;
  reserve1: bigint;
  decimals0: number;
  decimals1: number;
  stable: boolean;
  /** `token0FeePercent` out of 100,000 (applied when `tokenInIsToken0 === true`) */
  fee0: number;
  /** `token1FeePercent` out of 100,000 (applied when `tokenInIsToken0 === false`) */
  fee1: number;
}

/**
 * Exact `CamelotPair.getAmountOut`:
 *  - volatile (`stable === false`): UniV2 fused formula with `FEE_DENOMINATOR = 100_000` and directional fee;
 *  - stable (`stable === true`): fee pre-deducted (`100_000` denominator) + classic Solidly v1 curve.
 */
export function camelotGetAmountOut(params: CamelotSwapParams): bigint {
  const { amountIn, tokenInIsToken0, reserve0, reserve1, stable, fee0, fee1 } = params;
  if (amountIn <= 0n) return 0n;
  if (reserve0 <= 0n || reserve1 <= 0n) {
    throw new Error(`insufficient liquidity: reserves ${reserve0}/${reserve1}`);
  }
  const fee = tokenInIsToken0 ? fee0 : fee1;
  if (!Number.isInteger(fee) || fee < 0 || fee >= 100_000) {
    throw new Error(`fee ${fee} / 100000 is not a valid Camelot V2 fee`);
  }
  const feeBig = BigInt(fee);
  if (!stable) {
    const [reserveIn, reserveOut] = tokenInIsToken0 ? [reserve0, reserve1] : [reserve1, reserve0];
    const amountInWithFee = amountIn * (CAMELOT_FEE_DENOMINATOR - feeBig);
    return (amountInWithFee * reserveOut) / (reserveIn * CAMELOT_FEE_DENOMINATOR + amountInWithFee);
  }
  const amountInAfterFee = amountIn - (amountIn * feeBig) / CAMELOT_FEE_DENOMINATOR;
  return stableV1OutAfterFee(amountInAfterFee, tokenInIsToken0, reserve0, reserve1, params.decimals0, params.decimals1);
}
