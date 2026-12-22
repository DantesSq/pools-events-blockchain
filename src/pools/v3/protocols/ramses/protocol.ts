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
  UNISWAP_V3_SLOT0_ABI,
  UNISWAP_V3_SWAP_EVENT,
} from "../uniswap/abi";
import { decodeUniswapV3Burn, decodeUniswapV3Mint, decodeUniswapV3PoolCreated, decodeUniswapV3Swap } from "../uniswap/events";
import { RAMSES_V3_SLOT0_ABI } from "./abi";
import { RAMSES_V2_CL_ARBITRUM, RAMSES_V3_ARBITRUM } from "./chains/arbitrum";
import { decodeRamsesV3PoolCreated } from "./events";

/** Ramses V2 CL (`0xAA2c…edF8`) fee tiers → tickSpacing (verified from `FeeAmountEnabled` logs + `feeAmountTickSpacing`). */
const V2_CL_TICK_SPACING: Record<number, number> = {
  50: 1,
  100: 1,
  250: 5,
  500: 10,
  3000: 60,
  10000: 200,
};

/** Ramses V3 CL (`0xd001…d28b`) enabled tick spacings (keyed directly by `int24 tickSpacing`). */
const V3_CL_TICK_SPACINGS = [1, 5, 10, 50, 100] as const;

/**
 * Ramses V2 CL: fee-keyed UniV3 fork whose pools can mutate their live swap fee via `currentFee()`
 * (116/409 Arbitrum pools differ from their initial `fee()` tier). Shares Uniswap's `Swap`, `Mint`,
 * and `Burn` event decoders directly (`v3StateEvents`).
 */
export const RAMSES_V2_CL: V3Protocol = {
  id: "ramses-v2",
  poolKeyKind: "fee",
  poolKeys: [50, 100, 250, 500, 3000, 10000],
  feeIsDynamic: false,
  feeMutability: "mutable",
  feeReadMethod: "currentFee",

  tickSpacingFor(poolKey) {
    const spacing = V2_CL_TICK_SPACING[poolKey];
    if (!spacing) {
      throw new Error(`ramses-v2 v3 has no ${poolKey} tier (enabled: ${Object.keys(V2_CL_TICK_SPACING).join(", ")})`);
    }
    return spacing;
  },

  slot0Abi: UNISWAP_V3_SLOT0_ABI,
  protocolFeeInSlot0: true,

  /** Ramses V2 CL stores two uint4 fields in `slot0[5]` (low nibble token0, high nibble token1, percentage of fee in tenths). */
  decodeProtocolFees(rawSlot0) {
    const raw = rawSlot0[5];
    if (raw === undefined || raw === null) {
      throw new Error("ramses-v2 decodeProtocolFees: slot0[5] is missing");
    }
    const feeProtocol = Number(raw);
    if (!Number.isFinite(feeProtocol)) {
      throw new Error(`ramses-v2 decodeProtocolFees: slot0[5] is not numeric (got ${String(raw)})`);
    }
    const lo = feeProtocol & 0x0f;
    const hi = (feeProtocol >>> 4) & 0x0f;
    return { token0: lo / 10, token1: hi / 10 };
  },

  routerKind: "swap-router",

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
    swap: UNISWAP_V3_SWAP_EVENT,
    mint: UNISWAP_V3_MINT_EVENT,
    burn: UNISWAP_V3_BURN_EVENT,
  },
  decodePoolCreated: decodeUniswapV3PoolCreated,
  poolEventDecoders: { swap: decodeUniswapV3Swap, mint: decodeUniswapV3Mint, burn: decodeUniswapV3Burn },

  chains: {
    ARBITRUM: [RAMSES_V2_CL_ARBITRUM],
  },
};

/**
 * Ramses V3 CL: tickSpacing-keyed UniV3 fork deployed via `RamsesV3PoolDeployer` whose pools
 * mutate their live swap fee directly in `pool.fee()` (15/50 Arbitrum pools differ from creation).
 */
export const RAMSES_V3: V3Protocol = {
  id: "ramses",
  poolKeyKind: "tickSpacing",
  poolKeys: V3_CL_TICK_SPACINGS,
  feeIsDynamic: true,
  feeMutability: "mutable",
  feeReadMethod: "fee",

  tickSpacingFor(poolKey) {
    if (!(V3_CL_TICK_SPACINGS as readonly number[]).includes(poolKey)) {
      throw new Error(`ramses v3 has no tickSpacing ${poolKey} (enabled: ${V3_CL_TICK_SPACINGS.join(", ")})`);
    }
    return poolKey;
  },

  slot0Abi: RAMSES_V3_SLOT0_ABI,
  protocolFeeInSlot0: true,

  /** Ramses V3 CL stores `uint24 feeProtocol` in `slot0[5]` (measured `50000`, out of 100,000 = 50% of swap fee). */
  decodeProtocolFees(rawSlot0) {
    const raw = rawSlot0[5];
    if (raw === undefined || raw === null) {
      throw new Error("ramses v3 decodeProtocolFees: slot0[5] is missing");
    }
    const feeProtocol = Number(raw);
    if (!Number.isFinite(feeProtocol)) {
      throw new Error(`ramses v3 decodeProtocolFees: slot0[5] is not numeric (got ${String(raw)})`);
    }
    const share = feeProtocol / 100_000;
    return { token0: share, token1: share };
  },

  routerKind: "swap-router-02",

  poolAddress(deployment: V3Deployment, tokenA: Address, tokenB: Address, poolKey: number): Address {
    return deriveV3PoolAddress(deployment, tokenA, tokenB, poolKey, "tickSpacing");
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
  decodePoolCreated: decodeRamsesV3PoolCreated,
  poolEventDecoders: { swap: decodeUniswapV3Swap, mint: decodeUniswapV3Mint, burn: decodeUniswapV3Burn },

  chains: {
    ARBITRUM: [RAMSES_V3_ARBITRUM],
  },
};
