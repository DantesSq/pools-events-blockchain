import { toEventSelector, type AbiEvent, type Hex } from "viem";
import type { AlgebraEventLog, AlgebraPoolEvent } from "@/pools/algebra/core/types";
import { allAlgebraVenues } from "@/pools/algebra/protocols/registry";
import type { NormalizedChain } from "@/types/chains";
import type { StateLog } from "../../state/stream";
import type { PoolId } from "../../state/undo-journal";

export type AlgebraEventDecoder = (log: AlgebraEventLog) => AlgebraPoolEvent;

/** What one chain-wide Algebra query asks for, and which decoder reads each topic0. */
export type AlgebraStateEvents = { events: AbiEvent[]; decoders: ReadonlyMap<Hex, AlgebraEventDecoder> };

/**
 * Every registered Algebra protocol of the chain contributes its pool state events.
 * Protocols sharing a topic0 (e.g. `Mint` or `TickSpacing`) must share its decoder.
 */
export function algebraStateEvents(chain: NormalizedChain): AlgebraStateEvents {
  const protocols = new Set(
    allAlgebraVenues()
      .filter((venue) => venue.deployment.chain === chain)
      .map((venue) => venue.protocol),
  );
  if (protocols.size === 0) throw new Error(`No algebra protocol is registered for ${chain}`);
  const events = new Map<Hex, AbiEvent>();
  const decoders = new Map<Hex, AlgebraEventDecoder>();
  for (const protocol of protocols) {
    for (const { event, decode } of protocol.stateEvents) {
      const topic = toEventSelector(event);
      const known = decoders.get(topic);
      if (known && known !== decode) {
        throw new Error(`Two algebra protocols on ${chain} decode ${event.name} (${topic}) differently`);
      }
      decoders.set(topic, decode);
      events.set(topic, event);
    }
  }
  return { events: [...events.values()], decoders };
}

export function decodeAlgebraLog(
  log: StateLog,
  decoders: AlgebraStateEvents["decoders"],
): { poolId: PoolId; event: AlgebraPoolEvent } {
  const decode = log.topics[0] && decoders.get(log.topics[0]);
  if (!decode) throw new Error("State log is not an algebra pool event this stream asked for");
  return { poolId: log.address.toLowerCase() as PoolId, event: decode(log) };
}
