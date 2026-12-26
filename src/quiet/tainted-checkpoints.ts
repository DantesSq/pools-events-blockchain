import type { TrackerDb } from "@/tracker/db/open";

/**
 * Removes every saved checkpoint of the chain, of every family, and answers how many, so the run
 * that follows starts from a new snapshot.
 *
 * A quiet run reads by blooms, and only an audit confirms them (`interval-read.ts`). Checkpoints
 * are saved many times between two audits, and which blocks still await one is known to the running
 * process alone. So after any stop the newest checkpoints may hold state no audit confirmed, and
 * after a crash nothing says which. A snapshot costs a quiet chain little, and is whole.
 *
 * The statements are `deleteVersions`' of `db/repositories/checkpoints.ts` without its scope: the
 * file is one chain's, and this file may not change that one, which the chains read every block
 * run on.
 */
export function dropCheckpoints(db: TrackerDb): number {
  return db.transaction(() => {
    db.query("DELETE FROM checkpoints").run();
    return db.query("DELETE FROM checkpoint_batches").run().changes;
  })();
}
