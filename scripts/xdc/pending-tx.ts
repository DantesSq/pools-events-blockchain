import { decodeFunctionData, type Address, type Transaction } from "viem";
import { ERC20_ABI } from "./constants";
import type { PendingTx } from "./types";

/** Null for a transaction whose fee fields cannot be copied. */
export function pendingTxOf(tx: Transaction): PendingTx | null {
  const common = { hash: tx.hash, from: tx.from, to: tx.to, value: tx.value, input: tx.input };
  if (tx.type === "eip1559" && tx.maxFeePerGas !== undefined && tx.maxPriorityFeePerGas !== undefined) {
    return { ...common, fees: { type: "eip1559", maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas } };
  }
  if (tx.gasPrice === undefined) return null;
  return { ...common, fees: { type: "legacy", gasPrice: tx.gasPrice } };
}

/** Who receives a plain XDC send or an ERC-20 `transfer`; null for anything else. */
export function transferRecipient(tx: PendingTx): Address | null {
  if (tx.input === "0x") return tx.to;
  try {
    const call = decodeFunctionData({ abi: ERC20_ABI, data: tx.input });
    return call.functionName === "transfer" ? call.args[0] : null;
  } catch {
    return null;
  }
}
