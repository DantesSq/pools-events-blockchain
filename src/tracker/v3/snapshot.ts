import type { Address } from "viem";
import { bitmapWord, initializedTicks, wordRange } from "@/pools/clmm/tick-bitmap";
import { V3_POOL_ABI } from "@/pools/v3/core/abi";
import { MAX_TICK, MIN_TICK } from "@/pools/v3/core/tick-math";
import type { BandWidth } from "../clmm/band-width";
import type { BlockRef } from "../discovery/types";
import { multicallAt } from "../providers/multicall";
import type { RpcPool } from "../providers/pool";
import type { PoolId } from "../state/undo-journal";
import type { V3TrackedState } from "./state";

/** `fee` is the registry's: the pool's tier, which the tracking rule admits only where it cannot change. */
export type V3SnapshotRequest = { poolId: PoolId; tickSpacing: number; fee: number; band: BandWidth };
export type V3Snapshot = { states: Map<PoolId, V3TrackedState>; failed: PoolId[]; uninitialized: PoolId[] };

/**
 * Each pool's state and tick band from the pool contract itself at one block, in three rounds:
 * `slot0` and `liquidity`, the bitmap words the band covers, the `ticks` entry of every tick those
 * words mark. The head-only `V3_POOL_ABI` decodes on every fork. A band ends where its words end,
 * so it reaches at least as far as asked. A pool with any failed call is reported in `failed`, a
 * pool that was created but never given a price in `uninitialized`; neither has a state.
 */
export async function readV3Snapshot(
  pool: RpcPool,
  multicall3: Address,
  requests: readonly V3SnapshotRequest[],
  at: Readonly<BlockRef>,
): Promise<V3Snapshot> {
  const states = new Map<PoolId, V3TrackedState>();
  const failed = new Set<PoolId>();
  const uninitialized = new Set<PoolId>();

  const heads = await multicallAt(pool, multicall3, requests.flatMap(({ poolId }) => [
    { address: poolId, abi: V3_POOL_ABI, functionName: "slot0" },
    { address: poolId, abi: V3_POOL_ABI, functionName: "liquidity" },
  ] as const), at);

  const words: { poolId: PoolId; tickSpacing: number; wordPos: number }[] = [];
  requests.forEach(({ poolId, tickSpacing, fee, band }, i) => {
    const slot0 = heads[2 * i]!;
    const liquidity = heads[2 * i + 1]!;
    if (slot0.status !== "success" || liquidity.status !== "success" || typeof slot0.result === "bigint" || typeof liquidity.result !== "bigint") {
      failed.add(poolId);
      return;
    }
    const [sqrtPriceX96, tick] = slot0.result;

    // a pool that was created but never initialized
    if (sqrtPriceX96 === 0n) { uninitialized.add(poolId); return; }

    const first = bitmapWord(Math.max(tick + band.below, MIN_TICK), tickSpacing);
    const last = bitmapWord(Math.min(tick + band.above, MAX_TICK), tickSpacing);
    states.set(poolId, {
      sqrtPriceX96, tick, fee, liquidity: liquidity.result, blockNumber: at.number,
      band: {
        lower: Math.max(wordRange(first, tickSpacing).first, MIN_TICK),
        upper: Math.min(wordRange(last, tickSpacing).last, MAX_TICK),
        ticks: new Map(), sorted: [],
      },
    });
    for (let wordPos = first; wordPos <= last; wordPos++) words.push({ poolId, tickSpacing, wordPos });
  });

  const bitmaps = await multicallAt(pool, multicall3, words.map(({ poolId, wordPos }) => (
    { address: poolId, abi: V3_POOL_ABI, functionName: "tickBitmap", args: [wordPos] } as const
  )), at);

  const ticks: { poolId: PoolId; tick: number }[] = [];
  bitmaps.forEach((bitmap, i) => {
    const { poolId, tickSpacing, wordPos } = words[i]!;
    if (bitmap.status !== "success") { failed.add(poolId); return; }
    for (const tick of initializedTicks(bitmap.result, wordPos, tickSpacing)) ticks.push({ poolId, tick });
  });

  const marked = ticks.filter(({ poolId }) => !failed.has(poolId));
  const entries = await multicallAt(pool, multicall3, marked.map(({ poolId, tick }) => (
    { address: poolId, abi: V3_POOL_ABI, functionName: "ticks", args: [tick] } as const
  )), at);

  entries.forEach((result, i) => {
    const { poolId, tick } = marked[i]!;
    // the bitmap marks a tick only while it has gross liquidity: zero means the rounds saw different states
    if (result.status !== "success" || result.result[0] === 0n) { failed.add(poolId); return; }
    const [liquidityGross, liquidityNet] = result.result;
    const band = states.get(poolId)!.band!;
    band.ticks.set(tick, { liquidityGross, liquidityNet });
    band.sorted.push(tick);
  });

  for (const poolId of failed) states.delete(poolId);
  
  return { states, failed: [...failed], uninitialized: [...uninitialized] };
}
