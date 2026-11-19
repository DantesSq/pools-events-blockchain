import { describe, expect, it } from "bun:test";
import {
  amountsForLiquidity,
  getAmountIn,
  getAmountOut,
  liquidityForAmounts,
  optimalDeposit,
  quote,
  sqrtBigInt,
} from "./cpmm-math";
import { MINIMUM_LIQUIDITY } from "./abi";

/**
 * Offline half of the CPMM math. The half that actually matters is the reference-implementation
 * comparison against each fork's own router, which needs a network and lives in
 * `../protocols/conformance.test.ts` behind V2_CONFORMANCE_LIVE=1.
 *
 * The fixtures below are the ones the live suite reproduced exactly, pinned so a refactor that
 * breaks the math fails offline too.
 */

/**
 * Uniswap v2 WETH/USDC on Ethereum, pinned at block 23,500,000.
 *
 * token0 is USDC, token1 is WETH — the sort is by address, not by intuition, and getting it
 * backwards is the single easiest way to quote a pair upside down.
 */
const UNI_WETH_USDC = {
  reserveUsdc: 14_794_210_487_696n,
  reserveWeth: 3_265_052_016_974_858_242_047n,
  /** router.getAmountsOut(amountIn, [WETH, USDC])[1] at that block */
  wethToUsdc: [
    [10n ** 15n, 4_517_484n],
    [10n ** 18n, 4_516_107_314n],
    [25n * 10n ** 18n, 112_081_541_756n],
  ] as const,
};

describe("getAmountOut", () => {
  it("reproduces uniswap/ETH's own router wei-for-wei at three sizes", () => {
    for (const [amountIn, expected] of UNI_WETH_USDC.wethToUsdc) {
      expect(
        getAmountOut(amountIn, UNI_WETH_USDC.reserveWeth, UNI_WETH_USDC.reserveUsdc, 30)
      ).toBe(expected);
    }
  });

  it("a fee that is wrong by 5 bps is wrong by more than a wei — this is not a rounding concern", () => {
    // PancakeSwap's 25 applied to a Uniswap pair. The gap is ~0.05% of the fill, which is exactly
    // enough to make an amountOutMinimum derived from it unsatisfiable.
    const right = getAmountOut(10n ** 18n, UNI_WETH_USDC.reserveWeth, UNI_WETH_USDC.reserveUsdc, 30);
    const wrong = getAmountOut(10n ** 18n, UNI_WETH_USDC.reserveWeth, UNI_WETH_USDC.reserveUsdc, 25);
    expect(wrong).toBeGreaterThan(right);
    expect(Number(wrong - right) / Number(right)).toBeCloseTo(0.0005, 5);
  });

  it("charges the fee on the INPUT, not the output", () => {
    // With a 0 fee the result is the pure curve; with 30bps it is strictly smaller, and the gap is
    // NOT simply 0.3% of the zero-fee answer — the fee also fails to move the reserve.
    const free = getAmountOut(1000n, 1_000_000n, 1_000_000n, 0);
    const paid = getAmountOut(1000n, 1_000_000n, 1_000_000n, 30);
    expect(paid).toBeLessThan(free);
    expect(free).toBe(999n);
    expect(paid).toBe(996n);
  });

  it("is exact under the denominator rescale every fork does differently", () => {
    // Uniswap writes 997/1000, Pancake 9975/10000, Biswap 999/1000, ApeSwap 998/1000. Expressing
    // them all out of 10000 multiplies numerator and denominator by the same integer, and integer
    // division is invariant under that — this is why one formula serves all five.
    const r = 123_456_789_012_345n;
    const uniStyle = (10n ** 18n * 997n * r) / (r * 1000n + 10n ** 18n * 997n);
    expect(getAmountOut(10n ** 18n, r, r, 30)).toBe(uniStyle);
  });

  it("returns zero for a zero input instead of dividing", () => {
    expect(getAmountOut(0n, 1000n, 1000n, 30)).toBe(0n);
  });

  it("throws on an empty reserve rather than quoting infinity", () => {
    expect(() => getAmountOut(1n, 0n, 1000n, 30)).toThrow(/insufficient liquidity/);
    expect(() => getAmountOut(1n, 1000n, 0n, 30)).toThrow(/insufficient liquidity/);
  });

  it("rejects a fee that is not a v2 fee", () => {
    expect(() => getAmountOut(1n, 1000n, 1000n, 10_000)).toThrow(/not a valid v2 fee/);
    expect(() => getAmountOut(1n, 1000n, 1000n, -1)).toThrow(/not a valid v2 fee/);
  });
});

describe("getAmountIn", () => {
  it("round-trips against getAmountOut — paying the computed input buys at least the target", () => {
    const reserveIn = 5_000n * 10n ** 18n;
    const reserveOut = 9_000_000n * 10n ** 6n;
    for (const target of [1n * 10n ** 6n, 1_000n * 10n ** 6n, 250_000n * 10n ** 6n]) {
      const needed = getAmountIn(target, reserveIn, reserveOut, 30);
      expect(getAmountOut(needed, reserveIn, reserveOut, 30)).toBeGreaterThanOrEqual(target);
    }
  });

  it("the +1 is load-bearing: one wei less can under-buy", () => {
    const reserveIn = 5_000n * 10n ** 18n;
    const reserveOut = 9_000_000n * 10n ** 6n;
    const target = 1_000n * 10n ** 6n;
    const needed = getAmountIn(target, reserveIn, reserveOut, 30);
    expect(getAmountOut(needed - 1n, reserveIn, reserveOut, 30)).toBeLessThan(target);
  });

  it("refuses to price draining the whole reserve", () => {
    expect(() => getAmountIn(1000n, 1000n, 1000n, 30)).toThrow(/cannot buy/);
  });
});

describe("quote", () => {
  it("has no fee — deposits are not trades", () => {
    expect(quote(100n, 1000n, 2000n)).toBe(200n);
  });
});

describe("optimalDeposit", () => {
  it("takes both sides as-is on an empty pair, because the deposit SETS the price", () => {
    expect(optimalDeposit(5n, 7n, 0n, 0n)).toEqual({ amountA: 5n, amountB: 7n });
  });

  it("keeps the surplus side back rather than depositing it — the dust the router never mentions", () => {
    // Pool is 1:2. Offering 100 A and 1000 B can only deposit 200 B; 800 B stays in the wallet.
    expect(optimalDeposit(100n, 1000n, 1000n, 2000n)).toEqual({ amountA: 100n, amountB: 200n });
    // The mirror case: offering 1000 A and 200 B can only deposit 100 A.
    expect(optimalDeposit(1000n, 200n, 1000n, 2000n)).toEqual({ amountA: 100n, amountB: 200n });
  });

  it("never returns more than was offered on either side", () => {
    const r = optimalDeposit(12345n, 999n, 7n, 13n);
    expect(r.amountA).toBeLessThanOrEqual(12345n);
    expect(r.amountB).toBeLessThanOrEqual(999n);
  });
});

describe("sqrtBigInt", () => {
  it("is exact on perfect squares well past 2^53", () => {
    const n = 123_456_789_012_345_678n;
    expect(sqrtBigInt(n * n)).toBe(n);
  });

  it("floors, never rounds up — an over-estimate would overstate liquidity", () => {
    expect(sqrtBigInt(15n)).toBe(3n);
    expect(sqrtBigInt(16n)).toBe(4n);
    expect(sqrtBigInt(17n)).toBe(4n);
  });

  it("handles 0 and 1", () => {
    expect(sqrtBigInt(0n)).toBe(0n);
    expect(sqrtBigInt(1n)).toBe(1n);
  });
});

describe("liquidityForAmounts", () => {
  it("burns MINIMUM_LIQUIDITY on the first mint", () => {
    const amount = 10n ** 18n;
    expect(liquidityForAmounts(amount, amount, 0n, 0n, 0n)).toBe(amount - MINIMUM_LIQUIDITY);
  });

  it("rejects a first deposit too small to clear MINIMUM_LIQUIDITY", () => {
    expect(() => liquidityForAmounts(10n, 10n, 0n, 0n, 0n)).toThrow(/MINIMUM_LIQUIDITY/);
  });

  it("takes the min, because the surplus side is donated", () => {
    // Pool 1000/2000, supply 1000. Depositing 100/1000 mints on the 100/1000 side only.
    expect(liquidityForAmounts(100n, 1000n, 1000n, 2000n, 1000n)).toBe(100n);
  });
});

describe("amountsForLiquidity", () => {
  it("is proportional to the share of supply", () => {
    expect(amountsForLiquidity(250n, 4000n, 8000n, 1000n)).toEqual({
      amount0: 1000n,
      amount1: 2000n,
    });
  });

  it("refuses to burn more than exists", () => {
    expect(() => amountsForLiquidity(1001n, 1n, 1n, 1000n)).toThrow(/cannot burn/);
  });

  it("round-trips a full deposit/withdraw within rounding", () => {
    const reserve0 = 4_000n * 10n ** 18n;
    const reserve1 = 9_000_000n * 10n ** 6n;
    const totalSupply = 1_000n * 10n ** 18n;
    const minted = liquidityForAmounts(10n ** 18n, 2250n * 10n ** 6n, reserve0, reserve1, totalSupply);
    const back = amountsForLiquidity(minted, reserve0 + 10n ** 18n, reserve1 + 2250n * 10n ** 6n, totalSupply + minted);
    // Withdrawing what was just deposited returns it, minus at most one wei of flooring per side.
    expect(10n ** 18n - back.amount0).toBeLessThanOrEqual(1n);
    expect(2250n * 10n ** 6n - back.amount1).toBeLessThanOrEqual(1n);
  });
});
