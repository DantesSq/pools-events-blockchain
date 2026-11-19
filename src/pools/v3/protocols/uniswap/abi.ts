import { parseAbi, parseAbiItem } from "viem";

/** Uniswap-specific ABIs. Everything universal lives in ../../core/abi.ts. */

/** The factory's; Slipstream's keys the pool by `int24 indexed tickSpacing` and has no `fee`. */
export const UNISWAP_V3_POOL_CREATED_EVENT = parseAbiItem(
  "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)"
);

/** A pool's first price: a created pool has none until this, often in a later transaction. */
export const UNISWAP_V3_INITIALIZE_EVENT = parseAbiItem(
  "event Initialize(uint160 sqrtPriceX96, int24 tick)"
);
/**
 * `slot0` including the divergent tail. `feeProtocol` is uint8 here (two uint4 denominators);
 * Pancake widens it to uint32. Only reach for this when the protocol fee is genuinely needed — the
 * head-only declaration in core/abi.ts works on every fork.
 */
export const UNISWAP_V3_SLOT0_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);

/** NonfungiblePositionManager writes. Deadline rides INSIDE each params struct. */
export const UNISWAP_V3_NPM_ABI = parseAbi([
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function increaseLiquidity((uint256 tokenId, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)",
  "function burn(uint256 tokenId) payable",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)",
]);

/**
 * SwapRouter02. No deadline in the params struct — it rides on multicall(uint256, bytes[]), the
 * mirror image of the NPM convention above. Mixing them reverts.
 */
export const UNISWAP_V3_ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)",
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)",
]);

/** QuoterV2 — state-mutating by design, so it must be simulated rather than called. */
export const UNISWAP_V3_QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
  "function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);


/**
 * CANDIDATE tick-mutation events for uniswap — the liquidity-changing pair, as this fork's own
 * source declares them.
 *
 * CANDIDATE, NOT VERIFIED. These exist so `src/scripts/v3-tick-mutation-verify.ts` can compute
 * topic0s from an ABI instead of hand-typed hex, and so the conformance suite can check any
 * declared `V3Deployment.tickMutation` against them. They license NOTHING by themselves: a
 * deployment's `tickMutation` is declared only after the verifier's fixed-region replay passes for
 * THAT deployment with zero missed mutations and per-topic positive evidence. Four forks carrying
 * the same event text is not evidence they share topic0 semantics on chain — Pancake's Swap
 * already proves textual siblings can diverge — which is exactly why each fork declares its own
 * constants and no verification transfers between deployments.
 */
export const UNISWAP_V3_MINT_EVENT = parseAbiItem(
  "event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)"
);
export const UNISWAP_V3_BURN_EVENT = parseAbiItem(
  "event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)"
);

/**
 * The canonical v3 `Swap`. PancakeSwap's carries two extra fields and hashes to a different topic0,
 * so these are NOT interchangeable — using the wrong one returns zero logs and no error.
 */
export const UNISWAP_V3_SWAP_EVENT = parseAbiItem(
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"
);
