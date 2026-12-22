import { decodeEventLog, zeroAddress, type Address, type Hex } from "viem";
import type { EventLog, V3PoolCreated } from "../protocol";
import { UNISWAP_V3_POOL_CREATED_EVENT } from "../uniswap/abi";

/**
 * Decodes Ramses V3 CL (`0xd001…d28b`) `PoolCreated`: the factory emits canonical Uniswap V3
 * `PoolCreated(indexed token0, indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)`
 * where `fee` is the initial fee for the spacing, while the pool itself is keyed and CREATE2-derived
 * by `int24 tickSpacing` (`getPool(tokenA, tokenB, int24)`).
 */
export function decodeRamsesV3PoolCreated(log: EventLog): V3PoolCreated {
  const { args } = decodeEventLog({
    abi: [UNISWAP_V3_POOL_CREATED_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  const token0 = args.token0.toLowerCase() as Address;
  const token1 = args.token1.toLowerCase() as Address;
  const pool = args.pool.toLowerCase() as Address;
  if (token0 === zeroAddress || token0 >= token1 || pool === zeroAddress || args.tickSpacing < 1) {
    throw new Error("Invalid PoolCreated fields");
  }
  return { token0, token1, pool, poolKey: args.tickSpacing, tickSpacing: args.tickSpacing };
}
