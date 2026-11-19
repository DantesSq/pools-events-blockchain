import type { Address } from "viem";
import type { decodeInitialize } from "../../discovery/creation-logs/v4/initialize";
import type { BlockInterval } from "../../logs/intervals";
import type { TrackerDb } from "../open";
import { recordCoverage } from "./coverage";

export type V4CensusPool = ReturnType<typeof decodeInitialize> & { manager: Address };
type StoredPool = Omit<V4CensusPool, "isDynamicFee"> & { isDynamicFee: number };
const columns = "manager, pool_id AS poolId, token0, token1, fee, tick_spacing AS tickSpacing, hooks, " +
  "hook_flags AS hookFlags, is_dynamic_fee AS isDynamicFee, hook_class AS hookClass";

export function commitV4CensusPage(db: TrackerDb, page: {
  streamId: string; range: BlockInterval; pools: readonly V4CensusPool[];
  onConflict?: (stored: V4CensusPool, incoming: V4CensusPool) => "skip" | "reject";
}): number {
  if (!page.streamId.trim() || page.range.from < 0n || page.range.to < page.range.from) throw new Error("Invalid census page range or stream");
  const insert = db.query("INSERT INTO census_v4_pools (manager, pool_id, token0, token1, fee, tick_spacing, hooks, hook_flags, is_dynamic_fee, hook_class) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (manager, pool_id) DO NOTHING");
  const existing = db.query<StoredPool, [Address, string]>(`SELECT ${columns} FROM census_v4_pools WHERE manager = ? AND pool_id = ?`);
  return db.transaction(() => {
    let inserted = 0;
    for (const candidate of page.pools) {
      const incoming = { ...candidate, manager: candidate.manager.toLowerCase() as Address, poolId: candidate.poolId.toLowerCase() as `0x${string}`,
        token0: candidate.token0.toLowerCase() as Address, token1: candidate.token1.toLowerCase() as Address, hooks: candidate.hooks.toLowerCase() as Address };
      const changed = insert.run(incoming.manager, incoming.poolId, incoming.token0, incoming.token1, incoming.fee,
        incoming.tickSpacing, incoming.hooks, incoming.hookFlags, Number(incoming.isDynamicFee), incoming.hookClass).changes;
      if (!changed) {
        const row = existing.get(incoming.manager, incoming.poolId)!;
        const stored = { ...row, isDynamicFee: Boolean(row.isDynamicFee) };
        if (Object.keys(incoming).some((key) => incoming[key as keyof V4CensusPool] !== stored[key as keyof V4CensusPool])) {
          if (page.onConflict?.(stored, incoming) === "skip") continue;
          throw new Error(`Conflicting census pool ${incoming.manager}:${incoming.poolId}`);
        }
      }
      inserted += changed;
    }
    recordCoverage(db, page.streamId, page.range);
    return inserted;
  })();
}

export function listV4CensusPools(db: TrackerDb, manager: Address): V4CensusPool[] {
  return db.query<StoredPool, [string]>(`SELECT ${columns} FROM census_v4_pools WHERE manager = ? ORDER BY pool_id`)
    .all(manager.toLowerCase()).map((row) => ({ ...row, isDynamicFee: Boolean(row.isDynamicFee) }));
}
