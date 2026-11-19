import { toHex, type Hex } from "viem";
import { bitmapWordOf } from "../../../clmm/__tests__/fixtures/bitmap";
import type { MulticallQuery } from "../../../state/__tests__/fixtures/chain";

export const STATE_VIEW = toHex(0x51a7e, { size: 20 });
export const deployment = { stateView: STATE_VIEW, multicall3: toHex(0xca11, { size: 20 }) };
export const Q96 = 2n ** 96n;

type Call = MulticallQuery["contracts"][number];

/** `slot0` is [sqrtPriceX96, tick, protocolFee, lpFee]; `ticks` maps a tick to [liquidityGross, liquidityNet] */
export type FakePool = { tickSpacing: number; slot0: readonly [bigint, number, number, number]; liquidity: bigint; ticks: Map<number, readonly [bigint, bigint]> };

/** One multicall answer from a StateView over `held`. A pool it does not hold reads as zeros, as on chain. */
export function success(held: ReadonlyMap<Hex, FakePool>, call: Call) {
  return { status: "success", result: answer(held, call) };
}

function answer(held: ReadonlyMap<Hex, FakePool>, call: Call): unknown {
  if (call.address !== STATE_VIEW) throw new Error("not a StateView call");
  const [poolId, position] = call.args as [Hex, number];
  const pool = held.get(poolId);
  switch (call.functionName) {
    case "getSlot0": return pool?.slot0 ?? [0n, 0, 0, 0];
    case "getLiquidity": return pool?.liquidity ?? 0n;
    case "getTickBitmap": return pool ? bitmapWordOf(pool.ticks.keys(), pool.tickSpacing, position) : 0n;
    case "getTickLiquidity": return pool?.ticks.get(position) ?? [0n, 0n];
    default: throw new Error(`StateView has no ${call.functionName}`);
  }
}
