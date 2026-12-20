import type { V3Protocol } from "../protocol";
import { UNISWAP_V3 } from "../uniswap/protocol";
import { SUSHISWAP_V3_ROUTER_ABI } from "./abi";
import { SUSHISWAP_V3_ARBITRUM } from "./chains/arbitrum";
import { SUSHISWAP_V3_BASE } from "./chains/base";
import { SUSHISWAP_V3_POLYGON } from "./chains/polygon";
import { SUSHISWAP_V3_ETH } from "./chains/ethereum";

/**
 * Uniswap v3's code under another factory, so its tiers, `slot0`, events and decoders are Uniswap's
 * own objects: forks that share a topic0 must share its decoder (`v3StateEvents`).
 */
export const SUSHISWAP_V3: V3Protocol = {
  ...UNISWAP_V3,
  id: "sushiswap",
  routerKind: "swap-router",
  abis: { ...UNISWAP_V3.abis, router: SUSHISWAP_V3_ROUTER_ABI },
  chains: {
    ETH: [SUSHISWAP_V3_ETH],
    BASE: [SUSHISWAP_V3_BASE],
    POLYGON: [SUSHISWAP_V3_POLYGON],
    ARBITRUM: [SUSHISWAP_V3_ARBITRUM],
  },
};
