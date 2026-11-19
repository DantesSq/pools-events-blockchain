import { decodeEventLog, zeroAddress, type Address, type Hex } from "viem";
import { MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "../../core/tick-math";
import type { EventLog, V3PoolCreated, V3PoolEvent } from "../protocol";
import { UNISWAP_V3_BURN_EVENT, UNISWAP_V3_MINT_EVENT, UNISWAP_V3_POOL_CREATED_EVENT, UNISWAP_V3_SWAP_EVENT } from "./abi";

const POOL_STATE_EVENTS = [UNISWAP_V3_SWAP_EVENT, UNISWAP_V3_MINT_EVENT, UNISWAP_V3_BURN_EVENT];

export function decodeUniswapV3PoolCreated(log: EventLog): V3PoolCreated {
  const { args } = decodeEventLog({ abi: [UNISWAP_V3_POOL_CREATED_EVENT], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  const token0 = args.token0.toLowerCase() as Address;
  const token1 = args.token1.toLowerCase() as Address;
  const pool = args.pool.toLowerCase() as Address;
  if (token0 === zeroAddress || token0 >= token1 || pool === zeroAddress || args.tickSpacing < 1) {
    throw new Error("Invalid PoolCreated fields");
  }
  return { token0, token1, pool, poolKey: args.fee, tickSpacing: args.tickSpacing };
}

/** A topic0 outside `Swap`, `Mint` and `Burn` is not what the query asked for: viem throws on it. */
export function decodeUniswapV3PoolEvent(log: EventLog): V3PoolEvent {
  const { eventName, args } = decodeEventLog({ abi: POOL_STATE_EVENTS, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  switch (eventName) {
    case "Swap":
      if (args.sqrtPriceX96 < MIN_SQRT_RATIO || args.sqrtPriceX96 >= MAX_SQRT_RATIO || args.tick < MIN_TICK || args.tick > MAX_TICK) {
        throw new Error("Invalid Swap fields");
      }
      return { kind: "swap", sqrtPriceX96: args.sqrtPriceX96, tick: args.tick, liquidity: args.liquidity };
    case "Mint":
      // the pool refuses a mint of nothing
      if (!validRange(args.tickLower, args.tickUpper) || args.amount === 0n) throw new Error("Invalid Mint fields");
      return { kind: "liquidity", tickLower: args.tickLower, tickUpper: args.tickUpper, liquidityDelta: args.amount };
    case "Burn":
      if (!validRange(args.tickLower, args.tickUpper)) throw new Error("Invalid Burn fields");
      return { kind: "liquidity", tickLower: args.tickLower, tickUpper: args.tickUpper, liquidityDelta: -args.amount };
  }
}

function validRange(tickLower: number, tickUpper: number): boolean {
  return tickLower >= MIN_TICK && tickUpper <= MAX_TICK && tickLower < tickUpper;
}
