# core/ — the math, and nothing else

## The rule

**No addresses. No RPC. No protocol names.** If a file here would need to know that PancakeSwap
exists, it belongs in `../protocols/`. That constraint is what lets these 66 tests be
protocol-agnostic and lets `float.ts` be shared with the scanner.

## Why exact Q96 BigInt

`tick-math.ts` is Uniswap's `TickMath.sol` ported verbatim, and PancakeSwap v3 is a verbatim fork of
the same math — which is exactly why this folder can be shared.

Float would be simpler. It is also wrong here: `Number(sqrtPriceX96)/2**96` carries ~1e-6 relative
error, and against a pool holding ~7.7e22 of liquidity that is a drifted `amount0`/`amount1` ratio —
a reverted or mis-sized position. The scanner's float math is right for ranking spreads; this is not
that job. See `float.ts` for the one formula both layers share.

## Files

| File | Contents |
| --- | --- |
| `tick-math.ts` | tick ↔ sqrtRatio in Q96, `nearestUsableTick`, `floorTick`, `sqrtRatioToPrice` |
| `liquidity-amounts.ts` | liquidity ↔ token amounts, `budgetToAmounts`, fee-growth accounting |
| `abi.ts` | the read ABIs every fork agrees on — see the head-decoding note inside |
| `types.ts` | `V3Deployment`, `V3PoolMeta`, `V3PoolState`, `V3Position`, `Valuation` |
| `float.ts` | float spot price, so this layer and the scanner cannot disagree about price |
| `swap-math.ts` | `computeSwapStep` + `SqrtPriceMath` in exact Q96 — the EVM's arithmetic, bit for bit |
| `tick-walk.ts` | the pool's `swap()` loop offline: step within a region, apply `liquidityNet` at each boundary |

## Two decisions worth knowing

**No numeraire.** A pool's own price is token1-per-token0 and always well defined; "which leg is
dollars" is not. WBNB/TOKEN and SPCX/shitcoin have no stable leg at all, and pricing them needs an
external feed or a route — the caller's decision. So every USD figure is a caller-supplied input
(`Valuation`), never a property of a pool.

**`observationCardinality` is state, not identity.** It looks immutable but anyone can raise it via
`increaseObservationCardinalityNext()`, so it lives in `V3PoolState`. At 1 the pool keeps no price
history, so there is no TWAP and no way to reconstruct LVR from chain data alone. Real pools differ —
two of the three pools this repo LPs report 1, the third reports 60. Read it, never assume it.

## Traps encoded here

- `nearestUsableTick` is asymmetric across zero (`Math.round` is half-up) and can return `-0`. That
  matches the Uniswap SDK and is deliberate; `-0 % spacing` is `-0`, which `toBe(0)` rejects under
  `Object.is` — compare with `Math.abs`.
- `tickSpacing` is a **quantum**. A pool reverts on any tick that is not a multiple of it, so it is
  also the narrowest band that exists: on a 200-spacing pool a "±1% range" is not tight, it is
  unrepresentable.
- Fee growth accumulators wrap mod 2²⁵⁶ **by design**. The subtraction in `getFeeGrowthInside` must
  be allowed to underflow — "fixing" it produces astronomically wrong fee numbers.


## The tick-walk, and why it is exact rather than close

`walkExactInput` reproduces `UniswapV3Pool.swap` offline — including its STEP BOUNDARIES, which is
subtler than it sounds. The pool does not step from one initialized tick to the next: it steps to
whatever `TickBitmap.nextInitializedTickWithinOneWord` returns, which is the next initialized tick
**or the edge of the current 256-bit word**, whichever comes first — even when nothing at that edge is
initialized. Because every `computeSwapStep` rounds independently, splitting a span into two steps
changes the answer by a wei.

That was a real bug here. Walking straight from tick -63970 to -64050 returned
`271144274507505840`; going via the uninitialized word edge at -64000, as the pool does, returns
`271144274507505839` — QuoterV2's answer. Every quote that traversed a word edge was one wei
generous, and it only surfaced on one live pool out of six. Hence `WalkParams.tickSpacing`, which is
required: word edges are a function of spacing and cannot be inferred from the tick list.

`walkExactInput` reproduces `UniswapV3Pool.swap` offline. That turns tier selection and pre-trade
costing into local CPU: a rebalance currently spends up to 8 QuoterV2 round trips on the latency-
critical path between closing a position and re-minting it, and it has no cheap way to ask "is this
swap even worth doing?" — the question that was missing when a bot burned hours of swap fees
re-attempting an unfundable mint.

**Rounding direction is the entire risk.** Solidity truncates, and the pool deliberately rounds each
quantity toward the POOL: amounts in round up, amounts out round down. One direction backwards is one
wei per step, compounding across crossings — a bug that looks like nothing until it decides a trade.

So the test asserts **exact** equality against QuoterV2, never a tolerance. Verified across both
protocols, both directions, sizes crossing up to 9 initialized ticks:

| Case | QuoterV2 | walk | diff |
| --- | --- | --- | --- |
| BSC NVDAB→USDT, 100 NVDAB | 21937886150867375990226 | same | **0** |
| BSC USDT→NVDAB, 50000 USDT (1 cross) | 226090637081188160978 | same | **0** |
| BASE WETH→USDC, 100 WETH (9 crosses) | 189655457945 | same | **0** |
| BASE USDC→WETH, 50000 USDC (3 crosses) | 26189636698595518677 | same | **0** |

**An exhausted window is not a bound in either direction, and an earlier version of this file said
otherwise.** When the known ticks run out with input remaining, the walk returns
`status: "window-exhausted"` — a variant carrying `indicativeOut`, deliberately NOT `amountOut`, so a
caller cannot narrow past it by accident. Measured on identical state and size, varying only what the
unknown next tick does:

| Scenario | Output |
| --- | --- |
| window truncated here | 332665999332665997 |
| next tick REMOVES liquidity | 111617707014763916 — truncated figure **overstates ~3x** |
| next tick ADDS liquidity | 431788137918779659 — truncated figure understates |

The overstating case is the common one, since liquidity concentrates near spot. So the correct
response is: widen the window (`readTickWindow({ words })`) and walk again; failing that ask the
Quoter; failing that treat the size as unpriceable. Never compute profitability from it.
