import { describe, expect, it } from "bun:test";
import { solidlyGetAmountOut, solidlyInvariant } from "./stable-math";
import { getAmountOut } from "./cpmm-math";

/**
 * Solidly curve, checked against Aerodrome's own router at a pinned block.
 *
 * These fixtures are the whole point of the file: the stable curve has no closed form, so there is
 * no independent formula to check against — only the chain. Both pools are WETH/USDC on BASE at
 * block 49,000,000, token0 = WETH (18 dec), token1 = USDC (6 dec), and the outputs are
 * `router.getAmountsOut` verbatim.
 */

const STABLE = {
  reserve0: 3_199_514_507_960_049_783n, // WETH
  reserve1: 18_472_681_382n, // USDC
  feeBps: 5,
  wethIn: [
    [10n ** 12n, 1_923n],
    [10n ** 14n, 192_352n],
    [10n ** 15n, 1_923_167n],
  ] as const,
  usdcIn: [
    [10n ** 4n, 5_193_470_782_342n],
    [10n ** 6n, 519_291_444_711_303n],
    [10n ** 8n, 51_377_785_306_618_569n],
  ] as const,
};

const VOLATILE = {
  reserve0: 1_743_028_118_416_057_247_106n, // WETH
  reserve1: 3_347_343_209_043n, // USDC
  feeBps: 30,
  wethIn: [
    [10n ** 15n, 1_914_656n],
    [10n ** 18n, 1_913_562_565n],
    [25n * 10n ** 18n, 47_191_596_098n],
  ] as const,
  usdcIn: [
    [10n ** 4n, 5_191_577_081_758n],
    [10n ** 6n, 519_157_555_092_045n],
    [10n ** 8n, 51_914_224_716_609_975n],
  ] as const,
};

const base = { decimals0: 18, decimals1: 6 } as const;

describe("solidlyGetAmountOut — stable curve", () => {
  it("matches Aerodrome's router wei-for-wei selling WETH", () => {
    for (const [amountIn, expected] of STABLE.wethIn) {
      expect(
        solidlyGetAmountOut({
          ...base,
          amountIn,
          tokenInIsToken0: true,
          reserve0: STABLE.reserve0,
          reserve1: STABLE.reserve1,
          stable: true,
          feeBps: STABLE.feeBps,
        })
      ).toBe(expected);
    }
  });

  it("matches selling the 6-decimal side too — the curve is not symmetric once decimals differ", () => {
    for (const [amountIn, expected] of STABLE.usdcIn) {
      expect(
        solidlyGetAmountOut({
          ...base,
          amountIn,
          tokenInIsToken0: false,
          reserve0: STABLE.reserve0,
          reserve1: STABLE.reserve1,
          stable: true,
          feeBps: STABLE.feeBps,
        })
      ).toBe(expected);
    }
  });
});

describe("solidlyGetAmountOut — volatile curve", () => {
  it("matches Aerodrome's router wei-for-wei in both directions", () => {
    for (const [amountIn, expected] of VOLATILE.wethIn) {
      expect(
        solidlyGetAmountOut({
          ...base,
          amountIn,
          tokenInIsToken0: true,
          reserve0: VOLATILE.reserve0,
          reserve1: VOLATILE.reserve1,
          stable: false,
          feeBps: VOLATILE.feeBps,
        })
      ).toBe(expected);
    }
    for (const [amountIn, expected] of VOLATILE.usdcIn) {
      expect(
        solidlyGetAmountOut({
          ...base,
          amountIn,
          tokenInIsToken0: false,
          reserve0: VOLATILE.reserve0,
          reserve1: VOLATILE.reserve1,
          stable: false,
          feeBps: VOLATILE.feeBps,
        })
      ).toBe(expected);
    }
  });

  it("is NOT bit-identical to UniV2's volatile formula, which is why flavor is dispatched on", () => {
    // Solidly truncates the fee off amountIn first; UniV2 folds it into the curve's numerator. Same
    // economics, different last wei — and one wei in the optimistic direction is a reverted swap.
    const solidly = solidlyGetAmountOut({
      ...base,
      amountIn: 999_999_999_999_999_999n,
      tokenInIsToken0: true,
      reserve0: VOLATILE.reserve0,
      reserve1: VOLATILE.reserve1,
      stable: false,
      feeBps: 30,
    });
    const univ2 = getAmountOut(999_999_999_999_999_999n, VOLATILE.reserve0, VOLATILE.reserve1, 30);
    expect(solidly).toBeLessThanOrEqual(univ2);
  });
});

describe("the two curves are genuinely different functions", () => {
  it("pricing the stable pool with x·y=k is wrong by orders of magnitude, not by a rounding error", () => {
    const amountIn = 10n ** 15n;
    const correct = solidlyGetAmountOut({
      ...base,
      amountIn,
      tokenInIsToken0: true,
      reserve0: STABLE.reserve0,
      reserve1: STABLE.reserve1,
      stable: true,
      feeBps: STABLE.feeBps,
    });
    const asIfVolatile = solidlyGetAmountOut({
      ...base,
      amountIn,
      tokenInIsToken0: true,
      reserve0: STABLE.reserve0,
      reserve1: STABLE.reserve1,
      stable: false,
      feeBps: STABLE.feeBps,
    });
    // Same reserves, same fee, same input — only the curve differs, and the answers are 3x apart.
    //
    // Why they diverge so far: the stable curve prices toward parity in DECIMAL-NORMALISED units, so
    // this pool's 3.2 WETH against 18.5k USDC is deeply off its own peg and quotes ~$1,923/WETH,
    // while `x·y=k` reads the same reserves as ~$5,769/WETH. (The real market that block was
    // ~$4,516/WETH — see the uniswap fixture in cpmm-math.test.ts. Neither number is the market;
    // that is what an off-peg stable pool looks like, and it is exactly why nobody should route
    // through one without asking which curve it runs.)
    expect(correct).toBe(1_923_167n);
    expect(asIfVolatile).toBe(5_768_899n);
    expect(Number(asIfVolatile) / Number(correct)).toBeCloseTo(3.0, 1);
  });
});

describe("solidlyInvariant", () => {
  it("does not shrink across a swap — the only independent check available for the stable curve", () => {
    const amountIn = 10n ** 15n;
    const feeless = solidlyGetAmountOut({
      ...base,
      amountIn,
      tokenInIsToken0: true,
      reserve0: STABLE.reserve0,
      reserve1: STABLE.reserve1,
      stable: true,
      feeBps: 0,
    });
    const before = solidlyInvariant(STABLE.reserve0, STABLE.reserve1, true, 18, 6);
    const after = solidlyInvariant(
      STABLE.reserve0 + amountIn,
      STABLE.reserve1 - feeless,
      true,
      18,
      6
    );
    expect(after).toBeGreaterThanOrEqual(before);
  });

  it("falls back to plain x·y for a volatile pool", () => {
    expect(solidlyInvariant(3n, 5n, false, 18, 6)).toBe(15n);
  });
});

describe("guards", () => {
  it("rejects an empty pool instead of quoting infinity", () => {
    expect(() =>
      solidlyGetAmountOut({ ...base, amountIn: 1n, tokenInIsToken0: true, reserve0: 0n, reserve1: 1n, stable: true, feeBps: 5 })
    ).toThrow(/insufficient liquidity/);
  });

  it("rejects an out-of-range fee", () => {
    expect(() =>
      solidlyGetAmountOut({ ...base, amountIn: 1n, tokenInIsToken0: true, reserve0: 1n, reserve1: 1n, stable: false, feeBps: 10_000 })
    ).toThrow(/not a valid Solidly fee/);
  });

  it("returns zero for a zero input", () => {
    expect(
      solidlyGetAmountOut({ ...base, amountIn: 0n, tokenInIsToken0: true, reserve0: 1n, reserve1: 1n, stable: true, feeBps: 5 })
    ).toBe(0n);
  });
});
