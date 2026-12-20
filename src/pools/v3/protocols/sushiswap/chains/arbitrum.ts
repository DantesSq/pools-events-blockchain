import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * SushiSwap v3 on ARBITRUM. Every address is this chain's own.
 *
 * Position manager, quoter and router came from no page of SushiSwap's: they stand on the check
 * below alone.
 *
 * VERIFIED 2026-12-20 against arb1.arbitrum.io, at block 535,046,335:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 3000→60, 10000→200, Uniswap's table, and no
 *    other among 29,799 fees asked: every fee up to 20,000, then every multiple of 100 below
 *    1,000,000;
 *  - Uniswap's init code hash: offline CREATE2 equals `getPool` for WETH/USDC at the four tiers,
 *    e.g. 500 = 0xf3Eb87C1F6020982173C908E7eB31aA66c1f0296;
 *  - position manager, quoter and router all answer `factory()` with this factory and `WETH9()`
 *    with WETH 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
 *  - the router is the original SwapRouter, as on ETH: a simulated 8-field `exactInputSingle`
 *    reaches the token transfer ("STF"), the 7-field one finds no function, and the code holds the
 *    selectors accordingly;
 *  - deploy block: the factory's first four logs are in it, all of transaction
 *    0x4f006160…574ccaa2d: an `OwnerChanged` from the zero address, which only the constructor
 *    emits, then its three `FeeAmountEnabled`. Not the usual proof by `getCode` at the block and
 *    the one before: arb1, drpc and publicnode gave no state that old from the laptop.
 *
 * The hash also derives all 1,390 pool addresses of a scan of the factory's `PoolCreated` logs up
 * to block 534,951,823. That scan is not the tracker's own, and a v3 factory has no count to hold
 * it to.
 */
export const SUSHISWAP_V3_ARBITRUM: V3Deployment = {
  chain: "ARBITRUM",
  factory: "0x1af415a1EbA07a4986a52B6f2e7dE7003D82231e",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0xF0cBce1942A68BEB3d1b73F0dd86C8DCc363eF49",
  quoter: "0x0524E833cCD057e4d7A296e3aaAb9f7675964Ce1",
  router: "0x8A21F6768C1f8075791D08546Dadf6daA0bE820c",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 75_998_697n,
};
