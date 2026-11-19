import type { StateLog } from "../../state/stream";
import type { V2SyncEvent, V2TrackedState } from "./types";

/** `Sync` is absolute, so the last one in a block wins and no delta arithmetic exists here. */
export function applySync(_draft: V2TrackedState, event: V2SyncEvent, log: StateLog): V2TrackedState {
  return { reserve0: event.reserve0, reserve1: event.reserve1, blockNumber: log.blockNumber };
}
