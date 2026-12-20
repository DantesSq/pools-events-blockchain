import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * PancakeSwap v2 on ARBITRUM. ETH's init code hash.
 *
 * The router's address came from no page of PancakeSwap's: it stands on the check below alone.
 *
 * VERIFIED 2026-12-20 against arb1.arbitrum.io, at block 535,046,335:
 *  - the router answers `factory()` with this factory and `WETH()` with WETH
 *    0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
 *  - offline CREATE2 equals `getPair` for WETH with USDC, USDC.e and USDT, e.g. WETH/USDC =
 *    0xA59bd260F9707EA44551c510F714cCD482Ec75D8;
 *  - 0.25%: the router's `getAmountsOut` for 1 WETH equals the formula on the reserves of WETH/USDC
 *    and WETH/USDT at the same block with 25 bps and with no other whole number of bps. WETH/USDC.e
 *    holds 12,829 units of USDC.e, too little to tell one fee from another;
 *  - 858 pairs (`allPairsLength`);
 *  - deploy block: the receipt of transaction 0xfa0984c9…3c276069 in that block names this factory
 *    as the contract it created. Not the usual proof by `getCode` at the block and the one before:
 *    arb1, drpc and publicnode gave no state that old from the laptop.
 *
 * The hash also derives all 858 pair addresses of a scan of the factory's `PairCreated` logs up to
 * block 534,951,823, whose count equalled `allPairsLength` there. That scan is not the tracker's own.
 */
export const PANCAKE_V2_ARBITRUM: V2Deployment = {
  chain: "ARBITRUM",
  factory: "0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E",
  initCodeHash: "0x57224589c67f3f30a6b0d7a1b54cf3153ab84563bc609ef41dfb34f8b2974d2d",
  router: "0x8cFe327CEc66d1C090Dd72bd0FF11d690C33a2Eb",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 101_022_992n,
};
