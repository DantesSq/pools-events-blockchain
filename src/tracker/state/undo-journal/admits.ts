import type { PoolId, UndoJournal } from "./types";

/** Pins the pools' snapshots to the journal tip; a rollback below it will invalidate them. */
export function recordAdmits<State>(journal: UndoJournal<State>, poolIds: Iterable<PoolId>): UndoJournal<State> {
  const admits = new Map(journal.admits);
  for (const poolId of poolIds) admits.set(poolId, journal.tip.number);
  return { ...journal, admits };
}

export function forgetPools<State>(journal: UndoJournal<State>, poolIds: Iterable<PoolId>): UndoJournal<State> {
  const admits = new Map(journal.admits);
  for (const poolId of poolIds) admits.delete(poolId);
  return { ...journal, admits };
}
