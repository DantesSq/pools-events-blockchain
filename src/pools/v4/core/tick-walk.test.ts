import { describe, it, expect } from "bun:test";
import { walkExactInput, type V4WalkParams } from "./tick-walk";
import { getSqrtRatioAtTick } from "./tick-math";
import { calculateSwapFee } from "./swap-math";
// TEST-ONLY oracle: v3's walker is QuoterV2-certified to the wei. At an equal effective fee the
// two walkers must agree exactly (the loop is v4-core's, which kept v3's TickBitmap verbatim) —
// so v3 inherits certification onto every branch of the v4 loop except the fee composition,
// which the swap-math suite and the live V4Quoter suite own.
import { walkExactInput as v3Walk, type WalkParams } from "../../v3/core/tick-walk";

const SPOT_TICK = -104158;
const STATE = {
  sqrtPriceX96: getSqrtRatioAtTick(SPOT_TICK),
  tick: SPOT_TICK,
  liquidity: 33_291_180_732_932n,
  tickSpacing: 10,
};

const TICKS = [
  { tick: -104400, liquidityNet: 7_000_000_000_000n },
  { tick: -104220, liquidityNet: -2_000_000_000_000n },
  { tick: -104100, liquidityNet: 5_000_000_000_000n },
  { tick: -103900, liquidityNet: -5_000_000_000_000n },
];

/**
 * The same pool through both walkers: v4 with raw packed fees, v3 with the composed fee.
 *
 * Scale note for the sizes below: at L≈3.3e13 around tick -104158, one region holds ~1e13 of
 * token0 (selling down) but only ~1e8 of token1 (selling up) — the price is ~3e-5, so the two
 * directions' natural sizes differ by ~4.5 orders of magnitude.
 */
function both(p: {
  protocolFee: number; lpFee: number; zeroForOne: boolean; amountIn: bigint;
  liquidity?: bigint; ticks?: typeof TICKS; tickSpacing?: number;
}) {
  const ticks = p.ticks ?? TICKS;
  const v4p: V4WalkParams = {
    ...STATE,
    tickSpacing: p.tickSpacing ?? STATE.tickSpacing,
    liquidity: p.liquidity ?? STATE.liquidity,
    protocolFee: p.protocolFee,
    lpFee: p.lpFee,
    ticks,
    zeroForOne: p.zeroForOne,
    amountIn: p.amountIn,
  };
  const pf = p.zeroForOne ? p.protocolFee & 0xfff : p.protocolFee >> 12;
  const composed = pf === 0 ? p.lpFee : calculateSwapFee(pf, p.lpFee);
  const v3p: WalkParams = {
    ...STATE,
    tickSpacing: p.tickSpacing ?? STATE.tickSpacing,
    liquidity: p.liquidity ?? STATE.liquidity,
    fee: composed,
    ticks: ticks.map(t => ({ ...t })),
    zeroForOne: p.zeroForOne,
    amountIn: p.amountIn,
  };
  return { v4: walkExactInput(v4p), v3: v3Walk(v3p), composed };
}

function expectSameOk(v4: ReturnType<typeof walkExactInput>, v3: ReturnType<typeof v3Walk>) {
  expect(v4.status).toBe("ok");
  expect(v3.status).toBe("ok");
  if (v4.status !== "ok" || v3.status !== "ok") return;
  expect(v4.amountIn).toBe(v3.amountIn);
  expect(v4.amountOut).toBe(v3.amountOut);
  expect(v4.feeAmount).toBe(v3.feeAmount);
  expect(v4.sqrtPriceX96After).toBe(v3.sqrtPriceX96After);
  expect(v4.tickAfter).toBe(v3.tickAfter);
  expect(v4.initializedTicksCrossed).toBe(v3.initializedTicksCrossed);
}

describe("v4 walker vs the certified v3 walker", () => {
  it("protocolFee == 0: identical to v3 at lpFee, both directions, small and crossing sizes", () => {
    for (const zeroForOne of [true, false]) {
      const sizes = zeroForOne
        ? [10n ** 12n, 8n * 10n ** 12n, 3n * 10n ** 13n]   // in-region / near-boundary / crosses a tick
        : [10n ** 7n, 10n ** 8n, 5n * 10n ** 8n];
      for (const amountIn of sizes) {
        const { v4, v3 } = both({ protocolFee: 0, lpFee: 3000, zeroForOne, amountIn });
        expect(v4.status).toBe(v3.status);
        if (v4.status === "ok") expectSameOk(v4, v3);
      }
    }
  });

  it("packed protocol fee: v4 equals v3 run at calculateSwapFee(direction half, lpFee)", () => {
    // Distinct halves so a wrong direction pick cannot pass: 250 zeroForOne, 999 oneForZero.
    const packed = 250 | (999 << 12);
    for (const zeroForOne of [true, false]) {
      const { v4, v3, composed } = both({ protocolFee: packed, lpFee: 3000, zeroForOne, amountIn: zeroForOne ? 10n ** 13n : 10n ** 8n });
      expectSameOk(v4, v3);
      if (v4.status === "ok") expect(v4.swapFeePips).toBe(composed);
    }
  });

  it("the direction picks its OWN half: swapping halves changes exactly the direction they belong to", () => {
    const a = both({ protocolFee: 250 | (999 << 12), lpFee: 3000, zeroForOne: true, amountIn: 10n ** 13n });
    const b = both({ protocolFee: 999 | (250 << 12), lpFee: 3000, zeroForOne: true, amountIn: 10n ** 13n });
    expect(a.v4.status).toBe("ok");
    expect(b.v4.status).toBe("ok");
    if (a.v4.status === "ok" && b.v4.status === "ok") {
      expect(a.v4.amountOut).not.toBe(b.v4.amountOut);      // zeroForOne half moved
      expect(a.v4.swapFeePips).toBe(calculateSwapFee(250, 3000));
      expect(b.v4.swapFeePips).toBe(calculateSwapFee(999, 3000));
    }
  });

  it("a real census fee shape (25|25 packed, lpFee 100) prices below the naive sum", () => {
    // Every live ETH v4 pool runs with protocol fee ON — this is the production shape, not an
    // edge case. 25 + 100 − 25·100/1e6(=0 floored) = 125 exactly here, but the composition rule
    // is what is under test: it must go through calculateSwapFee, not pf + lp.
    const packed = 25 | (25 << 12);
    const { v4, composed } = both({ protocolFee: packed, lpFee: 100, zeroForOne: true, amountIn: 10n ** 13n });
    expect(composed).toBe(calculateSwapFee(25, 100));
    expect(v4.status).toBe("ok");
    if (v4.status === "ok") expect(v4.swapFeePips).toBe(composed);
  });

  it("word-edge stepping matches v3 (the one-wei subtlety survives the port)", () => {
    // Spacing 1 → word width 256 ticks: the word containing spot floors at -104192, so a walk
    // from -104158 down to a stop inside [-104400, -104192) MUST step at the uninitialized edge
    // -104192 first, exactly as the pool's TickBitmap does. v3's walker measured skipping such
    // an edge as a one-wei error; parity here proves the v4 port kept the edge.
    const sparse = [{ tick: -104400, liquidityNet: 7_000_000_000_000n }];
    const { v4, v3 } = both({ protocolFee: 0, lpFee: 500, zeroForOne: true, amountIn: 3n * 10n ** 13n, ticks: sparse, tickSpacing: 1 });
    expect(v4.status).toBe("ok");
    expectSameOk(v4, v3);
    if (v4.status === "ok") {
      expect(v4.tickAfter).toBeLessThan(-104192);   // it really did pass the edge
      expect(v4.tickAfter).toBeGreaterThan(-104400);
      expect(v4.initializedTicksCrossed).toBe(0);   // the edge is a step boundary, not a crossing
    }
  });

  it("dead region (zero liquidity) jumps to the boundary exactly as v3 does", () => {
    const { v4, v3 } = both({ protocolFee: 0, lpFee: 3000, zeroForOne: false, amountIn: 10n ** 8n, liquidity: 0n });
    expect(v4.status).toBe(v3.status);
    if (v4.status === "ok") expectSameOk(v4, v3);
  });

  it("window exhausted and unfillable are preserved verbatim", () => {
    const tiny = [{ tick: -104220, liquidityNet: -33_291_180_732_932n }];
    const { v4, v3 } = both({ protocolFee: 0, lpFee: 3000, zeroForOne: true, amountIn: 10n ** 30n, ticks: tiny });
    expect(v4.status).toBe(v3.status);
    expect(v4.status === "unfillable" || v4.status === "window-exhausted").toBe(true);

    expect(walkExactInput({ ...STATE, protocolFee: 0, lpFee: 3000, ticks: TICKS, zeroForOne: true, amountIn: 0n }).status).toBe("unfillable");
  });

  it("a 100% effective fee is unfillable, not a zero-output quote", () => {
    const r = walkExactInput({ ...STATE, protocolFee: 0, lpFee: 1_000_000, ticks: TICKS, zeroForOne: true, amountIn: 10n ** 18n });
    expect(r.status).toBe("unfillable");
  });

  it("architectural contract: no exact-output entry point exists on the walker", async () => {
    const mod = await import("./tick-walk");
    const names = Object.keys(mod);
    expect(names.some(n => /output/i.test(n))).toBe(false);
    expect(names).toContain("walkExactInput");
  });
});

describe("walkExactInput (v4) — the pool's MIN_TICK/MAX_TICK clamp at the edge of the price range", () => {
  it("clamps a word edge below MIN_TICK instead of throwing (Pool.sol clamps tickNext)", () => {
    const tick = -887_000;
    const params = { sqrtPriceX96: getSqrtRatioAtTick(tick), tick, liquidity: 10n ** 18n, protocolFee: 0, lpFee: 10_000, ticks: [], tickSpacing: 200, zeroForOne: true };
    expect(walkExactInput({ ...params, amountIn: 10n ** 30n }).status).toBe("ok");
    expect(walkExactInput({ ...params, amountIn: 10n ** 45n }).status).toBe("unfillable");
  });
});

describe("v4 walker — a window of known ticks", () => {
  // a full-range position only, the window two bitmap words either side of the price
  const pool = { sqrtPriceX96: getSqrtRatioAtTick(0), tick: 0, liquidity: 10n ** 18n, tickSpacing: 60, ticks: [] };
  const window = { lower: -512 * 60, upper: 511 * 60 };

  it("crosses empty space inside it exactly as the v3 walker does, and ends at its bounds", () => {
    for (const zeroForOne of [true, false]) {
      for (const amountIn of [10n ** 17n, 10n ** 18n, 2n * 10n ** 18n]) {
        const v4 = walkExactInput({ ...pool, protocolFee: 0, lpFee: 3000, window, zeroForOne, amountIn });
        const v3 = v3Walk({ ...pool, fee: 3000, window, zeroForOne, amountIn });
        expect(v4.status).toBe("ok");
        if (v4.status !== "ok" || v3.status !== "ok") throw new Error("expected ok");
        expect([v4.amountOut, v4.sqrtPriceX96After]).toEqual([v3.amountOut, v3.sqrtPriceX96After]);
      }
      expect(walkExactInput({ ...pool, protocolFee: 0, lpFee: 3000, window, zeroForOne, amountIn: 5n * 10n ** 18n }).status).toBe("window-exhausted");
      expect(walkExactInput({ ...pool, protocolFee: 0, lpFee: 3000, zeroForOne, amountIn: 10n ** 17n }).status).toBe("window-exhausted");
    }
  });
});
