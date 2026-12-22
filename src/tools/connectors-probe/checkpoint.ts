import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "@/tracker/db/open";
import { listCheckpoints, readCheckpoint } from "@/tracker/db/repositories/checkpoints";
import type { BlockRef } from "@/tracker/discovery/types";
import { stateStreamScopes } from "@/tracker/runner/state-families";
import { normalizePoolId, normalizeStreamScope } from "@/tracker/state/scope";
import type { StreamScope } from "@/tracker/state/types";
import { decodeAlgebraState } from "@/tracker/algebra/state";
import { decodeV2State } from "@/tracker/v2/state";
import { decodeV3State } from "@/tracker/v3/state";
import { decodeV4State } from "@/tracker/v4/state";
import type { FamilyPool } from "@/tracker/whitelist/connector-links";
import { poolKey } from "./candidates";
import { clmmPrice, v2Price, type PoolPrice } from "./depth";

/**
 * The newest block at which every state stream of the chain kept a checkpoint. The probe reads its
 * other pools at that block too, so every depth it reports is from one block.
 */
export function sharedCheckpointBlock(db: TrackerDb, config: ChainConfig): Readonly<BlockRef> {
  const [first = [], ...rest] = stateStreamScopes(config.chain).map((scope) => listCheckpoints(db, scope));
  const shared = first.find(({ cursor }) => rest.every((headers) => headers.some((other) => other.cursor.hash === cursor.hash)));
  if (!shared) throw new Error(`no block at which every ${config.chain} state stream kept a checkpoint`);
  return shared.cursor;
}

/**
 * The prices of pools the tracker follows, from their checkpoint at `at`, with no request. A pool
 * the checkpoint lacks, or holds as resyncing or inconsistent, is left out and counted in `unread`.
 */
export function checkpointPrices(db: TrackerDb, config: ChainConfig, pools: readonly FamilyPool[], at: Readonly<BlockRef>): { prices: Map<string, PoolPrice>; unread: number } {
  const prices = new Map<string, PoolPrice>();
  for (const scope of stateStreamScopes(config.chain).map((scope) => normalizeStreamScope(scope))) {
    const members = pools.filter(({ family, sourceAddress }) => family === scope.family && (family !== "v4" || sourceAddress === scope.stream));
    if (members.length === 0) continue;
    const checkpoint = readCheckpoint(db, scope, at);
    if (!checkpoint) throw new Error(`no ${scope.family} checkpoint at block ${at.number}`);
    for (const pool of members) {
      const id = normalizePoolId(scope, pool.poolId);
      const json = checkpoint.states.get(id);
      if (json === undefined || checkpoint.statuses.get(id) !== "synced") continue;
      const price = statePrice(scope.family, json);
      if (price) prices.set(poolKey(pool), price);
    }
  }
  return { prices, unread: pools.length - prices.size };
}

function statePrice(family: StreamScope["family"], json: string): PoolPrice | undefined {
  if (family === "v2") {
    const { reserve0, reserve1 } = decodeV2State(json);
    return v2Price(reserve0, reserve1);
  }
  if (family === "algebra") return clmmPrice(decodeAlgebraState(json));
  return clmmPrice(family === "v3" ? decodeV3State(json) : decodeV4State(json));
}
