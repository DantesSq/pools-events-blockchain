import { parseAbi, parseAbiItem } from "viem";

/**
 * The UniswapV2 write interface, shared by every UniV2-family fork in this registry.
 *
 * THIS FILE IS THE DEFINITION OF `flavor: "univ2"`. That is what it is for, and it is why it sits at
 * the `protocols/` root with no owning fork rather than inside `uniswap/`. Every call site in the
 * layer — `resolve/`, the writer, the conformance suite — dispatches on `V2Protocol.flavor`, never on
 * the protocol id, so the ABIs a flavour implies belong to the flavour. Filing them under Uniswap
 * would mean a Uniswap-motivated edit here silently redefines what `"univ2"` means for the other
 * four forks, and the suite, which branches on flavour, would not notice.
 *
 * WHY THIS IS ONE FILE AND NOT FIVE. Uniswap, PancakeSwap, SushiSwap, Biswap and ApeSwap all ship a
 * verbatim `UniswapV2Router02` and a verbatim `UniswapV2Pair` — same selectors, same argument order,
 * same event topics. `conformance.test.ts` asserts that directly ("every UniV2 fork shares the
 * reference events, which is why they share one abi module"), so the sharing is a tested claim and
 * not a convenience. Copying this into five `<name>/abi.ts` files would duplicate the 90% in order
 * to isolate a 10% that does not exist here. That is the same reasoning `pools/README.md` gives for
 * splitting by family rather than by protocol, applied one level down.
 *
 * THE COUNTERPART, and the rule for a genuine divergence: a fork whose router or pair really differs
 * gets its own `<name>/abi.ts` and stops importing this. Aerodrome is that case and carries the
 * whole solidly flavour today — `Route[]` instead of `address[] path`, an extra `bool` in
 * `addLiquidity`, `getPool` instead of `getPair`. A fork that diverges in ONE function declares that
 * function beside itself and keeps importing the rest from here; `biswap`'s `swapFee()` is the live
 * example, and it is the single member of this module that is not family-wide.
 *
 * Read ABIs that every v2 fork agrees on live in `../core/abi.ts`; ERC20 comes from viem's
 * `erc20Abi` and is not restated anywhere.
 */

/**
 * UniswapV2Router02.
 *
 * Note `getAmountsOut` is a VIEW on the router and is the reference implementation this layer's
 * `core/cpmm-math.getAmountOut` is checked against — v2 has no separate quoter contract, so there is
 * nothing to simulate and no state-mutating quoter trick as in v3.
 *
 * The `SupportingFeeOnTransferTokens` variants exist because the plain ones REVERT on a
 * fee-on-transfer token rather than returning less: the router asserts the amount it received equals
 * the amount it sent. They return nothing, so the caller must diff balances to learn the fill.
 */
export const UNIV2_ROUTER_ABI = parseAbi([
  "function factory() view returns (address)",
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function getAmountsIn(uint256 amountOut, address[] path) view returns (uint256[] amounts)",
  "function quote(uint256 amountA, uint256 reserveA, uint256 reserveB) pure returns (uint256 amountB)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function swapTokensForExactTokens(uint256 amountOut, uint256 amountInMax, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256 amountA, uint256 amountB, uint256 liquidity)",
  "function removeLiquidity(address tokenA, address tokenB, uint256 liquidity, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256 amountA, uint256 amountB)",
]);

/** `getPair(address,address)`. Solidly's is `getPool(address,address,bool)` — a different selector. */
export const UNIV2_FACTORY_ABI = parseAbi([
  "function getPair(address tokenA, address tokenB) view returns (address pair)",
  "function createPair(address tokenA, address tokenB) returns (address pair)",
  "function allPairsLength() view returns (uint256)",
  "function allPairs(uint256 index) view returns (address pair)",
  "function feeTo() view returns (address)",
]);

/**
 * `PairCreated` — the factory's only event, and the v2 DISCOVERY stream.
 *
 * The trailing `uint256` is unnamed in the contract; it is `allPairs.length` AFTER the push, i.e.
 * the new pair's 1-based index. It is NAMED here (`pairCount`) because viem decodes to named
 * `args` only when every input has a name — names are not part of the signature, so topic0 is
 * unchanged. That makes the stream self-checking: the count of pairs a registry holds for a factory
 * must equal `allPairsLength()` at the same block, with no gaps in the index sequence.
 *
 * `pair` is NOT indexed, so it arrives in `data`; the two tokens are topics. Emitted by the
 * factory, never by the pair — so this stream is address-filtered per registered factory, unlike
 * `Sync`, which is topic-only across every pair on the chain.
 */
export const UNIV2_PAIR_CREATED_EVENT = parseAbiItem(
  "event PairCreated(address indexed token0, address indexed token1, address pair, uint256 pairCount)"
);

/**
 * The canonical v2 `Swap`.
 *
 * Solidly's carries the SAME six values in a different order (`to` moves to second and is indexed),
 * so it hashes to a different topic0. Filtering Aerodrome logs with this signature returns zero
 * results and no error — the identical failure mode as v3's Pancake `Swap` divergence.
 */
export const UNIV2_SWAP_EVENT = parseAbiItem(
  "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)"
);

/**
 * `Sync` — the only event that reports reserves.
 *
 * The `uint112`s are load-bearing: Solidly widens them to `uint256`, which changes topic0. A reserve
 * tracker subscribed with the wrong width receives nothing and reports a pair that never trades.
 */
export const UNIV2_SYNC_EVENT = parseAbiItem("event Sync(uint112 reserve0, uint112 reserve1)");

/** Biswap only: the per-pair swap fee, in PER-MILLE. See `V2FeeSource`'s `pair-swapFee` variant. */
export const BISWAP_PAIR_FEE_ABI = parseAbi(["function swapFee() view returns (uint32)"]);
