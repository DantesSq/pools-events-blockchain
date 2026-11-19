import type { V3PoolEvent } from "@/pools/v3/protocols/protocol";
import type { LiquidityState } from "../../clmm/band";

/**
 * What the tracker holds per v3 pool, the same for every fork: price, tick and in-range liquidity
 * kept exact from the pool's own logs, plus the tick band when one was read. `fee` is the pool's
 * tier in hundredths of a bip, read once at admission; a fork whose fee moves brings its own event.
 */
export type V3TrackedState = LiquidityState & {
  readonly sqrtPriceX96: bigint;
  readonly fee: number;
};

export type { V3PoolEvent };
