import type { Address, ContractFunctionParameters } from "viem";
import type { V3Deployment } from "../../core/types";
import type { V3FeeKind, V3FeeReadGas } from "../protocol";
import { SLIPSTREAM_FACTORY_FEE_ABI, SLIPSTREAM_FEE_MODULE_ABI } from "./abi";

/**
 * The first three factories (the fourth's fee comes from a swap hook: `hook-fees.ts`).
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

export function slipstreamPoolCalls(deployment: V3Deployment, pool: Address): readonly ContractFunctionParameters[] {
  return [{ address: feeModuleOf(deployment), abi: SLIPSTREAM_FEE_MODULE_ABI, functionName: "dynamicFeeConfig", args: [pool] }];
}

export function slipstreamDescribes(deployment: V3Deployment, venueAnswers: readonly unknown[]): boolean {
  const [module, defaultScalingFactor] = venueAnswers;
  return typeof module === "string" && module.toLowerCase() === feeModuleOf(deployment).toLowerCase() && typeof defaultScalingFactor === "bigint";
}

/** A module that is not the described one makes every pool moving: its `fee()` is still what a swap pays. */
export function slipstreamFeeKind(deployment: V3Deployment, venueAnswers: readonly unknown[], poolAnswers: readonly unknown[]): V3FeeKind {
  if (!slipstreamDescribes(deployment, venueAnswers)) return "moving";
  return slipstreamConfigKind(poolAnswers[0], venueAnswers[1] as bigint);
}

/** The kind a `dynamicFeeConfig` answer gives, which the fee module and the swap hook share. "moving" where the answer cannot be read. */
export function slipstreamConfigKind(config: unknown, defaultScalingFactor: bigint): "steady" | "moving" {
  if (!Array.isArray(config) || config.length !== 5) return "moving";
  const [, , scalingFactor, initialFeeEnabled] = config as readonly unknown[];
  if (typeof scalingFactor !== "bigint" || typeof initialFeeEnabled !== "boolean") return "moving";
  if (initialFeeEnabled) return "moving";
  // the default applies only where the pool's own is 0
  return scalingFactor > 0n || defaultScalingFactor > 0n ? "moving" : "steady";
}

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
export const SLIPSTREAM_MODULE_GAS: V3FeeReadGas = { movingFee: 150_000, steadyFee: 40_000, poolCall: 10_000 };

function feeModuleOf(deployment: V3Deployment): Address {
  if (!deployment.feeModule) throw new Error(`Slipstream deployment ${deployment.factory} on ${deployment.chain} names no fee module`);
  return deployment.feeModule;
}
