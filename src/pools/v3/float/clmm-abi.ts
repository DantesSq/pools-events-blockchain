import { parseAbi } from "viem";

/**
 * UniswapV3-style pool interface. `slot0()` layouts differ across forks after the first two fields
 * (UniV3 packs observation/fee-protocol fields, Pancake v3 adds fee protocol splits, Slipstream
 * drops one) — but [0]=sqrtPriceX96 and [1]=tick are universal, and we decode nothing past index 1.
 * Declaring only the leading fields keeps one ABI decode-compatible with every fork: viem decodes
 * the head of the returndata and ignores the tail.
 */
export const CLMM_POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);
