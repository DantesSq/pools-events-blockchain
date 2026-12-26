import type { V3Protocol } from "../protocol";
import { UNISWAP_V3 } from "../uniswap/protocol";
import { KAYEN_V3_CHZ } from "./chains/chiliz";

/**
 * Uniswap v3's code under another factory, so its tiers, `slot0`, events, decoders and SwapRouter02
 * are Uniswap's own objects: forks that share a topic0 must share its decoder (`v3StateEvents`).
 * Only the init code hash is Kayen's (`chains/chiliz.ts`).
 */
export const KAYEN_V3: V3Protocol = {
  ...UNISWAP_V3,
  id: "kayen",
  chains: {
    CHZ: [KAYEN_V3_CHZ],
  },
};
