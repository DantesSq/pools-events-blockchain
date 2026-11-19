import { encodeAbiParameters, encodeEventTopics, toHex, type Hex } from "viem";
import { POOL_STATE_EVENTS, type EventLog } from "../events";

const SENDER = toHex(0x5e, { size: 20 });

/** PoolManager state events as raw `data`/`topics`, encoded by viem from the declared ABI. */
export function swapEvent(id: Hex, after: { sqrtPriceX96: bigint; tick: number; liquidity: bigint }): EventLog {
  return {
    topics: encodeEventTopics({ abi: POOL_STATE_EVENTS, eventName: "Swap", args: { id, sender: SENDER } }) as EventLog["topics"],
    data: encodeAbiParameters(
      [{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }],
      [-1n, 1n, after.sqrtPriceX96, after.liquidity, after.tick, 3000],
    ),
  };
}

export function modifyLiquidityEvent(id: Hex, tickLower: number, tickUpper: number, liquidityDelta: bigint): EventLog {
  return {
    topics: encodeEventTopics({ abi: POOL_STATE_EVENTS, eventName: "ModifyLiquidity", args: { id, sender: SENDER } }) as EventLog["topics"],
    data: encodeAbiParameters(
      [{ type: "int24" }, { type: "int24" }, { type: "int256" }, { type: "bytes32" }],
      [tickLower, tickUpper, liquidityDelta, toHex(0, { size: 32 })],
    ),
  };
}

export function protocolFeeEvent(id: Hex, protocolFee: number): EventLog {
  return {
    topics: encodeEventTopics({ abi: POOL_STATE_EVENTS, eventName: "ProtocolFeeUpdated", args: { id } }) as EventLog["topics"],
    data: encodeAbiParameters([{ type: "uint24" }], [protocolFee]),
  };
}
