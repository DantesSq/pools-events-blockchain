import type { Address } from "viem";
import { ALGEBRA_INTEGRAL_POOL_ABI, ALGEBRA_V18_POOL_ABI, ALGEBRA_V19_POOL_ABI } from "@/pools/algebra/core/abi";
import { isSupportedIntegralPluginConfig } from "@/pools/algebra/core/plugin";
import type { AlgebraVariant } from "@/pools/algebra/core/types";
import { bitmapWord, initializedTicks, wordRange } from "@/pools/clmm/tick-bitmap";
import { MAX_TICK, MIN_TICK } from "@/pools/clmm/tick-math";
import type { BandWidth } from "../clmm/band-width";
import type { BlockRef } from "../discovery/types";
import { multicallAt } from "../providers/multicall";
import type { RpcPool } from "../providers/pool";
import type { PoolId } from "../state/undo-journal";
import type { AlgebraTrackedState } from "./state";

export type AlgebraSnapshotRequest = {
  poolId: PoolId;
  variant: AlgebraVariant;
  band: BandWidth;
};

export type AlgebraSnapshot = {
  states: Map<PoolId, AlgebraTrackedState>;
  failed: PoolId[];
  uninitialized: PoolId[];
};

/**
 * `tickTable(int16)` bitmap spacing by Algebra variant:
 * - `"v1.8"` (QuickSwap V3): compressed by `tickSpacing` (like Uniswap V3)
 * - `"v1.9"` (Camelot V3) & `"integral"` (Camelot V4): raw ticks (`spacing = 1`)
 */
function bitmapSpacingFor(variant: AlgebraVariant, tickSpacing: number): number {
  return variant === "v1.8" ? tickSpacing : 1;
}

/**
 * Reads each Algebra pool's head state and tick band at one block in three rounds:
 * 1. `globalState`, `liquidity`, `tickSpacing` (plus `fee` and `plugin` for Integral),
 * 2. `tickTable(wordPos)` across the words covering the requested band,
 * 3. `ticks(tick)` for every marked bit.
 *
 * Fails closed on any failed call, non-positive `tickSpacing`, unsupported Integral `pluginConfig`,
 * or zero `liquidityTotal` on a marked tick (which indicates a cross-round inconsistency).
 */
export async function readAlgebraSnapshot(
  pool: RpcPool,
  multicall3: Address,
  requests: readonly AlgebraSnapshotRequest[],
  at: Readonly<BlockRef>,
): Promise<AlgebraSnapshot> {
  const states = new Map<PoolId, AlgebraTrackedState>();
  const failed = new Set<PoolId>();
  const uninitialized = new Set<PoolId>();
  if (requests.length === 0) return { states, failed: [], uninitialized: [] };

  const offsets: number[] = [];
  const headCalls: Array<
    | { address: Address; abi: typeof ALGEBRA_V18_POOL_ABI; functionName: "globalState" | "liquidity" | "tickSpacing" }
    | { address: Address; abi: typeof ALGEBRA_V19_POOL_ABI; functionName: "globalState" | "liquidity" | "tickSpacing" }
    | { address: Address; abi: typeof ALGEBRA_INTEGRAL_POOL_ABI; functionName: "globalState" | "liquidity" | "tickSpacing" | "fee" | "plugin" }
  > = [];

  for (const { poolId, variant } of requests) {
    offsets.push(headCalls.length);
    if (variant === "v1.8") {
      headCalls.push(
        { address: poolId, abi: ALGEBRA_V18_POOL_ABI, functionName: "globalState" },
        { address: poolId, abi: ALGEBRA_V18_POOL_ABI, functionName: "liquidity" },
        { address: poolId, abi: ALGEBRA_V18_POOL_ABI, functionName: "tickSpacing" },
      );
    } else if (variant === "v1.9") {
      headCalls.push(
        { address: poolId, abi: ALGEBRA_V19_POOL_ABI, functionName: "globalState" },
        { address: poolId, abi: ALGEBRA_V19_POOL_ABI, functionName: "liquidity" },
        { address: poolId, abi: ALGEBRA_V19_POOL_ABI, functionName: "tickSpacing" },
      );
    } else {
      headCalls.push(
        { address: poolId, abi: ALGEBRA_INTEGRAL_POOL_ABI, functionName: "globalState" },
        { address: poolId, abi: ALGEBRA_INTEGRAL_POOL_ABI, functionName: "liquidity" },
        { address: poolId, abi: ALGEBRA_INTEGRAL_POOL_ABI, functionName: "tickSpacing" },
        { address: poolId, abi: ALGEBRA_INTEGRAL_POOL_ABI, functionName: "fee" },
        { address: poolId, abi: ALGEBRA_INTEGRAL_POOL_ABI, functionName: "plugin" },
      );
    }
  }

  const heads = await multicallAt(pool, multicall3, headCalls, at);

  const words: { poolId: PoolId; variant: AlgebraVariant; bitmapSpacing: number; wordPos: number }[] = [];
  requests.forEach(({ poolId, variant, band }, i) => {
    const base = offsets[i]!;
    const gsRes = heads[base]!;
    const liqRes = heads[base + 1]!;
    const tsRes = heads[base + 2]!;
    if (gsRes.status !== "success" || liqRes.status !== "success" || tsRes.status !== "success") {
      failed.add(poolId);
      return;
    }

    const liquidity = liqRes.result as bigint;
    const tickSpacing = Number(tsRes.result);
    if (!Number.isInteger(tickSpacing) || tickSpacing <= 0) {
      failed.add(poolId);
      return;
    }

    let sqrtPriceX96: bigint;
    let tick: number;
    let feeZto: number;
    let feeOtz: number;
    let pluginConfig: number | undefined;
    let plugin: Address | undefined;

    if (variant === "v1.8") {
      const gs = gsRes.result as readonly [bigint, number, number, number, number, number, boolean];
      sqrtPriceX96 = gs[0];
      tick = Number(gs[1]);
      const fee = Number(gs[2]);
      feeZto = fee;
      feeOtz = fee;
    } else if (variant === "v1.9") {
      const gs = gsRes.result as readonly [bigint, number, number, number, number, number, number, boolean];
      sqrtPriceX96 = gs[0];
      tick = Number(gs[1]);
      feeZto = Number(gs[2]);
      feeOtz = Number(gs[3]);
    } else {
      const feeRes = heads[base + 3]!;
      const pluginRes = heads[base + 4]!;
      if (feeRes.status !== "success" || pluginRes.status !== "success") {
        failed.add(poolId);
        return;
      }
      const gs = gsRes.result as readonly [bigint, number, number, number, number, boolean];
      sqrtPriceX96 = gs[0];
      tick = Number(gs[1]);
      const cfg = Number(gs[3]);
      if (!isSupportedIntegralPluginConfig(cfg)) {
        failed.add(poolId);
        return;
      }
      const liveFee = Number(feeRes.result);
      feeZto = liveFee;
      feeOtz = liveFee;
      pluginConfig = cfg;
      plugin = (pluginRes.result as Address).toLowerCase() as Address;
    }

    if (sqrtPriceX96 === 0n) {
      uninitialized.add(poolId);
      return;
    }

    const bitmapSpacing = bitmapSpacingFor(variant, tickSpacing);
    const first = bitmapWord(Math.max(tick + band.below, MIN_TICK), bitmapSpacing);
    const last = bitmapWord(Math.min(tick + band.above, MAX_TICK), bitmapSpacing);
    states.set(poolId, {
      sqrtPriceX96,
      tick,
      tickSpacing,
      feeZto,
      feeOtz,
      liquidity,
      blockNumber: at.number,
      ...(pluginConfig !== undefined && { pluginConfig }),
      ...(plugin !== undefined && { plugin }),
      band: {
        lower: Math.max(wordRange(first, bitmapSpacing).first, MIN_TICK),
        upper: Math.min(wordRange(last, bitmapSpacing).last, MAX_TICK),
        ticks: new Map(),
        sorted: [],
      },
    });
    for (let wordPos = first; wordPos <= last; wordPos++) {
      words.push({ poolId, variant, bitmapSpacing, wordPos });
    }
  });

  // Round 2: tickTable(int16)
  const bitmaps = await multicallAt(
    pool,
    multicall3,
    words.map(({ poolId, wordPos }) => (
      { address: poolId, abi: ALGEBRA_V19_POOL_ABI, functionName: "tickTable", args: [wordPos] } as const
    )),
    at,
  );

  const ticks: { poolId: PoolId; variant: AlgebraVariant; tick: number }[] = [];
  bitmaps.forEach((bitmap, i) => {
    const { poolId, variant, bitmapSpacing, wordPos } = words[i]!;
    if (bitmap.status !== "success") {
      failed.add(poolId);
      return;
    }
    for (const tick of initializedTicks(bitmap.result, wordPos, bitmapSpacing)) {
      ticks.push({ poolId, variant, tick });
    }
  });

  // Round 3: ticks(int24) using variant-specific return ABI (v1.8 and v1.9 share the 8-field tuple)
  const marked = ticks.filter(({ poolId }) => !failed.has(poolId));
  const entries = await multicallAt(
    pool,
    multicall3,
    marked.map(({ poolId, variant, tick }) => (
      variant === "integral"
        ? ({ address: poolId, abi: ALGEBRA_INTEGRAL_POOL_ABI, functionName: "ticks", args: [tick] } as const)
        : ({ address: poolId, abi: ALGEBRA_V19_POOL_ABI, functionName: "ticks", args: [tick] } as const)
    )),
    at,
  );

  entries.forEach((result, i) => {
    const { poolId, tick } = marked[i]!;
    if (result.status !== "success") {
      failed.add(poolId);
      return;
    }
    const [liquidityGross, liquidityNet] = result.result as readonly [bigint, bigint, ...unknown[]];
    if (liquidityGross === 0n) {
      failed.add(poolId);
      return;
    }
    const band = states.get(poolId)!.band!;
    band.ticks.set(tick, { liquidityGross, liquidityNet });
    band.sorted.push(tick);
  });

  for (const poolId of failed) states.delete(poolId);

  return { states, failed: [...failed], uninitialized: [...uninitialized] };
}
