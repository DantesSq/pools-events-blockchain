import { v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import type { NormalizedChain } from "@/types/chains";
import { bandWidth } from "../../clmm/band-width";
import { underFeeCap } from "../../clmm/fee-cap";
import type { TokenPairPool } from "../../db/repositories/pools";
import type { PoolId } from "../../state/undo-journal";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import type { V3SnapshotRequest } from "../snapshot";

/**
 * The v3 tracking rule: a registry pool of a registered v3 factory whose both tokens are
 * whitelisted. For immutable-fee forks, the registry's fee must be present and under 50% (D60).
 * For mutable-fee forks (e.g. Ramses V2/V3 CL), `V3PoolFees` polls the live fee and the publisher
 * withholds the record until a valid fee under the cap is read. Unclassified forks stay excluded.
 * `banned` are the ban list's pools (D65), which nobody can trade.
 */
export function selectV3Eligible(
  pools: Iterable<TokenPairPool>,
  whitelist: EffectiveWhitelist,
  chain: NormalizedChain,
  banned: ReadonlySet<string> = new Set(),
): Map<PoolId, V3SnapshotRequest> {
  const eligible = new Map<PoolId, V3SnapshotRequest>();
  for (const pool of pools) {
    const token0 = whitelist.tokens.get(pool.token0);
    const token1 = whitelist.tokens.get(pool.token1);
    if (!token0 || !token1 || pool.tickSpacing === null) continue;
    if (banned.has(pool.poolId)) continue;
    const venue = v3VenueBySourceId(chain, pool.sourceAddress);
    if (!venue || venue.protocol.feeMutability === "unclassified") continue;
    if (venue.protocol.feeMutability === "immutable") {
      if (pool.fee === null || !underFeeCap(pool.fee)) continue;
    }
    // unlike v4, no native/wrapped rule: v3 pools hold ERC-20s only, so never the native currency
    eligible.set(pool.poolId, {
      poolId: pool.poolId,
      tickSpacing: pool.tickSpacing,
      fee: pool.fee ?? 0,
      band: bandWidth(token0, token1),
    });
  }
  return eligible;
}
