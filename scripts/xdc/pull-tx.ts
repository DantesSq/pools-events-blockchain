import { encodeFunctionData, formatGwei, type Address, type Hex } from "viem";
import { MAX_UINT128, NFPM_ABI } from "./constants";
import type { FeeFields, Position } from "./types";

const DEADLINE_SECONDS = 30 * 24 * 3600;
/** A late pull pays base fee plus this; its fee cap only decides its place in the block. */
const LATE_TIP_WEI = 2_500_000_000n;

/**
 * decreaseLiquidity + collect in one call. `soldMin` is the price guard: the position manager
 * reverts with "Price slippage check" unless the position already holds that much of the sold token,
 * which it only does once the pool's price has fallen far enough.
 */
export function buildPullData(position: Pick<Position, "tokenId" | "liquidity" | "soldIsToken0">, soldMin: bigint, recipient: Address): Hex {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS);
  const decrease = encodeFunctionData({
    abi: NFPM_ABI,
    functionName: "decreaseLiquidity",
    args: [{
      tokenId: position.tokenId,
      liquidity: position.liquidity,
      amount0Min: position.soldIsToken0 ? soldMin : 0n,
      amount1Min: position.soldIsToken0 ? 0n : soldMin,
      deadline,
    }],
  });
  const collect = encodeFunctionData({
    abi: NFPM_ABI,
    functionName: "collect",
    args: [{ tokenId: position.tokenId, recipient, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
  });
  return encodeFunctionData({ abi: NFPM_ABI, functionName: "multicall", args: [[decrease, collect]] });
}

export function feeCapOf(fees: FeeFields): bigint {
  return fees.type === "eip1559" ? fees.maxFeePerGas : fees.gasPrice;
}

export function tipOf(fees: FeeFields): bigint {
  return fees.type === "eip1559" ? fees.maxPriorityFeePerGas : fees.gasPrice;
}

export function describeFees(fees: FeeFields): string {
  return fees.type === "eip1559"
    ? `cap ${formatGwei(fees.maxFeePerGas)} gwei, tip ${formatGwei(fees.maxPriorityFeePerGas)} gwei`
    : `gas price ${formatGwei(fees.gasPrice)} gwei`;
}

/**
 * Fees for a pull meant for the top of the next block. v2.7 nodes order a block by fee cap and charge
 * base fee plus tip, so the cap is as high as the budget allows (budget = cap × gas limit; a default
 * node refuses more than 1 XDC, and the wallet must hold it). Replacing a pending transaction needs
 * cap and tip each at least 10% higher (core/txpool/list.go). Null when the budget cannot do that.
 */
export function lateFees(budgetWei: bigint, gasLimit: bigint, replacing?: FeeFields): FeeFields | null {
  const maxFeePerGas = budgetWei / gasLimit;
  let maxPriorityFeePerGas = LATE_TIP_WEI;
  if (replacing) {
    const requiredCap = (feeCapOf(replacing) * 110n) / 100n + 1n;
    const requiredTip = (tipOf(replacing) * 110n) / 100n + 1n;
    if (requiredCap > maxFeePerGas) return null;
    if (requiredTip > maxPriorityFeePerGas) maxPriorityFeePerGas = requiredTip;
  }
  if (maxPriorityFeePerGas > maxFeePerGas) return null;
  return { type: "eip1559", maxFeePerGas, maxPriorityFeePerGas };
}
