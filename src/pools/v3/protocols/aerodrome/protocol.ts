import type { Address } from "viem";
import type { V3Deployment } from "../../core/types";
import { deriveV3PoolAddress } from "../create2";
import type { V3Protocol } from "../protocol";
import { UNISWAP_V3_BURN_EVENT, UNISWAP_V3_INITIALIZE_EVENT, UNISWAP_V3_MINT_EVENT, UNISWAP_V3_SWAP_EVENT } from "../uniswap/abi";
import { decodeUniswapV3Burn, decodeUniswapV3Mint, decodeUniswapV3Swap } from "../uniswap/events";
import { SLIPSTREAM_NPM_ABI, SLIPSTREAM_POOL_CREATED_EVENT, SLIPSTREAM_QUOTER_ABI, SLIPSTREAM_ROUTER_ABI, SLIPSTREAM_SLOT0_ABI } from "./abi";
import { AERODROME_SLIPSTREAM_BASE_1, AERODROME_SLIPSTREAM_BASE_2, AERODROME_SLIPSTREAM_BASE_3, AERODROME_SLIPSTREAM_BASE_4 } from "./chains/base";
import { decodeSlipstreamPoolCreated } from "./events";
import { SLIPSTREAM_MOVING_FEES } from "./moving-fees";

/** Uniswap's bound on a tick spacing, which its tick bitmap needs. Slipstream's own bound was not read. */
const MAX_TICK_SPACING = 16_383;

/**
 * Aerodrome's concentrated-liquidity pools (its v2 pools are `pools/v2/protocols/aerodrome`). A
 * Uniswap v3 fork in its maths and its pool events, and different in three ways: a pool is keyed by
 * its tick spacing, it is an ERC-1167 clone, and its fee is whatever the factory's fee module
 * (`fees.ts`) or, on the fourth factory, the pool's swap hook (`hook-fees.ts`) answers at that block.
 */
export const AERODROME_SLIPSTREAM: V3Protocol = {
  id: "aerodrome",
  poolKeyKind: "tickSpacing",
  /** What Base's four factories had enabled between them on 2026-12-27. Not a limit: see `tickSpacingFor`. */
  poolKeys: [1, 10, 50, 80, 100, 150, 200, 250, 500, 2000],
  feeIsDynamic: true,
  feeMutability: "mutable",
  feeReadMethod: "fee",
  movingFees: SLIPSTREAM_MOVING_FEES,

  /**
   * Any spacing, because a factory's owner enables new ones (the third gained 80 and 150 between
   * August and December 2026) and a table would stop discovery at the first pool of a new one.
   * That a pool is the factory's own is proven by its address, not by its spacing.
   */
  tickSpacingFor(poolKey) {
    if (!Number.isInteger(poolKey) || poolKey < 1 || poolKey > MAX_TICK_SPACING) {
      throw new Error(`aerodrome slipstream has no tick spacing ${poolKey}: a pool's key is its spacing, not a fee`);
    }
    return poolKey;
  },

  slot0Abi: SLIPSTREAM_SLOT0_ABI,
  protocolFeeInSlot0: false,

  decodeProtocolFees() {
    throw new Error("aerodrome slipstream keeps no protocol fee in slot0: its sixth word is `unlocked`");
  },

  routerKind: "swap-router",

  poolAddress(deployment: V3Deployment, tokenA: Address, tokenB: Address, poolKey: number): Address {
    return deriveV3PoolAddress(deployment, tokenA, tokenB, poolKey, "tickSpacing");
  },

  abis: {
    npm: SLIPSTREAM_NPM_ABI,
    router: SLIPSTREAM_ROUTER_ABI,
    quoter: SLIPSTREAM_QUOTER_ABI,
  },

  events: {
    poolCreated: SLIPSTREAM_POOL_CREATED_EVENT,
    initialize: UNISWAP_V3_INITIALIZE_EVENT,
    swap: UNISWAP_V3_SWAP_EVENT,
    mint: UNISWAP_V3_MINT_EVENT,
    burn: UNISWAP_V3_BURN_EVENT,
  },
  decodePoolCreated: decodeSlipstreamPoolCreated,
  poolEventDecoders: { swap: decodeUniswapV3Swap, mint: decodeUniswapV3Mint, burn: decodeUniswapV3Burn },

  chains: {
    BASE: [AERODROME_SLIPSTREAM_BASE_1, AERODROME_SLIPSTREAM_BASE_2, AERODROME_SLIPSTREAM_BASE_3, AERODROME_SLIPSTREAM_BASE_4],
  },
};
