import type { Address } from "viem";
import { bitmapWordOf } from "../../../clmm/__tests__/fixtures/bitmap";
import type { MulticallQuery } from "../../../state/__tests__/fixtures/chain";

export const MULTICALL3 = "0x000000000000000000000000000000000000ca11" as Address;
export const Q96 = 2n ** 96n;

type Call = MulticallQuery["contracts"][number];

/** `slot0` is [sqrtPriceX96, tick]; `ticks` maps a tick to [liquidityGross, liquidityNet] */
export type FakePool = { tickSpacing: number; slot0: readonly [bigint, number]; liquidity: bigint; ticks: Map<number, readonly [bigint, bigint]> };

/**
 * One multicall answer from the v3 pool contracts in `held`, addressed by their own address. An
 * address that holds no pool has no code, so its call fails, as on chain.
 */
export function answer(held: ReadonlyMap<Address, FakePool>, call: Call) {
  const pool = held.get(call.address);
  if (!pool) return { status: "failure", error: new Error("call to an address without code") };
  const [position] = (call.args ?? []) as [number];
  switch (call.functionName) {
    case "slot0": return { status: "success", result: [pool.slot0[0], pool.slot0[1], 0, 1] };
    case "liquidity": return { status: "success", result: pool.liquidity };
    case "tickBitmap": return { status: "success", result: bitmapWordOf(pool.ticks.keys(), pool.tickSpacing, position) };
    case "ticks": {
      const [gross, net] = pool.ticks.get(position) ?? [0n, 0n];
      return { status: "success", result: [gross, net, 0n, 0n] };
    }
    default: throw new Error(`a v3 pool has no ${call.functionName}`);
  }
}
