import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * SushiSwap v2 on ARBITRUM. Factory and router are at Polygon's addresses. The factory dates from
 * block 70, before Nitro.
 *
 * The router's address came from no page of SushiSwap's: it stands on the check below alone.
 *
 * VERIFIED 2026-12-20 against arb1.arbitrum.io, at block 535,046,335:
 *  - the router answers `factory()` with this factory and `WETH()` with WETH
 *    0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
 *  - ETH's SushiSwap hash: offline CREATE2 equals `getPair` for WETH with USDC, USDC.e and USDT,
 *    e.g. WETH/USDC = 0x57b85FEf094e10b5eeCDF350Af688299E9553378;
 *  - 0.30%: the router's `getAmountsOut` for 1 WETH equals the formula on those three pairs'
 *    reserves at the same block with 30 bps and with no other whole number of bps;
 *  - 33,050 pairs (`allPairsLength`);
 *  - deploy block: the receipt of transaction 0x8d0a6731…8cad14a5, the block's only one, names this
 *    factory as the contract it created. Not the usual proof by `getCode` at the block and the one
 *    before: arb1, drpc and publicnode gave no state that old from the laptop.
 *
 * The hash also derives all 33,049 pair addresses of a scan of the factory's `PairCreated` logs up
 * to block 534,951,823, whose count equalled `allPairsLength` there. That scan is not the tracker's
 * own.
 */
export const SUSHI_V2_ARBITRUM: V2Deployment = {
  chain: "ARBITRUM",
  factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4",
  initCodeHash: "0xe18a34eb0e04b04f7a0ac29a6e80748dca96319b42c54d679cb821dca90c6303",
  router: "0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 70n,
};
