import type { TrackerDb } from "../open";
import { addInterval, type BlockInterval } from "../../logs/intervals";

/**
 * Persistence for discovery-stream coverage. The interval arithmetic is `logs/intervals.ts`; this
 * file only stores its canonical output, so the table always holds merged, non-adjacent rows.
 *
 * `recordCoverage` opens a transaction of its own, and bun:sqlite nests transactions as
 * savepoints — so calling it inside the per-window transaction that also advances a cursor keeps
 * the whole window atomic.
 */

interface CoverageRow {
  from_block: number;
  to_block: number;
}

export function getCoverage(db: TrackerDb, streamId: string): BlockInterval[] {
  return db
    .query<CoverageRow, [string]>(
      "SELECT from_block, to_block FROM coverage WHERE stream_id = ? ORDER BY from_block"
    )
    .all(streamId)
    .map((row) => ({ from: BigInt(row.from_block), to: BigInt(row.to_block) }));
}

/** Forgets that a stream was ever scanned, so its next run re-reads everything. Stored data stays. */
export function resetCoverage(db: TrackerDb, streamId: string): void {
  db.query("DELETE FROM coverage WHERE stream_id = ?").run(streamId);
}

/** Marks `[from, to]` as scanned for this stream and returns the stream's merged coverage. */
export function recordCoverage(
  db: TrackerDb,
  streamId: string,
  scanned: BlockInterval
): BlockInterval[] {
  return db.transaction(() => {
    const merged = addInterval(getCoverage(db, streamId), scanned);
    db.query("DELETE FROM coverage WHERE stream_id = ?").run(streamId);
    const insert = db.query("INSERT INTO coverage (stream_id, from_block, to_block) VALUES (?, ?, ?)");
    for (const interval of merged) insert.run(streamId, interval.from, interval.to);
    return merged;
  })();
}
