import type { BlockRef } from "../../discovery/types";
import type { BlockInterval } from "../../logs/intervals";
import type { BlockHeader, LogPage } from "../../logs/types";
import { PageValidationError } from "../prepare-page";
import { normalizePoolId } from "../scope";
import { appendUndoPage, oldestUndoAncestor, type PoolId, type UndoBlock } from "../undo-journal";
import { groupForUndo, prepareApplication } from "./prepare";
import type { StateLog, StreamCore } from "./types";

export function applyPage<State extends object, Event>(
  core: StreamCore<State, Event>,
  page: LogPage,
  end: BlockRef,
  headers: readonly BlockHeader[]
) {
  const { current } = core;
  const { range, cursor, logs } = prepareApplication(page, end, headers);
  if (isDuplicate(core, range, cursor)) {
    return { kind: "duplicate" as const, cursor: current.cursor, appliedLogs: 0, changedPools: 0 };
  }
  if (range.from !== current.cursor.number + 1n) {
    throw new PageValidationError("range", range.from > current.cursor.number + 1n
      ? "State page leaves a gap after the processing cursor"
      : "State page overlaps previously processed blocks");
  }
  const floor = oldestUndoAncestor(current.journal, cursor.number);
  const staged = stagePage(core, logs, floor);
  const journal = appendUndoPage(current.journal, cursor, staged.undo, headers);
  core.current = { ...current, cursor, states: mergeStates(current.states, staged.states), journal, lastPage: range };
  return { kind: "applied" as const, cursor, appliedLogs: staged.appliedLogs, changedPools: staged.states.size };
}

function isDuplicate<State, Event>(core: StreamCore<State, Event>, range: BlockInterval, cursor: BlockRef): boolean {
  const { current } = core;
  if (current.lastPage?.from !== range.from || current.lastPage.to !== range.to) return false;
  if (current.cursor.hash !== cursor.hash) {
    throw new PageValidationError("journal-mismatch", "Repeated state page has a different end hash");
  }
  return true;
}

function stagePage<State extends object, Event>(core: StreamCore<State, Event>, logs: LogPage["logs"], floor: bigint) {
  const states = new Map<PoolId, State>();
  const undo: UndoBlock<State>[] = [];
  let appliedLogs = 0;
  for (const group of groupForUndo(logs, floor)) {
    const keepUndo = group.number > floor;
    const block = stageBlock(core, group.logs, states, keepUndo);
    appliedLogs += block.appliedLogs;
    if (block.before.size > 0) undo.push({ number: group.number, before: block.before });
  }
  return { states, undo, appliedLogs };
}

function stageBlock<State extends object, Event>(
  core: StreamCore<State, Event>,
  logs: readonly StateLog[],
  staged: Map<PoolId, State>,
  keepUndo: boolean
) {
  const drafts = new Map<PoolId, State>();
  const before = new Map<PoolId, State>();
  let appliedLogs = 0;
  for (const log of logs) {
    const known = core.poolIdOf && normalizePoolId(core.scope, core.poolIdOf(log));
    if (known !== undefined && !core.current.states.has(known)) continue;
    const decoded = core.decodeLog(log);
    if (decoded === null) continue;
    const poolId = normalizePoolId(core.scope, decoded.poolId);
    if (known !== undefined && poolId !== known) throw new Error("Decoded pool differs from the log's own pool");
    // Discovery alone cannot seed mutable state; a pool needs a pinned snapshot before tracking.
    if (!core.current.states.has(poolId)) continue;
    if (!drafts.has(poolId)) {
      const previous = staged.get(poolId) ?? core.current.states.get(poolId)!;
      if (keepUndo) before.set(poolId, previous);
      drafts.set(poolId, structuredClone(previous));
    }
    drafts.set(poolId, core.applyEvent(drafts.get(poolId)!, decoded.event, log));
    appliedLogs++;
  }
  for (const [poolId, draft] of drafts) {
    // Detach at each retained block boundary; later callbacks must not mutate its undo evidence.
    staged.set(poolId, structuredClone(draft));
  }
  return { before, appliedLogs };
}

export function mergeStates<State>(states: ReadonlyMap<PoolId, State>, changes: ReadonlyMap<PoolId, State>): ReadonlyMap<PoolId, State> {
  if (changes.size === 0) return states;
  const merged = new Map(states);
  for (const [poolId, state] of changes) merged.set(poolId, state);
  return merged;
}
