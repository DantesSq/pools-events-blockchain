import { FEE_DENOMINATOR, MINIMUM_LIQUIDITY } from "./constants";

/**
 * The constant-product curve, `x·y = k`, in exact BigInt.
 *
 * WHY EXACT, when the scanner happily prices these pools in float: every function here is a
 * REFERENCE-IMPLEMENTATION MATCH. `getAmountOut` is not "approximately what the router does", it is
 * bit-for-bit `UniswapV2Library.getAmountOut`, verified against `router.getAmountsOut` on live pairs
 * for all five UniV2-family forks in this registry. That matters because the number it produces is
 * fed straight into `amountOutMinimum`: one wei of drift in the optimistic direction is a swap that
 * reverts with INSUFFICIENT_OUTPUT_AMOUNT, and float cannot make that promise.
 *
 * THE FEE GENERALISATION, and why it is exact rather than merely close. Each fork writes its fee
 * with its own denominator — Uniswap `997/1000`, PancakeSwap `9975/10000`, Biswap `999/1000`,
 * ApeSwap `998/1000`. Scaling all of them to /10000 multiplies numerator and denominator by the same
 * integer, and `floor(10a / 10b) == floor(a / b)`, so the result is IDENTICAL, not rounded
 * differently. Verified against each fork's own router.
 *
 * Solidly's stable curve is a different function entirely and lives in `stable-math.ts`. Note that
 * even Solidly's VOLATILE branch is not bit-identical to this one: it deducts the fee from `amountIn`
 * first and then applies `x·y=k`, truncating once more than UniV2 does. Which one applies is the
 * protocol's `flavor`, never an assumption.
 */

/** Every function here rejects zero/negative reserves rather than dividing by zero silently. */
function assertPositive(reserveIn: bigint, reserveOut: bigint): void {
  if (reserveIn <= 0n || reserveOut <= 0n) {
    throw new Error(`insufficient liquidity: reserveIn=${reserveIn} reserveOut=${reserveOut}`);
  }
}

function assertFee(feeBps: number): bigint {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) {
    throw new Error(`fee ${feeBps} bps is not a valid v2 fee (0 <= fee < 10000)`);
  }
  return BigInt(feeBps);
}

/**
 * Exactly `UniswapV2Library.getAmountOut`, with the fee generalised to bips.
 *
 * The fee is taken on the INPUT and stays in the pool, which is why it appears in the numerator as a
 * reduced `amountIn` and in the denominator un-reduced. Applying it to the output instead — the
 * intuitive but wrong shape — overstates the quote by roughly the fee, i.e. exactly enough to make
 * the swap revert on its own slippage bound.
 */
export function getAmountOut(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  feeBps: number
): bigint {
  if (amountIn <= 0n) return 0n;
  assertPositive(reserveIn, reserveOut);
  const amountInWithFee = amountIn * (FEE_DENOMINATOR - assertFee(feeBps));
  return (amountInWithFee * reserveOut) / (reserveIn * FEE_DENOMINATOR + amountInWithFee);
}

/**
 * Exactly `UniswapV2Library.getAmountIn` — the input required to obtain `amountOut`.
 *
 * The trailing `+ 1n` is NOT a safety margin, it is part of the reference implementation: integer
 * division rounds the requirement DOWN, and paying the rounded-down amount leaves `k` fractionally
 * short, so the pair's own `require(balance0Adjusted * balance1Adjusted >= k)` rejects the swap.
 * Dropping it produces a call that reverts with `K` roughly half the time.
 */
export function getAmountIn(
  amountOut: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  feeBps: number
): bigint {
  if (amountOut <= 0n) return 0n;
  assertPositive(reserveIn, reserveOut);
  if (amountOut >= reserveOut) {
    // The curve is asymptotic: draining the reserve costs infinity, and the router reverts rather
    // than returning a huge number. Failing here keeps that distinction visible to the caller.
    throw new Error(`cannot buy ${amountOut} out of a reserve of ${reserveOut}`);
  }
  const numerator = reserveIn * amountOut * FEE_DENOMINATOR;
  const denominator = (reserveOut - amountOut) * (FEE_DENOMINATOR - assertFee(feeBps));
  return numerator / denominator + 1n;
}

/**
 * `UniswapV2Library.quote` — the fee-free proportional price used when DEPOSITING, not when trading.
 *
 * Adding liquidity pays no fee, so this deliberately has no `feeBps` parameter. Reaching for
 * `getAmountOut` here would under-deposit one side by the fee and leave the remainder as dust.
 */
export function quote(amountA: bigint, reserveA: bigint, reserveB: bigint): bigint {
  if (amountA <= 0n) return 0n;
  assertPositive(reserveA, reserveB);
  return (amountA * reserveB) / reserveA;
}

export interface DepositAmounts {
  amountA: bigint;
  amountB: bigint;
}

/**
 * `UniswapV2Router02._addLiquidity` — how much of each side actually gets deposited.
 *
 * A v2 deposit MUST match the pool ratio exactly; the router silently keeps whichever side is in
 * surplus at the caller's wallet rather than depositing it. So the desired amounts are a CEILING,
 * not a plan, and computing the realised pair here is what lets a caller size the swap that
 * rebalances the remainder instead of discovering the dust after the fact.
 *
 * An empty pool takes both desired amounts as-is and thereby SETS the price. That is the one case
 * where a mis-sized deposit is not dust but a mispriced pool handed to the first arbitrageur.
 */
export function optimalDeposit(
  amountADesired: bigint,
  amountBDesired: bigint,
  reserveA: bigint,
  reserveB: bigint
): DepositAmounts {
  if (reserveA === 0n && reserveB === 0n) {
    return { amountA: amountADesired, amountB: amountBDesired };
  }
  const amountBOptimal = quote(amountADesired, reserveA, reserveB);
  if (amountBOptimal <= amountBDesired) {
    return { amountA: amountADesired, amountB: amountBOptimal };
  }
  const amountAOptimal = quote(amountBDesired, reserveB, reserveA);
  // The router asserts this rather than requiring it — if it ever fails, the reserves used here did
  // not come from a single block.
  if (amountAOptimal > amountADesired) {
    throw new Error(
      `optimalDeposit is inconsistent: amountAOptimal ${amountAOptimal} > desired ${amountADesired}. ` +
        `reserveA/reserveB almost certainly came from two different blocks.`
    );
  }
  return { amountA: amountAOptimal, amountB: amountBDesired };
}

/** Integer square root, Babylonian — the same algorithm UniswapV2's `Math.sqrt` uses. */
export function sqrtBigInt(value: bigint): bigint {
  if (value < 0n) throw new Error(`sqrt of negative ${value}`);
  if (value < 2n) return value;
  let x = value;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + value / x) / 2n;
  }
  return x;
}

/**
 * LP tokens minted for a deposit — `UniswapV2Pair.mint`.
 *
 * ⚠️ `totalSupply` must be the supply AFTER `_mintFee`, not the value read a moment earlier. When
 * the factory has a `feeTo` set, every mint first issues the protocol its cut of the growth in √k
 * since the last touch, inflating the supply — and the fraction differs per fork (Uniswap 1/6,
 * PancakeSwap uses its own numerator). This function deliberately does NOT model that: it would be a
 * per-fork constant that cannot be verified from a pair's own state, and the writer gets the exact
 * figure from simulating the router instead. Use this to PLAN a deposit, never to bound one.
 *
 * The first mint burns `MINIMUM_LIQUIDITY` permanently so `totalSupply` can never return to zero.
 * Ignoring it overstates the first depositor's share and, on a dust-seeded pair, underflows.
 */
export function liquidityForAmounts(
  amount0: bigint,
  amount1: bigint,
  reserve0: bigint,
  reserve1: bigint,
  totalSupply: bigint
): bigint {
  if (totalSupply === 0n) {
    const liquidity = sqrtBigInt(amount0 * amount1) - MINIMUM_LIQUIDITY;
    if (liquidity <= 0n) {
      throw new Error(
        `first deposit of ${amount0}/${amount1} does not clear MINIMUM_LIQUIDITY (${MINIMUM_LIQUIDITY})`
      );
    }
    return liquidity;
  }
  assertPositive(reserve0, reserve1);
  const l0 = (amount0 * totalSupply) / reserve0;
  const l1 = (amount1 * totalSupply) / reserve1;
  // min(), not average: the surplus side is simply donated to the pool. That is the whole reason
  // optimalDeposit exists.
  return l0 < l1 ? l0 : l1;
}

/**
 * What burning `liquidity` LP tokens pays out — `UniswapV2Pair.burn`.
 *
 * ⚠️ The pair divides by its token BALANCES, not by `reserve0`/`reserve1`. The two differ whenever
 * someone has transferred tokens in without calling `sync()`, and a fee-on-transfer token makes them
 * differ routinely. Passing reserves is correct for a healthy pair and understates the payout for a
 * donated one, never overstates it — which is the safe direction for a slippage bound.
 */
export function amountsForLiquidity(
  liquidity: bigint,
  reserve0: bigint,
  reserve1: bigint,
  totalSupply: bigint
): { amount0: bigint; amount1: bigint } {
  if (totalSupply <= 0n) throw new Error(`totalSupply is ${totalSupply}`);
  if (liquidity > totalSupply) {
    throw new Error(`cannot burn ${liquidity} of a total supply of ${totalSupply}`);
  }
  return {
    amount0: (liquidity * reserve0) / totalSupply,
    amount1: (liquidity * reserve1) / totalSupply,
  };
}
