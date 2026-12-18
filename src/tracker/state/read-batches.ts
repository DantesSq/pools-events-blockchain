import type { PoolId } from "./undo-journal";

/** What an update wants to read: new pools, resyncing ones, and tracked ones whose price left their band. */
export type PoolReads = { admit: readonly PoolId[]; resync: readonly PoolId[]; drifted: readonly PoolId[] };

/**
 * Which of a stream's pools each step reads, made anew with the stream. With a limit (a chain's
 * `poolReadsPerStep`, D68) pools already tracked come first, then new ones, then those a read was
 * already tried for in vain, the longest untried first: they take turns with what room is left, so
 * they can hold back neither the others nor the family's first publication. Without one a step
 * reads all of them.
 */
export class ReadBatches {
  private readonly limit: number | undefined;
  private readonly triedInVain = new Set<PoolId>();
  private picked: readonly PoolId[] = [];
  private postponed: ReadonlySet<PoolId> = new Set();
  private untriedAdmits = 0;
  private everyPoolTried = false;

  constructor(limit?: number) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("Invalid pool read limit");
    this.limit = limit;
  }

  /** New pools the last step left for a later one, not counting those already tried; undefined without a limit. */
  get waiting(): number | undefined {
    return this.limit === undefined ? undefined : this.untriedAdmits;
  }

  /** What the last step left out, whether tried before or not. */
  get leftOut(): ReadonlySet<PoolId> {
    return this.postponed;
  }

  /** Until every pool was read or tried once, the stream is missing pools it should hold: it is not published. */
  get filling(): boolean {
    return this.limit !== undefined && !this.everyPoolTried;
  }

  next(reads: PoolReads): PoolReads {
    if (this.limit === undefined) return reads;
    const all = [...reads.resync, ...reads.drifted, ...reads.admit];
    const wanted = new Set(all);
    const order = [...all.filter((poolId) => !this.triedInVain.has(poolId)), ...[...this.triedInVain].filter((poolId) => wanted.has(poolId))];
    this.picked = order.slice(0, this.limit);
    this.postponed = new Set(order.slice(this.limit));
    this.untriedAdmits = reads.admit.filter((poolId) => this.postponed.has(poolId) && !this.triedInVain.has(poolId)).length;
    const picked = new Set(this.picked);
    return {
      admit: reads.admit.filter((poolId) => picked.has(poolId)),
      resync: reads.resync.filter((poolId) => picked.has(poolId)),
      drifted: reads.drifted.filter((poolId) => picked.has(poolId)),
    };
  }

  /** After the picked pools were read; not called when the read failed as a whole, as then none was tried. */
  finish(states: ReadonlyMap<PoolId, unknown>): void {
    for (const poolId of this.picked) {
      this.triedInVain.delete(poolId);
      if (!states.has(poolId)) this.triedInVain.add(poolId);
    }
    if (this.untriedAdmits === 0) this.everyPoolTried = true;
  }
}
