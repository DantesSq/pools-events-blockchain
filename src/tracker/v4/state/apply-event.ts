import type { V4PoolEvent } from "@/pools/v4/core/events";
import { applyLiquidityDelta } from "../../clmm/band";
import type { StateLog } from "../../state/stream";
import type { V4TrackedState } from "./types";

/** `Swap` and `ProtocolFeeUpdated` are absolute; `ModifyLiquidity` is a delta (`applyLiquidityDelta`). */
export function applyV4Event(
  draft: V4TrackedState,
  event: V4PoolEvent,
  log: StateLog,
): V4TrackedState {
  switch (event.kind) {
    case "swap":
      return {
        ...draft,
        sqrtPriceX96: event.sqrtPriceX96,
        tick: event.tick,
        liquidity: event.liquidity,
        blockNumber: log.blockNumber,
      };
    case "protocol-fee":
      return {
        ...draft,
        protocolFee: event.protocolFee,
        blockNumber: log.blockNumber,
      };
    case "modify-liquidity":
      return applyLiquidityDelta(draft, event, log.blockNumber);
  }
}
