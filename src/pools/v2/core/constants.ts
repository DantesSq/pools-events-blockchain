/**
 * Permanently locked on the first mint so `totalSupply` can never return to zero.
 *
 * It matters to the math, not just to trivia: the first LP receives `√(a0·a1) − 1000`, not `√(a0·a1)`.
 * Ignoring it overstates the first deposit's share and, for a pair seeded with dust, can compute a
 * negative liquidity.
 */
export const MINIMUM_LIQUIDITY = 1000n;

/** Fee denominator every v2 fork in this registry uses. 10000 = 100%, so 30 is 0.30%. */
export const FEE_DENOMINATOR = 10_000n;
