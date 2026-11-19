import type { V2PricingState } from "@/pools/v2/core/types";

/**
 * What the tracker holds per v2 pair: exactly what `Sync` reports, stamped with its block. It is
 * the core `V2PricingState` minus what a log cannot carry — `feeBps` comes from the protocol
 * descriptor at publish time and `blockTimestampLast` only from `getReserves()` — so a published
 * record is this plus `feeBps`, and slots straight into `core/cpmm-math`.
 */
export type V2TrackedState = Pick<V2PricingState, "reserve0" | "reserve1" | "blockNumber">;

export type V2SyncEvent = Pick<V2PricingState, "reserve0" | "reserve1">;
