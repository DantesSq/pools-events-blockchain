import { describe, expect, it } from "bun:test";
import { encodeEventTopics, parseAbi, toHex, zeroAddress, type Hex } from "viem";
import { modifyLiquidityEvent, protocolFeeEvent, swapEvent } from "./__fixtures__/pool-events";
import { POOL_MANAGER_EVENTS } from "./abi";
import { decodePoolEvent, POOL_STATE_EVENTS, type EventLog } from "./events";
import { MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "./tick-math";

const ID = toHex(0xabcdef, { size: 32 });
const Q96 = 2n ** 96n;

describe("PoolManager state events", () => {
  it("asks for every declared event except Initialize", () => {
    expect(POOL_STATE_EVENTS.map((event) => event.name).sort()).toEqual(["ModifyLiquidity", "ProtocolFeeUpdated", "Swap"]);
  });

  it("decodes Swap as the price, tick and liquidity after it, without the swap's fee", () => {
    expect(decodePoolEvent(swapEvent(ID, { sqrtPriceX96: Q96, tick: -5, liquidity: 7n })))
      .toEqual({ kind: "swap", poolId: ID, sqrtPriceX96: Q96, tick: -5, liquidity: 7n });
  });

  it("decodes ModifyLiquidity with negative ticks and a negative delta", () => {
    expect(decodePoolEvent(modifyLiquidityEvent(ID, MIN_TICK, -60, -(2n ** 100n))))
      .toEqual({ kind: "modify-liquidity", poolId: ID, tickLower: MIN_TICK, tickUpper: -60, liquidityDelta: -(2n ** 100n) });
  });

  it("decodes ProtocolFeeUpdated", () => {
    expect(decodePoolEvent(protocolFeeEvent(ID, 0x3e83e8))).toEqual({ kind: "protocol-fee", poolId: ID, protocolFee: 0x3e83e8 });
  });

  it("returns the pool id in lowercase", () => {
    const log = protocolFeeEvent(ID, 1);
    const upper = `0x${log.topics[1]!.slice(2).toUpperCase()}` as Hex;
    expect(decodePoolEvent({ ...log, topics: [log.topics[0]!, upper] }).poolId).toBe(ID);
  });

  for (const [name, sqrtPriceX96, tick] of [
    ["a price below the minimum", MIN_SQRT_RATIO - 1n, 0],
    ["a price at the maximum", MAX_SQRT_RATIO, 0],
    ["a tick below the minimum", Q96, MIN_TICK - 1],
    ["a tick above the maximum", Q96, MAX_TICK + 1],
  ] as const) it(`rejects a Swap with ${name}`, () => {
    expect(() => decodePoolEvent(swapEvent(ID, { sqrtPriceX96, tick, liquidity: 1n }))).toThrow("Invalid Swap fields");
  });

  for (const [name, tickLower, tickUpper] of [
    ["equal ticks", 60, 60],
    ["unordered ticks", 120, 60],
    ["a lower tick below the minimum", MIN_TICK - 1, 0],
    ["an upper tick above the maximum", 0, MAX_TICK + 1],
  ] as const) it(`rejects a ModifyLiquidity with ${name}`, () => {
    expect(() => decodePoolEvent(modifyLiquidityEvent(ID, tickLower, tickUpper, 1n))).toThrow("Invalid ModifyLiquidity fields");
  });

  it("rejects Initialize, a log without topics and truncated data", () => {
    const swap = swapEvent(ID, { sqrtPriceX96: Q96, tick: 0, liquidity: 1n });
    const initialize = encodeEventTopics({
      abi: parseAbi(POOL_MANAGER_EVENTS), eventName: "Initialize", args: { id: ID, currency0: zeroAddress, currency1: toHex(1, { size: 20 }) },
    }) as EventLog["topics"];
    expect(() => decodePoolEvent({ ...swap, topics: initialize })).toThrow();
    expect(() => decodePoolEvent({ ...swap, topics: [] })).toThrow();
    expect(() => decodePoolEvent({ ...swap, data: swap.data.slice(0, -64) as Hex })).toThrow();
  });
});
