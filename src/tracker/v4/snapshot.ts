import { parseAbi } from "viem";
import { STATE_VIEW_ABI } from "@/pools/v4/core/abi";
import { bitmapWord, initializedTicks, wordRange } from "@/pools/clmm/tick-bitmap";
import { MAX_TICK, MIN_TICK } from "@/pools/v4/core/tick-math";
import type { V4Deployment } from "@/pools/v4/core/types";
import type { BlockRef } from "../discovery/types";
import { multicallAt } from "../providers/multicall";
import type { RpcPool } from "../providers/pool";
import type { PoolId } from "../state/undo-journal";
import type { BandWidth } from "../clmm/band-width";
import type { V4TrackedState } from "./state";

const STATE_VIEW = parseAbi(STATE_VIEW_ABI);

export type V4SnapshotRequest = { poolId: PoolId; tickSpacing: number; band: BandWidth };
export type V4Snapshot = { states: Map<PoolId, V4TrackedState>; failed: PoolId[] };

/**
 * Each pool's state and tick band from StateView at one block, in three rounds: price and
 * liquidity, the bitmap words the band covers, the liquidity of every tick those words mark.
 * A band ends where its words end, so it reaches at least as far as asked. A pool with any failed
 * call is reported in `failed` and has no state.
 */
export async function readV4Snapshot(
  pool: RpcPool,
  deployment: Pick<V4Deployment, "stateView" | "multicall3">,
  requests: readonly V4SnapshotRequest[],
  at: Readonly<BlockRef>,
): Promise<V4Snapshot> {
  const { stateView: address, multicall3 } = deployment;
  const states = new Map<PoolId, V4TrackedState>();
  const failed = new Set<PoolId>();

  const heads = await multicallAt(pool, multicall3, requests.flatMap(({ poolId }) => [
    { address, abi: STATE_VIEW, functionName: "getSlot0", args: [poolId] },
    { address, abi: STATE_VIEW, functionName: "getLiquidity", args: [poolId] },
  ] as const), at);

  const words: { poolId: PoolId; tickSpacing: number; wordPos: number }[] = [];
  
  requests.forEach(({ poolId, tickSpacing, band }, i) => {
    const slot0 = heads[2 * i]!;
    const liquidity = heads[2 * i + 1]!;
    if (slot0.status !== "success" || liquidity.status !== "success" || typeof slot0.result === "bigint" || typeof liquidity.result !== "bigint") {
      failed.add(poolId);
      return;
    }
    const [sqrtPriceX96, tick, protocolFee, lpFee] = slot0.result;
    // a pool this PoolManager never initialized reads as zeros
    if (sqrtPriceX96 === 0n) { failed.add(poolId); return; }
    const first = bitmapWord(Math.max(tick + band.below, MIN_TICK), tickSpacing);
    const last = bitmapWord(Math.min(tick + band.above, MAX_TICK), tickSpacing);
    states.set(poolId, {
      sqrtPriceX96, tick, protocolFee, lpFee, liquidity: liquidity.result, blockNumber: at.number,
      band: {
        lower: Math.max(wordRange(first, tickSpacing).first, MIN_TICK),
        upper: Math.min(wordRange(last, tickSpacing).last, MAX_TICK),
        ticks: new Map(), sorted: [],
      },
    });
    for (let wordPos = first; wordPos <= last; wordPos++) words.push({ poolId, tickSpacing, wordPos });
  });

  const bitmaps = await multicallAt(pool, multicall3, words.map(({ poolId, wordPos }) => (
    { address, abi: STATE_VIEW, functionName: "getTickBitmap", args: [poolId, wordPos] } as const
  )), at);

  const ticks: { poolId: PoolId; tick: number }[] = [];
  bitmaps.forEach((bitmap, i) => {
    const { poolId, tickSpacing, wordPos } = words[i]!;
    if (bitmap.status !== "success") { failed.add(poolId); return; }
    for (const tick of initializedTicks(bitmap.result, wordPos, tickSpacing)) ticks.push({ poolId, tick });
  });

  const marked = ticks.filter(({ poolId }) => !failed.has(poolId));
  const liquidities = await multicallAt(pool, multicall3, marked.map(({ poolId, tick }) => (
    { address, abi: STATE_VIEW, functionName: "getTickLiquidity", args: [poolId, tick] } as const
  )), at);

  liquidities.forEach((result, i) => {
    const { poolId, tick } = marked[i]!;
    // the bitmap marks a tick only while it has gross liquidity: zero means the rounds saw different states
    if (result.status !== "success" || result.result[0] === 0n) { failed.add(poolId); return; }
    const [liquidityGross, liquidityNet] = result.result;
    const band = states.get(poolId)!.band!;
    band.ticks.set(tick, { liquidityGross, liquidityNet });
    band.sorted.push(tick);
  });

  for (const poolId of failed) states.delete(poolId);
  return { states, failed: [...failed] };
}
