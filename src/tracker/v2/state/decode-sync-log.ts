import type { AbiEvent, Hex } from "viem";
import { decodeSync } from "@/pools/v2/protocols/univ2-events";
import type { StateLog } from "../../state/stream";
import type { PoolId } from "../../state/undo-journal";
import type { V2SyncEvent } from "./types";

/**
 * The emitter is the pool. Membership is not checked here: the stream drops pools it does not
 * hold. A topic the query did not ask for, or a log that fails to decode, is a lying endpoint, so
 * it propagates and fails the page.
 */
export function decodeSyncLog(log: StateLog, events: ReadonlyMap<Hex, AbiEvent>): { poolId: PoolId; event: V2SyncEvent } {
  const event = log.topics[0] && events.get(log.topics[0]);
  if (!event) throw new Error("State log is not a Sync this stream asked for");
  return { poolId: log.address, event: decodeSync(log, event) };
}
