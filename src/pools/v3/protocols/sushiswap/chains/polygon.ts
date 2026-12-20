import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * SushiSwap v3 on POLYGON. The quoter is at Base's address; the factory, position manager and
 * router are this chain's own.
 *
 * Position manager, quoter and router came from no page of SushiSwap's: they stand on the check
 * below alone.
 *
 * VERIFIED 2026-12-20 against polygon-bor-rpc.publicnode.com, at block 99,372,694:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 3000→60, 10000→200, Uniswap's table, and no
 *    other among 29,799 fees asked: every fee up to 20,000, then every multiple of 100 below
 *    1,000,000 (polygon.drpc.org);
 *  - Uniswap's init code hash: offline CREATE2 equals `getPool` for WPOL/USDC.e at the four tiers,
 *    e.g. 500 = 0x21988C9CFD08db3b5793c2C6782271dC94749251;
 *  - position manager, quoter and router all answer `factory()` with this factory and `WETH9()`
 *    with WPOL 0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270;
 *  - the router is the original SwapRouter, as on ETH: a simulated 8-field `exactInputSingle`
 *    reaches the token transfer ("STF"), the 7-field one finds no function, and the code holds the
 *    selectors accordingly;
 *  - deploy block: code at it and none one block earlier (polygon.drpc.org).
 *
 * The hash also derives all 3,870 pool addresses of a scan of the factory's `PoolCreated` logs up
 * to block 99,352,826. That scan is not the tracker's own, and a v3 factory has no count to hold it
 * to.
 */
export const SUSHISWAP_V3_POLYGON: V3Deployment = {
  chain: "POLYGON",
  factory: "0x917933899c6a5F8E37F31E19f92CdBFF7e8FF0e2",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0xb7402ee99F0A008e461098AC3A27F4957Df89a40",
  quoter: "0xb1E835Dc2785b52265711e17fCCb0fd018226a6e",
  router: "0x0aF89E1620b96170e2a9D0b68fEebb767eD044c3",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 41_024_971n,
};
