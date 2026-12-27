import { parseAbi } from "viem";
import { underFeeCap } from "../../clmm/fee-cap";

export const V3_FEE_READ_ABI = parseAbi([
  "function fee() view returns (uint24)",
  "function currentFee() view returns (uint24)",
]);

/** `undefined` for a call that failed and for a fee that is no whole number under D60's 50% cap. */
export function feeOf(answer: { status: string; result?: unknown }): number | undefined {
  const fee = answer.status === "success" ? Number(answer.result) : NaN;
  return Number.isInteger(fee) && fee >= 0 && underFeeCap(fee) ? fee : undefined;
}
