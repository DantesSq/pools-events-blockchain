import { describe, expect, it } from "bun:test";
import type { Hex } from "viem";
import { MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "../../core/tick-math";
import { burnEvent, mintEvent, poolEventLog, swapEvent } from "./__fixtures__/pool-events";
import { UNISWAP_V3_INITIALIZE_EVENT } from "./abi";
import { decodeUniswapV3Burn, decodeUniswapV3Mint, decodeUniswapV3Swap } from "./events";
import { UNISWAP_V3 } from "./protocol";

const Q96 = 2n ** 96n;

const swap = (fields: { sqrtPriceX96?: bigint; tick?: number; liquidity?: bigint } = {}) =>
  swapEvent({ sqrtPriceX96: fields.sqrtPriceX96 ?? Q96, tick: fields.tick ?? -3, liquidity: fields.liquidity ?? 9n });
const mint = mintEvent;
const burn = burnEvent;

describe("Uniswap v3 pool events", () => {
  it("are the protocol's pool-event decoders", () => {
    expect(UNISWAP_V3.poolEventDecoders).toEqual({ swap: decodeUniswapV3Swap, mint: decodeUniswapV3Mint, burn: decodeUniswapV3Burn });
  });

  it("decodes Swap as the price, tick and liquidity after it", () => {
    expect(decodeUniswapV3Swap(swap({ sqrtPriceX96: Q96 * 2n, tick: 6931, liquidity: 2n ** 100n })))
      .toEqual({ kind: "swap", sqrtPriceX96: Q96 * 2n, tick: 6931, liquidity: 2n ** 100n });
  });

  it("decodes Mint as a positive delta and Burn as a negative one, with negative ticks", () => {
    expect(decodeUniswapV3Mint(mint(MIN_TICK, -60, 2n ** 120n)))
      .toEqual({ kind: "liquidity", tickLower: MIN_TICK, tickUpper: -60, liquidityDelta: 2n ** 120n });
    expect(decodeUniswapV3Burn(burn(-600, MAX_TICK, 5n)))
      .toEqual({ kind: "liquidity", tickLower: -600, tickUpper: MAX_TICK, liquidityDelta: -5n });
  });

  it("decodes a Burn of nothing, which only settles fees, as a zero delta", () => {
    expect(decodeUniswapV3Burn(burn(-60, 60, 0n))).toEqual({ kind: "liquidity", tickLower: -60, tickUpper: 60, liquidityDelta: 0n });
  });

  for (const [name, sqrtPriceX96, tick] of [
    ["a price below the minimum", MIN_SQRT_RATIO - 1n, 0],
    ["a price at the maximum", MAX_SQRT_RATIO, 0],
    ["a tick below the minimum", Q96, MIN_TICK - 1],
    ["a tick above the maximum", Q96, MAX_TICK + 1],
  ] as const) it(`rejects a Swap with ${name}`, () => {
    expect(() => decodeUniswapV3Swap(swap({ sqrtPriceX96, tick }))).toThrow("Invalid Swap fields");
  });

  for (const [name, tickLower, tickUpper] of [
    ["equal ticks", 60, 60],
    ["unordered ticks", 120, 60],
    ["a lower tick below the minimum", MIN_TICK - 1, 0],
    ["an upper tick above the maximum", 0, MAX_TICK + 1],
  ] as const) {
    it(`rejects a Mint with ${name}`, () => {
      expect(() => decodeUniswapV3Mint(mint(tickLower, tickUpper, 1n))).toThrow("Invalid Mint fields");
    });
    it(`rejects a Burn with ${name}`, () => {
      expect(() => decodeUniswapV3Burn(burn(tickLower, tickUpper, 1n))).toThrow("Invalid Burn fields");
    });
  }

  it("rejects a Mint of nothing", () => {
    expect(() => decodeUniswapV3Mint(mint(-60, 60, 0n))).toThrow("Invalid Mint fields");
  });

  it("each refuses the other events' logs", () => {
    expect(() => decodeUniswapV3Swap(mint(-60, 60, 1n))).toThrow();
    expect(() => decodeUniswapV3Mint(burn(-60, 60, 1n))).toThrow();
    expect(() => decodeUniswapV3Burn(swap())).toThrow();
  });

  it("rejects Initialize, a log without topics and truncated data", () => {
    const log = swap();
    expect(() => decodeUniswapV3Swap(poolEventLog(UNISWAP_V3_INITIALIZE_EVENT, { sqrtPriceX96: Q96, tick: 0 }))).toThrow();
    expect(() => decodeUniswapV3Swap({ ...log, topics: [] })).toThrow();
    expect(() => decodeUniswapV3Swap({ ...log, data: log.data.slice(0, -64) as Hex })).toThrow();
  });
});
