import { decodeEventLog, zeroAddress, type Address, type Hex } from "viem";
import type { EventLog, V3PoolCreated } from "../protocol";
import { SLIPSTREAM_POOL_CREATED_EVENT } from "./abi";

export function decodeSlipstreamPoolCreated(log: EventLog): V3PoolCreated {
  const { args } = decodeEventLog({ abi: [SLIPSTREAM_POOL_CREATED_EVENT], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
  const token0 = args.token0.toLowerCase() as Address;
  const token1 = args.token1.toLowerCase() as Address;
  const pool = args.pool.toLowerCase() as Address;
  if (token0 === zeroAddress || token0 >= token1 || pool === zeroAddress || args.tickSpacing < 1) {
    throw new Error("Invalid PoolCreated fields");
  }
  return { token0, token1, pool, poolKey: args.tickSpacing, tickSpacing: args.tickSpacing };
}
