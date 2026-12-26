import type { V3Protocol } from "../protocol";
import { SUSHISWAP_V3_ROUTER_ABI } from "../sushiswap/abi";
import { UNISWAP_V3 } from "../uniswap/protocol";
import { KUBLERX_V3_KUB } from "./chains/kub";

/**
 * Uniswap v3's code under another factory, so its tiers, `slot0`, events and decoders are Uniswap's
 * own objects: forks that share a topic0 must share its decoder (`v3StateEvents`). KublerX's own
 * are the init code hash (`chains/kub.ts`) and the router, the original SwapRouter where Uniswap's
 * is SwapRouter02.
 */
export const KUBLERX_V3: V3Protocol = {
  ...UNISWAP_V3,
  id: "kublerx",
  routerKind: "swap-router",
  abis: { ...UNISWAP_V3.abis, router: SUSHISWAP_V3_ROUTER_ABI },
  chains: {
    KUB: [KUBLERX_V3_KUB],
  },
};
