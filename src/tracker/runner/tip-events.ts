import { toEventSelector, type AbiEvent } from "viem";
import { POOL_STATE_EVENTS } from "@/pools/v4/core/events";
import type { NormalizedChain } from "@/types/chains";
import { algebraStateEvents } from "../algebra/state/decode-log";
import { discoveryDeployments } from "../discovery/targets";
import { v2SyncEvents } from "../v2/state/sync-events";
import { v3StateEvents } from "../v3/state/decode-log";
import { stateFamilies } from "./state-families";

/**
 * Every event any reader of the chain asks for, each once. Whatever families a run leaves out: the
 * tip read takes a block's hash from its logs, so fewer events would leave more blocks without one.
 */
export function tipEvents(chain: NormalizedChain): AbiEvent[] {
  const { v4, v3, algebra } = stateFamilies(chain, { v4: true, v3: true, algebra: true });
  const events: AbiEvent[] = [
    ...v2SyncEvents(chain).values(),
    ...(v3 ? v3StateEvents(chain).events : []),
    ...(algebra ? algebraStateEvents(chain).events : []),
    ...(v4.length > 0 ? POOL_STATE_EVENTS : []),
    ...discoveryDeployments(chain).map(({ creationEvent }) => creationEvent.event),
  ];
  return [...new Map(events.map((event) => [toEventSelector(event), event])).values()];
}
