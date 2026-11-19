/**
 * Block-interval arithmetic for DISCOVERY-stream coverage.
 *
 * A discovery stream (PairCreated, Initialize) must be gapless forever but may be filled in any
 * order, so what is stored is not a cursor but the set of block ranges already scanned. The gaps a
 * backfiller owes are the complement of that set. State streams do NOT use this — a delta stream
 * with a hole is corrupt, so it gets one contiguous cursor instead.
 *
 * BOUNDS ARE INCLUSIVE ON BOTH ENDS, matching `eth_getLogs`' `fromBlock`/`toBlock`. That makes
 * `[1,5]` and `[6,9]` ADJACENT, not separated: there is no block between 5 and 6, so they merge
 * into `[1,9]`. Treating them as disjoint would report a phantom gap of zero blocks forever.
 *
 * Pure: no SQL, no RPC. The repository stores whatever this returns.
 */

export interface BlockInterval {
  /** first block covered, inclusive */
  from: bigint;
  /** last block covered, inclusive */
  to: bigint;
}

function assertValid(interval: BlockInterval): void {
  if (interval.from < 0n || interval.to < interval.from) {
    throw new Error(`invalid block interval [${interval.from}, ${interval.to}]`);
  }
}

/** Sorted, non-overlapping, non-adjacent — the canonical form every other function returns. */
export function mergeIntervals(intervals: readonly BlockInterval[]): BlockInterval[] {
  for (const interval of intervals) assertValid(interval);
  const sorted = [...intervals].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));

  const merged: BlockInterval[] = [];
  for (const current of sorted) {
    const last = merged[merged.length - 1];
    // `+ 1n` is the adjacency rule: [1,5] absorbs anything starting at or before block 6
    if (last && current.from <= last.to + 1n) {
      if (current.to > last.to) last.to = current.to;
    } else {
      merged.push({ from: current.from, to: current.to });
    }
  }
  return merged;
}

/** Coverage after scanning one more range. */
export function addInterval(
  intervals: readonly BlockInterval[],
  added: BlockInterval
): BlockInterval[] {
  return mergeIntervals([...intervals, added]);
}

/**
 * The blocks inside `[range.from, range.to]` that no interval covers — what a backfiller still owes.
 *
 * Coverage outside the range is ignored rather than rejected: a stream's coverage legitimately
 * extends past whatever window is being asked about.
 */
export function findGaps(
  intervals: readonly BlockInterval[],
  range: BlockInterval
): BlockInterval[] {
  assertValid(range);
  const gaps: BlockInterval[] = [];
  let next = range.from; // first block not yet known to be covered

  for (const covered of mergeIntervals(intervals)) {
    if (covered.to < next) continue;
    if (covered.from > range.to) break;
    if (covered.from > next) gaps.push({ from: next, to: covered.from - 1n });
    next = covered.to + 1n;
    if (next > range.to) return gaps;
  }

  if (next <= range.to) gaps.push({ from: next, to: range.to });
  return gaps;
}
