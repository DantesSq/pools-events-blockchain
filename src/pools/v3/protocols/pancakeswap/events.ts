import { decodeEventLog, type Hex } from "viem";
import type { EventLog, V3SwapEvent } from "../protocol";
import { checkedSwap } from "../uniswap/events";
import { PANCAKE_V3_SWAP_EVENT } from "./abi";

/** Another event's topic0, Uniswap's `Swap` included, is not what the query asked for: viem throws on it. */
export function decodePancakeV3Swap(log: EventLog): V3SwapEvent {
  const { args } = decodeEventLog({ abi: [PANCAKE_V3_SWAP_EVENT], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  return checkedSwap(args);
}
