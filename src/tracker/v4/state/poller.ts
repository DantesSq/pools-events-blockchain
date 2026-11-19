import type { Address } from "viem";
import { POOL_STATE_EVENTS, type V4PoolEvent } from "@/pools/v4/core/events";
import { StatePoller, type GapAction, type StateGap, type StatePollerOptions } from "../../state/poll";
import type { V4TrackedState } from "./types";

export type V4Poller = StatePoller<V4TrackedState, V4PoolEvent>;

/**
 * A longer gap is read again as a snapshot. Replay reads every log of the PoolManager, tracked pool
 * or not (about 23 per block on ETH), and most ETH endpoints give an address filter 10 blocks per
 * request: 300 blocks is at most 30 requests, about what a snapshot of the tracked bands costs.
 */
export const V4_REPLAY_LIMIT_BLOCKS = 300n;

export function v4GapAction(gap: StateGap): GapAction {
  return gap.range.to - gap.range.from + 1n > V4_REPLAY_LIMIT_BLOCKS ? "resnapshot" : "replay";
}

/** The state logs of the stream's PoolManager: one query answers for every pool inside it. */
export function createV4Poller(options: Omit<StatePollerOptions<V4TrackedState, V4PoolEvent>, "request" | "onGap">): V4Poller {
  const poolManager = options.stream.scope.stream as Address;
  return new StatePoller({
    ...options,
    request: { streamId: `state:v4:${poolManager}`, shape: "address", address: poolManager, events: POOL_STATE_EVENTS },
    onGap: v4GapAction,
  });
}
