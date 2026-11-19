import { StatePoller, type StatePollerOptions } from "../../state/poll";
import { v3StateEvents } from "./decode-log";
import type { V3PoolEvent, V3TrackedState } from "./types";

export type V3Poller = StatePoller<V3TrackedState, V3PoolEvent>;

/**
 * One chain-wide query by topic: v3 pools emit their own logs and no manager address filters them.
 * A gap is read again as a snapshot: replaying it would read every v3 fork's swaps on the chain.
 */
export function createV3Poller(options: Omit<StatePollerOptions<V3TrackedState, V3PoolEvent>, "request" | "onGap">): V3Poller {
  return new StatePoller({
    ...options,
    request: { streamId: "state:v3", shape: "dense-topic", events: v3StateEvents(options.config.chain).events },
    onGap: () => "resnapshot",
  });
}
