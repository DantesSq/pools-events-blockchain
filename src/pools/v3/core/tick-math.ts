/**
 * Exact Q96 tick math — BigInt end to end.
 *
 * The repo already has tick↔price conversion in `@/pools/math/tick-walk` and
 * `@/pools/math/algebra/price`, but those are FLOAT (`Number(sqrtPriceX96)/2**96`,
 * `Math.pow(1.0001, tick/2)`). That is a deliberate and correct tradeoff for signal-grade
 * arbitrage estimates — ~1e-6 relative error on numbers only used to rank opportunities.
 *
 * It is the WRONG tool for deriving mint amounts. Real BSC pool liquidity is ~1e20–1e24, far
 * past 2^53, so a float round-trip drifts the amount0/amount1 ratio away from what the pool
 * will actually accept, and the mint either reverts on amountMin or silently deposits a
 * different ratio than intended. Hence this parallel exact module. Do NOT retrofit the float
 * path — both are correct for their own job.
 *
 * Ported from Uniswap V3 TickMath.sol. PancakeSwap v3 is a verbatim fork of this math
 * (verified on-chain: pool selectors and behaviour are identical), so the same constants hold.
 */

export const MIN_TICK = -887272;
export const MAX_TICK = 887272;

/** getSqrtRatioAtTick(MIN_TICK) */
export const MIN_SQRT_RATIO = 4295128739n;
/** getSqrtRatioAtTick(MAX_TICK) */
export const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

export const Q96 = 2n ** 96n;
export const Q128 = 2n ** 128n;
export const Q256 = 2n ** 256n;

/**
 * sqrt(1.0001^tick) * 2^96, exact.
 *
 * Works by decomposing |tick| into bits and multiplying the precomputed sqrt(1.0001^(2^i))
 * constants — the same fixed-point ladder the contract uses, so results match on-chain
 * behaviour bit for bit.
 */
export function getSqrtRatioAtTick(tick: number): bigint {
  if (!Number.isInteger(tick)) throw new Error(`tick must be an integer, got ${tick}`);
  const absTick = tick < 0 ? -tick : tick;
  if (absTick > MAX_TICK) throw new Error(`tick ${tick} out of range`);

  let ratio =
    (absTick & 0x1) !== 0
      ? 0xfffcb933bd6fad37aa2d162d1a594001n
      : 0x100000000000000000000000000000000n;

  if ((absTick & 0x2) !== 0) ratio = (ratio * 0xfff97272373d413259a46990580e213an) >> 128n;
  if ((absTick & 0x4) !== 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdccn) >> 128n;
  if ((absTick & 0x8) !== 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0n) >> 128n;
  if ((absTick & 0x10) !== 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644n) >> 128n;
  if ((absTick & 0x20) !== 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0n) >> 128n;
  if ((absTick & 0x40) !== 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861n) >> 128n;
  if ((absTick & 0x80) !== 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053n) >> 128n;
  if ((absTick & 0x100) !== 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4n) >> 128n;
  if ((absTick & 0x200) !== 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54n) >> 128n;
  if ((absTick & 0x400) !== 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3n) >> 128n;
  if ((absTick & 0x800) !== 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9n) >> 128n;
  if ((absTick & 0x1000) !== 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825n) >> 128n;
  if ((absTick & 0x2000) !== 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5n) >> 128n;
  if ((absTick & 0x4000) !== 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7n) >> 128n;
  if ((absTick & 0x8000) !== 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6n) >> 128n;
  if ((absTick & 0x10000) !== 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9n) >> 128n;
  if ((absTick & 0x20000) !== 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604n) >> 128n;
  if ((absTick & 0x40000) !== 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98n) >> 128n;
  if ((absTick & 0x80000) !== 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2n) >> 128n;

  if (tick > 0) ratio = Q256 / ratio;

  // Q128.128 → Q64.96, rounding up so getTickAtSqrtRatio always round-trips
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

/** Greatest tick whose sqrt ratio is <= sqrtPriceX96. Inverse of getSqrtRatioAtTick. */
export function getTickAtSqrtRatio(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 < MIN_SQRT_RATIO || sqrtPriceX96 >= MAX_SQRT_RATIO) {
    throw new Error(`sqrtPriceX96 ${sqrtPriceX96} out of range`);
  }

  const ratio = sqrtPriceX96 << 32n;

  // msb via binary search
  let r = ratio;
  let msb = 0n;
  for (const [shift, threshold] of [
    [128n, 0x100000000000000000000000000000000n],
    [64n, 0x10000000000000000n],
    [32n, 0x100000000n],
    [16n, 0x10000n],
    [8n, 0x100n],
    [4n, 0x10n],
    [2n, 0x4n],
    [1n, 0x2n],
  ] as const) {
    const f = r >= threshold ? shift : 0n;
    msb += f;
    r >>= f;
  }

  r = msb >= 128n ? ratio >> (msb - 127n) : ratio << (127n - msb);

  let log2 = (msb - 128n) << 64n;
  for (let i = 0; i < 14; i++) {
    r = (r * r) >> 127n;
    const f = r >> 128n;
    log2 |= f << BigInt(63 - i);
    r >>= f;
  }

  const logSqrt10001 = log2 * 255738958999603826347141n;

  const tickLow = Number((logSqrt10001 - 3402992956809132418596140100660247210n) >> 128n);
  const tickHi = Number((logSqrt10001 + 291339464771989622907027621153398088495n) >> 128n);

  if (tickLow === tickHi) return tickLow;
  return getSqrtRatioAtTick(tickHi) <= sqrtPriceX96 ? tickHi : tickLow;
}

/**
 * Snap a tick to the pool's grid.
 *
 * This is not cosmetic — the pool REVERTS on a tick that is not a multiple of tickSpacing.
 * On the NVDAB 1% pool tickSpacing is 200, i.e. one step is a 2.02% price move, so the
 * rounding direction materially changes the position.
 *
 * ⚠️ ASYMMETRIC ACROSS ZERO, deliberately: Math.round is half-UP, not half-away-from-zero, so
 * an exact half rounds up on both signs — nearestUsableTick(53700, 200) is 53800 but
 * nearestUsableTick(-53700, 200) is -53600. This matches @uniswap/v3-sdk exactly and is kept
 * for that reason; diverging would surprise anyone who knows the reference implementation.
 * It is invisible on NVDAB/USDT (ticks are positive), but on a pool priced below 1 — where
 * ticks go negative — half a spacing here is a 1.01% shift in the band. Use floorTick when you
 * need sign-independent behaviour.
 *
 * Also note both this and floorTick can return -0 for inputs in (-tickSpacing, 0]. It compares
 * equal to 0 with ==/===, but Object.is(-0, 0) is false, so an `expect(...).toBe(0)` or a Map
 * key will see a difference.
 */
export function nearestUsableTick(tick: number, tickSpacing: number): number {
  if (tickSpacing <= 0) throw new Error(`tickSpacing must be positive, got ${tickSpacing}`);
  const rounded = Math.round(tick / tickSpacing) * tickSpacing;
  if (rounded < MIN_TICK) return rounded + tickSpacing;
  if (rounded > MAX_TICK) return rounded - tickSpacing;
  return rounded;
}

/** Largest multiple of tickSpacing <= tick — the lower edge of the bucket containing `tick`. */
export function floorTick(tick: number, tickSpacing: number): number {
  return Math.floor(tick / tickSpacing) * tickSpacing;
}

/** Human price of token0 in token1, from sqrtPriceX96. Float — display only, never for sizing. */
export function sqrtRatioToPrice(
  sqrtPriceX96: bigint,
  decimals0: number,
  decimals1: number
): number {
  const s = Number(sqrtPriceX96) / Number(Q96);
  return s * s * Math.pow(10, decimals0 - decimals1);
}

/** Inverse of sqrtRatioToPrice, for turning a target price into a tick. Float — display only. */
export function priceToTick(price: number, decimals0: number, decimals1: number): number {
  const adjusted = price / Math.pow(10, decimals0 - decimals1);
  return Math.floor(Math.log(adjusted) / Math.log(1.0001));
}
