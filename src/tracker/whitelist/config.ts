import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import { MANUAL_SOURCE_ID } from "@/sources/types";
import type { WhitelistConfig } from "./manager";

const HOUR = 3_600_000;

/**
 * The whitelist settings every chain starts from.
 *
 *  - 24h grace: long enough that an exchange delisting-and-relisting a network during maintenance
 *    causes no promote/demote flapping.
 *  - 30% mass-removal guard for API-fed sources, where a sudden large removal means a broken
 *    response far more often than a real delisting wave.
 *  - THE MANUAL SOURCE IS EXEMPT (threshold 1 = never held). Its list is a dozen hand-edited
 *    entries: removing 2 of 5 is a decision, not an outage, and holding it would just teach the
 *    operator to reach for `force`.
 *
 * A source must be listed under `sources` to run at all — enabling one is config, not code.
 */
export function defaultWhitelistConfig(chain: ChainConfig): WhitelistConfig {
  return {
    chain: chain.chain,
    wrappedNative: chain.wrappedNative.address.toLowerCase() as Address,
    gracePeriodMs: 24 * HOUR,
    massRemovalThreshold: 0.3,
    sources: {
      [MANUAL_SOURCE_ID]: { enabled: true, massRemovalThreshold: 1 },
    },
  };
}
