import { parseAbi, parseAbiItem } from "viem";

/**
 * Pancake's two differences in the pool ABI. Everything else (`PoolCreated`, `Initialize`, `Mint`,
 * `Burn`, NPM, SmartRouter, QuoterV2) is textually Uniswap's and is imported from there.
 */

/** Two more fields than Uniswap's, so another topic0: Uniswap's signature finds none of these logs. */
export const PANCAKE_V3_SWAP_EVENT = parseAbiItem(
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)"
);

/** `feeProtocol` is a uint32 here, two uint16 shares of 10,000, where Uniswap's is a uint8. */
export const PANCAKE_V3_SLOT0_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)",
]);
