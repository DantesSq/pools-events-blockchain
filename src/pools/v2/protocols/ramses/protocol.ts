import type { Address } from "viem";
import type { V2Deployment } from "../../core/types";
import { deriveSolidlyPoolAddress, deriveSolidlyPoolAddressWithHash } from "../create2";
import type { V2Protocol } from "../protocol";
import { RAMSES_V2_PAIR_CREATED_EVENT, RAMSES_V2_SWAP_EVENT, RAMSES_V2_SYNC_EVENT } from "./abi";
import { RAMSES_V2_ARBITRUM } from "./chains/arbitrum";
import { decodeRamsesPairCreated } from "./events";

/**
 * Ramses V2 (classic Solidly v1): volatile `x·y=k` (fee pre-deducted) + Solidly v1 stable
 * `x³y+y³x=k`, `allPairsLength`, non-indexed `stable` in `PairCreated`, `factory.pairFee(pair)`,
 * and multiple historical `pairCodeHash`es from factory upgrades.
 */
export const RAMSES_V2: V2Protocol = {
  id: "ramses",
  flavor: "solidly",
  countMethod: "allPairsLength",
  creationPoolIdArg: "pair",
  fee: { kind: "factory-pairFee" },
  events: { swap: RAMSES_V2_SWAP_EVENT, sync: RAMSES_V2_SYNC_EVENT, pairCreated: RAMSES_V2_PAIR_CREATED_EVENT },
  decodePairCreated: decodeRamsesPairCreated,

  pairAddress(deployment: V2Deployment, tokenA: Address, tokenB: Address, stable?: boolean): Address {
    if (stable === undefined) throw new Error("A Ramses V2 pool's address needs its stable flag");
    return deriveSolidlyPoolAddress(deployment, tokenA, tokenB, stable);
  },

  matchesPairAddress(deployment: V2Deployment, tokenA: Address, tokenB: Address, pool: Address, stable?: boolean): boolean {
    if (stable === undefined) throw new Error("A Ramses V2 pool's address check needs its stable flag");
    const wanted = pool.toLowerCase();
    const hashes = [deployment.initCodeHash, ...(deployment.historicalInitCodeHashes ?? [])];
    return hashes.some((hash) => deriveSolidlyPoolAddressWithHash(deployment.factory, hash, tokenA, tokenB, stable).toLowerCase() === wanted);
  },

  chains: { ARBITRUM: RAMSES_V2_ARBITRUM },
};
