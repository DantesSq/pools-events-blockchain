import { PANCAKESWAP_V3 } from "../pancakeswap/protocol";
import type { V3Protocol } from "../protocol";
import { SUSHISWAP_V3_ROUTER_ABI } from "../sushiswap/abi";
import { AGNI_V3_MANTLE } from "./chains/mantle";

/**
 * PancakeSwap v3's code under another factory and deployer, so its tiers, `slot0`, events and
 * decoders are Pancake's own objects: forks that share a topic0 must share its decoder
 * (`v3StateEvents`). Agni's own are the init code hash (`chains/mantle.ts`) and the router, which
 * is the original SwapRouter where Pancake's is SwapRouter02.
 */
export const AGNI_V3: V3Protocol = {
  ...PANCAKESWAP_V3,
  id: "agni",
  routerKind: "swap-router",
  abis: { ...PANCAKESWAP_V3.abis, router: SUSHISWAP_V3_ROUTER_ABI },
  chains: {
    MANTLE: [AGNI_V3_MANTLE],
  },
};
