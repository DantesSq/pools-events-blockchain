import { describe, expect, it } from "bun:test";
import type { Hex } from "viem";
import { MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "../../core/tick-math";
import { burnEvent, mintEvent, poolEventLog, swapEvent } from "./__fixtures__/pool-events";
import { UNISWAP_V3_INITIALIZE_EVENT } from "./abi";
import { decodeUniswapV3PoolEvent } from "./events";
import { UNISWAP_V3 } from "./protocol";

const Q96 = 2n ** 96n;

const swap = (fields: { sqrtPriceX96?: bigint; tick?: number; liquidity?: bigint } = {}) =>
  swapEvent({ sqrtPriceX96: fields.sqrtPriceX96 ?? Q96, tick: fields.tick ?? -3, liquidity: fields.liquidity ?? 9n });
const mint = mintEvent;
const burn = burnEvent;

describe("Uniswap v3 pool events", () => {
  it("is the protocol's pool-event decoder", () => {
    expect(UNISWAP_V3.decodePoolEvent).toBe(decodeUniswapV3PoolEvent);
  });

  it("decodes Swap as the price, tick and liquidity after it", () => {
    expect(decodeUniswapV3PoolEvent(swap({ sqrtPriceX96: Q96 * 2n, tick: 6931, liquidity: 2n ** 100n })))
      .toEqual({ kind: "swap", sqrtPriceX96: Q96 * 2n, tick: 6931, liquidity: 2n ** 100n });
  });

  it("decodes Mint as a positive delta and Burn as a negative one, with negative ticks", () => {
    expect(decodeUniswapV3PoolEvent(mint(MIN_TICK, -60, 2n ** 120n)))
      .toEqual({ kind: "liquidity", tickLower: MIN_TICK, tickUpper: -60, liquidityDelta: 2n ** 120n });
    expect(decodeUniswapV3PoolEvent(burn(-600, MAX_TICK, 5n)))
      .toEqual({ kind: "liquidity", tickLower: -600, tickUpper: MAX_TICK, liquidityDelta: -5n });
  });

  it("decodes a Burn of nothing, which only settles fees, as a zero delta", () => {
    expect(decodeUniswapV3PoolEvent(burn(-60, 60, 0n))).toEqual({ kind: "liquidity", tickLower: -60, tickUpper: 60, liquidityDelta: 0n });
  });

  for (const [name, sqrtPriceX96, tick] of [
    ["a price below the minimum", MIN_SQRT_RATIO - 1n, 0],
    ["a price at the maximum", MAX_SQRT_RATIO, 0],
    ["a tick below the minimum", Q96, MIN_TICK - 1],
    ["a tick above the maximum", Q96, MAX_TICK + 1],
  ] as const) it(`rejects a Swap with ${name}`, () => {
    expect(() => decodeUniswapV3PoolEvent(swap({ sqrtPriceX96, tick }))).toThrow("Invalid Swap fields");
  });

  for (const [name, tickLower, tickUpper] of [
    ["equal ticks", 60, 60],
    ["unordered ticks", 120, 60],
    ["a lower tick below the minimum", MIN_TICK - 1, 0],
    ["an upper tick above the maximum", 0, MAX_TICK + 1],
  ] as const) {
    it(`rejects a Mint with ${name}`, () => {
      expect(() => decodeUniswapV3PoolEvent(mint(tickLower, tickUpper, 1n))).toThrow("Invalid Mint fields");
    });
    it(`rejects a Burn with ${name}`, () => {
      expect(() => decodeUniswapV3PoolEvent(burn(tickLower, tickUpper, 1n))).toThrow("Invalid Burn fields");
    });
  }

  it("rejects a Mint of nothing", () => {
    expect(() => decodeUniswapV3PoolEvent(mint(-60, 60, 0n))).toThrow("Invalid Mint fields");
  });

  it("rejects Initialize, a log without topics and truncated data", () => {
    const log = swap();
    expect(() => decodeUniswapV3PoolEvent(poolEventLog(UNISWAP_V3_INITIALIZE_EVENT, { sqrtPriceX96: Q96, tick: 0 }))).toThrow();
    expect(() => decodeUniswapV3PoolEvent({ ...log, topics: [] })).toThrow();
    expect(() => decodeUniswapV3PoolEvent({ ...log, data: log.data.slice(0, -64) as Hex })).toThrow();
  });
});
