import type { PoolId } from "@/tracker/state/undo-journal";
import type { TrackedStatus } from "@/tracker/state/types";

type Seen = { state: object; status: TrackedStatus | undefined; terms?: object };

/**
 * Why a pool the stream holds has no record: the first of these that stops it, in this order.
 *  - `resyncing`: waiting for a new snapshot.
 *  - `unpriceable`: v2 with an empty reserve; v3/v4 with no liquidity in its band, no band, no
 *    price, or a state seen to be wrong.
 *  - `noFacts`: neither the tracker's file nor the tip holds its registry row.
 *  - `noDecimals`: a token's decimals are not read yet.
 *  - `incomplete`: its fee or tick spacing is not known, as an Aerodrome pair's before its
 *    factory's fee is read.
 * An unpriceable pool is never looked up, so `noFacts` counts only the pools that would otherwise be
 * published, not every pool missing from the tracker's file.
 */
export type LeftOut = "resyncing" | "unpriceable" | "noFacts" | "noDecimals" | "incomplete";

/**
 * What Redis holds of one state stream, against what the stream holds now. A stream replaces a
 * pool's state whenever it changes and never edits it, so an unchanged pool is the very object seen
 * last time: new pools, evictions, rollbacks and a replaced stream all show by that alone. A pool's
 * status changes without its state, so it is compared too, and so are its `terms`: what its record
 * takes from outside the stream (a fee the factory sets), kept the same way.
 */
export class PublishedPools {
  private readonly seen = new Map<PoolId, Seen>();
  private readonly records = new Set<PoolId>();
  private readonly leftOut = new Map<PoolId, LeftOut>();

  get size(): number {
    return this.records.size;
  }

  /** As of the last look: with `size`, they add up to the pools the stream held then. */
  leftOutCounts(): Record<LeftOut, number> {
    const counts: Record<LeftOut, number> = { resyncing: 0, unpriceable: 0, noFacts: 0, noDecimals: 0, incomplete: 0 };
    for (const reason of this.leftOut.values()) counts[reason]++;
    return counts;
  }

  has(poolId: PoolId): boolean {
    return this.records.has(poolId);
  }

  /** Pools to look at again, and pools the stream no longer holds. */
  compare(
    states: ReadonlyMap<PoolId, object>,
    statuses: ReadonlyMap<PoolId, TrackedStatus>,
    termsOf?: (poolId: PoolId) => object | undefined,
  ): { changed: PoolId[]; gone: PoolId[] } {
    const changed: PoolId[] = [];
    for (const [poolId, state] of states) {
      const last = this.seen.get(poolId);
      if (last?.state === state && last.status === statuses.get(poolId) && last.terms === termsOf?.(poolId) && !this.waiting(poolId)) continue;
      changed.push(poolId);
    }
    const gone = [...this.seen.keys()].filter((poolId) => !states.has(poolId));
    return { changed, gone };
  }

  /** `published`: Redis holds a record for it now. */
  look(poolId: PoolId, seen: Seen, outcome: "published" | LeftOut): void {
    this.seen.set(poolId, seen);
    if (outcome === "published") {
      this.records.add(poolId);
      this.leftOut.delete(poolId);
    } else {
      this.records.delete(poolId);
      this.leftOut.set(poolId, outcome);
    }
  }

  forget(poolId: PoolId): void {
    this.seen.delete(poolId);
    this.records.delete(poolId);
    this.leftOut.delete(poolId);
  }

  /** priceable, but for a token whose decimals or a pool whose facts are not known yet: no state change will announce them */
  private waiting(poolId: PoolId): boolean {
    const reason = this.leftOut.get(poolId);
    return reason === "noFacts" || reason === "noDecimals";
  }
}
