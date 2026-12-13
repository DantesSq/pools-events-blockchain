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
 * whitelisted, and whose fee is under 50% (D60). Nothing about depth, as for v4 (D37). Only forks
 * whose fee cannot move are tracked, so the registry's tier is the pool's fee; a fork with a moving
 * fee needs its own fee read first. Each pool comes with its tick spacing, fee and band, ready to
 * be read. `banned` are the ban list's pools (D65), which nobody can trade.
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
    if (!token0 || !token1 || pool.tickSpacing === null || pool.fee === null || !underFeeCap(pool.fee)) continue;
    if (banned.has(pool.poolId)) continue;
    if (v3VenueBySourceId(chain, pool.sourceAddress)?.protocol.feeMutability !== "immutable") continue;
    // unlike v4, no native/wrapped rule: v3 pools hold ERC-20s only, so never the native currency
    eligible.set(pool.poolId, { poolId: pool.poolId, tickSpacing: pool.tickSpacing, fee: pool.fee, band: bandWidth(token0, token1) });
  }
  return eligible;
}
