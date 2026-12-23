import type { V4Protocol } from "../protocol";

import { UNISWAP_V4_ARBITRUM } from "./chains/arbitrum";
import { UNISWAP_V4_BASE } from "./chains/base";
import { UNISWAP_V4_BSC } from "./chains/bsc";
import { UNISWAP_V4_POLYGON } from "./chains/polygon";
import { UNISWAP_V4_ETH } from "./chains/ethereum";
import { UNISWAP_V4_ROBINHOOD } from "./chains/robinhood";

/**
 * Uniswap v4 proper — one PoolManager singleton per chain, StateView as the read lens, the
 * official posm and V4Quoter as periphery. Every address is verified in its chain file's header
 * and re-checked by the conformance suite.
 */
export const UNISWAP_V4: V4Protocol = {
  id: "uniswap",

  chains: {
    ETH: [UNISWAP_V4_ETH],
    ROBINHOOD: [UNISWAP_V4_ROBINHOOD],
    BASE: [UNISWAP_V4_BASE],
    BSC: [UNISWAP_V4_BSC],
    POLYGON: [UNISWAP_V4_POLYGON],
    ARBITRUM: [UNISWAP_V4_ARBITRUM],
  },
};
