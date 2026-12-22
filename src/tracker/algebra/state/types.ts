import type { Address } from "viem";
import type { AlgebraPoolEvent } from "@/pools/algebra/core/types";
import type { LiquidityState } from "../../clmm/band";

/**
 * What the tracker holds per Algebra pool (both Algebra 1.9 and Algebra Integral):
 * price, tick, in-range liquidity, mutable tickSpacing, directional fees `(feeZto, feeOtz)`
 * in hundredths of a bip, optional Integral plugin metadata, and the raw-tick band.
 */
export type AlgebraTrackedState = LiquidityState & {
  readonly sqrtPriceX96: bigint;
  readonly tickSpacing: number;
  readonly feeZto: number;
  readonly feeOtz: number;
  readonly pluginConfig?: number;
  readonly plugin?: Address;
};

export type { AlgebraPoolEvent };
