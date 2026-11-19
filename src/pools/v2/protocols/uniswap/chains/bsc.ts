import type { V2Deployment } from "../../../core/types";
import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";

/**
 * Uniswap v2 on BNB Smart Chain.
 *
 * VERIFIED 2026-09-22 against bsc-mainnet.public.blastapi.io (archive), head 123,277,786:
 *  - factory has code (11,264 bytes) from block 5,205,069 and none at 5,205,068;
 *  - Router02 (block 5,205,078) returns this `factory()` and WETH
 *    0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c (WBNB);
 *  - the init code hash round-trips: offline CREATE2 derivation equals `allPairs(i)` for
 *    i = 0, 1, 1569 and 3137. NOT mainnet's hash — Uniswap's later deployments compile to
 *    0xe18a34eb…, so pasting ETH's 0x96e8ac42… here lands on addresses with no contract.
 *  - 3,138 pairs (allPairsLength).
 */
export const UNISWAP_V2_BSC: V2Deployment = {
  chain: "BSC",
  factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4",
  initCodeHash: "0xe18a34eb0e04b04f7a0ac29a6e80748dca96319b42c54d679cb821dca90c6303",
  router: "0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506",
  multicall3: MULTICALL3_ADDRESS,

  // binary search over eth_getCode, 2026-09-22 via bsc-mainnet.public.blastapi.io (archive);
  // re-run through find-deploy-blocks once BSC has a chain config
  deployBlock: 5_205_069n,
};
