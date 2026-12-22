import type { AlgebraDeployment } from "../../../core/types";

/**
 * Camelot V3 (Algebra 1.9) on Arbitrum One.
 *
 * Verified live on Arbitrum One at block 535,707,368–535,709,301:
 * - `factory.poolDeployer()` = `0x6Dd3FB9653B10e806650F107C3B5A0a6fF974F65`
 * - `positionManager.factory()` = `factory`, `positionManager.WNativeToken()` = Arbitrum WETH
 * - `initCodeHash`: 1,539 / 1,539 live `Pool` logs match CREATE2
 * - `deployBlock`: `101_163_738n` (archive binary search)
 * - Quoter parity: 0 wei diff across WETH/USDC, WETH/USDT (158 ticks), WETH/ARB (69 ticks), WETH/wstETH, WETH/GRAIL
 */
export const CAMELOT_V3_ARBITRUM: AlgebraDeployment = {
  chain: "ARBITRUM",
  factory: "0x1a3c9B1d2F0529D97f2afC5136Cc23e58f1FD35B",
  poolDeployer: "0x6Dd3FB9653B10e806650F107C3B5A0a6fF974F65",
  initCodeHash: "0x6c1bebd370ba84753516bc1393c0d0a6c645856da55f5393ac8ab3d6dbc861d3",
  deployBlock: 101_163_738n,
  quoter: "0x0Fc73040b26E9bC8514fA028D998E73A254Fa76E",
  router: "0x1F721E2E82F6676FCE4eA07A5958cF098D339e18",
  positionManager: "0x00c7f3082833e796A5b3e4Bd59f6642FF44DCD15",
};

/**
 * Camelot V4 (Algebra Integral 1.2.2) on Arbitrum One.
 *
 * Verified live on Arbitrum One at block 535,707,368–535,709,485:
 * - `factory.poolDeployer()` = `0x799d2b523B515F466cc0F53512C64e91b75d23ba`
 * - `factory.defaultPluginFactory()` = `0x47408d2AE80ed8D98Da1aF2cF9A6BA94521811A0`
 * - `initCodeHash`: 80 / 80 live `Pool` logs match CREATE2
 * - `deployBlock`: `391_829_824n` (archive binary search)
 * - Quoter parity: 0 wei diff using linked-list stepping (verified on WETH/USDC, USDC/USDT0, WBTC/WETH)
 */
export const CAMELOT_V4_ARBITRUM: AlgebraDeployment = {
  chain: "ARBITRUM",
  factory: "0xBefC4b405041c5833f53412fF997ed2f697a2f37",
  poolDeployer: "0x799d2b523B515F466cc0F53512C64e91b75d23ba",
  initCodeHash: "0xa18736c3ee97fe3c96c9428c0cc2a9116facec18e84f95f9da30543f8238a782",
  deployBlock: 391_829_824n,
  defaultPluginFactory: "0x47408d2AE80ed8D98Da1aF2cF9A6BA94521811A0",
  quoter: "0xFe24b2cDfF01B644995bc248bA8497467d688F7B",
  router: "0x4ee15342d6Deb297c3A2aA7CFFd451f788675F53",
  positionManager: "0xA602E7195fcC9364210181DffA33482B5adCE9d8",
};
