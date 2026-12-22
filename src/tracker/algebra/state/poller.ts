import { StatePoller, type StatePollerOptions } from "../../state/poll";
import { algebraStateEvents } from "./decode-log";
import type { AlgebraPoolEvent, AlgebraTrackedState } from "./types";

export type AlgebraPoller = StatePoller<AlgebraTrackedState, AlgebraPoolEvent>;

/**
 * One chain-wide query by topic across every Algebra protocol (1.9 and Integral).
 * A gap is read again as a snapshot rather than replaying chain-wide swaps.
 */
export function createAlgebraPoller(
  options: Omit<StatePollerOptions<AlgebraTrackedState, AlgebraPoolEvent>, "request" | "onGap">,
): AlgebraPoller {
  return new StatePoller({
    ...options,
    request: {
      streamId: "state:algebra",
      shape: "dense-topic",
      events: algebraStateEvents(options.config.chain).events,
    },
    onGap: () => "resnapshot",
  });
}
