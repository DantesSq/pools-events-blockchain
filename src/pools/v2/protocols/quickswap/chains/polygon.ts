import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * QuickSwap v2 on POLYGON, the chain's largest v2 factory. The router's address is the one
 * QuickSwap's docs give; the factory carries Polygonscan's "QuickSwap V2: Factory" label.
 *
 * VERIFIED 2026-12-20 against polygon-bor-rpc.publicnode.com, at block 99,372,694:
 *  - the router answers `factory()` with this factory and `WETH()` with WPOL
 *    0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270;
 *  - Uniswap's init code hash: offline CREATE2 equals `getPair` for WPOL with USDC.e, USDT and
 *    USDC, e.g. WPOL/USDC.e = 0x6e7a5FAFcec6BB1e78bAE2A1F0B612012BF14827;
 *  - 0.30%: the router's `getAmountsOut` for 1,000 WPOL equals the formula on those three pairs'
 *    reserves at the same block with 30 bps and with no other whole number of bps;
 *  - 137,062 pairs (`allPairsLength`);
 *  - deploy block: code at it and none one block earlier (polygon.drpc.org).
 *
 * The hash also derives all 137,059 pair addresses of a scan of the factory's `PairCreated` logs up
 * to block 99,352,826, whose count equalled `allPairsLength` there. That scan is not the tracker's
 * own.
 */
export const QUICKSWAP_V2_POLYGON: V2Deployment = {
  chain: "POLYGON",
  factory: "0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32",
  initCodeHash: "0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f",
  router: "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 4_931_780n,
};
