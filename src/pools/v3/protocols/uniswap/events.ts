import { decodeEventLog, zeroAddress, type Address, type Hex } from "viem";
import { MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "../../core/tick-math";
import type { EventLog, V3LiquidityEvent, V3PoolCreated, V3SwapEvent } from "../protocol";
import { UNISWAP_V3_BURN_EVENT, UNISWAP_V3_MINT_EVENT, UNISWAP_V3_POOL_CREATED_EVENT, UNISWAP_V3_SWAP_EVENT } from "./abi";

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

/** Another event's topic0 is not what the query asked for: viem throws on it. */
export function decodeUniswapV3Swap(log: EventLog): V3SwapEvent {
  const { args } = decodeEventLog({ abi: [UNISWAP_V3_SWAP_EVENT], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  return checkedSwap(args);
}

export function decodeUniswapV3Mint(log: EventLog): V3LiquidityEvent {
  const { args } = decodeEventLog({ abi: [UNISWAP_V3_MINT_EVENT], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  // the pool refuses a mint of nothing
  if (!validRange(args.tickLower, args.tickUpper) || args.amount === 0n) throw new Error("Invalid Mint fields");
  return { kind: "liquidity", tickLower: args.tickLower, tickUpper: args.tickUpper, liquidityDelta: args.amount };
}

export function decodeUniswapV3Burn(log: EventLog): V3LiquidityEvent {
  const { args } = decodeEventLog({ abi: [UNISWAP_V3_BURN_EVENT], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  if (!validRange(args.tickLower, args.tickUpper)) throw new Error("Invalid Burn fields");
  return { kind: "liquidity", tickLower: args.tickLower, tickUpper: args.tickUpper, liquidityDelta: -args.amount };
}

/** The state after a swap, as every fork's `Swap` reports it whatever else it carries. */
export function checkedSwap(after: { sqrtPriceX96: bigint; tick: number; liquidity: bigint }): V3SwapEvent {
  if (after.sqrtPriceX96 < MIN_SQRT_RATIO || after.sqrtPriceX96 >= MAX_SQRT_RATIO || after.tick < MIN_TICK || after.tick > MAX_TICK) {
    throw new Error("Invalid Swap fields");
  }
  return { kind: "swap", sqrtPriceX96: after.sqrtPriceX96, tick: after.tick, liquidity: after.liquidity };
}

function validRange(tickLower: number, tickUpper: number): boolean {
  return tickLower >= MIN_TICK && tickUpper <= MAX_TICK && tickLower < tickUpper;
}
