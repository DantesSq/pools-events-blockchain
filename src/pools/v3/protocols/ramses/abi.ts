import { parseAbi } from "viem";

/**
 * Ramses V3 CL (`0xd001…d28b`) `slot0`: `feeProtocol` is a `uint24` (measured `50000` = `0xc350`
 * on live Arbitrum pools), unlike Uniswap V3's packed `uint8` or PancakeSwap V3's `uint32`.
 */
export const RAMSES_V3_SLOT0_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint24 feeProtocol, bool unlocked)",
]);
