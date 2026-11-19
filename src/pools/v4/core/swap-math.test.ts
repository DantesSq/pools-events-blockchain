import { describe, it, expect } from "bun:test";
import {
  MAX_SWAP_FEE,
  MAX_PROTOCOL_FEE,
  getZeroForOneFee,
  getOneForZeroFee,
  calculateSwapFee,
  effectiveSwapFee,
  computeSwapStep,
  getAmount0Delta,
  getAmount1Delta,
} from "./swap-math";
import { getSqrtRatioAtTick } from "./tick-math";
// TEST-ONLY cross-family import: v3's computeSwapStep is QuoterV2-certified to the wei
// (tracker/v3/__tests__/v3-conformance.live.test.ts), so at fee parity it is a pinned oracle, not a dependency.
import { computeSwapStep as v3ComputeSwapStep } from "../../v3/core/swap-math";

const P0 = getSqrtRatioAtTick(-104158);
const P_DOWN = getSqrtRatioAtTick(-104400);
const P_UP = getSqrtRatioAtTick(-103900);
const L = 33_291_180_732_932n;

describe("ProtocolFeeLibrary", () => {
  it("unpacks the directional halves: bits 0-11 zeroForOne, bits 12-23 oneForZero", () => {
    const packed = 250 | (999 << 12);
    expect(getZeroForOneFee(packed)).toBe(250);
    expect(getOneForZeroFee(packed)).toBe(999);
    expect(getZeroForOneFee(0)).toBe(0);
    expect(getOneForZeroFee(MAX_PROTOCOL_FEE << 12)).toBe(MAX_PROTOCOL_FEE);
  });

  it("calculateSwapFee is pf + lp − pf·lp/1e6, floored — never the naive sum", () => {
    expect(calculateSwapFee(1000, 3000)).toBe(1000 + 3000 - 3);        // overlap = 3 pips exactly
    expect(calculateSwapFee(1000, 1_000_000)).toBe(1_000_000);          // caps at 100%
    expect(calculateSwapFee(0, 3000)).toBe(3000);
    expect(calculateSwapFee(1000, 0)).toBe(1000);
    // The floor matters: pf=999, lp=2500 → 999·2500/1e6 = 2.4975 → 2, not 3.
    expect(calculateSwapFee(999, 2500)).toBe(999 + 2500 - 2);
  });

  it("effectiveSwapFee picks the direction's half and short-circuits pf == 0 to lpFee", () => {
    const packed = 250 | (999 << 12);
    expect(effectiveSwapFee(packed, 3000, true)).toBe(calculateSwapFee(250, 3000));
    expect(effectiveSwapFee(packed, 3000, false)).toBe(calculateSwapFee(999, 3000));
    expect(effectiveSwapFee(0, 3000, true)).toBe(3000);
    expect(effectiveSwapFee(999 << 12, 3000, true)).toBe(3000);   // zeroForOne half is 0
    expect(effectiveSwapFee(250, 3000, false)).toBe(3000);        // oneForZero half is 0
  });
});

describe("computeSwapStep — v4 sign convention", () => {
  it("throws on zero amountRemaining (the pool reverts; a zero step must not end a walk silently)", () => {
    expect(() => computeSwapStep(P0, P_DOWN, L, 0n, 3000)).toThrow();
  });

  it("NEGATIVE remaining is exact-input and matches the v3 oracle bit for bit (fee < 100%)", () => {
    // v3's convention: positive = exact-in. Same fee, same state, opposite signs — identical step.
    for (const [target, amount] of [
      [P_DOWN, 10n ** 18n],          // stops short of target (large region, small amount)
      [P_DOWN, 10n ** 30n],          // reaches target
      [P_UP, 5n * 10n ** 17n],
      [P_UP, 10n ** 30n],
    ] as const) {
      for (const fee of [0, 500, 3000, 999_999]) {
        const v4 = computeSwapStep(P0, target, L, -amount, fee);
        const v3 = v3ComputeSwapStep(P0, target, L, amount, fee);
        expect(v4.sqrtRatioNextX96).toBe(v3.sqrtRatioNextX96);
        expect(v4.amountIn).toBe(v3.amountIn);
        expect(v4.amountOut).toBe(v3.amountOut);
        expect(v4.feeAmount).toBe(v3.feeAmount);
      }
    }
  });

  it("POSITIVE remaining is exact-output and matches the v3 oracle (negative there)", () => {
    for (const [target, amount] of [
      [P_DOWN, 10n ** 15n],
      [P_DOWN, 10n ** 30n],
      [P_UP, 10n ** 15n],
    ] as const) {
      for (const fee of [500, 3000]) {
        const v4 = computeSwapStep(P0, target, L, amount, fee);
        const v3 = v3ComputeSwapStep(P0, target, L, -amount, fee);
        expect(v4.sqrtRatioNextX96).toBe(v3.sqrtRatioNextX96);
        expect(v4.amountIn).toBe(v3.amountIn);
        expect(v4.amountOut).toBe(v3.amountOut);
        expect(v4.feeAmount).toBe(v3.feeAmount);
      }
    }
  });

  it("exact-in stopped short: the fee is the REMAINDER, not a recomputed percentage", () => {
    // Region capacity at this L is ~7.4e13 in token0 — 1e13 stops safely inside it.
    const amount = 10n ** 13n;
    const step = computeSwapStep(P0, P_DOWN, L, -amount, 3000);
    expect(step.sqrtRatioNextX96).not.toBe(P_DOWN);
    expect(step.amountIn + step.feeAmount).toBe(amount);   // every wei accounted for
  });

  it("100% fee: exact-in consumes everything as fee at the target; exact-out is unquotable", () => {
    const step = computeSwapStep(P0, P_DOWN, L, -(10n ** 40n), MAX_SWAP_FEE);
    // amountRemainingLessFee floors to 0, which reaches the "capped by target" branch only when
    // the region needs 0 in — with a real region the step consumes nothing and fees everything.
    expect(step.amountOut).toBe(0n);
    expect(() => computeSwapStep(P0, P_DOWN, L, 10n ** 15n, MAX_SWAP_FEE)).toThrow();
  });

  it("rounding favours the pool: amounts in round up, amounts out round down", () => {
    const aUp = getAmount0Delta(P_DOWN, P0, L, true);
    const aDn = getAmount0Delta(P_DOWN, P0, L, false);
    expect(aUp - aDn <= 1n && aUp >= aDn).toBe(true);
    const bUp = getAmount1Delta(P_DOWN, P0, L, true);
    const bDn = getAmount1Delta(P_DOWN, P0, L, false);
    expect(bUp - bDn <= 1n && bUp >= bDn).toBe(true);
  });
});
