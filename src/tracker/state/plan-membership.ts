import type { TrackedStatus } from "./types";
import type { PoolId } from "./undo-journal";

export type MembershipPlan = { admit: PoolId[]; evict: PoolId[]; resync: PoolId[] };

/**
 * what one update of a stream's pools did; a `failed` pool could not be read and stays out, or stays
 * resyncing. `waiting`: new pools left for the next steps, on a chain that limits the reads of one.
 */
export type MembershipUpdate = { admitted: number; resynced: number; evicted: number; failed: PoolId[]; eligible: number; waiting?: number };

/** the difference between what the stream holds and what the rule says it should hold */
export function planMembership(tracked: ReadonlyMap<PoolId, TrackedStatus>, eligible: ReadonlySet<PoolId>): MembershipPlan {
  const admit: PoolId[] = []
  const resync: PoolId[] = []
  const evict: PoolId[] = []

  for (const [pool, status] of tracked) {
    if (!eligible.has(pool)) {
      evict.push(pool)
      continue
    }

    if (status === "resyncing") resync.push(pool)
  }

  for (const pool of eligible) {
    if (tracked.has(pool)) continue

    admit.push(pool)
  }

  return { admit, evict, resync };
}
