import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Uniswap v3 on POLYGON. ETH's addresses; the quoter and router are the ones Uniswap's Polygon
 * deployments page lists.
 *
 * VERIFIED 2026-12-20 against polygon-bor-rpc.publicnode.com, at block 99,372,694:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 3000→60, 10000→200, and no other among 29,799
 *    fees asked: every fee up to 20,000, then every multiple of 100 below 1,000,000
 *    (polygon.drpc.org). None of Base's 200, 300 and 400;
 *  - offline CREATE2 equals `getPool` for WPOL/USDC.e at the four tiers, e.g. 500 =
 *    0xA374094527e1673A86dE625aa59517c5dE346d32;
 *  - position manager, quoter and router all answer `factory()` with this factory and `WETH9()`
 *    with WPOL 0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270;
 *  - the router takes SwapRouter02's calls: a simulated 7-field `exactInputSingle` reaches the
 *    token transfer ("STF"), the 8-field one finds no function, and the code holds the selectors
 *    accordingly;
 *  - deploy block: code at it and none one block earlier (polygon.drpc.org).
 *
 * The hash also derives all 39,523 pool addresses of a scan of the factory's `PoolCreated` logs up
 * to block 99,352,826. That scan is not the tracker's own, and a v3 factory has no count to hold it
 * to.
 */
export const UNISWAP_V3_POLYGON: V3Deployment = {
  chain: "POLYGON",
  factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88",
  quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 22_757_547n,
};
