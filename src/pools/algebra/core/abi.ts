import { parseAbi } from "viem";

/**
 * Algebra 1.0–1.8 pool read surface (QuickSwap V3 on Polygon).
 *
 * Verified live on Polygon QuickSwap V3:
 * - `globalState()` returns 7 fields with a single `uint16 fee`
 * - `tickTable(int16)` indexes COMPRESSED ticks (`wordPos = Math.floor(tick / tickSpacing) >> 8`)
 * - `ticks(int24)` returns the same 8-field tuple as Algebra 1.9
 */
export const ALGEBRA_V18_POOL_ABI = parseAbi([
  "function globalState() view returns (uint160 price, int24 tick, uint16 fee, uint16 timepointIndex, uint8 communityFeeToken0, uint8 communityFeeToken1, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function tickSpacing() view returns (int24)",
  "function tickTable(int16 wordPosition) view returns (uint256)",
  "function ticks(int24 tick) view returns (uint128 liquidityTotal, int128 liquidityNet, uint256 outerFeeGrowth0Token, uint256 outerFeeGrowth1Token, int56 outerTickCumulative, uint160 outerSecondsPerLiquidity, uint32 outerSecondsSpent, bool initialized)",
]);

/**
 * Algebra 1.9 pool read surface (Camelot V3 on Arbitrum).
 *
 * Verified live on Arbitrum Camelot V3:
 * - `globalState()` returns 8 fields including directional `(feeZto, feeOtz)`
 * - `tickTable(int16)` indexes RAW ticks (`wordPos = tick >> 8`), not compressed by `tickSpacing`
 * - `ticks(int24)` returns `(liquidityTotal, liquidityNet, ...)`
 */
export const ALGEBRA_V19_POOL_ABI = parseAbi([
  "function globalState() view returns (uint160 price, int24 tick, uint16 feeZto, uint16 feeOtz, uint16 timepointIndex, uint8 communityFeeToken0, uint8 communityFeeToken1, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function tickSpacing() view returns (int24)",
  "function tickTable(int16 wordPosition) view returns (uint256)",
  "function ticks(int24 tick) view returns (uint128 liquidityTotal, int128 liquidityNet, uint256 outerFeeGrowth0Token, uint256 outerFeeGrowth1Token, int56 outerTickCumulative, uint160 outerSecondsPerLiquidity, uint32 outerSecondsSpent, bool initialized)",
]);

/**
 * Algebra Integral 1.2 pool read surface (Camelot V4).
 *
 * Verified live on Arbitrum Camelot V4:
 * - `globalState()` returns 6 fields including `(lastFee, pluginConfig, communityFee, unlocked)`
 * - `fee()` returns the current pool fee (which can differ from `globalState.lastFee` when dynamic)
 * - `plugin()` returns the attached plugin contract (or zero address)
 * - `tickTable(int16)` indexes RAW ticks (`wordPos = tick >> 8`)
 * - `ticks(int24)` returns `(liquidityTotal, liquidityNet, prevTick, nextTick, ...)`
 */
export const ALGEBRA_INTEGRAL_POOL_ABI = parseAbi([
  "function globalState() view returns (uint160 price, int24 tick, uint16 lastFee, uint8 pluginConfig, uint16 communityFee, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function tickSpacing() view returns (int24)",
  "function fee() view returns (uint16)",
  "function plugin() view returns (address)",
  "function tickTable(int16 wordPosition) view returns (uint256)",
  "function ticks(int24 tick) view returns (uint256 liquidityTotal, int128 liquidityNet, int24 prevTick, int24 nextTick, uint256 outerFeeGrowth0Token, uint256 outerFeeGrowth1Token)",
]);
