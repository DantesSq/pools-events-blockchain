import type { Address } from "viem";
import type { V2Deployment } from "../../core/types";
import type { V2Protocol } from "../protocol";
import { deriveV2PairAddress } from "../create2";
import { UNIV2_PAIR_CREATED_EVENT, UNIV2_SWAP_EVENT, UNIV2_SYNC_EVENT } from "../univ2-abi";
import { UNISWAP_V2_ETH } from "./chains/ethereum";
import { UNISWAP_V2_ROBINHOOD } from "./chains/robinhood";
import { UNISWAP_V2_BASE } from "./chains/base";
import { UNISWAP_V2_BSC } from "./chains/bsc";
import { UNISWAP_V2_POLYGON } from "./chains/polygon";
import { UNISWAP_V2_ARBITRUM } from "./chains/arbitrum";

/**
 * Uniswap v2 — the reference implementation every other fork in this registry is a copy of.
 *
 * Nothing here diverges from `univ2-abi.ts`, which is the point: this file is what "adding a v2
 * fork" costs when the fork changed nothing but its addresses.
 */
export const UNISWAP_V2: V2Protocol = {
  id: "uniswap",
  flavor: "univ2",

  /**
   * 0.30%, hardcoded in `UniswapV2Pair.swap` as `997/1000` and unchangeable — there is no setter and
   * no per-pair override. Matches `dex-registry.ts` (`uniswap.cpmm.feeBps = 30`) and re-derived
   * against `router.getAmountsOut` on every registered chain by the conformance suite — which is
   * what enrolling a deployment in `chains` below buys.
   */
  fee: { kind: "static", bps: 30 },

  events: { swap: UNIV2_SWAP_EVENT, sync: UNIV2_SYNC_EVENT, pairCreated: UNIV2_PAIR_CREATED_EVENT },

  pairAddress(deployment: V2Deployment, tokenA: Address, tokenB: Address): Address {
    return deriveV2PairAddress(deployment, tokenA, tokenB);
  },

  chains: {
    ETH: UNISWAP_V2_ETH,
    ROBINHOOD: UNISWAP_V2_ROBINHOOD,
    BASE: UNISWAP_V2_BASE,
    BSC: UNISWAP_V2_BSC,
    POLYGON: UNISWAP_V2_POLYGON,
    ARBITRUM: UNISWAP_V2_ARBITRUM,
  },
};
