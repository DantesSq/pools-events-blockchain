import type { ChainConfig } from "@/chains/types";
import { V2_PAIR_ABI } from "@/pools/v2/core/abi";
import { multicallAt } from "../providers/multicall";
import type { RpcPool } from "../providers/pool";
import type { BlockRef } from "../discovery/types";
import type { PoolId } from "../state/undo-journal";
import type { V2TrackedState } from "./state";

export type V2Snapshot = { states: Map<PoolId, V2TrackedState>; failed: PoolId[] };

export async function readV2Reserves(
  pool: RpcPool,
  config: Pick<ChainConfig, "multicall3">,
  pairs: readonly PoolId[],
  at: Readonly<BlockRef>
): Promise<V2Snapshot> {
  const states = new Map<PoolId, V2TrackedState>();
  const failed: PoolId[] = [];

  const results = await multicallAt(
    pool, config.multicall3,
    pairs.map((address) => ({ address, abi: V2_PAIR_ABI, functionName: "getReserves" } as const)),
    at
  );

  results.forEach((result, i) => {
    const pair = pairs[i]!;
    if (result.status !== "success") { failed.push(pair); return; }
    const [reserve0, reserve1] = result.result;
    states.set(pair, { reserve0, reserve1, blockNumber: at.number });
  });
  return { states, failed };
}
