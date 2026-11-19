import { parseAbi } from "viem";

/**
 * UniswapV2-style pair interface, decode-compatible across forks: UniV2 returns
 * (uint112, uint112, uint32) and Solidly/Aerodrome (uint256, uint256, uint256), but static types
 * occupy one 32-byte word each either way, so decoding as uint256 is correct for both.
 * `stable()` exists only on Solidly forks — used by the prober to reject stable-curve pools.
 */
export const CPMM_POOL_ABI = parseAbi([
  "function getReserves() view returns (uint256 reserve0, uint256 reserve1, uint256 blockTimestampLast)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function stable() view returns (bool)",
]);
