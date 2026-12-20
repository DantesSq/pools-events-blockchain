import type { Address } from "viem";
import type { V2Deployment } from "../../core/types";
import type { V2Protocol } from "../protocol";
import { deriveV2PairAddress } from "../create2";
import { UNIV2_PAIR_CREATED_EVENT, UNIV2_SWAP_EVENT, UNIV2_SYNC_EVENT } from "../univ2-abi";
import { PANCAKE_V2_ARBITRUM } from "./chains/arbitrum";
import { PANCAKE_V2_ETH } from "./chains/ethereum";

/**
 * PancakeSwap v2.
 *
 * The v3 layer needs a whole `pancakeswap/abi.ts` for its divergent `Swap` event and widened
 * `feeProtocol`; v2 needs none of that, because Pancake's v2 pair and router are verbatim UniswapV2.
 * The only thing that actually differs is the fee — and the init code hash, which differs even
 * BETWEEN Pancake's own chains (see `chains/eth.ts`).
 */
export const PANCAKESWAP_V2: V2Protocol = {
  id: "pancakeswap",
  flavor: "univ2",

  /**
   * 0.25%, written in the pair as `9975/10000` rather than Uniswap's `997/1000`.
   *
   * The denominators differ but the value does not lose anything in translation: scaling both parts
   * of `997/1000` by 10 gives `9970/10000`, and integer division is invariant under that. Matches
   * `dex-registry.ts` (`pancakeswap.cpmm.feeBps = 25`) and re-derived against `getAmountsOut` on
   * both chains, at five sizes each, exactly.
   */
  fee: { kind: "static", bps: 25 },

  events: { swap: UNIV2_SWAP_EVENT, sync: UNIV2_SYNC_EVENT, pairCreated: UNIV2_PAIR_CREATED_EVENT },

  pairAddress(deployment: V2Deployment, tokenA: Address, tokenB: Address): Address {
    return deriveV2PairAddress(deployment, tokenA, tokenB);
  },

  chains: { ETH: PANCAKE_V2_ETH, ARBITRUM: PANCAKE_V2_ARBITRUM },
};
