import { decodeSync } from "@/pools/v2/protocols/univ2-events";
import type { StateLog } from "../../state/stream";
import type { PoolId } from "../../state/undo-journal";
import type { V2SyncEvent } from "./types";

/**
 * The emitter is the pool. Membership is not checked here: the stream drops pools it does not
 * hold, and a decode failure is a lying endpoint, so it propagates and fails the page.
 */
export function decodeSyncLog(log: StateLog): { poolId: PoolId; event: V2SyncEvent } {
  return { poolId: log.address, event: decodeSync(log) };
}
