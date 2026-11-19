import { encodeAbiParameters, encodeEventTopics, toHex, type AbiEvent } from "viem";
import type { EventLog } from "../../protocol";
import { UNISWAP_V3_BURN_EVENT, UNISWAP_V3_MINT_EVENT, UNISWAP_V3_SWAP_EVENT } from "../abi";

const OWNER = toHex(0x5e, { size: 20 });

/** A log of `event` as a pool emits it: indexed arguments in topics, the rest in data. */
export function poolEventLog(event: AbiEvent, args: Record<string, unknown>): EventLog {
  const topics = encodeEventTopics({ abi: [event], args } as never) as EventLog["topics"];
  const unindexed = event.inputs.filter((input) => !input.indexed);
  return { topics, data: encodeAbiParameters(unindexed, unindexed.map((input) => args[input.name!])) };
}

export function swapEvent(after: { sqrtPriceX96: bigint; tick: number; liquidity: bigint }): EventLog {
  return poolEventLog(UNISWAP_V3_SWAP_EVENT, { sender: OWNER, recipient: OWNER, amount0: -5n, amount1: 7n, ...after });
}

export function mintEvent(tickLower: number, tickUpper: number, amount: bigint): EventLog {
  return poolEventLog(UNISWAP_V3_MINT_EVENT, { sender: OWNER, owner: OWNER, tickLower, tickUpper, amount, amount0: 1n, amount1: 2n });
}

export function burnEvent(tickLower: number, tickUpper: number, amount: bigint): EventLog {
  return poolEventLog(UNISWAP_V3_BURN_EVENT, { owner: OWNER, tickLower, tickUpper, amount, amount0: 1n, amount1: 2n });
}
