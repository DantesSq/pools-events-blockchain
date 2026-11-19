import type { TrackerDb } from "../open";
import type { BlockRef } from "../../discovery/types";

/**
 * One block reference per stream id. State streams keep their contiguous cursor here; a discovery
 * run parks its PINNED block here while it paginates, so a crash resumes at the same block.
 *
 * Like every repository write, these join an outer transaction — the cursor advance and the data
 * it covers must commit together or not at all.
 */

export function getCursor(db: TrackerDb, streamId: string): BlockRef | null {
  const row = db
    .query<{ block_number: number; block_hash: `0x${string}` }, [string]>(
      "SELECT block_number, block_hash FROM cursors WHERE stream_id = ?"
    )
    .get(streamId);
  return row ? { number: BigInt(row.block_number), hash: row.block_hash } : null;
}

export function setCursor(db: TrackerDb, streamId: string, block: BlockRef, now = Date.now()): void {
  db.query(
    "INSERT INTO cursors (stream_id, block_number, block_hash, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (stream_id) DO UPDATE SET block_number = excluded.block_number, " +
      "block_hash = excluded.block_hash, updated_at = excluded.updated_at"
  ).run(streamId, block.number, block.hash, now);
}

export function deleteCursor(db: TrackerDb, streamId: string): void {
  db.query("DELETE FROM cursors WHERE stream_id = ?").run(streamId);
}
