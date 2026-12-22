import type { Address } from "viem";
import type { V2Deployment } from "../../core/types";
import type { V2Protocol } from "../protocol";
import { deriveSolidlyPoolAddress } from "../create2";
import { AERODROME_POOL_CREATED_EVENT, AERODROME_SWAP_EVENT, AERODROME_SYNC_EVENT } from "./abi";
import { AERODROME_V2_BASE } from "./chains/base";
import { decodeAerodromePoolCreated } from "./events";

/**
 * Aerodrome's v2 pools: a Solidly fork, so every field of `V2Protocol` differs from Uniswap's.
 * One token pair has up to two pools, a volatile one (`x·y=k`) and a stable one (`x³y+y³x=k`),
 * told apart by the `stable` byte in the CREATE2 salt.
 */
export const AERODROME_V2: V2Protocol = {
  id: "aerodrome",
  flavor: "solidly",
  countMethod: "allPoolsLength",
  creationPoolIdArg: "pool",

  /**
   * `factory.getFee(pool, stable)`, in bips. Measured 2026-12-18 on 12 pools: 5, 30, 100 and 200;
   * the defaults (`stableFee` 5, `volatileFee` 30) apply to the 8 with no custom fee. No fee
   * moved in a week, and the factory logged nothing in 100,000 blocks.
   */
  fee: { kind: "factory-getFee" },

  events: { swap: AERODROME_SWAP_EVENT, sync: AERODROME_SYNC_EVENT, pairCreated: AERODROME_POOL_CREATED_EVENT },

  decodePairCreated(log, event = AERODROME_POOL_CREATED_EVENT) {
    const { token0, token1, stable, pool, poolCount } = decodeAerodromePoolCreated(log, event);
    return { token0, token1, stable, pool, pairCount: poolCount };
  },

  /** No default for `stable`: leaving it out would name the volatile pool, a real pool with another price. */
  pairAddress(deployment: V2Deployment, tokenA: Address, tokenB: Address, stable?: boolean): Address {
    if (stable === undefined) throw new Error("An Aerodrome pool's address needs its stable flag");
    return deriveSolidlyPoolAddress(deployment, tokenA, tokenB, stable);
  },

  chains: { BASE: AERODROME_V2_BASE },
};
