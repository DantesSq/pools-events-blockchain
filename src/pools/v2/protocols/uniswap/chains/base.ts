import type { V2Deployment } from "../../../core/types";
import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";

/**
 * Uniswap v2 on BASE.
 *
 * VERIFIED 2026-09-22 against base-mainnet.public.blastapi.io (archive), head 51,623,954:
 *  - factory has code (11,264 bytes) from block 2,631,214 and none at 2,631,213;
 *  - Router02 (block 2,631,217) returns this `factory()` and WETH
 *    0x4200000000000000000000000000000000000006;
 *  - the init code hash round-trips: offline CREATE2 derivation equals `allPairs(i)` for
 *    i = 0, 1, 3045 and 6089. Same 0xe18a34eb… as BSC, NOT mainnet's 0x96e8ac42…;
 *  - 6,090 pairs (allPairsLength).
 */
export const UNISWAP_V2_BASE: V2Deployment = {
  chain: "BASE",
  factory: "0x71524B4f93c58fcbF659783284E38825f0622859",
  initCodeHash: "0xe18a34eb0e04b04f7a0ac29a6e80748dca96319b42c54d679cb821dca90c6303",
  router: "0x6BDED42c6DA8FBf0d2bA55B2fa120C5e0c8D7891",
  multicall3: MULTICALL3_ADDRESS,

  // binary search over eth_getCode, 2026-09-22 via base-mainnet.public.blastapi.io (archive);
  // re-run through find-deploy-blocks once BASE has a chain config
  deployBlock: 2_631_214n,
};
