import type { PoolId } from "@/tracker/state/undo-journal";
import type { TrackedStatus } from "@/tracker/state/types";

type Seen = { state: object; status: TrackedStatus | undefined; terms?: object };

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
  /** priceable, but for a token whose decimals or a pool whose facts are not known yet: no state change will announce them */
  private readonly waiting = new Set<PoolId>();

  get size(): number {
    return this.records.size;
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
      if (last?.state === state && last.status === statuses.get(poolId) && last.terms === termsOf?.(poolId) && !this.waiting.has(poolId)) continue;
      changed.push(poolId);
    }
    const gone = [...this.seen.keys()].filter((poolId) => !states.has(poolId));
    return { changed, gone };
  }

  /** `published`: Redis holds a record for it now. */
  look(poolId: PoolId, seen: Seen, outcome: "published" | "unpriceable" | "waiting"): void {
    this.seen.set(poolId, seen);
    if (outcome === "published") this.records.add(poolId);
    else this.records.delete(poolId);
    if (outcome === "waiting") this.waiting.add(poolId);
    else this.waiting.delete(poolId);
  }

  forget(poolId: PoolId): void {
    this.seen.delete(poolId);
    this.records.delete(poolId);
    this.waiting.delete(poolId);
  }
}
