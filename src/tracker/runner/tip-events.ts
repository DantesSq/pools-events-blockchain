import { toEventSelector, type AbiEvent } from "viem";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { POOL_STATE_EVENTS } from "@/pools/v4/core/events";
import type { NormalizedChain } from "@/types/chains";
import { discoveryDeployments } from "../discovery/targets";
import { v3StateEvents } from "../v3/state/decode-log";
import { stateFamilies } from "./state-families";

/**
 * Every event any reader of the chain asks for, each once. Whatever families a run leaves out: the
 * tip read takes a block's hash from its logs, so fewer events would leave more blocks without one.
 */
export function tipEvents(chain: NormalizedChain): AbiEvent[] {
  const { v4, v3 } = stateFamilies(chain, { v4: true, v3: true });
  const events: AbiEvent[] = [
    UNIV2_SYNC_EVENT,
    ...(v3 ? v3StateEvents(chain).events : []),
    ...(v4.length > 0 ? POOL_STATE_EVENTS : []),
    ...discoveryDeployments(chain).map(({ creationEvent }) => creationEvent.event),
  ];
  return [...new Map(events.map((event) => [toEventSelector(event), event])).values()];
}
