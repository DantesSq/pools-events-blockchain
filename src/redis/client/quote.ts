import { getAmountOut } from "../../pools/v2/core/cpmm-math";
import { camelotGetAmountOut, solidlyV1GetAmountOut } from "../../pools/v2/core/solidly-v1-math";
import { solidlyGetAmountOut, SolidlyUnquotableError } from "../../pools/v2/core/stable-math";
import { walkExactInput as walkClmm } from "../../pools/clmm/tick-walk";
import { walkExactInput as walkV4 } from "../../pools/v4/core/tick-walk";
import type { WireCamelotPool, WirePool, WireSolidlyPool, WireSolidlyV1Pool } from "../contract";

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
  if (pool.family === "solidly") return quoteSolidly(pool, zeroForOne, amountIn);
  if (pool.family === "solidly-v1") return quoteSolidlyV1(pool, zeroForOne, amountIn);
  if (pool.family === "camelot") return quoteCamelot(pool, zeroForOne, amountIn);
  const depth = {
    sqrtPriceX96: BigInt(pool.sqrtPriceX96), tick: pool.tick, liquidity: BigInt(pool.liquidity), tickSpacing: pool.tickSpacing,
    ticks: pool.ticks.map(([tick, liquidityNet]) => ({ tick, liquidityNet: BigInt(liquidityNet) })), window: pool.band, zeroForOne, amountIn,
  };
  const walked =
    pool.family === "v3"
      ? walkClmm({ ...depth, fee: pool.fee, stepMode: "compressed" })
      : pool.family === "algebra"
        ? walkClmm({ ...depth, fee: zeroForOne ? pool.feeZto : pool.feeOtz, stepMode: pool.tickStepMode })
        : walkV4({ ...depth, lpFee: pool.lpFee, protocolFee: pool.protocolFee });
  if (walked.status === "ok") return { status: "ok", amountOut: walked.amountOut };
  return walked.status === "window-exhausted" ? { status: "beyond-band" } : { status: "unfillable" };
}

/** The stable curve is solved by iteration, as the pool does it: where the pool's own arithmetic would revert, there is no quote. */
function quoteSolidly(pool: WireSolidlyPool, zeroForOne: boolean, amountIn: bigint): Quote {
  if (amountIn <= 0n) return { status: "unfillable" };
  try {
    const amountOut = solidlyGetAmountOut({
      amountIn, tokenInIsToken0: zeroForOne, reserve0: BigInt(pool.reserve0), reserve1: BigInt(pool.reserve1),
      decimals0: pool.token0.decimals, decimals1: pool.token1.decimals, stable: pool.stable, feeBps: pool.feeBps,
    });
    return { status: "ok", amountOut };
  } catch (error) {
    if (error instanceof SolidlyUnquotableError) return { status: "unfillable" };
    throw error;
  }
}

function quoteSolidlyV1(pool: WireSolidlyV1Pool, zeroForOne: boolean, amountIn: bigint): Quote {
  if (amountIn <= 0n) return { status: "unfillable" };
  try {
    const amountOut = solidlyV1GetAmountOut({
      amountIn, tokenInIsToken0: zeroForOne, reserve0: BigInt(pool.reserve0), reserve1: BigInt(pool.reserve1),
      decimals0: pool.token0.decimals, decimals1: pool.token1.decimals, stable: pool.stable, feeBps: pool.feeBps,
    });
    return { status: "ok", amountOut };
  } catch (error) {
    if (error instanceof SolidlyUnquotableError) return { status: "unfillable" };
    throw error;
  }
}

function quoteCamelot(pool: WireCamelotPool, zeroForOne: boolean, amountIn: bigint): Quote {
  if (amountIn <= 0n) return { status: "unfillable" };
  try {
    const amountOut = camelotGetAmountOut({
      amountIn, tokenInIsToken0: zeroForOne, reserve0: BigInt(pool.reserve0), reserve1: BigInt(pool.reserve1),
      decimals0: pool.token0.decimals, decimals1: pool.token1.decimals, stable: pool.stable, fee0: pool.fee0, fee1: pool.fee1,
    });
    return { status: "ok", amountOut };
  } catch (error) {
    if (error instanceof SolidlyUnquotableError) return { status: "unfillable" };
    throw error;
  }
}
