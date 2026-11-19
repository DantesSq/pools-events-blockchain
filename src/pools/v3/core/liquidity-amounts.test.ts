import { describe, it, expect } from "bun:test";
import {
  getAmount0ForLiquidity,
  getAmount1ForLiquidity,
  getAmountsForLiquidity,
  getLiquidityForAmount0,
  getLiquidityForAmount1,
  getLiquidityForAmounts,
  budgetToAmounts,
  computeUncollectedFees,
  getFeeGrowthInside,
} from "./liquidity-amounts";
import { getSqrtRatioAtTick, Q96, Q128, Q256 } from "./tick-math";

/**
 * NVDAB/USDT 1% pool (0x18d5…A4ad) read once at BSC block 114066656 and frozen here —
 * slot0, liquidity, both global fee accumulators and the two initialised ticks bounding the
 * bucket the price sat in. Using the pool's own numbers means the fee-growth tests are
 * exercising values with the real magnitudes (a 1e35 / 1e37 accumulator against a 7.7e22
 * liquidity), which is where Q128 truncation and 2^256 wrapping actually bite.
 *
 * Deliberately hardcoded — the suite must stay green with no RPC and no key.
 */
const LIVE = {
  block: 114_066_656n,
  sqrtPriceX96: 1164724781585187564277065137320n,
  tick: 53760,
  liquidity: 77274696556100156935353n,
  feeGrowthGlobal0X128: 104918469631190575943285859948181450n,
  feeGrowthGlobal1X128: 22578587414158207702913214258291696165n,
  /** ticks(53600) — initialised while the price was above it, so it carries the global snapshot */
  lower: {
    tick: 53600,
    feeGrowthOutside0X128: 103559879382898505347087212891409250n,
    feeGrowthOutside1X128: 22011746151476791766439645646107719931n,
  },
  /** ticks(53800) — initialised while the price was below it, so both accumulators are still 0 */
  upper: {
    tick: 53800,
    feeGrowthOutside0X128: 0n,
    feeGrowthOutside1X128: 0n,
  },
} as const;

// Fixture, not a dependency. core/ must never reference a protocol or a deployment — these are
// just the shape of a real 18/18-decimal pool on a 200-tick grid, which is what the math is
// exercised against. Kept inline so this suite stays runnable with core/ alone on disk.
const POOL_NVDAB_USDT_10000 = { tickSpacing: 200, decimals0: 18, decimals1: 18 } as const;
const { decimals0, decimals1, tickSpacing } = POOL_NVDAB_USDT_10000;

const TICK_LOWER = LIVE.lower.tick;
const TICK_UPPER = LIVE.upper.tick;
const SQRT_LOWER = getSqrtRatioAtTick(TICK_LOWER);
const SQRT_UPPER = getSqrtRatioAtTick(TICK_UPPER);
const SQRT_BELOW = getSqrtRatioAtTick(TICK_LOWER - 4 * tickSpacing);
const SQRT_ABOVE = getSqrtRatioAtTick(TICK_UPPER + 4 * tickSpacing);

/** NVDAB price in USDT at tick 53772, the state this app was designed against. */
const NVDAB_USD = 216.357;
const SQRT_53772 = getSqrtRatioAtTick(53772);

/** Deterministic PRNG so a fuzz failure is reproducible from the source alone. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("getAmountsForLiquidity — the three price regimes", () => {
  const L = 10n ** 21n;

  it("holds only token0 when the price is below the range", () => {
    const { amount0, amount1 } = getAmountsForLiquidity(SQRT_BELOW, SQRT_LOWER, SQRT_UPPER, L);
    expect(amount1).toBe(0n);
    expect(amount0).toBeGreaterThan(0n);
    expect(amount0).toBe(getAmount0ForLiquidity(SQRT_LOWER, SQRT_UPPER, L));
  });

  it("holds both tokens when the price is inside the range", () => {
    const { amount0, amount1 } = getAmountsForLiquidity(
      LIVE.sqrtPriceX96,
      SQRT_LOWER,
      SQRT_UPPER,
      L
    );
    expect(amount0).toBeGreaterThan(0n);
    expect(amount1).toBeGreaterThan(0n);
    expect(amount0).toBe(getAmount0ForLiquidity(LIVE.sqrtPriceX96, SQRT_UPPER, L));
    expect(amount1).toBe(getAmount1ForLiquidity(SQRT_LOWER, LIVE.sqrtPriceX96, L));
  });

  it("holds only token1 when the price is above the range", () => {
    const { amount0, amount1 } = getAmountsForLiquidity(SQRT_ABOVE, SQRT_LOWER, SQRT_UPPER, L);
    expect(amount0).toBe(0n);
    expect(amount1).toBeGreaterThan(0n);
    expect(amount1).toBe(getAmount1ForLiquidity(SQRT_LOWER, SQRT_UPPER, L));
  });

  it("treats the range edges as out of range, matching the pool's <= / < comparisons", () => {
    // At exactly sqrtLower the position is 100% token0; at exactly sqrtUpper it is 100% token1.
    // Off by one on either comparison silently flips which asset a re-range settles in.
    expect(getAmountsForLiquidity(SQRT_LOWER, SQRT_LOWER, SQRT_UPPER, L).amount1).toBe(0n);
    expect(getAmountsForLiquidity(SQRT_UPPER, SQRT_LOWER, SQRT_UPPER, L).amount0).toBe(0n);
    // One tick inside either edge already puts a real amount on the other side.
    const justAbove = getSqrtRatioAtTick(TICK_LOWER + 1);
    const justBelow = getSqrtRatioAtTick(TICK_UPPER - 1);
    expect(getAmountsForLiquidity(justAbove, SQRT_LOWER, SQRT_UPPER, L).amount1).toBeGreaterThan(0n);
    expect(getAmountsForLiquidity(justBelow, SQRT_LOWER, SQRT_UPPER, L).amount0).toBeGreaterThan(0n);
    // A single wei of sqrt price is below the Q96 resolution of the token1 leg, so it still
    // truncates to zero — the position is in range, it just holds dust.
    expect(getAmountsForLiquidity(SQRT_LOWER + 1n, SQRT_LOWER, SQRT_UPPER, L).amount1).toBe(0n);
  });

  it("does not care which way round the bounds are passed", () => {
    for (const p of [SQRT_BELOW, LIVE.sqrtPriceX96, SQRT_ABOVE]) {
      expect(getAmountsForLiquidity(p, SQRT_LOWER, SQRT_UPPER, L)).toEqual(
        getAmountsForLiquidity(p, SQRT_UPPER, SQRT_LOWER, L)
      );
    }
  });

  it("shifts monotonically from token0 to token1 as the price walks up the range", () => {
    let prev = getAmountsForLiquidity(SQRT_LOWER, SQRT_LOWER, SQRT_UPPER, L);
    for (let tick = TICK_LOWER + 10; tick <= TICK_UPPER; tick += 10) {
      const cur = getAmountsForLiquidity(getSqrtRatioAtTick(tick), SQRT_LOWER, SQRT_UPPER, L);
      expect(cur.amount0).toBeLessThanOrEqual(prev.amount0);
      expect(cur.amount1).toBeGreaterThanOrEqual(prev.amount1);
      prev = cur;
    }
    expect(prev.amount0).toBe(0n);
  });

  it("is linear in liquidity", () => {
    const one = getAmountsForLiquidity(LIVE.sqrtPriceX96, SQRT_LOWER, SQRT_UPPER, L);
    const ten = getAmountsForLiquidity(LIVE.sqrtPriceX96, SQRT_LOWER, SQRT_UPPER, L * 10n);
    // Rounding is down, so 10x liquidity is within 10 wei of 10x the amounts.
    expect(ten.amount0 - one.amount0 * 10n).toBeLessThanOrEqual(10n);
    expect(ten.amount1 - one.amount1 * 10n).toBeLessThanOrEqual(10n);
    expect(getAmountsForLiquidity(LIVE.sqrtPriceX96, SQRT_LOWER, SQRT_UPPER, 0n)).toEqual({
      amount0: 0n,
      amount1: 0n,
    });
  });

  it("reproduces the pool's real in-bucket inventory at the live block", () => {
    // The pool's whole active liquidity, valued across [53600, 53800) at the live price:
    // ~10.28 NVDAB + ~9099 USDT ≈ $11.3k. A sanity anchor on the absolute magnitudes,
    // which pure round-trip properties cannot catch.
    const { amount0, amount1 } = getAmountsForLiquidity(
      LIVE.sqrtPriceX96,
      SQRT_LOWER,
      SQRT_UPPER,
      LIVE.liquidity
    );
    expect(Number(amount0) / 10 ** decimals0).toBeCloseTo(10.278, 2);
    expect(Number(amount1) / 10 ** decimals1).toBeCloseTo(9099.43, 1);
  });

  it("rejects a non-positive lower bound", () => {
    expect(() => getAmount0ForLiquidity(0n, SQRT_UPPER, L)).toThrow(/must be > 0/);
    expect(() => getAmount0ForLiquidity(SQRT_UPPER, 0n, L)).toThrow(/must be > 0/);
  });
});

describe("getLiquidityForAmounts → getAmountsForLiquidity round-trip", () => {
  /**
   * The safety property the whole mint path rests on: the amounts implied by the liquidity we
   * ask for must never exceed the amounts we actually hold. Rounding up by even one wei makes
   * the NPM pull more than the approval covers and the mint reverts.
   */
  function expectNoOverspend(sqrtP: bigint, amount0: bigint, amount1: bigint): bigint {
    const liquidity = getLiquidityForAmounts(sqrtP, SQRT_LOWER, SQRT_UPPER, amount0, amount1);
    const back = getAmountsForLiquidity(sqrtP, SQRT_LOWER, SQRT_UPPER, liquidity);
    expect(back.amount0).toBeLessThanOrEqual(amount0);
    expect(back.amount1).toBeLessThanOrEqual(amount1);
    return liquidity;
  }

  it("never rounds up, in range", () => {
    expectNoOverspend(LIVE.sqrtPriceX96, 5n * 10n ** 18n, 1000n * 10n ** 18n);
  });

  it("never rounds up, below or above the range", () => {
    expectNoOverspend(SQRT_BELOW, 5n * 10n ** 18n, 1000n * 10n ** 18n);
    expectNoOverspend(SQRT_ABOVE, 5n * 10n ** 18n, 1000n * 10n ** 18n);
  });

  it("never rounds up across a deterministic sweep of budgets and prices", () => {
    const rng = mulberry32(0x18d52270);
    for (let i = 0; i < 400; i++) {
      // 1 wei .. ~1e24 raw, i.e. dust up to a million-token position.
      const amount0 = BigInt(Math.floor(rng() * 1e15)) * BigInt(Math.floor(rng() * 1e9) + 1);
      const amount1 = BigInt(Math.floor(rng() * 1e15)) * BigInt(Math.floor(rng() * 1e9) + 1);
      const tick = TICK_LOWER - 400 + Math.floor(rng() * (TICK_UPPER - TICK_LOWER + 800));
      expectNoOverspend(getSqrtRatioAtTick(tick), amount0, amount1);
    }
  });

  it("never rounds up for very narrow and very wide ranges", () => {
    for (const [lo, hi] of [
      [TICK_LOWER, TICK_LOWER + tickSpacing], // the minimum legal width, 2.02%
      [TICK_LOWER - 50 * tickSpacing, TICK_UPPER + 50 * tickSpacing],
      [-887200, 887200], // effectively full range on this spacing
    ] as const) {
      const a = getSqrtRatioAtTick(lo);
      const b = getSqrtRatioAtTick(hi);
      const amount0 = 7n * 10n ** 18n;
      const amount1 = 1523n * 10n ** 18n;
      const liquidity = getLiquidityForAmounts(LIVE.sqrtPriceX96, a, b, amount0, amount1);
      const back = getAmountsForLiquidity(LIVE.sqrtPriceX96, a, b, liquidity);
      expect(back.amount0).toBeLessThanOrEqual(amount0);
      expect(back.amount1).toBeLessThanOrEqual(amount1);
    }
  });

  it("floors liquidity against the exact rational rather than rounding it up", () => {
    /**
     * Stronger than the round-trip above, which the two floors inside getAmountsForLiquidity
     * can absorb: this pins the rounding DIRECTION of the liquidity itself against the exact
     * rational L = amount0 * sqrtA * sqrtB / (2^96 * (sqrtB - sqrtA)). A ceil here would ask
     * the NPM for liquidity the caller cannot fund.
     */
    const rng = mulberry32(0x5eed1e);
    for (let i = 0; i < 200; i++) {
      const amount = BigInt(Math.floor(rng() * 1e15)) * BigInt(Math.floor(rng() * 1e9) + 1);
      const lo = TICK_LOWER - 200 + Math.floor(rng() * 200);
      const hi = TICK_UPPER + Math.floor(rng() * 2000);
      const a = getSqrtRatioAtTick(lo);
      const b = getSqrtRatioAtTick(hi);

      expect(getLiquidityForAmount0(a, b, amount)).toBeLessThanOrEqual((amount * a * b) / (Q96 * (b - a)));
      expect(getLiquidityForAmount1(a, b, amount)).toBeLessThanOrEqual((amount * Q96) / (b - a));
    }
  });

  it("takes the binding side and leaves the surplus unspent", () => {
    // Deliberately lopsided: far more USDT than the range can pair with 0.001 NVDAB.
    const amount0 = 10n ** 15n;
    const amount1 = 10n ** 24n;
    const liquidity = getLiquidityForAmounts(
      LIVE.sqrtPriceX96,
      SQRT_LOWER,
      SQRT_UPPER,
      amount0,
      amount1
    );
    expect(liquidity).toBe(getLiquidityForAmount0(LIVE.sqrtPriceX96, SQRT_UPPER, amount0));
    const back = getAmountsForLiquidity(LIVE.sqrtPriceX96, SQRT_LOWER, SQRT_UPPER, liquidity);
    expect(back.amount1).toBeLessThan(amount1 / 100n); // token1 barely touched
  });

  it("ignores the irrelevant side when the price is outside the range", () => {
    expect(getLiquidityForAmounts(SQRT_BELOW, SQRT_LOWER, SQRT_UPPER, 10n ** 18n, 0n)).toBe(
      getLiquidityForAmount0(SQRT_LOWER, SQRT_UPPER, 10n ** 18n)
    );
    expect(getLiquidityForAmounts(SQRT_ABOVE, SQRT_LOWER, SQRT_UPPER, 0n, 10n ** 18n)).toBe(
      getLiquidityForAmount1(SQRT_LOWER, SQRT_UPPER, 10n ** 18n)
    );
    // In range, a zero on either side pins liquidity to zero — MIN of the two constraints.
    expect(
      getLiquidityForAmounts(LIVE.sqrtPriceX96, SQRT_LOWER, SQRT_UPPER, 0n, 10n ** 24n)
    ).toBe(0n);
  });
});

describe("budgetToAmounts", () => {
  const base = {
    sqrtRatioX96: SQRT_53772,
    sqrtRatioAX96: SQRT_LOWER,
    sqrtRatioBX96: SQRT_UPPER,
    decimals0,
    decimals1,
    price0Usd: NVDAB_USD,
    price1Usd: 1,
  };

  const usdValue = (amount0: bigint, amount1: bigint) =>
    (Number(amount0) / 10 ** decimals0) * NVDAB_USD + Number(amount1) / 10 ** decimals1;

  it("lands within 1% of the requested budget across realistic sizes", () => {
    for (const budgetUsd of [50, 100, 1000, 25_000, 500_000]) {
      const { amount0, amount1 } = budgetToAmounts({ ...base, budgetUsd });
      const value = usdValue(amount0, amount1);
      expect(Math.abs(value - budgetUsd) / budgetUsd).toBeLessThan(0.01);
      // Never over-commits: the 1e6 scale quantisation floors, so the fill is at or under budget.
      expect(value).toBeLessThanOrEqual(budgetUsd);
    }
  });

  it("splits the budget across both legs when the price sits inside the range", () => {
    const { amount0, amount1 } = budgetToAmounts({ ...base, budgetUsd: 10_000 });
    expect(amount0).toBeGreaterThan(0n);
    expect(amount1).toBeGreaterThan(0n);
    // Tick 53772 sits 172 ticks above the lower edge of a 200-tick range, i.e. near the top,
    // so the position is mostly USDT and only lightly exposed to NVDAB.
    const usd0 = (Number(amount0) / 10 ** decimals0) * NVDAB_USD;
    expect(usd0 / 10_000).toBeLessThan(0.2);
  });

  it("returns a liquidity value consistent with the amounts it reports", () => {
    const { amount0, amount1, liquidity } = budgetToAmounts({ ...base, budgetUsd: 5_000 });
    expect(liquidity).toBeGreaterThan(0n);
    expect(getAmountsForLiquidity(base.sqrtRatioX96, SQRT_LOWER, SQRT_UPPER, liquidity)).toEqual({
      amount0,
      amount1,
    });
  });

  it("hits the budget single-sided when the range is entirely above or below the price", () => {
    const below = budgetToAmounts({ ...base, sqrtRatioX96: SQRT_BELOW, budgetUsd: 20_000 });
    expect(below.amount1).toBe(0n);
    expect(Math.abs(usdValue(below.amount0, below.amount1) - 20_000) / 20_000).toBeLessThan(0.01);

    const above = budgetToAmounts({ ...base, sqrtRatioX96: SQRT_ABOVE, budgetUsd: 20_000 });
    expect(above.amount0).toBe(0n);
    expect(Math.abs(usdValue(above.amount0, above.amount1) - 20_000) / 20_000).toBeLessThan(0.01);
  });

  it("scales linearly with the budget", () => {
    const small = budgetToAmounts({ ...base, budgetUsd: 1_000 });
    const large = budgetToAmounts({ ...base, budgetUsd: 100_000 });
    expect(Number(large.liquidity) / Number(small.liquidity)).toBeCloseTo(100, 0);
  });

  it("refuses to size a position it cannot value", () => {
    // A dead price feed must fail loudly rather than mint a zero-liquidity NFT and burn gas.
    expect(() =>
      budgetToAmounts({ ...base, budgetUsd: 1_000, price0Usd: 0, price1Usd: 0 })
    ).toThrow(/zero USD/);
    expect(() =>
      budgetToAmounts({ ...base, sqrtRatioX96: SQRT_BELOW, budgetUsd: 1_000, price0Usd: 0 })
    ).toThrow(/zero USD/);
  });
});

describe("computeUncollectedFees", () => {
  // The real feeGrowthInside of [53600, 53800) at the live block, i.e. everything the bucket
  // earned since tick 53600 was initialised.
  const DELTA0 = 1358590248292070596198647056772200n;
  const DELTA1 = 566841262681415936473568612183976234n;
  const EXPECTED_FEES0 = 308522155087861959n; // ~0.3085 NVDAB
  const EXPECTED_FEES1 = 128723938785109570089n; // ~128.72 USDT

  it("computes fees from a plain forward-growing accumulator", () => {
    const { fees0, fees1 } = computeUncollectedFees({
      liquidity: LIVE.liquidity,
      feeGrowthInside0LastX128: 0n,
      feeGrowthInside1LastX128: 0n,
      feeGrowthInside0X128: DELTA0,
      feeGrowthInside1X128: DELTA1,
    });
    expect(fees0).toBe(EXPECTED_FEES0);
    expect(fees1).toBe(EXPECTED_FEES1);
    expect(Number(fees1) / 1e18).toBeCloseTo(128.72, 1);
  });

  it("yields the same fees no matter where the accumulator sits, including past 2^256", () => {
    /**
     * The accumulators are uint256 that are MEANT to overflow — Pool.sol adds into them with
     * unchecked arithmetic and never resets. Once feeGrowthInside wraps, the current value is
     * NUMERICALLY SMALLER than the position's stored `last`, and a naive `current - last`
     * goes negative. Only the delta is meaningful, and it must survive the wrap.
     */
    let sawWrap = false;
    for (const offset of [0n, 1000n, Q256 / 2n, Q256 - 1n, Q256 - DELTA0 / 2n, Q256 - DELTA1 / 3n]) {
      const last0 = offset % Q256;
      const last1 = offset % Q256;
      const cur0 = (offset + DELTA0) % Q256;
      const cur1 = (offset + DELTA1) % Q256;
      if (cur0 < last0 || cur1 < last1) sawWrap = true;

      const { fees0, fees1 } = computeUncollectedFees({
        liquidity: LIVE.liquidity,
        feeGrowthInside0LastX128: last0,
        feeGrowthInside1LastX128: last1,
        feeGrowthInside0X128: cur0,
        feeGrowthInside1X128: cur1,
      });
      expect(fees0).toBe(EXPECTED_FEES0);
      expect(fees1).toBe(EXPECTED_FEES1);
    }
    expect(sawWrap).toBe(true); // the offsets above really do exercise the wrap
  });

  it("handles the maximal wrap: last at 2^256-1, current at 0", () => {
    const { fees0 } = computeUncollectedFees({
      liquidity: Q128,
      feeGrowthInside0LastX128: Q256 - 1n,
      feeGrowthInside1LastX128: 0n,
      feeGrowthInside0X128: 0n,
      feeGrowthInside1X128: 0n,
    });
    // delta is 1, and liquidity Q128 exactly cancels the Q128 divisor.
    expect(fees0).toBe(1n);
  });

  it("wraps a realistic single-block growth that straddles the boundary", () => {
    const growth = 4_200_000_000_000_000_000_000n;
    const last = Q256 - growth / 3n; // two thirds of the growth lands after the wrap
    const current = (last + growth) % Q256;
    expect(current).toBeLessThan(last);

    const { fees0 } = computeUncollectedFees({
      liquidity: LIVE.liquidity,
      feeGrowthInside0LastX128: last,
      feeGrowthInside1LastX128: 0n,
      feeGrowthInside0X128: current,
      feeGrowthInside1X128: 0n,
    });
    expect(fees0).toBe((growth * LIVE.liquidity) / Q128);
    expect(fees0).toBeGreaterThan(0n);
  });

  it("returns zero for an untouched or empty position", () => {
    expect(
      computeUncollectedFees({
        liquidity: LIVE.liquidity,
        feeGrowthInside0LastX128: DELTA0,
        feeGrowthInside1LastX128: DELTA1,
        feeGrowthInside0X128: DELTA0,
        feeGrowthInside1X128: DELTA1,
      })
    ).toEqual({ fees0: 0n, fees1: 0n });

    expect(
      computeUncollectedFees({
        liquidity: 0n,
        feeGrowthInside0LastX128: 0n,
        feeGrowthInside1LastX128: 0n,
        feeGrowthInside0X128: DELTA0,
        feeGrowthInside1X128: DELTA1,
      })
    ).toEqual({ fees0: 0n, fees1: 0n });
  });

  it("truncates sub-wei fee growth downward rather than inventing a wei", () => {
    const nearlyOne = computeUncollectedFees({
      liquidity: 1n,
      feeGrowthInside0LastX128: 0n,
      feeGrowthInside1LastX128: 0n,
      feeGrowthInside0X128: Q128 - 1n,
      feeGrowthInside1X128: Q128,
    });
    expect(nearlyOne.fees0).toBe(0n);
    expect(nearlyOne.fees1).toBe(1n);
  });
});

describe("getFeeGrowthInside", () => {
  const globals = {
    feeGrowthGlobal0X128: LIVE.feeGrowthGlobal0X128,
    feeGrowthGlobal1X128: LIVE.feeGrowthGlobal1X128,
    lowerFeeGrowthOutside0X128: LIVE.lower.feeGrowthOutside0X128,
    lowerFeeGrowthOutside1X128: LIVE.lower.feeGrowthOutside1X128,
    upperFeeGrowthOutside0X128: LIVE.upper.feeGrowthOutside0X128,
    upperFeeGrowthOutside1X128: LIVE.upper.feeGrowthOutside1X128,
  };
  const range = { tickLower: TICK_LOWER, tickUpper: TICK_UPPER };

  it("subtracts both sides when the current tick is inside the range", () => {
    const inside = getFeeGrowthInside({ tickCurrent: LIVE.tick, ...range, ...globals });
    expect(inside.feeGrowthInside0X128).toBe(1358590248292070596198647056772200n);
    expect(inside.feeGrowthInside1X128).toBe(566841262681415936473568612183976234n);
    // Growth accrued strictly inside the bucket must be a slice of the global total.
    expect(inside.feeGrowthInside0X128).toBeLessThan(LIVE.feeGrowthGlobal0X128);
    expect(inside.feeGrowthInside1X128).toBeLessThan(LIVE.feeGrowthGlobal1X128);
  });

  it("flips the lower tick's contribution when the current tick is below the range", () => {
    // below := global - lowerOutside, so inside collapses to the lower tick's own snapshot.
    const inside = getFeeGrowthInside({ tickCurrent: TICK_LOWER - 1, ...range, ...globals });
    expect(inside.feeGrowthInside0X128).toBe(LIVE.lower.feeGrowthOutside0X128);
    expect(inside.feeGrowthInside1X128).toBe(LIVE.lower.feeGrowthOutside1X128);
  });

  it("flips the upper tick's contribution when the current tick is above the range", () => {
    // With upperOutside still 0, above := global, so inside underflows to -lowerOutside mod 2^256.
    // That looks absurd as an absolute number and is entirely correct: only deltas are meaningful.
    const inside = getFeeGrowthInside({ tickCurrent: TICK_UPPER + 1, ...range, ...globals });
    expect(inside.feeGrowthInside0X128).toBe(Q256 - LIVE.lower.feeGrowthOutside0X128);
    expect(inside.feeGrowthInside1X128).toBe(Q256 - LIVE.lower.feeGrowthOutside1X128);
  });

  it("puts the boundary ticks on the correct side of the comparison", () => {
    // tickCurrent == tickLower counts as inside (>=), tickCurrent == tickUpper counts as above (<).
    expect(getFeeGrowthInside({ tickCurrent: TICK_LOWER, ...range, ...globals })).toEqual(
      getFeeGrowthInside({ tickCurrent: LIVE.tick, ...range, ...globals })
    );
    expect(getFeeGrowthInside({ tickCurrent: TICK_UPPER, ...range, ...globals })).toEqual(
      getFeeGrowthInside({ tickCurrent: TICK_UPPER + 1, ...range, ...globals })
    );
  });

  it("always returns a value inside the uint256 domain, in every regime", () => {
    for (const tickCurrent of [TICK_LOWER - 10_000, TICK_LOWER, LIVE.tick, TICK_UPPER, TICK_UPPER + 10_000]) {
      const inside = getFeeGrowthInside({ tickCurrent, ...range, ...globals });
      for (const v of [inside.feeGrowthInside0X128, inside.feeGrowthInside1X128]) {
        expect(v).toBeGreaterThanOrEqual(0n);
        expect(v).toBeLessThan(Q256);
      }
    }
  });

  it("does plain arithmetic on small synthetic values", () => {
    const inside = getFeeGrowthInside({
      tickCurrent: 100,
      tickLower: 0,
      tickUpper: 200,
      feeGrowthGlobal0X128: 1000n,
      feeGrowthGlobal1X128: 2000n,
      lowerFeeGrowthOutside0X128: 100n,
      lowerFeeGrowthOutside1X128: 200n,
      upperFeeGrowthOutside0X128: 250n,
      upperFeeGrowthOutside1X128: 500n,
    });
    expect(inside).toEqual({ feeGrowthInside0X128: 650n, feeGrowthInside1X128: 1300n });
  });

  it("survives a global accumulator that has itself wrapped past 2^256", () => {
    // After the global wraps, an old tick snapshot is numerically LARGER than the global.
    // `global - outside` must still produce the true elapsed growth.
    const inside = getFeeGrowthInside({
      tickCurrent: -1,
      tickLower: 0,
      tickUpper: 200,
      feeGrowthGlobal0X128: 500n,
      feeGrowthGlobal1X128: 500n,
      lowerFeeGrowthOutside0X128: Q256 - 1000n,
      lowerFeeGrowthOutside1X128: Q256 - 1000n,
      upperFeeGrowthOutside0X128: 0n,
      upperFeeGrowthOutside1X128: 0n,
    });
    // below = (500 - (2^256 - 1000)) mod 2^256 = 1500, so inside = (500 - 1500) mod 2^256.
    expect(inside.feeGrowthInside0X128).toBe(Q256 - 1000n);
    expect(inside.feeGrowthInside1X128).toBe(Q256 - 1000n);
  });

  it("feeds computeUncollectedFees correctly across a global wrap", () => {
    // End to end: a position sits in range while the global accumulator rolls over between two
    // snapshots. The reported fees must be exactly growth * L / 2^128 with no sign flip.
    const growth = 987_654_321_000_000_000_000_000n;
    const lowerOutside = 12_345_678_901_234_567_890n;
    const before = getFeeGrowthInside({
      tickCurrent: 100,
      tickLower: 0,
      tickUpper: 200,
      feeGrowthGlobal0X128: Q256 - growth / 2n,
      feeGrowthGlobal1X128: Q256 - growth / 2n,
      lowerFeeGrowthOutside0X128: lowerOutside,
      lowerFeeGrowthOutside1X128: lowerOutside,
      upperFeeGrowthOutside0X128: 0n,
      upperFeeGrowthOutside1X128: 0n,
    });
    const after = getFeeGrowthInside({
      tickCurrent: 100,
      tickLower: 0,
      tickUpper: 200,
      feeGrowthGlobal0X128: (Q256 - growth / 2n + growth) % Q256,
      feeGrowthGlobal1X128: (Q256 - growth / 2n + growth) % Q256,
      lowerFeeGrowthOutside0X128: lowerOutside,
      lowerFeeGrowthOutside1X128: lowerOutside,
      upperFeeGrowthOutside0X128: 0n,
      upperFeeGrowthOutside1X128: 0n,
    });
    expect(after.feeGrowthInside0X128).toBeLessThan(before.feeGrowthInside0X128);

    const { fees0, fees1 } = computeUncollectedFees({
      liquidity: LIVE.liquidity,
      feeGrowthInside0LastX128: before.feeGrowthInside0X128,
      feeGrowthInside1LastX128: before.feeGrowthInside1X128,
      feeGrowthInside0X128: after.feeGrowthInside0X128,
      feeGrowthInside1X128: after.feeGrowthInside1X128,
    });
    expect(fees0).toBe((growth * LIVE.liquidity) / Q128);
    expect(fees1).toBe(fees0);
  });
});

describe("Q96 / Q128 constants used by the amount math", () => {
  it("are the exact fixed-point scales the pool encodes with", () => {
    expect(Q96).toBe(2n ** 96n);
    expect(Q128).toBe(2n ** 128n);
    expect(getAmount1ForLiquidity(Q96, 2n * Q96, Q96)).toBe(Q96);
  });
});
