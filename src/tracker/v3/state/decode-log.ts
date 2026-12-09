import { toEventSelector, type AbiEvent, type Hex } from "viem";
import { allV3Venues } from "@/pools/v3/protocols/registry";
import type { EventLog, V3PoolEvent } from "@/pools/v3/protocols/protocol";
import type { NormalizedChain } from "@/types/chains";
import type { StateLog } from "../../state/stream";
import type { PoolId } from "../../state/undo-journal";

export type V3EventDecoder = (log: EventLog) => V3PoolEvent;

/** What one chain-wide v3 query asks for, and which fork's decoder reads each topic0. */
export type V3StateEvents = { events: AbiEvent[]; decoders: ReadonlyMap<Hex, V3EventDecoder> };

/**
 * Every registered v3 protocol of the chain contributes its `Swap`, `Mint` and `Burn`. Forks that
 * share a topic0 must share its decoder (a Uniswap fork reuses Uniswap's, Pancake its `Mint` and
 * `Burn`); two decoders for one topic would read the same log two ways, so that is a registry error.
 */
export function v3StateEvents(chain: NormalizedChain): V3StateEvents {
  const protocols = new Set(allV3Venues().filter((venue) => venue.deployment.chain === chain).map((venue) => venue.protocol));
  if (protocols.size === 0) throw new Error(`No v3 protocol is registered for ${chain}`);
  const events = new Map<Hex, AbiEvent>();
  const decoders = new Map<Hex, V3EventDecoder>();
  for (const protocol of protocols) {
    for (const kind of ["swap", "mint", "burn"] as const) {
      const event = protocol.events[kind];
      const decode = protocol.poolEventDecoders[kind];
      const topic = toEventSelector(event);
      const known = decoders.get(topic);
      if (known && known !== decode) {
        throw new Error(`Two v3 protocols on ${chain} decode ${event.name} (${topic}) differently`);
      }
      decoders.set(topic, decode);
      events.set(topic, event);
    }
  }
  return { events: [...events.values()], decoders };
}

/**
 * The emitter is the pool. Membership is not checked here: the stream drops pools it does not
 * hold. A topic the query did not ask for, or a log that fails to decode, is a lying endpoint, so
 * it propagates and fails the page.
 */
export function decodeV3Log(log: StateLog, decoders: V3StateEvents["decoders"]): { poolId: PoolId; event: V3PoolEvent } {
  const decode = log.topics[0] && decoders.get(log.topics[0]);
  if (!decode) throw new Error("State log is not a v3 pool event this stream asked for");
  return { poolId: log.address.toLowerCase() as PoolId, event: decode(log) };
}
