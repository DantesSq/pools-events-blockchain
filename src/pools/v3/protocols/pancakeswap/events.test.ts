import { describe, expect, it } from "bun:test";
import { toEventSelector } from "viem";
import { MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "../../core/tick-math";
import { swapEvent } from "../uniswap/__fixtures__/pool-events";
import { decodeUniswapV3Swap } from "../uniswap/events";
import { pancakeSwapEvent } from "./__fixtures__/pool-events";
import { PANCAKE_V3_SWAP_EVENT } from "./abi";
import { decodePancakeV3Swap } from "./events";

const Q96 = 2n ** 96n;

describe("PancakeSwap v3 Swap", () => {
  it("has the topic0 of the Swap logs Pancake's ETH pools emit (2026-12-09)", () => {
    expect(toEventSelector(PANCAKE_V3_SWAP_EVENT)).toBe("0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83");
  });

  it("decodes as the price, tick and liquidity after it, its protocol fees left out", () => {
    expect(decodePancakeV3Swap(pancakeSwapEvent({ sqrtPriceX96: Q96 * 2n, tick: 6931, liquidity: 2n ** 100n })))
      .toEqual({ kind: "swap", sqrtPriceX96: Q96 * 2n, tick: 6931, liquidity: 2n ** 100n });
  });

  it("is not Uniswap's: each decoder refuses the other's Swap", () => {
    const after = { sqrtPriceX96: Q96, tick: 0, liquidity: 1n };
    expect(() => decodePancakeV3Swap(swapEvent(after))).toThrow();
    expect(() => decodeUniswapV3Swap(pancakeSwapEvent(after))).toThrow();
  });

  for (const [name, sqrtPriceX96, tick] of [
    ["a price below the minimum", MIN_SQRT_RATIO - 1n, 0],
    ["a price at the maximum", MAX_SQRT_RATIO, 0],
    ["a tick below the minimum", Q96, MIN_TICK - 1],
    ["a tick above the maximum", Q96, MAX_TICK + 1],
  ] as const) it(`rejects a Swap with ${name}`, () => {
    expect(() => decodePancakeV3Swap(pancakeSwapEvent({ sqrtPriceX96, tick, liquidity: 1n }))).toThrow("Invalid Swap fields");
  });
});
