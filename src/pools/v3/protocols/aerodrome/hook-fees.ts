import type { Address, ContractFunctionParameters } from "viem";
import type { V3Deployment, V3SwapHook } from "../../core/types";
import type { V3FeeKind, V3FeeReadGas } from "../protocol";
import { SLIPSTREAM_HOOK_FACTORY_ABI, SLIPSTREAM_MEV_TAX_ABI, SLIPSTREAM_SWAP_HOOK_ABI } from "./abi";
import { slipstreamConfigKind } from "./fees";

/**
 * The fourth factory's pools ask a swap hook for their fee: the pool's own, or the factory's
 * default. A `DynamicSwapFeeHook` (source on Sourcify) charges
 *
 *   the fee module's formula, fixed for a block by the pool's first swap in it
 *   + its MEV tax module's tax on the transaction's priority fee
 *
 * `fee()` is asked by an `eth_call`, which bids no priority fee, so it answers the first part only.
 * A tax module's tax is 0 for every transaction only while its `priorityFeeMultiplier` is 0, and
 * only then is `fee()` what a swap pays. Replayed on 2026-12-27: three swaps on tax-free pools gave
 * the log's amount to the wei at the block's stored fee; one on the taxed hook paid 25 more, the
 * formula's tax for its priority fee of 0.37 gwei.
 *
 * So a pool has a fee to publish only on a registered hook whose module is the registered one and
 * taxes nothing. On any other hook the code was not read, and the pool may also be charged a
 * second fee on its output, which this hook never takes.
 *
 * NOT MODELLED, as on the older factories: `initialFeeEnabled`, and the discount registry (it
 * answered 0 for Multicall3, the caller `fee()` sees here).
 */

const CALLS_PER_HOOK = 3;

export function slipstreamHookVenueCalls(deployment: V3Deployment): readonly ContractFunctionParameters[] {
  return swapHooksOf(deployment).flatMap(({ hook, mevTaxModule }) => [
    { address: hook, abi: SLIPSTREAM_SWAP_HOOK_ABI, functionName: "mevTaxModule" },
    { address: hook, abi: SLIPSTREAM_SWAP_HOOK_ABI, functionName: "defaultScalingFactor" },
    { address: mevTaxModule, abi: SLIPSTREAM_MEV_TAX_ABI, functionName: "priorityFeeMultiplier" },
  ]);
}

/** Every registered hook is asked for the pool's setting, because which one the pool uses is an answer of the same request. */
export function slipstreamHookPoolCalls(deployment: V3Deployment, pool: Address): readonly ContractFunctionParameters[] {
  return [
    { address: deployment.factory, abi: SLIPSTREAM_HOOK_FACTORY_ABI, functionName: "getPoolSwapHook", args: [pool] },
    ...swapHooksOf(deployment).map(({ hook }) => ({ address: hook, abi: SLIPSTREAM_SWAP_HOOK_ABI, functionName: "dynamicFeeConfig", args: [pool] })),
  ];
}

/** A tax that was switched on is as described: it withholds pools, which is logged by their count. */
export function slipstreamHookDescribes(deployment: V3Deployment, venueAnswers: readonly unknown[]): boolean {
  return swapHooksOf(deployment).every((hook, index) => hookSetting(hook, venueAnswers, index) !== undefined);
}

export function slipstreamHookFeeKind(deployment: V3Deployment, venueAnswers: readonly unknown[], poolAnswers: readonly unknown[]): V3FeeKind {
  const hooks = swapHooksOf(deployment);
  const [used, ...configs] = poolAnswers;
  const index = typeof used === "string" ? hooks.findIndex(({ hook }) => hook.toLowerCase() === used.toLowerCase()) : -1;
  if (index < 0) return "withheld";
  const setting = hookSetting(hooks[index]!, venueAnswers, index);
  if (!setting || setting.priorityFeeMultiplier !== 0n) return "withheld";
  return slipstreamConfigKind(configs[index], setting.defaultScalingFactor);
}

/**
 * Execution gas of `fee()` on Base, 2026-12-27, block 76,015,534, found by lowering the call's gas:
 * 131,200 gave the right answer on WETH/USDC spacing 50 (3,700 oracle slots) and 126,700 failed.
 * A pool with no scaling factor costs as much: the hook reads the oracle before it multiplies by
 * 0, and one such pool failed at 60,000. Rounded up as the fee module's is, for the same try/catch.
 */
export const SLIPSTREAM_HOOK_GAS: V3FeeReadGas = { movingFee: 200_000, steadyFee: 200_000, poolCall: 10_000 };

/** `undefined` where the hook no longer names its registered tax module, or an answer is missing. */
function hookSetting(hook: V3SwapHook, venueAnswers: readonly unknown[], index: number): { defaultScalingFactor: bigint; priorityFeeMultiplier: bigint } | undefined {
  const [mevTaxModule, defaultScalingFactor, priorityFeeMultiplier] = venueAnswers.slice(index * CALLS_PER_HOOK, (index + 1) * CALLS_PER_HOOK);
  if (typeof mevTaxModule !== "string" || mevTaxModule.toLowerCase() !== hook.mevTaxModule.toLowerCase()) return undefined;
  if (typeof defaultScalingFactor !== "bigint" || typeof priorityFeeMultiplier !== "bigint") return undefined;
  return { defaultScalingFactor, priorityFeeMultiplier };
}

function swapHooksOf(deployment: V3Deployment): readonly V3SwapHook[] {
  if (!deployment.swapHooks) throw new Error(`Slipstream deployment ${deployment.factory} on ${deployment.chain} names no swap hooks`);
  return deployment.swapHooks;
}
