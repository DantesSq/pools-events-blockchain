import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * SushiSwap v3 on BASE. The factory's address is SushiSwap's v2 factory on BSC: identity is the
 * chain and the address together (`v2/protocols/factory-index.ts`).
 *
 * VERIFIED 2026-12-17 against mainnet.base.org, head 71,632,128:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 3000→60, 10000→200, 2500→0, Uniswap's table;
 *  - Uniswap's init code hash: offline CREATE2 equals `getPool` for the 10 pools that exist of
 *    WETH/USDC, WETH/cbBTC and USDC/cbBTC at the four tiers;
 *  - position manager, quoter and router all answer `factory()` with this factory and `WETH9()`
 *    with WETH;
 *  - deploy block: the first block with code, by binary search over `getCode`.
 *
 * AGAIN 2026-12-18, head 72,017,651:
 *  - no tier but those four among 29,799 fees asked: every fee up to 20,000, then every multiple
 *    of 100 below 1,000,000;
 *  - the router is the original SwapRouter, as on ETH: a simulated 8-field `exactInputSingle`
 *    reaches the token transfer ("STF"), the 7-field one and `multicall(uint256, bytes[])` find no
 *    function, and the code holds the selectors accordingly;
 *  - code at the deploy block and none one block earlier (`deploy-blocks.live.test.ts`).
 */
export const SUSHISWAP_V3_BASE: V3Deployment = {
  chain: "BASE",
  factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0x80C7DD17B01855a6D2347444a0FCC36136a314de",
  quoter: "0xb1E835Dc2785b52265711e17fCCb0fd018226a6e",
  router: "0xFB7eF66a7e61224DD6FcD0D7d9C3be5C8B049b9f",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 1_759_510n,
};
