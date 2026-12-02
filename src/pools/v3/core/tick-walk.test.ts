import { describe, expect, it } from "bun:test";
import { computeSwapStep, getAmount0Delta, getAmount1Delta } from "./swap-math";
import { getSqrtRatioAtTick, Q96 } from "./tick-math";
import { walkExactInput, type TickLiquidity } from "./tick-walk";
import * as tickWalk from "./tick-walk";

/**
 * OFFLINE coverage for the exact swap math.
 *
 * WHY THIS FILE EXISTS. The walk is compared with QuoterV2 to the wei by
 * `tracker/v3/__tests__/v3-conformance.live.test.ts`, which is the strongest check we have — but it
 * is gated behind `TRACKER_LIVE=1`, so ordinary runs skip it. Mutation testing proved the
 * consequence: truncating `divRoundingUp`, and recomputing the partial-step fee instead of taking
 * the remainder, BOTH left the entire offline suite green. Rounding is the entire game, and offline
 * nothing was guarding it; the rounding and word-edge cases below do.
 */

describe("the supported local quoting surface is EXACT-INPUT ONLY — an architectural contract", () => {
  it("no exact-output entry point exists in the walker", () => {
    /**
     * DEFERRED, NOT PASSED. Exact-output parity was closed as "the path is not exposed":
     * `walkExactInput` is the only walker, so there is nothing local to run parity against.
     * `swap-math.ts` deliberately implements the exact-output branch (negative `amountRemaining`)
     * with zero callers, so the primitive exists; the SURFACE does not.
     *
     * If this test fails, someone exposed an exact-output path. That is allowed — but the
     * bidirectional quoter-parity work (sizes, tick crossings, bitmap word edges, revert parity,
     * per deployment) lands WITH the exposure, not after it. Delete this test only alongside that
     * suite.
     */
    const walkerExports = Object.keys(tickWalk);
    expect(walkerExports).toContain("walkExactInput");
    for (const name of walkerExports) {
      expect(name.toLowerCase()).not.toContain("exactoutput");
    }
  });
});

describe("walkExactInput — properties of any quote", () => {
  // price 1 at tick 0, one position of 0.5e18 over [-600, 600] and another over the whole band read
  const ticks: TickLiquidity[] = [
    { tick: -600, liquidityNet: 500_000_000_000_000_000n },
    { tick: 600, liquidityNet: -500_000_000_000_000_000n },
  ];
  const base = { sqrtPriceX96: getSqrtRatioAtTick(0), tick: 0, liquidity: 10n ** 18n, fee: 3000, tickSpacing: 60, ticks };
  const amountIn = 10n ** 15n;

  it("consumes the whole input when the band suffices", () => {
    for (const zeroForOne of [true, false]) {
      const r = walkExactInput({ ...base, zeroForOne, amountIn });
      expect(r.status).toBe("ok");
      if (r.status === "ok") expect(r.amountIn).toBe(amountIn);
    }
  });

  it("moves price in the correct direction", () => {
    for (const zeroForOne of [true, false]) {
      const r = walkExactInput({ ...base, zeroForOne, amountIn });
      if (r.status !== "ok") throw new Error("expected ok");
      // token0 in pushes price DOWN; token1 in pushes it UP.
      if (zeroForOne) expect(r.sqrtPriceX96After).toBeLessThan(base.sqrtPriceX96);
      else expect(r.sqrtPriceX96After).toBeGreaterThan(base.sqrtPriceX96);
    }
  });

  it("output grows monotonically with input", () => {
    let prev = 0n;
    for (const mult of [1n, 2n, 4n, 8n]) {
      const r = walkExactInput({ ...base, zeroForOne: true, amountIn: amountIn * mult });
      if (r.status !== "ok") throw new Error("expected ok");
      expect(r.amountOut).toBeGreaterThan(prev);
      prev = r.amountOut;
    }
  });

  it("charges a fee proportional to the input, and never zero", () => {
    const r = walkExactInput({ ...base, zeroForOne: true, amountIn });
    if (r.status !== "ok") throw new Error("expected ok");
    expect(r.feeAmount).toBeGreaterThan(0n);
    // Fee is bounded by the nominal rate plus a wei of rounding.
    expect(r.feeAmount).toBeLessThanOrEqual(amountIn * BigInt(base.fee) / 1_000_000n + 1n);
  });

  it("returns no quote rather than a fabricated number when input is non-positive", () => {
    expect(walkExactInput({ ...base, zeroForOne: true, amountIn: 0n }).status).toBe("unfillable");
  });

  it("reports unfillable when there is no liquidity to trade against", () => {
    const r = walkExactInput({ ...base, liquidity: 0n, ticks: [], zeroForOne: true, amountIn: 10n ** 18n });
    // Unfillable, and it must SAY so rather than quoting an optimistic number.
    expect(r.status).toBe("unfillable");
  });

  it("reports window-exhausted, and exposes NO amountOut to quote from", () => {
    // One nearby tick only, and a size far larger than it can absorb.
    const r = walkExactInput({ ...base, ticks: [{ tick: -60, liquidityNet: 0n }], zeroForOne: true, amountIn: amountIn * 1_000_000n });
    expect(r.status).toBe("window-exhausted");
    // The field is absent by design — a caller cannot accidentally treat it as a quote.
    expect((r as unknown as Record<string, unknown>).amountOut).toBeUndefined();
  });

  it("an exhausted result is NOT a bound — it can overstate by multiples", () => {
    // The P0 this variant exists for. Same state, same size; only the unknown next tick differs.
    // An earlier version documented the truncated figure as a conservative lower bound. It is not:
    // when the next tick REMOVES liquidity the truncated figure is ~3x too high, which is also the
    // common case, since liquidity concentrates near spot and thins away from it.
    const base = {
      sqrtPriceX96: getSqrtRatioAtTick(0), tick: 0,
      liquidity: 1_000_000_000_000_000_000n, fee: 3000, tickSpacing: 60,
      zeroForOne: true, amountIn: 500_000_000_000_000_000n,
    };
    const B = -600;
    const out = (ticks: TickLiquidity[]) => {
      const r = walkExactInput({ ...base, ticks });
      return r.status === "ok" ? r.amountOut : r.status === "window-exhausted" ? r.indicativeOut : 0n;
    };
    const truncated = out([{ tick: B, liquidityNet: 0n }]);
    const removes = out([{ tick: B, liquidityNet: 0n }, { tick: B - 60, liquidityNet: 900_000_000_000_000_000n }]);
    const adds = out([{ tick: B, liquidityNet: 0n }, { tick: B - 60, liquidityNet: -4_000_000_000_000_000_000n }]);

    expect(truncated).toBeGreaterThan(removes); // overstates
    expect(truncated).toBeLessThan(adds);       // and understates — unbounded both ways
  });
});

describe("computeSwapStep — the rounding rules mutation testing found unguarded", () => {
  const L = 1_000_000_000_000_000_000n;
  const cur = getSqrtRatioAtTick(0);

  it("rounds amountIn UP and amountOut DOWN — always in the POOL's favour", () => {
    // Solidity truncates, and the pool deliberately rounds each quantity toward itself. Reversing
    // either direction is one wei per step, compounding across crossings — invisible until it
    // decides a trade.
    const target = getSqrtRatioAtTick(-60);
    const up = getAmount0Delta(target, cur, L, true);
    const down = getAmount0Delta(target, cur, L, false);
    expect(up).toBeGreaterThanOrEqual(down);
    expect(up - down).toBeLessThanOrEqual(1n);

    const up1 = getAmount1Delta(target, cur, L, true);
    const down1 = getAmount1Delta(target, cur, L, false);
    expect(up1).toBeGreaterThanOrEqual(down1);
    expect(up1 - down1).toBeLessThanOrEqual(1n);
  });

  it("takes the REMAINDER as the fee on a partial step, not a recomputed percentage", () => {
    // The classic off-by-a-few-wei bug. When the step does not reach the target, everything left
    // over IS the fee; recomputing `amountIn * fee / (1e6 - fee)` there drifts from the chain.
    //
    // THE INPUT MATTERS. At a round 1_000_000 both formulas give 3000, so an assertion there is
    // blind — mutation testing caught exactly that in the first version of this test. Divergence
    // needs a value whose `amountRemainingLessFee` truncates: at 1_000_001 the remainder is 3001
    // while the recomputation gives 3000.
    const target = getSqrtRatioAtTick(-887_220); // effectively unreachable
    const remaining = 1_000_001n;
    const step = computeSwapStep(cur, target, L, remaining, 3000);
    expect(step.sqrtRatioNextX96).not.toBe(target); // confirm it IS a partial step
    expect(step.feeAmount).toBe(3_001n); // the remainder, not 3000
    expect(step.amountIn + step.feeAmount).toBe(remaining); // every wei accounted for
  });

  it("accounts for every wei across a sweep of inputs, not one lucky value", () => {
    // A property, so no single blind input can hide a rounding change: on a partial step the input
    // and the fee must ALWAYS sum to exactly what was offered.
    const target = getSqrtRatioAtTick(-887_220);
    for (const remaining of [7n, 123n, 999_999n, 1_000_000n, 1_000_001n, 1_234_567n, 10n ** 12n + 7n]) {
      const step = computeSwapStep(cur, target, L, remaining, 3000);
      expect(step.amountIn + step.feeAmount, `remaining=${remaining}`).toBe(remaining);
    }
  });

  it("charges the fee on the amount used when the step DOES reach the target", () => {
    const target = getSqrtRatioAtTick(-1);
    const step = computeSwapStep(cur, target, L, 10n ** 24n, 3000);
    expect(step.sqrtRatioNextX96).toBe(target);
    expect(step.feeAmount).toBeGreaterThan(0n);
    // Fee is derived from amountIn at the pool's rate, not from the whole remaining balance.
    expect(step.feeAmount).toBeLessThan(step.amountIn);
  });

  it("never returns more output than an exact-output swap asked for", () => {
    const target = getSqrtRatioAtTick(-887_220);
    const want = 1_000n;
    const step = computeSwapStep(cur, target, L, -want, 3000);
    expect(step.amountOut).toBeLessThanOrEqual(want);
  });

  it("is a no-op when current already equals target", () => {
    const step = computeSwapStep(cur, cur, L, 1_000_000n, 3000);
    expect(step.sqrtRatioNextX96).toBe(cur);
    expect(step.amountOut).toBe(0n);
  });

  it("Q96 is the scale the whole module assumes", () => {
    expect(Q96).toBe(2n ** 96n);
  });
});

describe("word boundaries — the pool stops at them even when nothing is initialized there", () => {
  /**
   * Real state from the SushiSwap BSC WBNB/USDT 0.05% pool, captured at block 114580186.
   *
   * THE BUG THIS PINS. `walkExactInput` used to step straight from one initialized tick to the next.
   * The pool does not: `TickBitmap.nextInitializedTickWithinOneWord` stops at the edge of the current
   * 256-bit word too, even when no tick there is initialized, and then takes another
   * `computeSwapStep` from that edge. Every step rounds independently, so splitting a span changes
   * the answer.
   *
   * Here the word edge at tick -64000 falls strictly between the initialized ticks -63970 and -64050
   * (spacing 10: compressed -6400 is the low edge of word -25). Walking -63970 -> -64050 in one step
   * yielded 271144274507505840; going via -64000 yields 271144274507505839, which is what QuoterV2
   * returned. One wei, always in our favour, on every quote that traversed a word edge.
   */
  const SPACING = 10;
  const START_TICK = -63858;
  const L0 = 1665127421444918371760n;
  const NET = new Map([
    [-63970, 1516099828310055575n],
    [-64050, -1187478720052132100n],
  ]);
  const ticks: TickLiquidity[] = [...NET].map(([tick, liquidityNet]) => ({ tick, liquidityNet }));
  const FEE = 500;

  /** Replay the pool's own sequence of stops explicitly, so the expectation is independent. */
  function replay(stops: number[], amountIn: bigint) {
    let sqrtP = getSqrtRatioAtTick(START_TICK);
    let liq = L0;
    let rem = amountIn;
    let out = 0n;
    for (const stop of stops) {
      if (rem <= 0n) break;
      const step = computeSwapStep(sqrtP, getSqrtRatioAtTick(stop), liq, rem, FEE);
      sqrtP = step.sqrtRatioNextX96;
      rem -= step.amountIn + step.feeAmount;
      out += step.amountOut;
      if (sqrtP !== getSqrtRatioAtTick(stop)) break;
      const net = NET.get(stop);
      if (net !== undefined) liq -= net; // zeroForOne applies -liquidityNet
    }
    return out;
  }

  /**
   * 320 USDT, chosen by measurement rather than convenience: it is a size where the naive
   * initialized-ticks-only path and the pool's real path actually DIVERGE. At 250, 280, 300, 340 and
   * 350 the two agree by luck, so a test pinned there would be blind — the same trap that made the
   * partial-step fee test assert nothing until mutation testing caught it.
   */
  const AMOUNT = 320n * 10n ** 18n;

  it("matches the pool's step sequence, which includes the uninitialized word edge", () => {
    const r = walkExactInput({
      sqrtPriceX96: getSqrtRatioAtTick(START_TICK), tick: START_TICK, liquidity: L0,
      fee: FEE, tickSpacing: SPACING, ticks, zeroForOne: true, amountIn: AMOUNT,
    });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    // -64000 is NOT initialized; it is the low edge of bitmap word -25.
    expect(r.amountOut).toBe(replay([-63970, -64000, -64050], AMOUNT));
  });

  it("and is NOT the initialized-ticks-only sequence, which is one wei generous", () => {
    const r = walkExactInput({
      sqrtPriceX96: getSqrtRatioAtTick(START_TICK), tick: START_TICK, liquidity: L0,
      fee: FEE, tickSpacing: SPACING, ticks, zeroForOne: true, amountIn: AMOUNT,
    });
    if (r.status !== "ok") throw new Error("expected ok");
    const naive = replay([-63970, -64050], AMOUNT);
    expect(naive).not.toBe(r.amountOut);
    // Direction matters: skipping the edge OVERSTATES output, the dangerous direction.
    expect(naive).toBeGreaterThan(r.amountOut);
  });

  it("counts only initialized ticks as crossings — a word edge is not one", () => {
    const r = walkExactInput({
      sqrtPriceX96: getSqrtRatioAtTick(START_TICK), tick: START_TICK, liquidity: L0,
      fee: FEE, tickSpacing: SPACING, ticks, zeroForOne: true, amountIn: AMOUNT,
    });
    if (r.status !== "ok") throw new Error("expected ok");
    // Two stops are taken here (-63970, then the -64000 edge, then a partial step), but only the
    // initialized one counts as a crossing. A word edge is a step boundary, not a liquidity change.
    expect(r.initializedTicksCrossed).toBe(1);
  });

  it("rejects a missing or nonsensical tickSpacing instead of guessing one", () => {
    for (const bad of [0, -10, 1.5, Number.NaN]) {
      expect(() =>
        walkExactInput({
          sqrtPriceX96: getSqrtRatioAtTick(START_TICK), tick: START_TICK, liquidity: L0,
          fee: FEE, tickSpacing: bad, ticks, zeroForOne: true, amountIn: AMOUNT,
        })
      ).toThrow(/tickSpacing/);
    }
  });
});

describe("walkExactInput — the pool's MIN_TICK/MAX_TICK clamp at the edge of the price range", () => {
  // Live regression (standalone Robinhood smoke, 2026-09-14): a 1% (spacing 200) pool whose price sits
  // in the lowest bitmap word stepped to the word edge -921600 < MIN_TICK and getSqrtRatioAtTick threw.
  // UniswapV3Pool clamps tickNext into [MIN_TICK, MAX_TICK] and the quoter limits price to
  // MIN_SQRT_RATIO + 1 / MAX_SQRT_RATIO - 1, so the swap stops there partially filled.
  it("clamps a word edge below MIN_TICK instead of throwing, and reports a partial fill as unfillable", () => {
    const tick = -887_000;
    const params = { sqrtPriceX96: getSqrtRatioAtTick(tick), tick, liquidity: 10n ** 18n, fee: 10_000, ticks: [], tickSpacing: 200, zeroForOne: true };
    // before the clamp both threw "tick -921600 out of range"
    expect(walkExactInput({ ...params, amountIn: 10n ** 30n }).status).toBe("ok");
    expect(walkExactInput({ ...params, amountIn: 10n ** 45n }).status).toBe("unfillable");
  });

  it("clamps a word edge above MAX_TICK", () => {
    const tick = 887_000;
    const r = walkExactInput({ sqrtPriceX96: getSqrtRatioAtTick(tick), tick, liquidity: 10n ** 18n, fee: 10_000, ticks: [{ tick: 887_200, liquidityNet: -(10n ** 18n) }], tickSpacing: 200, zeroForOne: false, amountIn: 10n ** 40n });
    expect(["unfillable", "window-exhausted"]).toContain(r.status);
  });

  it("a small swap near the edge still quotes normally", () => {
    const tick = -887_000;
    const r = walkExactInput({ sqrtPriceX96: getSqrtRatioAtTick(tick), tick, liquidity: 10n ** 30n, fee: 10_000, ticks: [{ tick: -887_200, liquidityNet: 10n ** 30n }], tickSpacing: 200, zeroForOne: true, amountIn: 1_000n });
    expect(r.status).toBe("ok");
  });
});

describe("walkExactInput — a window of known ticks", () => {
  // a full-range position only: no initialized tick inside the two words either side of the price
  const pool = { sqrtPriceX96: getSqrtRatioAtTick(0), tick: 0, liquidity: 10n ** 18n, fee: 3000, tickSpacing: 60, ticks: [] };
  // whole bitmap words, as a tracked band is: 256 ticks of spacing 60 each
  const window = { lower: -512 * 60, upper: 511 * 60 };
  // the same knowledge spelled as ticks: a known tick at each bound that moves no liquidity
  const edges: TickLiquidity[] = [{ tick: window.lower, liquidityNet: 0n }, { tick: window.upper, liquidityNet: 0n }];

  it("crosses empty space up to its bounds, step for step as with a known tick at each bound", () => {
    // 10^17 stays in the first word; 10^18 crosses one word edge, 2·10^18 two
    for (const zeroForOne of [true, false]) for (const amountIn of [10n ** 17n, 10n ** 18n, 2n * 10n ** 18n]) {
      const windowed = walkExactInput({ ...pool, window, zeroForOne, amountIn });
      const spelled = walkExactInput({ ...pool, ticks: edges, zeroForOne, amountIn });
      expect(windowed.status).toBe("ok");
      if (windowed.status !== "ok" || spelled.status !== "ok") throw new Error("expected ok");
      expect([windowed.amountOut, windowed.sqrtPriceX96After, windowed.tickAfter]).toEqual([spelled.amountOut, spelled.sqrtPriceX96After, spelled.tickAfter]);
    }
  });

  it("without one, the same pool has no quote at all", () => {
    for (const zeroForOne of [true, false]) expect(walkExactInput({ ...pool, zeroForOne, amountIn: 10n ** 17n }).status).toBe("window-exhausted");
  });

  it("ends at its bounds: what lies beyond is unknown", () => {
    for (const zeroForOne of [true, false]) expect(walkExactInput({ ...pool, window, zeroForOne, amountIn: 5n * 10n ** 18n }).status).toBe("window-exhausted");
  });
});
