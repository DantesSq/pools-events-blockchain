import { isAddressEqual, type Address } from "viem";
import { decodePoolEvent, type V4PoolEvent } from "@/pools/v4/core/events";
import type { StateLog } from "../../state/stream";
import type { PoolId } from "../../state/undo-journal";

/**
 * The emitter is the PoolManager and the pool is the event's id. The emitter IS checked: a pool id
 * is the same under every manager, so a log another manager emitted would pass for one of ours.
 * Membership is not checked here: the stream drops pools it does not hold. A log that fails either
 * the emitter check or the decode is a lying endpoint, so it propagates and fails the page.
 */
export function decodeV4Log(log: StateLog, poolManager: Address): { poolId: PoolId; event: V4PoolEvent } {
  if (!isAddressEqual(log.address, poolManager)) throw new Error("State log was not emitted by the PoolManager");
  const event = decodePoolEvent(log);
  return { poolId: event.poolId, event };
}
