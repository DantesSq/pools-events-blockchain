import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { DYNAMIC_FEE_FLAG } from "./abi";
import {
  AFTER_SWAP_FLAG,
  AFTER_SWAP_RETURNS_DELTA_FLAG,
  BEFORE_SWAP_FLAG,
  BEFORE_SWAP_RETURNS_DELTA_FLAG,
  classifyHooks,
  hookFlags,
  isDynamicFee,
} from "./hooks";

/** An address whose low 14 bits are exactly `flags` — how v4 hooks encode their permissions. */
const hookWith = (flags: number) =>
  `0x${"ab".repeat(18)}${flags.toString(16).padStart(4, "0")}` as Address;

// the liquidity / initialize / donate permission bits — none of them touches the swap step
const BEFORE_INITIALIZE = 1 << 13;
const AFTER_ADD_LIQUIDITY = 1 << 10;
const BEFORE_DONATE = 1 << 5;
const AFTER_ADD_LIQUIDITY_RETURNS_DELTA = 1 << 1;
const AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA = 1 << 0;

describe("hookFlags", () => {
  it("is zero for a hookless pool", () => {
    expect(hookFlags("0x0000000000000000000000000000000000000000")).toBe(0);
  });

  it("reads exactly the low 14 bits and ignores the rest of the address", () => {
    expect(hookFlags(hookWith(0x3fff))).toBe(0x3fff);
    expect(hookFlags(hookWith(BEFORE_SWAP_FLAG))).toBe(0x80);
    // bits 14 and 15 belong to the address, not to the permission mask
    expect(hookFlags(`0x${"00".repeat(18)}c000` as Address)).toBe(0);
    expect(hookFlags(`0x${"ff".repeat(20)}` as Address)).toBe(0x3fff);
  });
});

describe("isDynamicFee", () => {
  it("is true for 0x800000 EXACTLY", () => {
    expect(isDynamicFee(DYNAMIC_FEE_FLAG)).toBe(true);
    expect(isDynamicFee(0x800000)).toBe(true);
    expect(isDynamicFee(0x800001)).toBe(false);
    expect(isDynamicFee(0)).toBe(false);
    expect(isDynamicFee(3000)).toBe(false);
  });
});

describe("classifyHooks", () => {
  const cls = (flags: number, dynamic = false) => classifyHooks(hookFlags(hookWith(flags)), dynamic);

  it("class 0: hookless, or no swap-path bit and a static fee", () => {
    expect(cls(0)).toBe(0);
    expect(cls(BEFORE_INITIALIZE | AFTER_ADD_LIQUIDITY | BEFORE_DONATE)).toBe(0);
  });

  it("class 0: liquidity-side returns-delta bits do not touch swap math", () => {
    expect(cls(AFTER_ADD_LIQUIDITY_RETURNS_DELTA | AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA)).toBe(0);
  });

  it("class 1: beforeSwap or afterSwap, no delta, static fee", () => {
    expect(cls(BEFORE_SWAP_FLAG)).toBe(1);
    expect(cls(AFTER_SWAP_FLAG)).toBe(1);
    expect(cls(BEFORE_SWAP_FLAG | AFTER_SWAP_FLAG | BEFORE_INITIALIZE)).toBe(1);
  });

  it("class 2: dynamic fee, regardless of observer bits", () => {
    expect(cls(0, true)).toBe(2);
    expect(cls(BEFORE_SWAP_FLAG | AFTER_SWAP_FLAG, true)).toBe(2);
  });

  it("class 3: either swap returns-delta bit", () => {
    expect(cls(BEFORE_SWAP_RETURNS_DELTA_FLAG)).toBe(3);
    expect(cls(AFTER_SWAP_RETURNS_DELTA_FLAG)).toBe(3);
    expect(cls(BEFORE_SWAP_FLAG | BEFORE_SWAP_RETURNS_DELTA_FLAG)).toBe(3);
  });

  it("the most restrictive class wins: dynamic fee + returns-delta is 3, not 2", () => {
    expect(cls(AFTER_SWAP_RETURNS_DELTA_FLAG, true)).toBe(3);
    expect(cls(BEFORE_SWAP_FLAG | BEFORE_SWAP_RETURNS_DELTA_FLAG, true)).toBe(3);
  });
});
