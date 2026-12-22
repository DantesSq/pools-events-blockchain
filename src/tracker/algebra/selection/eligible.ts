import { algebraVenueBySourceId } from "@/pools/algebra/protocols/registry";
import type { NormalizedChain } from "@/types/chains";
import { bandWidth } from "../../clmm/band-width";
import type { TokenPairPool } from "../../db/repositories/pools";
import type { PoolId } from "../../state/undo-journal";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import type { AlgebraSnapshotRequest } from "../snapshot";

/**
 * The Algebra tracking rule: a registry pool of a registered Algebra factory whose both tokens are
 * whitelisted and that is not on the ban list. Fees and tickSpacing are mutable on Algebra pools,
 * so they are read live during snapshotting and tracked via state events; the publisher enforces
 * the 50% fee cap (`underFeeCap`) on both `feeZto` and `feeOtz`.
 */
export function selectAlgebraEligible(
  pools: Iterable<TokenPairPool>,
  whitelist: EffectiveWhitelist,
  chain: NormalizedChain,
  banned: ReadonlySet<string> = new Set(),
): Map<PoolId, AlgebraSnapshotRequest> {
  const eligible = new Map<PoolId, AlgebraSnapshotRequest>();
  for (const pool of pools) {
    const token0 = whitelist.tokens.get(pool.token0);
    const token1 = whitelist.tokens.get(pool.token1);
    if (!token0 || !token1) continue;
    if (banned.has(pool.poolId)) continue;
    const venue = algebraVenueBySourceId(chain, pool.sourceAddress);
    if (!venue) continue;
    eligible.set(pool.poolId, {
      poolId: pool.poolId,
      variant: venue.protocol.variant,
      band: bandWidth(token0, token1),
    });
  }
  return eligible;
}
