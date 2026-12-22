import { parseAbi } from "viem";

/**
 * Camelot V2 per-pair curve and directional fee getters (verified on Arbitrum One 2026-12-22):
 *  - `stableSwap()` selects volatile (UniV2 fused `x·y=k`) vs classic Solidly v1 stable (`x³y+y³x=k`);
 *  - `getReserves()` returns 4 values including `token0FeePercent` and `token1FeePercent` out of
 *    `FEE_DENOMINATOR = 100_000` (e.g. `300` = 0.30%, `5` = 0.005%, `1` = 0.001%).
 */
export const CAMELOT_V2_PAIR_ABI = parseAbi([
  "function stableSwap() view returns (bool)",
  "function getReserves() view returns (uint112 _reserve0, uint112 _reserve1, uint16 _token0FeePercent, uint16 _token1FeePercent)",
]);
