import type { Address } from "viem";
import type { V3Deployment } from "../../core/types";
import type { V3Protocol } from "../protocol";
import { deriveV3PoolAddress } from "../create2";

import {
  UNISWAP_V3_NPM_ABI,
  UNISWAP_V3_SLOT0_ABI,
  UNISWAP_V3_QUOTER_ABI,
  UNISWAP_V3_ROUTER_ABI,
  UNISWAP_V3_SWAP_EVENT,
  UNISWAP_V3_MINT_EVENT,
  UNISWAP_V3_BURN_EVENT,
  UNISWAP_V3_POOL_CREATED_EVENT,
  UNISWAP_V3_INITIALIZE_EVENT,
} from "./abi";

import { decodeUniswapV3Burn, decodeUniswapV3Mint, decodeUniswapV3PoolCreated, decodeUniswapV3Swap } from "./events";
import { UNISWAP_V3_ARBITRUM } from "./chains/arbitrum";
import { UNISWAP_V3_BASE } from "./chains/base";
import { UNISWAP_V3_BSC } from "./chains/bsc";
import { UNISWAP_V3_POLYGON } from "./chains/polygon";
import { UNISWAP_V3_ETH } from "./chains/ethereum";
import { UNISWAP_V3_ROBINHOOD } from "./chains/robinhood";

/**
 * Tier → tickSpacing, read from `factory.feeAmountTickSpacing` on ETH. BASE enables three more
 * tiers and carries its own table (`chains/base.ts`).
 * 2500 is deliberately absent: the factory returns 0 for it, because 0.25% is a PancakeSwap tier.
 */
const TICK_SPACING: Record<number, number> = {
  100: 1,
  500: 10,
  3000: 60,
  10000: 200,
};

export const UNISWAP_V3: V3Protocol = {
  id: "uniswap",
  poolKeyKind: "fee",
  poolKeys: [100, 500, 3000, 10000],
  feeIsDynamic: false,
  // The fee IS the pool key here and the pool stores it as an immutable — `UniswapV3Pool` has no
  // setter for it and the factory writes it once, at deploy. Verified per pool at admission all the
  // same: `fee()` must be an enabled tier AND agree with the pool's own `tickSpacing()`.
  feeMutability: "immutable",

  tickSpacingFor(poolKey) {
    const spacing = TICK_SPACING[poolKey];
    if (!spacing) {
      throw new Error(
        `uniswap v3 has no ${poolKey} tier (enabled: ${Object.keys(TICK_SPACING).join(", ")}). ` +
          `2500 is a PancakeSwap tier — factory.feeAmountTickSpacing(2500) returns 0 here.`,
      );
    }
    return spacing;
  },

  slot0Abi: UNISWAP_V3_SLOT0_ABI,
  protocolFeeInSlot0: true,

  /**
   * Uniswap packs TWO uint4 DENOMINATORS into a uint8 `feeProtocol`: the LOW nibble applies to
   * token0-input swaps, the HIGH nibble to token1, and 0 means no protocol fee on that side.
   * Measured 68 = 0x44 = (4, 4) = 1/4 = 25% on the BASE and ETH WETH/USDC 0.05% pools.
   *
   * Note 68 decoded under Pancake's uint16/10000 rules reads as 0.68% — plausible, and wrong by 37x.
   */
  decodeProtocolFees(rawSlot0) {
    const raw = rawSlot0[5];
    if (raw === undefined || raw === null) {
      throw new Error(
        "uniswap decodeProtocolFees: slot0[5] is missing — the shared head-only V3_POOL_ABI was used " +
          "instead of slot0Abi. Decoding that as a number silently yields a 0% protocol fee.",
      );
    }
    const feeProtocol = Number(raw);
    if (!Number.isFinite(feeProtocol)) {
      throw new Error(
        `uniswap decodeProtocolFees: slot0[5] is not numeric (got ${String(raw)})`,
      );
    }
    const lo = feeProtocol % 16;
    const hi = Math.floor(feeProtocol / 16) % 16;
    return { token0: lo === 0 ? 0 : 1 / lo, token1: hi === 0 ? 0 : 1 / hi };
  },

  routerKind: "swap-router-02",

  poolAddress(
    deployment: V3Deployment,
    tokenA: Address,
    tokenB: Address,
    poolKey: number,
  ): Address {
    return deriveV3PoolAddress(deployment, tokenA, tokenB, poolKey, "fee");
  },

  abis: {
    npm: UNISWAP_V3_NPM_ABI,
    router: UNISWAP_V3_ROUTER_ABI,
    quoter: UNISWAP_V3_QUOTER_ABI,
  },

  events: {
    poolCreated: UNISWAP_V3_POOL_CREATED_EVENT,
    initialize: UNISWAP_V3_INITIALIZE_EVENT,
    swap: UNISWAP_V3_SWAP_EVENT,
    mint: UNISWAP_V3_MINT_EVENT,
    burn: UNISWAP_V3_BURN_EVENT,
  },
  decodePoolCreated: decodeUniswapV3PoolCreated,
  poolEventDecoders: { swap: decodeUniswapV3Swap, mint: decodeUniswapV3Mint, burn: decodeUniswapV3Burn },

  chains: {
    ETH: [UNISWAP_V3_ETH],
    ROBINHOOD: [UNISWAP_V3_ROBINHOOD],
    BASE: [UNISWAP_V3_BASE],
    BSC: [UNISWAP_V3_BSC],
    POLYGON: [UNISWAP_V3_POLYGON],
    ARBITRUM: [UNISWAP_V3_ARBITRUM],
  },
};
