import { parseAbi } from "viem";

/**
 * The original SwapRouter, Sushi's one difference from Uniswap v3: the deadline sits inside each
 * 8-field struct and `multicall(uint256, bytes[])` is not in its bytecode. Everything else (pool,
 * events, factory, QuoterV2, NPM) is Uniswap's ABI and is imported from there.
 */
export const SUSHISWAP_V3_ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);
