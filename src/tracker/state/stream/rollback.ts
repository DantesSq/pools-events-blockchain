import type { BlockRef } from "../../discovery/types";
import { planRollback } from "../undo-journal";
import { mergeStates } from "./apply-page";
import type { StreamCore } from "./types";

export function rollback<State, Event>(core: StreamCore<State, Event>, ancestor: BlockRef) {
  const { current } = core;
  const plan = planRollback(current.journal, ancestor);
  if (plan.kind === "recovery-required") return { ...plan, cursor: current.cursor };
  if (plan.kind === "unchanged") return { kind: "unchanged" as const, cursor: current.cursor };

  // an evicted pool's before-images must not resurrect it
  const restored = new Map([...plan.restored].filter(([poolId]) => current.states.has(poolId)));
  const statuses = new Map(current.statuses);
  const resyncing = plan.invalidated.filter((poolId) => statuses.has(poolId));
  for (const poolId of resyncing) statuses.set(poolId, "resyncing");

  const cursor = plan.journal.tip;
  core.current = { cursor, states: mergeStates(current.states, restored), statuses, journal: plan.journal, lastPage: undefined };
  return {
    kind: "rolled-back" as const, cursor,
    removedBlocks: current.cursor.number - cursor.number,
    changedPools: restored.size,
    resyncing,
  };
}
