import type { AlgebraDeployment } from "../../../core/types";

/**
 * QuickSwap V3 (Algebra 1.0–1.8) on Polygon PoS.
 *
 * Verified live on Polygon at block 99,502,967–99,503,008:
 * - `factory.poolDeployer()` = `0x2D98E2FA9da15aa6dC9581AB097Ced7af697CB92`
 * - `positionManager.factory()` = `factory`, `WNativeToken()` = WPOL (`0x0d50…1270`)
 * - `router` and `quoter` cross-verified against `factory` and `poolDeployer`
 * - `initCodeHash` extracted from Quoter bytecode (`0x6ec6…294a4`): 8/8 major pools + early factory logs match CREATE2
 * - `deployBlock`: `32_610_688n` (archive binary search on Polygon)
 * - Quoter parity: 0 wei diff using compressed `tickTable` + `"compressed"` step mode across
 *   WMATIC/USDC.e, WMATIC/USDC, WETH/USDC.e, WETH/USDC, USDC.e/USDT, USDC/USDT, WETH/WMATIC (225 ticks), WBTC/WETH
 */
export const QUICKSWAP_V3_POLYGON: AlgebraDeployment = {
  chain: "POLYGON",
  factory: "0x411b0fAcC3489691f28ad58c47006AF5E3Ab3A28",
  poolDeployer: "0x2D98E2FA9da15aa6dC9581AB097Ced7af697CB92",
  initCodeHash: "0x6ec6c9c8091d160c0aa74b2b14ba9c1717e95093bd3ac085cee99a49aab294a4",
  deployBlock: 32_610_688n,
  quoter: "0xa15F0D7377B2A0C0c10db057f641beD21028FC89",
  router: "0xf5b509bB0909a69B1c207E495f687a596C168E12",
  positionManager: "0x8eF88E4c7CfbbaC1C163f7eddd4B578792201de6",
};
