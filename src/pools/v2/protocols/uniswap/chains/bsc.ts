import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * Uniswap v2 on BNB Smart Chain. The factory and router are the ones Uniswap's v2 deployments page
 * lists, both at Base's addresses.
 *
 * NOT 0xc35DADB6…, which is SushiSwap's v2 factory here (`sushiswap/chains/bsc.ts`).
 *
 * VERIFIED 2026-12-23 against bsc.rpc.sentio.xyz, at blocks 141,003,632 and 141,003,633:
 *  - the router answers `factory()` with this factory and `WETH()` with WBNB
 *    0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
 *  - ETH's init code hash: offline CREATE2 equals `getPair` for WBNB with USDT and USDC, e.g.
 *    WBNB/USDT = 0x8a1Ed8e124fdFBD534bF48baF732E26db9Cc0Cf4;
 *  - 0.30%: the router's `getAmountsOut` for 1 WBNB equals the formula on WBNB/USDT's reserves at
 *    the same block with 30 bps and with no other whole number of bps up to 100. One pair only, and
 *    it held 1.18 WBNB;
 *  - 9,924 pairs (`allPairsLength`);
 *  - deploy block: by binary search over `getCode` on sentio; bsc-mainnet.public.blastapi.io gives
 *    code at it (13,859 bytes) and none one block earlier. Mined 2023-11-14.
 */
export const UNISWAP_V2_BSC: V2Deployment = {
  chain: "BSC",
  factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6",
  initCodeHash: "0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f",
  router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 33_496_018n,
};
