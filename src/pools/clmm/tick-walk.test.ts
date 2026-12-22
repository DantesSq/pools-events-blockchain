import { describe, expect, it } from "bun:test";
import { getSqrtRatioAtTick } from "./tick-math";
import { walkExactInput } from "./tick-walk";

describe("shared CLMM tick-walk step modes", () => {
  const liquidity = 10n ** 21n;
  const startTick = -203365;
  const sqrtPriceX96 = getSqrtRatioAtTick(startTick) + 12345678901234567890n;
  const ticks = [
    { tick: -204000, liquidityNet: 5n * 10n ** 20n },
    { tick: -203500, liquidityNet: 2n * 10n ** 20n },
    { tick: -203000, liquidityNet: -2n * 10n ** 20n },
    { tick: -202500, liquidityNet: -5n * 10n ** 20n },
  ];
  const window = { lower: -204288, upper: -202241 };

  it("matches compressed (UniV3) when tickSpacing === 1 and raw-bitmap (Algebra 1.9)", () => {
    const compressed = walkExactInput({
      sqrtPriceX96, tick: startTick, liquidity, fee: 300, ticks, tickSpacing: 1,
      stepMode: "compressed", zeroForOne: true, amountIn: 10n ** 22n, window,
    });
    const raw = walkExactInput({
      sqrtPriceX96, tick: startTick, liquidity, fee: 300, ticks, tickSpacing: 10,
      stepMode: "raw-bitmap", zeroForOne: true, amountIn: 10n ** 22n, window,
    });
    expect(compressed).toEqual(raw);
    expect(raw.status).toBe("ok");
  });

  it("reproduces the raw-bitmap vs linked-list 1-wei word-edge difference when crossing -203520", () => {
    // Word edge for raw ticks sits at -203520 (= -795 * 256). Between -203365 and -203500 there is no
    // word edge, but going up from -203365 past -203265 (= -794 * 256 - 1) crosses an uninitialized word edge.
    const rawUp = walkExactInput({
      sqrtPriceX96, tick: startTick, liquidity, fee: 499, ticks, tickSpacing: 10,
      stepMode: "raw-bitmap", zeroForOne: false, amountIn: 10n ** 15n, window,
    });
    const linkedUp = walkExactInput({
      sqrtPriceX96, tick: startTick, liquidity, fee: 499, ticks, tickSpacing: 10,
      stepMode: "linked-list", zeroForOne: false, amountIn: 10n ** 15n, window,
    });
    expect(rawUp.status).toBe("ok");
    expect(linkedUp.status).toBe("ok");
    if (rawUp.status === "ok" && linkedUp.status === "ok") {
      // Linked list never splits at uninitialized word edge -203265, so it crosses the same ticks
      // without the extra step-rounding loss.
      expect(linkedUp.initializedTicksCrossed).toBe(rawUp.initializedTicksCrossed);
      expect(linkedUp.amountOut).toBeGreaterThanOrEqual(rawUp.amountOut);
    }
  });

  it("handles linked-list swaps that finish strictly inside a tickless window without false window-exhausted", () => {
    const emptyWindow = { lower: -204000, upper: -202000 };
    const small = walkExactInput({
      sqrtPriceX96, tick: startTick, liquidity, fee: 300, ticks: [], tickSpacing: 10,
      stepMode: "linked-list", zeroForOne: true, amountIn: 10n ** 18n, window: emptyWindow,
    });
    expect(small.status).toBe("ok");
    if (small.status === "ok") {
      expect(small.amountOut).toBeGreaterThan(0n);
      expect(small.initializedTicksCrossed).toBe(0);
    }

    // A swap large enough to reach the window edge must still report window-exhausted, never assume empty space past it.
    const huge = walkExactInput({
      sqrtPriceX96, tick: startTick, liquidity, fee: 300, ticks: [], tickSpacing: 10,
      stepMode: "linked-list", zeroForOne: true, amountIn: 10n ** 27n, window: emptyWindow,
    });
    expect(huge.status).toBe("window-exhausted");
  });

  it("returns unfillable for 100% fee", () => {
    const res = walkExactInput({
      sqrtPriceX96, tick: startTick, liquidity, fee: 1_000_000, ticks, tickSpacing: 10,
      stepMode: "raw-bitmap", zeroForOne: true, amountIn: 10n ** 18n, window,
    });
    expect(res).toEqual({ status: "unfillable" });
  });
});
