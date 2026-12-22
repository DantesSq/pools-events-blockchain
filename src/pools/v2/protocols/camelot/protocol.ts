import type { V2Protocol } from "../protocol";
import { deriveV2PairAddress } from "../create2";
import { UNIV2_PAIR_CREATED_EVENT, UNIV2_SWAP_EVENT, UNIV2_SYNC_EVENT } from "../univ2-abi";
import { CAMELOT_V2_ARBITRUM } from "./chains/arbitrum";

/**
 * Camelot V2: single pair per token pair with canonical UniV2 CREATE2 & events, but per-pair
 * `stableSwap()` curve selection and directional fees (`token0FeePercent`/`token1FeePercent` out
 * of 100,000) polled via `FactoryFees`.
 */
export const CAMELOT_V2: V2Protocol = {
  id: "camelot",
  flavor: "camelot",
  countMethod: "allPairsLength",
  creationPoolIdArg: "pair",
  fee: { kind: "pair-camelot" },
  events: { swap: UNIV2_SWAP_EVENT, sync: UNIV2_SYNC_EVENT, pairCreated: UNIV2_PAIR_CREATED_EVENT },
  pairAddress: deriveV2PairAddress,
  chains: { ARBITRUM: CAMELOT_V2_ARBITRUM },
};
