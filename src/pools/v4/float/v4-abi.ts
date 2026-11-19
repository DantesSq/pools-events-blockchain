import { parseAbi } from "viem";

/**
 * Uniswap v4 StateView — the periphery lens over the singleton PoolManager. Pools have no contract
 * of their own; everything is keyed by poolId (bytes32, which DexScreener hands us directly as the
 * pair address). getSlot0 returns the fee WITH the state, so dynamic-fee hooks behave like
 * Algebra's dynamic fee.
 */
export const STATE_VIEW_ABI = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
  "function getTickBitmap(bytes32 poolId, int16 tick) view returns (uint256)",
  "function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)",
]);

/**
 * v4 PositionManager — `poolKeys` reconstructs a pool key from the first 25 bytes of its poolId
 * (populated when any position was minted through the official posm, i.e. virtually every LP'd
 * pool). The key carries tickSpacing, which the tick-walk depth model needs to decompress bitmaps.
 */
export const POSITION_MANAGER_ABI = parseAbi([
  "function poolKeys(bytes25 poolId) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)",
]);

/** v4 native-currency sentinel (currency0 when the pool trades raw ETH). */
export const NATIVE_CURRENCY = "0x0000000000000000000000000000000000000000";
