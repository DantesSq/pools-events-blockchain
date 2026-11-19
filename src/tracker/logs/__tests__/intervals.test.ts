import { describe, expect, it } from "bun:test";
import { addInterval, findGaps, mergeIntervals, type BlockInterval } from "../intervals";

const iv = (from: bigint, to: bigint): BlockInterval => ({ from, to });

describe("mergeIntervals", () => {
  it("returns nothing for nothing", () => {
    expect(mergeIntervals([])).toEqual([]);
  });

  it("sorts and keeps disjoint intervals apart", () => {
    expect(mergeIntervals([iv(20n, 30n), iv(1n, 5n)])).toEqual([iv(1n, 5n), iv(20n, 30n)]);
  });

  it("merges overlapping intervals", () => {
    expect(mergeIntervals([iv(1n, 10n), iv(5n, 15n)])).toEqual([iv(1n, 15n)]);
  });

  it("merges ADJACENT intervals — inclusive bounds leave no block between 5 and 6", () => {
    expect(mergeIntervals([iv(1n, 5n), iv(6n, 9n)])).toEqual([iv(1n, 9n)]);
  });

  it("does not merge across a one-block hole", () => {
    expect(mergeIntervals([iv(1n, 5n), iv(7n, 9n)])).toEqual([iv(1n, 5n), iv(7n, 9n)]);
  });

  it("absorbs an interval contained in another without shrinking it", () => {
    expect(mergeIntervals([iv(1n, 100n), iv(10n, 20n)])).toEqual([iv(1n, 100n)]);
  });

  it("handles single-block intervals and duplicates", () => {
    expect(mergeIntervals([iv(5n, 5n), iv(5n, 5n), iv(6n, 6n)])).toEqual([iv(5n, 6n)]);
  });

  it("does not mutate its input", () => {
    const input = [iv(1n, 5n), iv(6n, 9n)];
    mergeIntervals(input);
    expect(input).toEqual([iv(1n, 5n), iv(6n, 9n)]);
  });

  it("rejects an inverted or negative interval", () => {
    expect(() => mergeIntervals([iv(10n, 9n)])).toThrow();
    expect(() => mergeIntervals([iv(-1n, 9n)])).toThrow();
  });
});

describe("addInterval", () => {
  it("bridges two intervals when the new one fills the hole exactly", () => {
    expect(addInterval([iv(1n, 5n), iv(9n, 12n)], iv(6n, 8n))).toEqual([iv(1n, 12n)]);
  });

  it("is idempotent — re-recording a scanned range changes nothing", () => {
    const once = addInterval([], iv(100n, 200n));
    expect(addInterval(once, iv(100n, 200n))).toEqual(once);
  });
});

describe("findGaps", () => {
  it("reports the whole range when nothing is covered", () => {
    expect(findGaps([], iv(10n, 20n))).toEqual([iv(10n, 20n)]);
  });

  it("reports nothing when the range is fully covered", () => {
    expect(findGaps([iv(0n, 100n)], iv(10n, 20n))).toEqual([]);
    expect(findGaps([iv(10n, 20n)], iv(10n, 20n))).toEqual([]);
  });

  it("finds leading, inner and trailing gaps with inclusive edges", () => {
    expect(findGaps([iv(12n, 14n), iv(17n, 18n)], iv(10n, 20n))).toEqual([
      iv(10n, 11n),
      iv(15n, 16n),
      iv(19n, 20n),
    ]);
  });

  it("finds a single-block gap", () => {
    expect(findGaps([iv(1n, 5n), iv(7n, 9n)], iv(1n, 9n))).toEqual([iv(6n, 6n)]);
  });

  it("sees no gap between adjacent intervals", () => {
    expect(findGaps([iv(1n, 5n), iv(6n, 9n)], iv(1n, 9n))).toEqual([]);
  });

  it("ignores coverage outside the asked range", () => {
    expect(findGaps([iv(0n, 3n), iv(50n, 60n)], iv(10n, 20n))).toEqual([iv(10n, 20n)]);
  });

  it("clips coverage that straddles the range edges", () => {
    expect(findGaps([iv(0n, 12n), iv(18n, 99n)], iv(10n, 20n))).toEqual([iv(13n, 17n)]);
  });

  it("is order-independent — coverage arrives in whatever order the backfiller ran", () => {
    expect(findGaps([iv(17n, 18n), iv(12n, 14n)], iv(10n, 20n))).toEqual([
      iv(10n, 11n),
      iv(15n, 16n),
      iv(19n, 20n),
    ]);
  });

  it("gaps plus coverage reassemble the range exactly", () => {
    const covered = [iv(12n, 14n), iv(17n, 18n)];
    const range = iv(10n, 20n);
    expect(mergeIntervals([...covered, ...findGaps(covered, range)])).toEqual([range]);
  });
});
