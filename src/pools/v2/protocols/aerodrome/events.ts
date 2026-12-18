import { decodeEventLog, zeroAddress, type AbiEvent, type Address, type Hex } from "viem";
import type { EventLog } from "../univ2-events";
import { AERODROME_POOL_CREATED_EVENT } from "./abi";

/**
 * The `solidly` flavour's creation log, checked like `decodePairCreated`. Addresses come back
 * lowercase. `Sync` needs no decoder of its own: `decodeSync` reads it, given the event.
 */
export function decodeAerodromePoolCreated(log: EventLog, event: AbiEvent = AERODROME_POOL_CREATED_EVENT) {
  const { args } = decodeEventLog({ abi: [event], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  const values = args as Record<string, unknown>;
  const token0 = (values.token0 as Address).toLowerCase() as Address;
  const token1 = (values.token1 as Address).toLowerCase() as Address;
  const pool = (values.pool as Address).toLowerCase() as Address;
  const { stable, poolCount } = values;

  if (token0 === zeroAddress || token0 >= token1 || pool === zeroAddress || typeof stable !== "boolean" ||
    typeof poolCount !== "bigint" || poolCount < 1n) {
    throw new Error("Invalid PoolCreated fields");
  }

  return { token0, token1, stable, pool, poolCount };
}
