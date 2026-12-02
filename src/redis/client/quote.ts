import { getAmountOut } from "../../pools/v2/core/cpmm-math";
import { walkExactInput as walkV3 } from "../../pools/v3/core/tick-walk";
import { walkExactInput as walkV4 } from "../../pools/v4/core/tick-walk";
import type { WirePool } from "../contract";

export type Quote =
  | { status: "ok"; amountOut: bigint }
  /** the swap would leave the band, and what lies beyond it is unknown, not empty */
  | { status: "beyond-band" }
  /** the pool cannot take this size, or any */
  | { status: "unfillable" };

/** What `amountIn` of `tokenIn` (raw units) buys in the pool as its record stands, to the wei as the pool computes it. */
export function quoteExactInput(pool: WirePool, tokenIn: string, amountIn: bigint): Quote {
  const address = tokenIn.toLowerCase();
  if (address !== pool.token0.address && address !== pool.token1.address) throw new Error(`${tokenIn} is not a token of pool ${pool.id}`);
  const zeroForOne = address === pool.token0.address;
  if (pool.family === "v2") {
    if (amountIn <= 0n) return { status: "unfillable" };
    const [reserveIn, reserveOut] = zeroForOne ? [pool.reserve0, pool.reserve1] : [pool.reserve1, pool.reserve0];
    return { status: "ok", amountOut: getAmountOut(amountIn, BigInt(reserveIn), BigInt(reserveOut), pool.feeBps) };
  }
  const depth = {
    sqrtPriceX96: BigInt(pool.sqrtPriceX96), tick: pool.tick, liquidity: BigInt(pool.liquidity), tickSpacing: pool.tickSpacing,
    ticks: pool.ticks.map(([tick, liquidityNet]) => ({ tick, liquidityNet: BigInt(liquidityNet) })), window: pool.band, zeroForOne, amountIn,
  };
  const walked = pool.family === "v3" ? walkV3({ ...depth, fee: pool.fee }) : walkV4({ ...depth, lpFee: pool.lpFee, protocolFee: pool.protocolFee });
  if (walked.status === "ok") return { status: "ok", amountOut: walked.amountOut };
  return walked.status === "window-exhausted" ? { status: "beyond-band" } : { status: "unfillable" };
}
