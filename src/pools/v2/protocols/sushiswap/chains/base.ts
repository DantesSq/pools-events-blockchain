import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * SushiSwap v2 on BASE. Listed as Uniswap v2 until 2026-12-18: Uniswap's own factory is another
 * contract with another init code hash (`uniswap/chains/base.ts`).
 *
 * VERIFIED 2026-09-22 against base-mainnet.public.blastapi.io (archive), head 51,623,954:
 *  - factory has code (11,264 bytes) from block 2,631,214 and none at 2,631,213;
 *  - Router02 (block 2,631,217) returns this `factory()` and WETH
 *    0x4200000000000000000000000000000000000006;
 *  - the init code hash round-trips: offline CREATE2 derivation equals `allPairs(i)` for
 *    i = 0, 1, 3045 and 6089. ETH's SushiSwap hash.
 *
 * AGAIN 2026-12-17 against mainnet.base.org, head 71,632,128: the router still names this factory,
 * code at 2,631,214 and none the block before, 6,201 pairs, and offline CREATE2 equals
 * `getPair(WETH, USDC)` = 0x2F8818D1B0f3e3E295440c1C0cDDf40aAA21fA87. The deploy block passed
 * `deploy-blocks.live.test.ts` on 2026-12-18.
 */
export const SUSHI_V2_BASE: V2Deployment = {
  chain: "BASE",
  factory: "0x71524B4f93c58fcbF659783284E38825f0622859",
  initCodeHash: "0xe18a34eb0e04b04f7a0ac29a6e80748dca96319b42c54d679cb821dca90c6303",
  router: "0x6BDED42c6DA8FBf0d2bA55B2fa120C5e0c8D7891",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 2_631_214n,
};
