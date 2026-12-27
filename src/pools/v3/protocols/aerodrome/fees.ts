import type { Address, ContractFunctionParameters } from "viem";
import type { V3Deployment } from "../../core/types";
import type { V3MovingFees } from "../protocol";
import { SLIPSTREAM_FACTORY_FEE_ABI, SLIPSTREAM_FEE_MODULE_ABI } from "./abi";

/**
 * `pool.fee()` asks the factory, which asks its `DynamicSwapFeeModule`:
 *
 *   fee = min(feeCap, baseFee + |tick - average tick over secondsAgo| * scalingFactor / 1e6)
 *
 * A pool with no scaling factor of its own takes the module's default, which is 0 on all three of
 * Base's modules (2026-12-27): its fee is its base fee until the fee manager changes it. A pool
 * with one has a fee that follows the clock as well as the swaps, because the average moves with
 * time. A pool with `initialFeeEnabled` charges another fee to the first swap of a second, so its
 * `fee()` flips with the block it is asked at; none of 37 sampled pools had it set.
 */

export function slipstreamVenueCalls(deployment: V3Deployment): readonly ContractFunctionParameters[] {
  return [
    { address: deployment.factory, abi: SLIPSTREAM_FACTORY_FEE_ABI, functionName: "swapFeeModule" },
    { address: feeModuleOf(deployment), abi: SLIPSTREAM_FEE_MODULE_ABI, functionName: "defaultScalingFactor" },
  ];
}

export function slipstreamPoolCall(deployment: V3Deployment, pool: Address): ContractFunctionParameters {
  return { address: feeModuleOf(deployment), abi: SLIPSTREAM_FEE_MODULE_ABI, functionName: "dynamicFeeConfig", args: [pool] };
}

export function slipstreamDescribes(deployment: V3Deployment, venueAnswers: readonly unknown[]): boolean {
  const [module, defaultScalingFactor] = venueAnswers;
  return typeof module === "string" && module.toLowerCase() === feeModuleOf(deployment).toLowerCase() && typeof defaultScalingFactor === "bigint";
}

export function slipstreamFeeMoves(deployment: V3Deployment, venueAnswers: readonly unknown[], poolAnswer: unknown): boolean {
  if (!slipstreamDescribes(deployment, venueAnswers)) return true;
  if (!Array.isArray(poolAnswer) || poolAnswer.length !== 5) return true;
  const [, , scalingFactor, initialFeeEnabled] = poolAnswer as readonly unknown[];
  if (typeof scalingFactor !== "bigint" || typeof initialFeeEnabled !== "boolean") return true;
  if (initialFeeEnabled) return true;
  // the module falls back to its default only where the pool's own is 0
  return scalingFactor > 0n || (venueAnswers[1] as bigint) > 0n;
}

export const SLIPSTREAM_MOVING_FEES: V3MovingFees = {
  venueCalls: slipstreamVenueCalls,
  poolCall: slipstreamPoolCall,
  describes: slipstreamDescribes,
  moves: slipstreamFeeMoves,
  /**
   * Execution gas of `fee()` on Base, 2026-12-27. Moving: 101,800 was the least that gave the right
   * answer on WETH/USDC spacing 100 (3,010 oracle slots, block 76,003,947, found by lowering the
   * call's gas), rounded up because the oracle's search grows with its slots (65,535 at most).
   * Steady: 35,400 by `eth_estimateGas` on a pool with no setting of its own. `dynamicFeeConfig`
   * reads one storage slot; its figure is an upper guess, not a measurement.
   *
   * WHY THE ROUNDING IS GENEROUS: the module calls the oracle inside a try/catch, so a `fee()` that
   * runs out of gas there may answer the base fee instead of failing.
   */
  gas: { movingFee: 150_000, steadyFee: 40_000, poolCall: 10_000 },
};

function feeModuleOf(deployment: V3Deployment): Address {
  if (!deployment.feeModule) throw new Error(`Slipstream deployment ${deployment.factory} on ${deployment.chain} names no fee module`);
  return deployment.feeModule;
}
