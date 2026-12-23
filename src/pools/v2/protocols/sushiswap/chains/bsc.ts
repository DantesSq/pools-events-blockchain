import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * SushiSwap v2 on BNB Smart Chain. The factory and router are at SushiSwap's addresses on Polygon
 * and Arbitrum, and the factory's is its v3 factory on Base: identity is the chain and the address
 * together (`factory-index.ts`).
 *
 * NOT Uniswap's: Uniswap's own v2 factory on this chain is 0x8909Dc15… (`uniswap/chains/bsc.ts`),
 * with ETH's Uniswap hash. Neither address came from a page of SushiSwap's: they stand on the checks
 * below alone.
 *
 * VERIFIED 2026-09-22 against bsc-mainnet.public.blastapi.io (archive), head 123,277,786:
 *  - factory has code (11,264 bytes) from block 5,205,069 and none at 5,205,068;
 *  - Router02 (block 5,205,078) returns this `factory()` and WETH
 *    0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c (WBNB);
 *  - ETH's SushiSwap hash round-trips: offline CREATE2 equals `allPairs(i)` for i = 0, 1, 1569 and
 *    3137.
 *
 * AGAIN 2026-12-23 against bsc.rpc.sentio.xyz, at blocks 141,003,632 and 141,003,633:
 *  - the router answers `factory()` with this factory and `WETH()` with WBNB;
 *  - offline CREATE2 equals `getPair` for WBNB/USDT = 0x2905817b020fD35D9d09672946362b62766f0d69;
 *  - 0.30%: the router's `getAmountsOut` for 1 WBNB equals the formula on that pair's reserves at
 *    the same block with 30 bps and with no other whole number of bps up to 100. One pair only;
 *  - 3,177 pairs (`allPairsLength`).
 */
export const SUSHI_V2_BSC: V2Deployment = {
  chain: "BSC",
  factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4",
  initCodeHash: "0xe18a34eb0e04b04f7a0ac29a6e80748dca96319b42c54d679cb821dca90c6303",
  router: "0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 5_205_069n,
};
