import { decodeEventLog, zeroAddress, type AbiEvent, type Address, type Hex } from "viem";
import { UNIV2_PAIR_CREATED_EVENT, UNIV2_SYNC_EVENT } from "./univ2-abi";

/**
 * Decoders for the `univ2` flavour's events, next to the ABIs that define them. They take the raw
 * `data`/`topics` of a log and nothing else, so a discovery scan, a census and a reserve tracker all
 * read an event the same way. Addresses come back LOWERCASE — the identity form used everywhere
 * outside display — and every structural check is here, not at the call sites.
 */

export type EventLog = { data: Hex; topics: readonly Hex[] };

const lower = (value: unknown) => (value as Address).toLowerCase() as Address;

export function decodePairCreated(log: EventLog, event: AbiEvent = UNIV2_PAIR_CREATED_EVENT) {
  const { args } = decodeEventLog({ abi: [event], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  const values = args as Record<string, unknown>;
  const token0 = lower(values.token0);
  const token1 = lower(values.token1);
  const pair = lower(values.pair);
  const { pairCount } = values;

  if (token0 === zeroAddress || token0 >= token1 || pair === zeroAddress ||
    typeof pairCount !== "bigint" || pairCount < 1n) {
    throw new Error("Invalid PairCreated fields");
  }

  return { token0, token1, pair, pairCount };
}

/** the whole pair state in one event: reserves after the mint, burn or swap that emitted it */
export function decodeSync(log: EventLog, event: AbiEvent = UNIV2_SYNC_EVENT) {
  const { args } = decodeEventLog({ abi: [event], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  const { reserve0, reserve1 } = args as Record<string, unknown>;
  if (typeof reserve0 !== "bigint" || typeof reserve1 !== "bigint") throw new Error("Invalid Sync fields");
  return { reserve0, reserve1 };
}
