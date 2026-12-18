import { toEventSelector, type AbiEvent, type Hex } from "viem";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import type { NormalizedChain } from "@/types/chains";

/**
 * The `Sync` of every v2 fork registered on the chain, by topic0, each once. Uniswap's forks share
 * one; a Solidly fork's reserves are wider, so its `Sync` has another topic0 and a query without it
 * would hold that fork's pools and never see them move.
 */
export function v2SyncEvents(chain: NormalizedChain): ReadonlyMap<Hex, AbiEvent> {
  const events = new Map<Hex, AbiEvent>();
  for (const { protocol, deployment } of allV2Venues()) {
    if (deployment.chain === chain) events.set(toEventSelector(protocol.events.sync), protocol.events.sync);
  }
  if (events.size === 0) throw new Error(`No v2 protocol is registered for ${chain}`);
  return events;
}
