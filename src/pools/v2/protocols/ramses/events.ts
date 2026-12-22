import { decodeEventLog, zeroAddress, type AbiEvent, type Address, type Hex } from "viem";
import type { DecodedV2Creation } from "../protocol";
import type { EventLog } from "../univ2-events";
import { RAMSES_V2_PAIR_CREATED_EVENT } from "./abi";

/** Decodes Ramses V2's classic Solidly v1 `PairCreated` (non-indexed `stable`). Addresses come back lowercase. */
export function decodeRamsesPairCreated(log: EventLog, event: AbiEvent = RAMSES_V2_PAIR_CREATED_EVENT): DecodedV2Creation {
  const { args } = decodeEventLog({ abi: [event], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  const values = args as Record<string, unknown>;
  const token0 = (values.token0 as Address).toLowerCase() as Address;
  const token1 = (values.token1 as Address).toLowerCase() as Address;
  const pool = (values.pair as Address).toLowerCase() as Address;
  const { stable, pairCount } = values;

  if (token0 === zeroAddress || token0 >= token1 || pool === zeroAddress || typeof stable !== "boolean" ||
    typeof pairCount !== "bigint" || pairCount < 1n) {
    throw new Error("Invalid Ramses PairCreated fields");
  }

  return { token0, token1, stable, pool, pairCount };
}
