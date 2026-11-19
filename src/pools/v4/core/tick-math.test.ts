import { describe, it, expect } from "bun:test";
import {
  MIN_TICK,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MAX_SQRT_RATIO,
  Q96,
  getSqrtRatioAtTick,
  getTickAtSqrtRatio,
  nearestUsableTick,
  floorTick,
  sqrtRatioToPrice,
  priceToTick,
} from "./tick-math";

/**
 * Live slot0 of the NVDAB/USDT 1% pool (0x18d5…A4ad), read once via eth_call at
 * BSC block 114066656 and frozen here. These are the only "known-good" anchors that
 * cannot drift with our own implementation: the pool itself asserts the invariant
 * getSqrtRatioAtTick(tick) <= sqrtPriceX96 < getSqrtRatioAtTick(tick + 1) on every swap,
 * so an off-by-one anywhere in the bit ladder shows up here.
 *
 * Deliberately hardcoded — the suite must stay green with no RPC and no key.
 */
const LIVE = {
  block: 114_066_656n,
  sqrtPriceX96: 1164724781585187564277065137320n,
  tick: 53760,
} as const;

// Fixture, not a dependency. core/ must never reference a protocol or a deployment — these are
// just the shape of a real 18/18-decimal pool on a 200-tick grid, which is what the math is
// exercised against. Kept inline so this suite stays runnable with core/ alone on disk.
const POOL_NVDAB_USDT_10000 = { tickSpacing: 200, decimals0: 18, decimals1: 18 } as const;
const { tickSpacing, decimals0, decimals1 } = POOL_NVDAB_USDT_10000;

/**
 * Independent float cross-check of the 128-bit ladder: recover the tick from the ratio via
 * logs instead of the binary-search inverse, so a bad constant in getSqrtRatioAtTick cannot
 * be masked by a matching bug in getTickAtSqrtRatio.
 */
function tickFromRatioViaLogs(ratio: bigint): number {
  return (Math.log(Number(ratio) / Number(Q96)) * 2) / Math.log(1.0001);
}

function integerSqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/**
 * floor(sqrt(1.0001^tick) * 2^96), computed exactly — 1.0001^tick is the rational
 * 10001^|tick| / 10000^|tick|, so the whole thing is an integer square root with no floating
 * point and no magic constants anywhere.
 *
 * This is the only oracle in the suite that can see a corrupted entry in the bit ladder. The
 * ladder carries 128 bits of precision but only 96 survive into the result, so a wrong
 * constant has to be wrong in roughly its top 32 bits before ANY other test here reacts —
 * round-tripping and the log check are both far too coarse. Slow (big-integer pow at the
 * extremes), hence a short, targeted tick list.
 */
function exactSqrtRatio(tick: number): bigint {
  // Not `10001n ** a / 10000n ** a` any more: JSC caps a BigInt at ~2^20 bits and 10001^887272
  // needs ~11.8M, so the giant rational cannot even be materialized under Bun. Instead the ratio
  // is bounded from both sides in 512-fractional-bit fixed point — square-and-multiply where every
  // step truncates the lower bound and bumps the upper — and the answer is accepted only when both
  // bounds floor-sqrt to the SAME integer. That agreement is what makes this a certified floor
  // rather than an estimate; ~40 steps of 2^-512 rounding leave the interval ~2^-380 relative,
  // which cannot straddle an integer boundary at 2^96 scale except by an exact tie, and the one
  // exact case (tick 0) takes no steps at all.
  const a = BigInt(Math.abs(tick));
  const [nb, db] = tick >= 0 ? [10001n, 10000n] : [10000n, 10001n];
  const GUARD = 512n;
  const one = 1n << GUARD;
  let lo = one, hi = one;
  let loB = (nb << GUARD) / db;
  let hiB = ((nb << GUARD) + db - 1n) / db;
  for (let e = a; e > 0n; e >>= 1n) {
    if (e & 1n) { lo = (lo * loB) >> GUARD; hi = ((hi * hiB) >> GUARD) + 1n; }
    if (e > 1n) { loB = (loB * loB) >> GUARD; hiB = ((hiB * hiB) >> GUARD) + 1n; }
  }
  const floor = integerSqrt((lo << 192n) >> GUARD);
  const ceilFloor = integerSqrt(((hi << 192n) >> GUARD) + 1n);
  if (floor !== ceilFloor) throw new Error(`exactSqrtRatio(${tick}): interval too wide to certify the floor`);
  return floor;
}

describe("getSqrtRatioAtTick — anchored to live pool state", () => {
  it("brackets the pool's own sqrtPriceX96 between tick and tick+1", () => {
    expect(getSqrtRatioAtTick(LIVE.tick)).toBeLessThanOrEqual(LIVE.sqrtPriceX96);
    expect(getSqrtRatioAtTick(LIVE.tick + 1)).toBeGreaterThan(LIVE.sqrtPriceX96);
  });

  it("inverts the live sqrtPriceX96 back to the pool's reported tick", () => {
    expect(getTickAtSqrtRatio(LIVE.sqrtPriceX96)).toBe(LIVE.tick);
  });

  it("prices the live state at ~216 USDT per NVDAB", () => {
    // Both sides are 18 decimals, so the 10^(d0-d1) factor is exactly 1 and the raw pool
    // price IS the NVDAB price in USDT.
    const price = sqrtRatioToPrice(LIVE.sqrtPriceX96, decimals0, decimals1);
    expect(price).toBeGreaterThan(215);
    expect(price).toBeLessThan(217);
    expect(price).toBeCloseTo(Math.pow(1.0001, LIVE.tick), 1);
  });

  it("returns exactly 2^96 at tick 0", () => {
    expect(getSqrtRatioAtTick(0)).toBe(Q96);
    expect(getSqrtRatioAtTick(0)).toBe(79228162514264337593543950336n);
  });

  it("hits the published boundary constants at MIN_TICK / MAX_TICK", () => {
    expect(getSqrtRatioAtTick(MIN_TICK)).toBe(MIN_SQRT_RATIO);
    expect(getSqrtRatioAtTick(MAX_TICK)).toBe(MAX_SQRT_RATIO);
  });

  it("agrees with a log-domain reconstruction across the whole tick range", () => {
    for (const tick of [
      MIN_TICK,
      -800000,
      -500000,
      -100000,
      -53760,
      -200,
      -1,
      1,
      200,
      53760,
      100000,
      500000,
      800000,
      MAX_TICK,
    ]) {
      expect(Math.abs(tickFromRatioViaLogs(getSqrtRatioAtTick(tick)) - tick)).toBeLessThan(0.01);
    }
  });

  it("matches an exact integer-sqrt reference to within the deliberate round-up", () => {
    // The last line of getSqrtRatioAtTick rounds up so the inverse round-trips, so the result
    // is the exact floor or exactly one above it — never below, never further away.
    for (const tick of [MIN_TICK, -200000, -53772, -200, -1, 0, 1, 200, 53760, 53772, 200000]) {
      const diff = getSqrtRatioAtTick(tick) - exactSqrtRatio(tick);
      expect(diff).toBeGreaterThanOrEqual(0n);
      expect(diff).toBeLessThanOrEqual(1n);
    }
    expect(getSqrtRatioAtTick(0)).toBe(exactSqrtRatio(0));
  });

  it("stays within 1e-19 relative of the exact reference at the far positive end", () => {
    // Positive ticks go through the Q256/ratio inversion, which compounds the ladder's
    // truncation; by MAX_TICK that is ~3e-20 relative — still ~28 significant digits.
    for (const tick of [400000, 800000, MAX_TICK]) {
      const exact = exactSqrtRatio(tick);
      const diff = getSqrtRatioAtTick(tick) - exact;
      expect(diff).toBeGreaterThanOrEqual(0n);
      expect(Number(diff) / Number(exact)).toBeLessThan(1e-19);
    }
  });

  it("is strictly monotonic in tick", () => {
    let prev = getSqrtRatioAtTick(-400);
    for (let tick = -399; tick <= 400; tick++) {
      const cur = getSqrtRatioAtTick(tick);
      expect(cur).toBeGreaterThan(prev);
      prev = cur;
    }
  });

  it("makes one tickSpacing step a 2.02% price move on this pool", () => {
    // The pool's fee tier is 1% with tickSpacing 200; that is why a "±1%" band is
    // unrepresentable here and every range must be expressed in whole spacings.
    const lo = getSqrtRatioAtTick(LIVE.tick);
    const hi = getSqrtRatioAtTick(LIVE.tick + tickSpacing);
    const ratio = Number(hi) / Number(lo);
    expect(ratio * ratio).toBeCloseTo(1.0202, 4);
  });

  it("rejects out-of-range and non-integer ticks", () => {
    expect(() => getSqrtRatioAtTick(MAX_TICK + 1)).toThrow(/out of range/);
    expect(() => getSqrtRatioAtTick(MIN_TICK - 1)).toThrow(/out of range/);
    expect(() => getSqrtRatioAtTick(1.5)).toThrow(/integer/);
    expect(() => getSqrtRatioAtTick(NaN)).toThrow(/integer/);
  });
});

describe("getTickAtSqrtRatio", () => {
  it("round-trips every tick it is fed back", () => {
    const ticks = [
      MIN_TICK,
      MIN_TICK + 1,
      -887000,
      -500000,
      -100001,
      -53800,
      -53760,
      -53600,
      -1000,
      -201,
      -200,
      -199,
      -1,
      0,
      1,
      199,
      200,
      201,
      53600,
      53760,
      53772,
      53800,
      100001,
      500000,
      887000,
      // MAX_TICK itself maps to MAX_SQRT_RATIO, which is the exclusive upper bound of the
      // inverse's domain, so the highest round-trippable tick is MAX_TICK - 1.
      MAX_TICK - 1,
    ];
    for (const tick of ticks) {
      expect(getTickAtSqrtRatio(getSqrtRatioAtTick(tick))).toBe(tick);
    }
  });

  it("round-trips every multiple of tickSpacing near the live price", () => {
    for (let tick = LIVE.tick - 20 * tickSpacing; tick <= LIVE.tick + 20 * tickSpacing; tick += tickSpacing) {
      expect(getTickAtSqrtRatio(getSqrtRatioAtTick(tick))).toBe(tick);
    }
  });

  it("returns the greatest tick whose ratio is <= the input, not the nearest", () => {
    const base = getSqrtRatioAtTick(LIVE.tick);
    const next = getSqrtRatioAtTick(LIVE.tick + 1);
    // One wei below the next tick still belongs to the current tick.
    expect(getTickAtSqrtRatio(next - 1n)).toBe(LIVE.tick);
    expect(getTickAtSqrtRatio(next)).toBe(LIVE.tick + 1);
    expect(getTickAtSqrtRatio(base)).toBe(LIVE.tick);
  });

  it("accepts MIN_SQRT_RATIO but rejects anything outside [MIN, MAX)", () => {
    expect(getTickAtSqrtRatio(MIN_SQRT_RATIO)).toBe(MIN_TICK);
    expect(() => getTickAtSqrtRatio(MIN_SQRT_RATIO - 1n)).toThrow(/out of range/);
    expect(() => getTickAtSqrtRatio(MAX_SQRT_RATIO)).toThrow(/out of range/);
    expect(() => getTickAtSqrtRatio(0n)).toThrow(/out of range/);
    expect(() => getTickAtSqrtRatio(-1n)).toThrow(/out of range/);
  });
});

describe("nearestUsableTick — tickSpacing 200", () => {
  it("snaps to the closest multiple of the spacing", () => {
    expect(nearestUsableTick(53760, tickSpacing)).toBe(53800);
    expect(nearestUsableTick(53699, tickSpacing)).toBe(53600);
    expect(nearestUsableTick(53800, tickSpacing)).toBe(53800);
    expect(nearestUsableTick(0, tickSpacing)).toBe(0);
  });

  it("rounds halfway cases toward +infinity, on both signs", () => {
    // Math.round is half-up, not half-away-from-zero: 268.5 → 269 but -268.5 → -268.
    // Worth pinning because on this pool half a spacing is a 1.01% price difference.
    expect(nearestUsableTick(53700, tickSpacing)).toBe(53800);
    expect(nearestUsableTick(-53700, tickSpacing)).toBe(-53600);
  });

  it("handles negative ticks", () => {
    expect(nearestUsableTick(-53760, tickSpacing)).toBe(-53800);
    expect(nearestUsableTick(-53699, tickSpacing)).toBe(-53600);
    expect(nearestUsableTick(-201, tickSpacing)).toBe(-200);
    expect(nearestUsableTick(-199, tickSpacing)).toBe(-200);
    // -0.5 rounds to -0, and -0 * 200 is -0; Object.is-sensitive matchers need the sign.
    expect(nearestUsableTick(-100, tickSpacing)).toBe(-0);
    expect(nearestUsableTick(-99, tickSpacing)).toBe(-0);
  });

  it("pulls back inside the usable range instead of returning a tick the pool would reject", () => {
    expect(nearestUsableTick(MAX_TICK + 200, tickSpacing)).toBe(887200);
    expect(nearestUsableTick(MIN_TICK - 200, tickSpacing)).toBe(-887200);
    expect(nearestUsableTick(MAX_TICK, tickSpacing)).toBeLessThanOrEqual(MAX_TICK);
    expect(nearestUsableTick(MIN_TICK, tickSpacing)).toBeGreaterThanOrEqual(MIN_TICK);
  });

  it("always returns a multiple of the spacing", () => {
    for (let tick = -2000; tick <= 2000; tick += 7) {
      // Math.abs normalises the -0 that negative ticks legitimately produce.
      expect(Math.abs(nearestUsableTick(tick, tickSpacing) % tickSpacing)).toBe(0);
    }
  });

  it("rejects a non-positive spacing", () => {
    expect(() => nearestUsableTick(100, 0)).toThrow(/tickSpacing must be positive/);
    expect(() => nearestUsableTick(100, -200)).toThrow(/tickSpacing must be positive/);
  });
});

describe("floorTick — tickSpacing 200", () => {
  it("returns the lower edge of the bucket containing the tick", () => {
    expect(floorTick(53760, tickSpacing)).toBe(53600);
    expect(floorTick(53799, tickSpacing)).toBe(53600);
    expect(floorTick(53800, tickSpacing)).toBe(53800);
    expect(floorTick(0, tickSpacing)).toBe(0);
    expect(floorTick(199, tickSpacing)).toBe(0);
  });

  it("floors negative ticks DOWNWARD, not toward zero", () => {
    // The off-by-one that a truncating implementation would produce: -53700 must land on
    // -53800, not -53600. Getting this wrong silently mints the position one whole
    // spacing (2.02%) above where it was meant to sit.
    expect(floorTick(-53700, tickSpacing)).toBe(-53800);
    expect(floorTick(-1, tickSpacing)).toBe(-200);
    expect(floorTick(-199, tickSpacing)).toBe(-200);
    expect(floorTick(-200, tickSpacing)).toBe(-200);
    expect(floorTick(-201, tickSpacing)).toBe(-400);
  });

  it("satisfies floor(t) <= t < floor(t) + spacing for both signs", () => {
    for (let tick = -3000; tick <= 3000; tick += 13) {
      const floored = floorTick(tick, tickSpacing);
      expect(floored).toBeLessThanOrEqual(tick);
      expect(tick).toBeLessThan(floored + tickSpacing);
      expect(Math.abs(floored % tickSpacing)).toBe(0);
    }
  });

  it("never rounds up, unlike nearestUsableTick", () => {
    expect(floorTick(53760, tickSpacing)).toBeLessThan(nearestUsableTick(53760, tickSpacing));
  });
});

describe("sqrtRatioToPrice / priceToTick", () => {
  it("prices tick 0 at exactly 1 for an equal-decimals pool", () => {
    expect(sqrtRatioToPrice(Q96, 18, 18)).toBe(1);
    expect(priceToTick(1, 18, 18)).toBe(0);
  });

  it("round-trips the live price back to within one tick", () => {
    const price = sqrtRatioToPrice(LIVE.sqrtPriceX96, decimals0, decimals1);
    const tick = priceToTick(price, decimals0, decimals1);
    expect(Math.abs(tick - LIVE.tick)).toBeLessThanOrEqual(1);
  });

  it("applies the decimals correction for an unequal-decimals pool", () => {
    // 18/6 (e.g. a WETH/USDC-shaped pool) shifts the human price by 10^12.
    expect(sqrtRatioToPrice(Q96, 18, 6)).toBeCloseTo(1e12, 0);
    expect(priceToTick(1e12, 18, 6)).toBe(0);
  });

  it("floors rather than rounds, so a price maps into the tick that contains it", () => {
    const tick = priceToTick(Math.pow(1.0001, 53760.9), 18, 18);
    expect(tick).toBe(53760);
  });
});
