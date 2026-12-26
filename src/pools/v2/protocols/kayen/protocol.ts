import type { Address } from "viem";
import type { V2Deployment } from "../../core/types";
import type { V2Protocol } from "../protocol";
import { deriveV2PairAddress } from "../create2";
import { UNIV2_PAIR_CREATED_EVENT, UNIV2_SWAP_EVENT, UNIV2_SYNC_EVENT } from "../univ2-abi";
import { KAYEN_V2_CHZ } from "./chains/chiliz";

/**
 * Kayen v2: Uniswap v2's pair under another factory, with a pair code hash of its own.
 *
 * Kayen's pages speak of a fee that depends on the direction and of a stable curve. Neither shows
 * on the pairs measured (`chains/chiliz.ts`): the router's quotes are the constant product at 0.30%.
 */
export const KAYEN_V2: V2Protocol = {
  id: "kayen",
  flavor: "univ2",

  /** 0.30%, measured against the router's `getAmountsOut` on two pairs (`chains/chiliz.ts`). */
  fee: { kind: "static", bps: 30 },

  events: { swap: UNIV2_SWAP_EVENT, sync: UNIV2_SYNC_EVENT, pairCreated: UNIV2_PAIR_CREATED_EVENT },

  pairAddress(deployment: V2Deployment, tokenA: Address, tokenB: Address): Address {
    return deriveV2PairAddress(deployment, tokenA, tokenB);
  },

  chains: { CHZ: KAYEN_V2_CHZ },
};
