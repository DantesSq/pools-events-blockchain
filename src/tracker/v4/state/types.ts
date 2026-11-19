import type { V4PoolState } from "@/pools/v4/core/types";
import type { LiquidityState } from "../../clmm/band";

/**
 * What the tracker holds per v4 pool: the core `V4PoolState` (price, tick, in-range liquidity, fees,
 * stamped with its block), kept exact from the PoolManager's logs, plus the tick band when one was
 * read. `lpFee` is the pool key's fee: only a hook can change it, and hooked pools are not tracked.
 */
export type V4TrackedState = V4PoolState & Pick<LiquidityState, "band" | "inconsistent">;
