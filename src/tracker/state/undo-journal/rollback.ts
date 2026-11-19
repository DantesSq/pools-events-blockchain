import type { BlockRef } from "../../discovery/types";
import { PageValidationError } from "../prepare-page";
import { copyBlockRef } from "./block-ref";
import type { PoolId, UndoJournal } from "./types";

export function planRollback<State>(journal: UndoJournal<State>, requested: BlockRef) {
  const ancestor = copyBlockRef(requested);
  if (ancestor.number > journal.tip.number) {
    throw new PageValidationError("range", "Rollback ancestor is ahead of the processing cursor");
  }
  if (ancestor.number < journal.oldestAncestor) {
    return { kind: "recovery-required" as const, reason: "outside-retention" as const };
  }
  const hash = journal.hashes.get(ancestor.number);
  if (hash === undefined) return { kind: "recovery-required" as const, reason: "missing-witness" as const };
  if (hash !== ancestor.hash) return { kind: "recovery-required" as const, reason: "hash-mismatch" as const };
  if (ancestor.number === journal.tip.number) return { kind: "unchanged" as const };

  const restored = new Map<PoolId, State>();
  for (let index = journal.blocks.length - 1; index >= 0; index--) {
    const block = journal.blocks[index]!;
    if (block.number <= ancestor.number) break;
    for (const [poolId, before] of block.before) restored.set(poolId, before);
  }
  // A snapshot pinned to a removed block proves nothing any more; the pool needs a new one.
  const invalidated = [...journal.admits].filter(([, number]) => number > ancestor.number).map(([poolId]) => poolId);
  const retained: UndoJournal<State> = {
    ...journal, tip: ancestor,
    hashes: new Map([...journal.hashes].filter(([number]) => number <= ancestor.number)),
    blocks: journal.blocks.filter((block) => block.number <= ancestor.number),
    admits: new Map([...journal.admits].filter(([, number]) => number <= ancestor.number)),
  };
  return { kind: "ready" as const, restored, invalidated, journal: retained };
}
