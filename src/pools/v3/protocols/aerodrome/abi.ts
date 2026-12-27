import { parseAbi, parseAbiItem } from "viem";

/**
 * Where Slipstream's ABI differs from Uniswap v3's. Its pool `Swap`, `Mint`, `Burn` and `Initialize`
 * are Uniswap's own, topic0 and fields, so those constants are shared and not declared again.
 */

/** No `fee`: the pool is keyed by its tick spacing, which is the third indexed topic. */
export const SLIPSTREAM_POOL_CREATED_EVENT = parseAbiItem(
  "event PoolCreated(address indexed token0, address indexed token1, int24 indexed tickSpacing, address pool)"
);

/** Six words. The sixth is `unlocked`, in the place where Uniswap keeps `feeProtocol`. */
export const SLIPSTREAM_SLOT0_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked)",
]);

/** `mint` takes the spacing where Uniswap takes the fee, and a last `sqrtPriceX96` that creates a missing pool (0 for an existing one). */
export const SLIPSTREAM_NPM_ABI = parseAbi([
  "function mint((address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline, uint160 sqrtPriceX96) params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function increaseLiquidity((uint256 tokenId, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)",
  "function burn(uint256 tokenId) payable",
]);

export const SLIPSTREAM_QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, int24 tickSpacing, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
  "function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, int24 tickSpacing, uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

/** The first SwapRouter's shape: the deadline inside each struct, and `multicall(bytes[])`. */
export const SLIPSTREAM_ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, int24 tickSpacing, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function exactOutputSingle((address tokenIn, address tokenOut, int24 tickSpacing, address recipient, uint256 deadline, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);

export const SLIPSTREAM_FACTORY_FEE_ABI = parseAbi([
  "function swapFeeModule() view returns (address)",
]);

/** `DynamicSwapFeeModule`, the source verified on Sourcify for all three of Base's modules. */
export const SLIPSTREAM_FEE_MODULE_ABI = parseAbi([
  "function defaultScalingFactor() view returns (uint256)",
  "function dynamicFeeConfig(address pool) view returns (uint24 baseFee, uint24 feeCap, uint64 scalingFactor, bool initialFeeEnabled, uint24 initialFee)",
]);

/** The hook generation's factory: a pool's own hook, or the factory's default where it has none. */
export const SLIPSTREAM_HOOK_FACTORY_ABI = parseAbi([
  "function getPoolSwapHook(address pool) view returns (address)",
]);

/** `DynamicSwapFeeHook`, verified on Sourcify. Its `dynamicFeeConfig` is the fee module's. */
export const SLIPSTREAM_SWAP_HOOK_ABI = parseAbi([
  "function mevTaxModule() view returns (address)",
  "function defaultScalingFactor() view returns (uint256)",
  "function dynamicFeeConfig(address pool) view returns (uint24 baseFee, uint24 feeCap, uint64 scalingFactor, bool initialFeeEnabled, uint24 initialFee)",
]);

/** `PriorityFeeMevTaxModule`, verified on Sourcify. */
export const SLIPSTREAM_MEV_TAX_ABI = parseAbi([
  "function priorityFeeMultiplier() view returns (uint64)",
]);
