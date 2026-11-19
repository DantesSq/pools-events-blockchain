import { applyLiquidityDelta } from "../../clmm/band";
import type { StateLog } from "../../state/stream";
import type { V3PoolEvent, V3TrackedState } from "./types";

/** `Swap` is absolute; `Mint` and `Burn` are deltas (`applyLiquidityDelta`). */
export function applyV3Event(draft: V3TrackedState, event: V3PoolEvent, log: StateLog): V3TrackedState {
  switch (event.kind) {
    case "swap":
      return {
        ...draft,
        sqrtPriceX96: event.sqrtPriceX96,
        tick: event.tick,
        liquidity: event.liquidity,
        blockNumber: log.blockNumber,
      };
    case "liquidity":
      return applyLiquidityDelta(draft, event, log.blockNumber);
  }
}
