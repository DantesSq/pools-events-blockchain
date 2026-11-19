import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { StatePoller, type StatePollerOptions } from "../../state/poll";
import type { V2SyncEvent, V2TrackedState } from "./types";

export type V2Poller = StatePoller<V2TrackedState, V2SyncEvent>;

/** The chain-wide `Sync` query of one v2 stream. */
export function createV2Poller(options: Omit<StatePollerOptions<V2TrackedState, V2SyncEvent>, "request" | "onGap">): V2Poller {
  return new StatePoller({
    ...options,
    request: { streamId: "state:v2", shape: "dense-topic", event: UNIV2_SYNC_EVENT },
    // one multicall of the tracked pairs at head costs less than replaying every chain-wide Sync of a long gap
    onGap: () => "resnapshot",
  });
}
