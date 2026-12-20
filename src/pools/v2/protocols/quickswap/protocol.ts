import type { Address } from "viem";
import type { V2Deployment } from "../../core/types";
import type { V2Protocol } from "../protocol";
import { deriveV2PairAddress } from "../create2";
import { UNIV2_PAIR_CREATED_EVENT, UNIV2_SWAP_EVENT, UNIV2_SYNC_EVENT } from "../univ2-abi";
import { QUICKSWAP_V2_POLYGON } from "./chains/polygon";

/**
 * QuickSwap v2: Uniswap v2's pair under another factory, with Uniswap's own init code hash.
 *
 * Only this one. QuickSwap's v3 and v4 are Algebra pools, with a fee that moves and one pool a
 * pair, and are not read by anything here.
 */
export const QUICKSWAP_V2: V2Protocol = {
  id: "quickswap",
  flavor: "univ2",

  /** 0.30%, measured against the router's `getAmountsOut` on three pairs (`chains/polygon.ts`). */
  fee: { kind: "static", bps: 30 },

  events: { swap: UNIV2_SWAP_EVENT, sync: UNIV2_SYNC_EVENT, pairCreated: UNIV2_PAIR_CREATED_EVENT },

  pairAddress(deployment: V2Deployment, tokenA: Address, tokenB: Address): Address {
    return deriveV2PairAddress(deployment, tokenA, tokenB);
  },

  chains: { POLYGON: QUICKSWAP_V2_POLYGON },
};
