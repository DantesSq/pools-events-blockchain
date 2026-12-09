/** 50% in hundredths of a bip, the unit of v3 tiers and v4 pool keys */
const FEE_CAP = 500_000;

/** D60: a pool that keeps half of what is paid in or more is a trap, not a venue, so it is never tracked. */
export function underFeeCap(fee: number): boolean {
  return fee < FEE_CAP;
}
