import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * Uniswap v2 on ARBITRUM. The factory and router are the ones Uniswap's v2 deployments page lists;
 * the router is at Base's address.
 *
 * VERIFIED 2026-12-20 against arb1.arbitrum.io, at block 535,046,335:
 *  - the router answers `factory()` with this factory and `WETH()` with WETH
 *    0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
 *  - ETH's init code hash: offline CREATE2 equals `getPair` for WETH with USDC, USDC.e and USDT,
 *    e.g. WETH/USDC = 0xF64Dfe17C8b87F012FCf50FbDA1D62bfA148366a;
 *  - 0.30%: the router's `getAmountsOut` for 1 WETH equals the formula on those three pairs'
 *    reserves at the same block with 30 bps and with no other whole number of bps;
 *  - 8,915 pairs (`allPairsLength`);
 *  - deploy block: the receipt of transaction 0x83b597d5…13ab2f3 in that block names this factory
 *    as the contract it created. Not the usual proof by `getCode` at the block and the one before:
 *    arb1, drpc and publicnode gave no state that old from the laptop.
 *
 * The hash also derives all 8,910 pair addresses of a scan of the factory's `PairCreated` logs up to
 * block 534,951,823, whose count equalled `allPairsLength` there. That scan is not the tracker's own.
 */
export const UNISWAP_V2_ARBITRUM: V2Deployment = {
  chain: "ARBITRUM",
  factory: "0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9",
  initCodeHash: "0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f",
  router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 150_442_611n,
};
