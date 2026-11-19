import { decodeEventLog, parseAbi, type Hex } from "viem";
import { POOL_MANAGER_EVENTS } from "./abi";
import { MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "./tick-math";

/**
 * The PoolManager events that change a pool's swap state, decoded next to the ABI that declares
 * them. A log's raw `data`/`topics` go in and nothing else. Pool ids come back LOWERCASE, and
 * every structural check is here, not at the call sites.
 */

export type EventLog = { data: Hex; topics: readonly Hex[] };

/**
 * The pool's price, tick and in-range liquidity AFTER the swap. The log's `fee` is what that one
 * swap paid, protocol and LP fee combined, not the pool's `lpFee`, so it is not taken.
 */
export type V4SwapEvent = { kind: "swap"; poolId: Hex; sqrtPriceX96: bigint; tick: number; liquidity: bigint };
export type V4ModifyLiquidityEvent = { kind: "modify-liquidity"; poolId: Hex; tickLower: number; tickUpper: number; liquidityDelta: bigint };
export type V4ProtocolFeeEvent = { kind: "protocol-fee"; poolId: Hex; protocolFee: number };
export type V4PoolEvent = V4SwapEvent | V4ModifyLiquidityEvent | V4ProtocolFeeEvent;

const POOL_MANAGER_ABI = parseAbi(POOL_MANAGER_EVENTS);

/** A pool's creation: what discovery and the census read from the PoolManager. */
export const INITIALIZE_EVENT = POOL_MANAGER_ABI.find((event) => event.name === "Initialize")!;

/** what a pool-state log query asks the PoolManager for; `Initialize` belongs to discovery */
export const POOL_STATE_EVENTS = POOL_MANAGER_ABI.filter((event) => event.name !== "Initialize");

/** A topic0 outside `POOL_STATE_EVENTS` is not what the query asked for: viem throws on it. */
export function decodePoolEvent(log: EventLog): V4PoolEvent {
  const { eventName, args } = decodeEventLog({ abi: POOL_STATE_EVENTS, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  const poolId = args.id.toLowerCase() as Hex;
  switch (eventName) {
    case "Swap":
      if (args.sqrtPriceX96 < MIN_SQRT_RATIO || args.sqrtPriceX96 >= MAX_SQRT_RATIO || args.tick < MIN_TICK || args.tick > MAX_TICK) throw new Error("Invalid Swap fields");
      return { kind: "swap", poolId, sqrtPriceX96: args.sqrtPriceX96, tick: args.tick, liquidity: args.liquidity };
    case "ModifyLiquidity":
      if (args.tickLower < MIN_TICK || args.tickUpper > MAX_TICK || args.tickLower >= args.tickUpper) throw new Error("Invalid ModifyLiquidity fields");
      return { kind: "modify-liquidity", poolId, tickLower: args.tickLower, tickUpper: args.tickUpper, liquidityDelta: args.liquidityDelta };
    case "ProtocolFeeUpdated":
      return { kind: "protocol-fee", poolId, protocolFee: args.protocolFee };
  }
}
