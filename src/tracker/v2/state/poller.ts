import { StatePoller, type StatePollerOptions } from "../../state/poll";
import { v2SyncEvents } from "./sync-events";
import type { V2SyncEvent, V2TrackedState } from "./types";

export type V2Poller = StatePoller<V2TrackedState, V2SyncEvent>;

/** The chain-wide `Sync` query of one v2 stream. */
export function createV2Poller(options: Omit<StatePollerOptions<V2TrackedState, V2SyncEvent>, "request" | "onGap">): V2Poller {
  const events = [...v2SyncEvents(options.config.chain).values()];
  const filter = { streamId: "state:v2", shape: "dense-topic" } as const;
  return new StatePoller({
    ...options,
    // a chain with Uniswap's forks alone keeps sending the one-event filter it always has
    request: events.length === 1 ? { ...filter, event: events[0]! } : { ...filter, events },
    // one multicall of the tracked pairs at head costs less than replaying every chain-wide Sync of a long gap
    onGap: () => "resnapshot",
  });
}
