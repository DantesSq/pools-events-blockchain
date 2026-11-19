# core/ — the math, and nothing else

## The rule

**No addresses. No RPC. No protocol names.** If a file here would need to know that Aerodrome
exists, it belongs in `../protocols/`. Same constraint as `v3/core/`, and it is what lets these tests
be protocol-agnostic.

The one seam: `cpmm-math.ts` and `stable-math.ts` are two different functions, and *which one applies*
is protocol knowledge. So `core/` exports both and never chooses; `../reader/pair.ts` dispatches on
`protocol.flavor`.

## Why exact BigInt

Because every function here is a **reference-implementation match**, not an approximation.

v2 has no quoter contract. `router.getAmountsOut` is a plain `view` that calls straight through to
the pair, which means — unlike v3, where matching QuoterV2 takes a tick walk — the bar here is
*exact equality* and it is achievable. Verified: all eleven venues, three sizes each, wei-for-wei.

That bar is not academic. The output feeds `amountOutMinimum` directly. One wei of drift in the
optimistic direction is a swap that reverts with `INSUFFICIENT_OUTPUT_AMOUNT`, and float cannot
promise otherwise.

## Files

| File | Contents |
| --- | --- |
| `cpmm-math.ts` | `x·y=k`: `getAmountOut`/`getAmountIn`, `quote`, `optimalDeposit`, LP mint/burn amounts, `sqrtBigInt` |
| `stable-math.ts` | Solidly's `x³y + y³x = k`, ported bit-for-bit from `Pool.sol`, plus its volatile branch |
| `abi.ts` | the read ABIs every fork agrees on — see the `getReserves` head-decoding note inside |
| `types.ts` | `V2Deployment`, `V2PairMeta`, `V2PairState`, `V2LpPosition`, `Valuation` |
| `float.ts` | float mid price, so this layer and the scanner cannot disagree about price |

## Three decisions worth knowing

**The fee generalisation is exact, not approximate.** Each fork writes its fee with its own
denominator — Uniswap `997/1000`, PancakeSwap `9975/10000`, Biswap `999/1000`, ApeSwap `998/1000`.
Scaling all of them to `/10000` multiplies numerator and denominator by the same integer, and
`floor(10a / 10b) == floor(a / b)`. So one formula serves all five with **identical** results, not
merely close ones. Each is checked against its own router.

**`float.ts` has no stable-curve path, on purpose.** A Solidly stable pool's price is the local slope
of `x³y + y³x = k`, which is not `reserve1/reserve0`. Offering a "close enough" float version invites
someone to quote a stable pool with it. Stable pricing goes through `stable-math.ts`, exactly.

**No `solidlyGetAmountIn`.** `x³y + y³x = k` has no closed-form inverse and Aerodrome does not ship a
numerical one — its router has `getAmountsOut` and no `getAmountsIn`. A binary search would be easy
to write and impossible to reconcile with any reference, so exact-output swaps on a Solidly fork are
simply not supported. `../writer/router/swap.ts` matches that by only ever selling an exact input.

## Traps encoded here

- **`getAmountIn`'s trailing `+ 1n` is not a safety margin.** Integer division rounds the requirement
  *down*, and paying the rounded-down amount leaves `k` fractionally short, so the pair's own
  `require(balance0Adjusted * balance1Adjusted >= k)` rejects the swap. Dropping it reverts with `K`
  roughly half the time.
- **Solidly's volatile branch is NOT bit-identical to UniV2's.** It subtracts the fee from `amountIn`
  and *then* applies the curve, truncating once more than UniV2's fused form. Same economics, different
  last wei — which is exactly enough to break an exact bound. This is why `flavor` is dispatched on
  rather than assumed.
- **The Solidly wart is reproduced deliberately.** Inside `_get_y`, `Pool.sol` calls `_k(x0, y + 1)`
  with values already scaled to 1e18, and `_k` scales them *again*. It is a bug every fork inherited.
  "Fixing" it would make this file disagree with the chain.
- **`optimalDeposit` returns a CEILING, not a plan.** A v2 router deposits `min(desired,
  ratio-implied)` per side and silently keeps the surplus in your wallet. No revert, no event — just
  capital that quietly stopped working.
- **`liquidityForAmounts` does not model `_mintFee`.** With a `feeTo` set, every mint first issues the
  protocol its cut of the growth in √k, inflating `totalSupply` by a per-fork fraction. Modelling it
  would need a constant that cannot be verified from a pair's own state, so this function plans and
  the writer's simulation supplies the exact figure.
- **`amountsForLiquidity` uses reserves where the pair uses BALANCES.** They differ when tokens have
  been transferred in without a `sync()`. Passing reserves understates the payout, never overstates
  it — the safe direction for a slippage bound.
- **The first mint burns `MINIMUM_LIQUIDITY` (1000) permanently.** The first LP receives
  `√(a0·a1) − 1000`. Ignoring it overstates the first depositor's share and underflows on a
  dust-seeded pair.
