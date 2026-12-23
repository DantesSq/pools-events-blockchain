import type { Address } from "viem";
import type { V2Deployment } from "../../core/types";
import type { V2Protocol } from "../protocol";
import { deriveV2PairAddress } from "../create2";
import { UNIV2_PAIR_CREATED_EVENT, UNIV2_SWAP_EVENT, UNIV2_SYNC_EVENT } from "../univ2-abi";
import { SUSHI_V2_ARBITRUM } from "./chains/arbitrum";
import { SUSHI_V2_BASE } from "./chains/base";
import { SUSHI_V2_BSC } from "./chains/bsc";
import { SUSHI_V2_POLYGON } from "./chains/polygon";
import { SUSHI_V2_ETH } from "./chains/ethereum";

/**
 * SushiSwap v2 — a verbatim UniswapV2 fork, right down to the 0.30% fee.
 *
 * The only thing worth knowing is that its factory spells the init-code-hash getter `pairCodeHash()`
 * where Pancake and ApeSwap use `INIT_CODE_PAIR_HASH()` and Biswap `INIT_CODE_HASH()`. That is
 * `resolve/`'s problem, not the protocol's — all three are declared in `core/abi.ts` and tried in
 * turn.
 */
export const SUSHISWAP_V2: V2Protocol = {
  id: "sushiswap",
  flavor: "univ2",

  /**
   * 0.30%, of which 1/6 goes to xSUSHI when `feeTo` is set. That split affects LP DILUTION on mint,
   * never the swap quote — the trader pays 30 bps either way. Matches `dex-registry.ts`
   * (`sushiswap.cpmm.feeBps = 30`) and re-derived against `getAmountsOut` on all three chains.
   */
  fee: { kind: "static", bps: 30 },

  events: { swap: UNIV2_SWAP_EVENT, sync: UNIV2_SYNC_EVENT, pairCreated: UNIV2_PAIR_CREATED_EVENT },

  pairAddress(deployment: V2Deployment, tokenA: Address, tokenB: Address): Address {
    return deriveV2PairAddress(deployment, tokenA, tokenB);
  },

  chains: { ETH: SUSHI_V2_ETH, BASE: SUSHI_V2_BASE, BSC: SUSHI_V2_BSC, POLYGON: SUSHI_V2_POLYGON, ARBITRUM: SUSHI_V2_ARBITRUM },
};
