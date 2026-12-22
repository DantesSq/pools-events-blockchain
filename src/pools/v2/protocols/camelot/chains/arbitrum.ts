import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * Camelot V2 on ARBITRUM.
 *
 * VERIFIED 2026-12-22 against arb1.arbitrum.io and arbitrum-one.rpc.sentio.xyz (head 535,698,930–535,699,303):
 *  - router answers `factory()` with this factory and `WETH()` with Arbitrum WETH
 *    0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
 *  - `allPairsLength()` = 4,462;
 *  - deploy block 35,061,163 by binary search over `getCode` on Sentio archive;
 *  - offline CREATE2 matches 11/11 major pairs (e.g. `WETH/USDC.e` = 0x84652bb2539513BAf36e225c930Fdd8eaa63CE27,
 *    `USDC/USDC.e` = 0xc1ad239594c165bd4D8847D281232172a4520818, `wstLINK/USDC.e` =
 *    0x11Ab36a590Bb770DD5a9eefF06Aa229fA4E31B02) and 100/100 evenly sampled pairs across `allPairs`;
 *  - `FEE_DENOMINATOR()` = 100,000; live pairs include non-whole-bps stable fees (`1` = 0.1 bps on
 *    `USDC/USDC.e`, `5` = 0.5 bps on `USDC.e/USDT`, `USDC.e/DAI`, `WETH/wstETH`) and asymmetric
 *    directional fees (`300`/`500` and `500`/`300`);
 *  - `pair.getAmountOut` matches `camelotGetAmountOut` with 0 wei error across 14/14 volatile quotes,
 *    8/8 stable quotes, and 6/6 asymmetric-fee directional quotes (`token0FeePercent` for `token0`
 *    input, `token1FeePercent` for `token1` input);
 *  - factory `PairCreated` (`0x0d3648bd…`), pair `Sync(uint112,uint112)` (`0x1c411e9a…`), and pair
 *    `Swap` (`0xd78ad95f…`) are canonical UniV2 topic0s (zero new tip-read topics on Arbitrum).
 */
export const CAMELOT_V2_ARBITRUM: V2Deployment = {
  chain: "ARBITRUM",
  factory: "0x6EcCab422D763aC031210895C81787E87B43A652",
  initCodeHash: "0xa856464ae65f7619087bc369daaf7e387dae1e5af69cfa7935850ebf754b04c1",
  router: "0xc873fEcbd354f5A56E00E710B90EF4201db2448d",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 35_061_163n,
};
