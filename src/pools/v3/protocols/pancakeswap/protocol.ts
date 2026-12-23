import type { Address } from "viem";
import type { V3Deployment } from "../../core/types";
import { deriveV3PoolAddress } from "../create2";
import type { V3Protocol } from "../protocol";
import {
  UNISWAP_V3_BURN_EVENT,
  UNISWAP_V3_INITIALIZE_EVENT,
  UNISWAP_V3_MINT_EVENT,
  UNISWAP_V3_NPM_ABI,
  UNISWAP_V3_POOL_CREATED_EVENT,
  UNISWAP_V3_QUOTER_ABI,
  UNISWAP_V3_ROUTER_ABI,
} from "../uniswap/abi";
import { decodeUniswapV3Burn, decodeUniswapV3Mint, decodeUniswapV3PoolCreated } from "../uniswap/events";
import { PANCAKE_V3_SLOT0_ABI, PANCAKE_V3_SWAP_EVENT } from "./abi";
import { PANCAKESWAP_V3_ARBITRUM } from "./chains/arbitrum";
import { PANCAKESWAP_V3_BASE } from "./chains/base";
import { PANCAKESWAP_V3_BSC } from "./chains/bsc";
import { PANCAKESWAP_V3_ETH } from "./chains/ethereum";
import { decodePancakeV3Swap } from "./events";

/** Tier → tickSpacing, read from `factory.feeAmountTickSpacing` on ETH. 3000 is Uniswap's; Pancake's mid tier is 2500. */
const TICK_SPACING: Record<number, number> = {
  100: 1,
  500: 10,
  2500: 50,
  10000: 200,
};

export const PANCAKESWAP_V3: V3Protocol = {
  id: "pancakeswap",
  poolKeyKind: "fee",
  poolKeys: [100, 500, 2500, 10000],
  feeIsDynamic: false,
  // `PancakeV3Pool.fee` is an immutable, as Uniswap's
  feeMutability: "immutable",

  tickSpacingFor(poolKey) {
    const spacing = TICK_SPACING[poolKey];
    if (!spacing) {
      throw new Error(
        `pancakeswap v3 has no ${poolKey} tier (enabled: ${Object.keys(TICK_SPACING).join(", ")}). ` +
          `3000 is a Uniswap tier — factory.feeAmountTickSpacing(3000) returns 0 here.`,
      );
    }
    return spacing;
  },

  slot0Abi: PANCAKE_V3_SLOT0_ABI,
  protocolFeeInSlot0: true,

  /**
   * Two uint16 shares of 10,000 in a uint32: the LOW half applies to token0-input swaps, the HIGH half
   * to token1. Measured 78,644,400 = (1200, 1200) = 12% on the ETH pools. Read with Uniswap's uint4
   * denominators it would be nonsense, which is why each fork decodes its own.
   */
  decodeProtocolFees(rawSlot0) {
    const raw = rawSlot0[5];
    if (raw === undefined || raw === null) {
      throw new Error(
        "pancakeswap decodeProtocolFees: slot0[5] is missing — the shared head-only V3_POOL_ABI was used " +
          "instead of slot0Abi. Decoding that as a number silently yields a 0% protocol fee.",
      );
    }
    const feeProtocol = Number(raw);
    if (!Number.isFinite(feeProtocol)) {
      throw new Error(`pancakeswap decodeProtocolFees: slot0[5] is not numeric (got ${String(raw)})`);
    }
    return { token0: (feeProtocol & 0xffff) / 10_000, token1: (feeProtocol >>> 16) / 10_000 };
  },

  routerKind: "swap-router-02",

  /** `deriveV3PoolAddress` CREATE2s from `deployment.deployer`, Pancake's PoolDeployer. */
  poolAddress(deployment: V3Deployment, tokenA: Address, tokenB: Address, poolKey: number): Address {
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
    swap: PANCAKE_V3_SWAP_EVENT,
    mint: UNISWAP_V3_MINT_EVENT,
    burn: UNISWAP_V3_BURN_EVENT,
  },
  decodePoolCreated: decodeUniswapV3PoolCreated,
  poolEventDecoders: { swap: decodePancakeV3Swap, mint: decodeUniswapV3Mint, burn: decodeUniswapV3Burn },

  chains: {
    ETH: [PANCAKESWAP_V3_ETH],
    BASE: [PANCAKESWAP_V3_BASE],
    BSC: [PANCAKESWAP_V3_BSC],
    ARBITRUM: [PANCAKESWAP_V3_ARBITRUM],
  },
};
