import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Uniswap v3 on ARBITRUM. ETH's addresses; the quoter and router are the ones Uniswap's Arbitrum
 * deployments page lists. The factory dates from block 165, before Nitro.
 *
 * VERIFIED 2026-12-20 against arb1.arbitrum.io, at block 535,046,335:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 3000→60, 10000→200, and no other among 29,799
 *    fees asked: every fee up to 20,000, then every multiple of 100 below 1,000,000. None of
 *    Base's 200, 300 and 400;
 *  - offline CREATE2 equals `getPool` for WETH/USDC at the four tiers, e.g. 500 =
 *    0xC6962004f452bE9203591991D15f6b388e09E8D0;
 *  - position manager, quoter and router all answer `factory()` with this factory and `WETH9()`
 *    with WETH 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
 *  - the router takes SwapRouter02's calls: a simulated 7-field `exactInputSingle` reaches the
 *    token transfer ("STF"), the 8-field one finds no function, and the code holds the selectors
 *    accordingly;
 *  - deploy block: the factory's first four logs are in it, all of transaction
 *    0xa2a1257a…65c7b0f6: an `OwnerChanged` from the zero address, which only the constructor
 *    emits, then its three `FeeAmountEnabled`. Not the usual proof by `getCode` at the block and
 *    the one before: arb1, drpc and publicnode gave no state that old from the laptop.
 *
 * The hash also derives all 27,328 pool addresses of a scan of the factory's `PoolCreated` logs up
 * to block 534,951,823. That scan is not the tracker's own, and a v3 factory has no count to hold
 * it to.
 */
export const UNISWAP_V3_ARBITRUM: V3Deployment = {
  chain: "ARBITRUM",
  factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88",
  quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 165n,
};
