import type { BlockRef } from "../../discovery/types";
import { copyBlockRef } from "./block-ref";
import type { UndoJournal } from "./types";

/** Before-images are owned snapshots supplied by the stream; journal operations never mutate them. */
export function createUndoJournal<State>(initial: BlockRef, reorgDepth: number): UndoJournal<State> {
  if (!Number.isSafeInteger(reorgDepth) || reorgDepth < 1 || reorgDepth >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Invalid reorg depth");
  }
  const tip = copyBlockRef(initial);
  return {
    reorgDepth: BigInt(reorgDepth), oldestAncestor: tip.number, tip,
    hashes: new Map([[tip.number, tip.hash]]), blocks: [], admits: new Map(),
  };
}

export function oldestUndoAncestor<State>(journal: UndoJournal<State>, end: bigint): bigint {
  const floor = end - journal.reorgDepth;
  // A rollback cannot bring already-pruned before-images back into memory.
  return floor > journal.oldestAncestor ? floor : journal.oldestAncestor;
}
