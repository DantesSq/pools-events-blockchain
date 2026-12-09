import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * SushiSwap v3 on Ethereum.
 *
 * VERIFIED 2026-12-09 at block 26,594,663 (blastapi and drpc):
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 3000→60, 10000→200, 2500→0, Uniswap's table;
 *  - Uniswap's init code hash: offline CREATE2 equals `getPool` for WETH/USDC, WETH/USDT and WBTC/WETH
 *    at 500 and 3000, e.g. WETH/USDC 3000 = 0x763d3b7296e7C9718AD5B058aC2692A19E5b3638;
 *  - position manager, quoter and router all answer `factory()` with this factory; router `WETH9`
 *    is WETH;
 *  - `slot0` has Uniswap's 7 fields, `feeProtocol` 68 = 1/4 per side;
 *  - deploy block: code at 16,955,547, none at 16,955,546 (binary search over archive `getCode`).
 */
export const SUSHISWAP_V3_ETH: V3Deployment = {
  chain: "ETH",
  factory: "0xbACEB8eC6b9355Dfc0269C18bac9d6E2Bdc29C4F",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0x2214A42d8e2A1d20635c2cb0664422c528B6A432",
  quoter: "0x64e8802FE490fa7cc61d3463958199161Bb608A7",
  router: "0x2E6cd2d30aa43f40aa81619ff4b6E0a41479B13F",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 16_955_547n,
};
