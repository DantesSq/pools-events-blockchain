import { sqrtBigInt } from "@/pools/v2/core/cpmm-math";
import { getAmount0Delta, getAmount1Delta } from "@/pools/v3/core/swap-math";
import { getSqrtRatioAtTick } from "@/pools/v3/core/tick-math";
import type { TickBand } from "@/tracker/clmm/band";

/** √1.02 in millionths: a 2% move of the price is a 0.995% move of its square root */
const SQRT_MOVE = 1_009_950n;
const MILLION = 1_000_000n;
/** a 2% move is 198 ticks of 1.0001 */
export const TWO_PERCENT_TICKS = 199;

export type TickLiquidity = { tick: number; liquidityNet: bigint };

/**
 * A pool's price, raw token1 per raw token0 as √P·2^96, and its in-range liquidity. A v3 or v4 pool
 * whose ticks are known also carries its current tick and every initialized tick within 2% of the
 * price. Without them its in-range liquidity is taken to span the 2%, as a v2 pair's spans every price.
 */
export type PoolPrice = { sqrtPriceX96: bigint; liquidity: bigint; ticks?: { current: number; initialized: readonly TickLiquidity[] } };

/**
 * A pool's depth within 2% of its price, in raw units of token `side`: the smaller of what comes out
 * of `side` as the price moves 2% against it and what comes out of the other token the other way,
 * valued at the price. A pool funded on one side only, as a minted token's often is, reads as empty.
 */
export function twoSidedDepth(price: PoolPrice, side: 0 | 1): bigint {
  const out0 = amountOut(price, 0);
  const out1 = amountOut(price, 1);
  const squared = price.sqrtPriceX96 * price.sqrtPriceX96;
  if (side === 1) return min(out1, (out0 * squared) >> 192n);
  return min(out0, (out1 << 192n) / squared);
}

/** What comes out of `token` as the price moves 2% away from it, liquidity changing at each tick crossed. */
function amountOut(price: PoolPrice, token: 0 | 1): bigint {
  const { sqrtPriceX96, ticks } = price;
  // token1 comes out as token0 goes in, which lowers the price
  const falling = token === 1;
  const limit = falling ? sqrtPriceX96 * MILLION / SQRT_MOVE : sqrtPriceX96 * SQRT_MOVE / MILLION;
  const crossed = (ticks?.initialized ?? [])
    .filter(({ tick }) => (falling ? tick <= ticks!.current : tick > ticks!.current))
    .sort((a, b) => (falling ? b.tick - a.tick : a.tick - b.tick));
  let liquidity = price.liquidity;
  let from = sqrtPriceX96;
  let out = 0n;
  for (const { tick, liquidityNet } of crossed) {
    const at = getSqrtRatioAtTick(tick);
    if (falling ? at <= limit : at >= limit) break;
    out += segmentOut(from, at, liquidity, token);
    liquidity += falling ? -liquidityNet : liquidityNet;
    from = at;
  }
  return out + segmentOut(from, limit, liquidity, token);
}

function segmentOut(from: bigint, to: bigint, liquidity: bigint, token: 0 | 1): bigint {
  if (liquidity <= 0n) return 0n;
  return token === 1 ? getAmount1Delta(from, to, liquidity, false) : getAmount0Delta(from, to, liquidity, false);
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/**
 * A v3 or v4 pool's state as a price, with its ticks when its band reaches 2% each way: a band
 * that stops sooner would hide ticks the depth crosses. An inconsistent or unpriced pool has none.
 */
export function clmmPrice(state: { sqrtPriceX96: bigint; tick: number; liquidity: bigint; band?: TickBand; inconsistent?: true }): PoolPrice | undefined {
  const { sqrtPriceX96, tick, liquidity, band } = state;
  if (state.inconsistent || sqrtPriceX96 === 0n) return undefined;
  if (!band || band.lower > tick - TWO_PERCENT_TICKS || band.upper < tick + TWO_PERCENT_TICKS) return { sqrtPriceX96, liquidity };
  const initialized = band.sorted.map((at) => ({ tick: at, liquidityNet: band.ticks.get(at)!.liquidityNet }));
  return { sqrtPriceX96, liquidity, ticks: { current: tick, initialized } };
}

/** A v2 pair as the in-range liquidity and price of a pool whose liquidity spans every price: L = √(r0·r1), √P = √(r1/r0). */
export function v2Price(reserve0: bigint, reserve1: bigint): PoolPrice | undefined {
  const sqrtPriceX96 = reserve0 === 0n ? 0n : sqrtBigInt((reserve1 << 192n) / reserve0);
  return sqrtPriceX96 === 0n ? undefined : { sqrtPriceX96, liquidity: sqrtBigInt(reserve0 * reserve1) };
}

/** Raw token1 per raw token0. */
export function rawPrice(price: PoolPrice): number {
  return (Number(price.sqrtPriceX96) / 2 ** 96) ** 2;
}
