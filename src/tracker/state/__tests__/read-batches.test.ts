import { describe, expect, it } from "bun:test";
import { ReadBatches, type PoolReads } from "../read-batches";
import type { PoolId } from "../undo-journal";

const id = (name: string) => `0x${name}` as PoolId;
const ids = (...names: string[]) => names.map(id);
const reads = (admit: string[], resync: string[] = [], drifted: string[] = []): PoolReads => ({ admit: ids(...admit), resync: ids(...resync), drifted: ids(...drifted) });
const readable = (...names: string[]) => new Map(ids(...names).map((poolId) => [poolId, {}]));

describe("pool reads without a limit", () => {
  it("are all made at once, and the stream is never filling", () => {
    const batches = new ReadBatches();
    const all = reads(["a", "b"], ["c"], ["d"]);
    expect(batches.filling).toBe(false);
    expect(batches.next(all)).toBe(all);
    batches.finish(new Map());
    expect([batches.filling, batches.waiting, batches.leftOut.size]).toEqual([false, undefined, 0]);
  });
});

describe("pool reads with a limit", () => {
  it("takes tracked pools first, then new ones, and fills until no untried one waits", () => {
    const batches = new ReadBatches(2);
    expect(batches.filling).toBe(true);
    expect(batches.next(reads(["a", "b", "c"], ["r"], ["d"]))).toEqual(reads([], ["r"], ["d"]));
    batches.finish(readable("r", "d"));
    expect([batches.waiting, batches.filling]).toEqual([3, true]);
    expect(batches.next(reads(["a", "b", "c"]))).toEqual(reads(["a", "b"]));
    batches.finish(readable("a", "b"));
    expect([batches.waiting, batches.filling]).toEqual([1, true]);
    expect(batches.next(reads(["c"]))).toEqual(reads(["c"]));
    batches.finish(readable("c"));
    expect([batches.waiting, batches.filling]).toEqual([0, false]);
  });

  it("puts pools read in vain behind the untried ones, where they take turns without holding the stream back", () => {
    const batches = new ReadBatches(2);
    const admits = ["x", "y", "z", "a"];
    expect(batches.next(reads(admits))).toEqual(reads(["x", "y"]));
    batches.finish(new Map());
    expect(batches.next(reads(admits))).toEqual(reads(["z", "a"]));
    batches.finish(readable("a"));
    expect([batches.waiting, batches.filling]).toEqual([0, false]);
    const turns: PoolReads[] = [];
    for (let step = 0; step < 3; step++) {
      turns.push(batches.next(reads(["x", "y", "z"])));
      batches.finish(new Map());
    }
    expect(turns).toEqual([reads(["x", "y"]), reads(["x", "z"]), reads(["y", "z"])]);
    expect(batches.waiting).toBe(0);
    // a new pool comes before all of them
    expect(batches.next(reads(["x", "y", "z", "new"])).admit).toContain(id("new"));
  });

  it("counts nothing as tried when the read failed as a whole", () => {
    const batches = new ReadBatches(2);
    batches.next(reads(["a", "b"]));
    expect(batches.filling).toBe(true);
    expect(batches.next(reads(["a", "b", "c"]))).toEqual(reads(["a", "b"]));
    expect(batches.waiting).toBe(1);
  });

  it("is filled at once when there is nothing to read", () => {
    const batches = new ReadBatches(2);
    batches.next(reads([]));
    batches.finish(new Map());
    expect(batches.filling).toBe(false);
  });

  it("refuses a limit that reads nothing", () => {
    for (const limit of [0, -1, 1.5]) expect(() => new ReadBatches(limit)).toThrow("Invalid pool read limit");
  });
});
