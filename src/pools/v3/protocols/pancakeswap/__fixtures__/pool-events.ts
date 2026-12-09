import { toHex } from "viem";
import type { EventLog } from "../../protocol";
import { poolEventLog } from "../../uniswap/__fixtures__/pool-events";
import { PANCAKE_V3_SWAP_EVENT } from "../abi";

const OWNER = toHex(0x5e, { size: 20 });

export function pancakeSwapEvent(after: { sqrtPriceX96: bigint; tick: number; liquidity: bigint }): EventLog {
  return poolEventLog(PANCAKE_V3_SWAP_EVENT, {
    sender: OWNER, recipient: OWNER, amount0: -5n, amount1: 7n, ...after, protocolFeesToken0: 1n, protocolFeesToken1: 0n,
  });
}
