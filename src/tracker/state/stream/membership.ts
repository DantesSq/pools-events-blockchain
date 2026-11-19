import type { BlockRef } from "../../discovery/types";
import { PageValidationError } from "../prepare-page";
import { normalizePoolId } from "../scope";
import { copyBlockRef, forgetPools, recordAdmits, type PoolId } from "../undo-journal";
import type { StreamCore } from "./types";

/**
 * Inserts or replaces pools from snapshots pinned to `at`, which must be the cursor block: the
 * poller holds the cursor while a batch of snapshots is read, so the two always line up.
 */
export function admit<State extends object, Event>(
  core: StreamCore<State, Event>,
  entries: Iterable<readonly [PoolId, State]>,
  at: BlockRef
) {
  const { current } = core;
  const pin = copyBlockRef(at);
  if (pin.number !== current.cursor.number || pin.hash !== current.cursor.hash) {
    throw new PageValidationError("range", "Snapshot block does not match the processing cursor");
  }
  const states = new Map(current.states);
  const statuses = new Map(current.statuses);
  const admitted: PoolId[] = [];
  for (const [poolId, state] of entries) {
    const id = normalizePoolId(core.scope, poolId);
    states.set(id, structuredClone(state));
    statuses.set(id, "synced");
    admitted.push(id);
  }
  core.current = { ...current, states, statuses, journal: recordAdmits(current.journal, admitted) };
  return { admitted: admitted.length, cursor: current.cursor };
}

export function evict<State, Event>(core: StreamCore<State, Event>, poolIds: Iterable<PoolId>) {
  const { current } = core;
  const states = new Map(current.states);
  const statuses = new Map(current.statuses);
  const evicted: PoolId[] = [];
  for (const poolId of poolIds) {
    const id = normalizePoolId(core.scope, poolId);
    if (states.delete(id)) evicted.push(id);
    statuses.delete(id);
  }
  core.current = { ...current, states, statuses, journal: forgetPools(current.journal, evicted) };
  return { evicted: evicted.length };
}

/** State we hold but no longer trust; the family workflow re-admits it from a fresh snapshot. */
export function markResyncing<State, Event>(core: StreamCore<State, Event>, poolIds: Iterable<PoolId>) {
  const statuses = new Map(core.current.statuses);
  let marked = 0;
  for (const poolId of poolIds) {
    const id = normalizePoolId(core.scope, poolId);
    if (!statuses.has(id)) continue;
    statuses.set(id, "resyncing");
    marked++;
  }
  core.current = { ...core.current, statuses };
  return { marked };
}
