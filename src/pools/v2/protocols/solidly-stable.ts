import type { Address } from "viem";
import type { V2Venue } from "./registry";

/**
 * Which of a pair's two Solidly pools `pool` is, from its address alone: the `stable` flag is in
 * the CREATE2 salt. Undefined when it is neither, and then nothing may be assumed: the volatile
 * pool is no default, it is another pool with another price.
 */
export function solidlyStableOf(venue: V2Venue, token0: Address, token1: Address, pool: Address): boolean | undefined {
  const address = pool.toLowerCase();
  if (venue.protocol.pairAddress(venue.deployment, token0, token1, false).toLowerCase() === address) return false;
  if (venue.protocol.pairAddress(venue.deployment, token0, token1, true).toLowerCase() === address) return true;
  return undefined;
}
