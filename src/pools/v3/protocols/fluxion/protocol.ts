import type { V3Protocol } from "../protocol";
import { SUSHISWAP_V3_ROUTER_ABI } from "../sushiswap/abi";
import { UNISWAP_V3 } from "../uniswap/protocol";
import { FLUXION_V3_MANTLE } from "./chains/mantle";

/**
 * Uniswap v3's code under another factory, so its `slot0`, events and decoders are Uniswap's own
 * objects: forks that share a topic0 must share its decoder (`v3StateEvents`). Fluxion's own are
 * the router, the original SwapRouter where Uniswap's is SwapRouter02, and the tiers, which its
 * deployment narrows to three (`chains/mantle.ts`).
 */
export const FLUXION_V3: V3Protocol = {
  ...UNISWAP_V3,
  id: "fluxion",
  routerKind: "swap-router",
  abis: { ...UNISWAP_V3.abis, router: SUSHISWAP_V3_ROUTER_ABI },
  chains: {
    MANTLE: [FLUXION_V3_MANTLE],
  },
};
