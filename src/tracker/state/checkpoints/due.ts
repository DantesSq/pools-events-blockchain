import type { BlockRef } from "../../discovery/types";

/** A cursor below the last save means a rollback removed that block: its checkpoint is on a dropped branch. */
export function isCheckpointDue(lastSaved: Readonly<BlockRef> | undefined, cursor: Readonly<BlockRef>, interval: bigint): boolean {
  if (lastSaved === undefined || cursor.number < lastSaved.number) return true;
  return cursor.number - lastSaved.number >= interval;
}
