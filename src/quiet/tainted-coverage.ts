import type { TrackerDb } from "@/tracker/db/open";

/**
 * Discovery counts a block as read once its page was taken, and a quiet run takes pages from what
 * the blooms showed (`interval-read.ts`). A pool's creation in a block whose bloom hid it would be
 * passed for good: nothing else ever sends discovery back. These two cut the coverage so that the
 * next start reads such blocks again, as pages of logs and not by blooms.
 *
 * The table is `db/repositories/coverage.ts`'s, which offers only forgetting a whole stream, the
 * cost of a full discovery. This file may not change that one, which the chains read every block
 * run on.
 */

/** Ends every stream's coverage one block below `blockNumber`, and answers how many rows changed. For a block an audit found a hidden log in. */
export function cutCoverageBelow(db: TrackerDb, blockNumber: bigint): number {
  return db.transaction(() => {
    const removed = db.query("DELETE FROM coverage WHERE from_block >= ?").run(blockNumber).changes;
    const shortened = db.query("UPDATE coverage SET to_block = ? WHERE to_block >= ?").run(blockNumber - 1n, blockNumber).changes;
    return removed + shortened;
  })();
}

/**
 * Cuts the last `blocks` blocks off the furthest coverage, and answers how many rows changed. For a
 * start: the run before may have stopped with blocks no audit had confirmed yet, at most that many.
 */
export function cutCoverageTail(db: TrackerDb, blocks: number): number {
  const end = db.query<{ end: number | null }, []>("SELECT max(to_block) AS end FROM coverage").get()?.end;
  if (end === null || end === undefined) return 0;
  return cutCoverageBelow(db, BigInt(end) - BigInt(blocks) + 1n);
}
