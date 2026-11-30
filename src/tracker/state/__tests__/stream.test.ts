import { describe, expect, it } from "bun:test";
import { keccak256, stringToHex, toHex } from "viem";
import type { BlockRef } from "../../discovery/types";
import type { LogPage } from "../../logs/types";
import { PageValidationError } from "../prepare-page";
import { StateStream, type StateStreamOptions } from "../stream";

type State = { value: bigint; nested: { seen: number[] }; ticks: Map<number, bigint> };
type Options = StateStreamOptions<State, bigint>;
const hash = (label: string) => keccak256(stringToHex(label));
const poolA = toHex(1, { size: 20 });
const poolB = toHex(2, { size: 20 });
const poolC = toHex(3, { size: 20 });
const block = (number: bigint): BlockRef => ({ number, hash: hash(`block:${number}`) });
const state = (): State => ({ value: 0n, nested: { seen: [] }, ticks: new Map([[0, 10n]]) });

function log(blockNumber = 100n, logIndex = 0, address = poolA): LogPage["logs"][number] {
  return {
    address, blockNumber, blockHash: block(blockNumber).hash, transactionHash: hash(`tx:${blockNumber}`),
    transactionIndex: 0, logIndex, removed: false, data: "0x", topics: [],
  };
}

const page = (logs = [log()], from = 100n, to = from): LogPage => ({ from, to, logs });

function setup(overrides: Partial<Options> = {}) {
  const decoded: number[] = [];
  const applied: number[] = [];
  const initial = { cursor: block(99n), states: new Map([[poolA, state()], [poolB, state()]]) };
  const stream = new StateStream<State, bigint>({
    reorgDepth: 8,
    scope: { chain: "ETH", family: "v2", stream: "v2" },
    initial,
    decodeLog: (entry) => {
      decoded.push(entry.logIndex);
      return { poolId: entry.address, event: BigInt(entry.logIndex + 1) };
    },
    applyEvent: (draft, event, entry) => {
      applied.push(entry.logIndex);
      draft.value += event;
      draft.nested.seen.push(entry.logIndex);
      draft.ticks.set(0, draft.ticks.get(0)! + event);
      return draft;
    },
    ...overrides,
  });
  return { stream, initial, decoded, applied };
}

describe("pool known before decoding", () => {
  it("drops a log of a pool it does not hold without decoding it", () => {
    const { stream, decoded } = setup({ poolIdOf: (entry) => entry.address });
    expect(stream.applyPage(page([log(100n, 0, poolC), log(100n, 1)]), block(100n))).toMatchObject({ appliedLogs: 1 });
    expect(decoded).toEqual([1]);
  });

  it("decodes every log when the family cannot tell the pool without decoding", () => {
    const { stream, decoded } = setup();
    expect(stream.applyPage(page([log(100n, 0, poolC), log(100n, 1)]), block(100n))).toMatchObject({ appliedLogs: 1 });
    expect(decoded).toEqual([0, 1]);
  });

  it("fails the page when the decoded pool is not the log's own", () => {
    const { stream } = setup({ poolIdOf: (entry) => entry.address, decodeLog: () => ({ poolId: poolB, event: 1n }) });
    const before = stream.snapshot();
    expect(() => stream.applyPage(page([log()]), block(100n))).toThrow("Decoded pool differs");
    expect(stream.snapshot()).toEqual(before);
  });
});

describe("atomic state application", () => {
  it("applies sorted events to multiple pools and advances their shared cursor", () => {
    const { stream, applied } = setup();
    const result = stream.applyPage(page([log(101n, 0, poolB), log(100n, 2), log(100n, 0)], 100n, 101n), block(101n));
    expect(result).toEqual({ kind: "applied", cursor: block(101n), appliedLogs: 3, changedPools: 2 });
    expect(applied).toEqual([0, 2, 0]);
    expect(stream.getState(poolA)).toEqual({ value: 4n, nested: { seen: [0, 2] }, ticks: new Map([[0, 14n]]) });
    expect(stream.getState(poolB)!.value).toBe(1n);
    expect(stream.cursor()).toEqual(block(101n));
  });

  it("keeps both state and cursor unchanged if a later decoder throws", () => {
    let fail = true;
    const { stream } = setup({ decodeLog: (entry) => {
      if (fail && entry.logIndex === 1) throw new Error("decode failed");
      return { poolId: entry.address, event: 1n };
    } });
    const before = stream.snapshot();
    const input = page([log(), log(100n, 1, poolB)]);
    expect(() => stream.applyPage(input, block(100n))).toThrow("decode failed");
    expect(stream.snapshot()).toEqual(before);
    fail = false;
    expect(stream.applyPage(input, block(100n)).kind).toBe("applied");
    expect(stream.getState(poolA)!.value).toBe(1n);
    expect(stream.getState(poolB)!.value).toBe(1n);
  });

  it("discards nested mutations across all touched pools when the reducer throws", () => {
    const { stream } = setup({ applyEvent: (draft, event, entry) => {
      draft.value += event;
      draft.nested.seen.push(entry.logIndex);
      draft.ticks.set(0, -1n);
      if (entry.address === poolB) throw new Error("apply failed");
      return draft;
    } });
    const before = stream.snapshot();
    expect(() => stream.applyPage(page([log(), log(100n, 1, poolB)]), block(100n))).toThrow("apply failed");
    expect(stream.snapshot()).toEqual(before);
  });

  it("does not publish earlier pool changes when cloning a later result fails", () => {
    const { stream } = setup({ applyEvent: (draft, event, entry) => {
      draft.value += event;
      return entry.address === poolB ? { ...draft, uncloneable: () => {} } : draft;
    } });
    const before = stream.snapshot();
    expect(() => stream.applyPage(page([log(), log(100n, 1, poolB)]), block(100n))).toThrow();
    expect(stream.snapshot()).toEqual(before);
  });

  it("exposes only the previous committed state while a reducer is running", () => {
    let stream!: StateStream<State, bigint>;
    const observed: ReturnType<typeof stream.snapshot>[] = [];
    ({ stream } = setup({ applyEvent: (draft, event) => {
      draft.value += event;
      observed.push(stream.snapshot());
      return draft;
    } }));
    const before = stream.snapshot();
    stream.applyPage(page([log(), log(100n, 1, poolB)]), block(100n));
    expect(observed).toEqual([before, before]);
    expect(stream.cursor()).toEqual(block(100n));
  });

  it("rejects reentrant application and remains usable after the failed page", () => {
    let stream!: StateStream<State, bigint>;
    let reenter = true;
    ({ stream } = setup({ applyEvent: (draft) => {
      draft.value++;
      if (reenter) stream.applyPage(page(), block(100n));
      return draft;
    } }));
    const before = stream.snapshot();
    expect(() => stream.applyPage(page(), block(100n))).toThrow("reentrant");
    expect(stream.snapshot()).toEqual(before);
    reenter = false;
    expect(stream.applyPage(page(), block(100n)).kind).toBe("applied");
    expect(stream.getState(poolA)!.value).toBe(1n);
  });

  it("validates the whole page before invoking either callback", () => {
    const { stream, decoded, applied } = setup();
    expect(() => stream.applyPage(page([log(), { ...log(100n, 1), removed: true }]), block(100n))).toThrow(PageValidationError);
    expect(decoded).toEqual([]);
    expect(applied).toEqual([]);
    expect(stream.cursor()).toEqual(block(99n));
  });

  it("advances an empty page using its explicit end reference", () => {
    const { stream, decoded, applied } = setup();
    const before = stream.snapshot().states;
    expect(stream.applyPage(page([], 100n, 103n), block(103n))).toEqual({
      kind: "applied", cursor: block(103n), appliedLogs: 0, changedPools: 0,
    });
    expect(stream.snapshot().states).toEqual(before);
    expect(decoded).toEqual([]);
    expect(applied).toEqual([]);
  });

  it("uses the supplied end reference when the last log is from an earlier block", () => {
    const { stream } = setup();
    stream.applyPage(page([log()], 100n, 103n), block(103n));
    expect(stream.cursor()).toEqual(block(103n));
  });

  it("ignores decoder-filtered logs and pools without an initial snapshot", () => {
    const { stream, applied } = setup({ decodeLog: (entry) => entry.logIndex === 0
      ? null : { poolId: entry.address, event: 1n } });
    expect(stream.applyPage(page([log(), log(100n, 1, poolC)]), block(100n))).toMatchObject({ appliedLogs: 0, changedPools: 0 });
    expect(applied).toEqual([]);
    expect(stream.getState(poolC)).toBeUndefined();
    expect(stream.cursor()).toEqual(block(100n));
  });
});

describe("state stream positions", () => {
  it("does not decode or apply an exact repeat of the last committed page", () => {
    const { stream, decoded, applied } = setup();
    const input = page();
    stream.applyPage(input, block(100n));
    const before = stream.snapshot();
    expect(stream.applyPage(input, block(100n))).toEqual({ kind: "duplicate", cursor: block(100n), appliedLogs: 0, changedPools: 0 });
    expect(stream.snapshot()).toEqual(before);
    expect(decoded).toEqual([0]);
    expect(applied).toEqual([0]);
  });

  it("handles repeated empty pages without inventing log evidence", () => {
    const { stream } = setup();
    stream.applyPage(page([], 100n, 102n), block(102n));
    expect(stream.applyPage(page([], 100n, 102n), block(102n)).kind).toBe("duplicate");
    expect(() => stream.applyPage(page([], 100n, 102n), { number: 102n, hash: hash("fork") }))
      .toThrow("different end hash");
    expect(stream.cursor()).toEqual(block(102n));
  });

  for (const [name, input, end] of [
    ["gap", page([], 101n), block(101n)],
    ["overlap with the initial snapshot", page([], 99n, 100n), block(100n)],
    ["incorrect end height", page(), block(101n)],
    ["end hash inconsistent with a log", page(), { number: 100n, hash: hash("fork") }],
  ] as const) it(`rejects ${name} without changing state`, () => {
    const { stream, decoded } = setup();
    const before = stream.snapshot();
    expect(() => stream.applyPage(input, end)).toThrow(PageValidationError);
    expect(stream.snapshot()).toEqual(before);
    expect(decoded).toEqual([]);
  });

  it("rejects older pages and partial overlaps even when their hashes are canonical", () => {
    const { stream } = setup();
    stream.applyPage(page(), block(100n));
    stream.applyPage(page([], 101n, 102n), block(102n));
    const before = stream.snapshot();
    expect(() => stream.applyPage(page(), block(100n))).toThrow("overlaps");
    expect(() => stream.applyPage(page([], 102n, 103n), block(103n))).toThrow("overlaps");
    expect(stream.snapshot()).toEqual(before);
  });

  it("restores state and cursor together and replays from checkpoint plus one", () => {
    const { stream } = setup();
    stream.applyPage(page(), block(100n));
    const checkpoint = stream.snapshot();
    stream.applyPage(page([log(101n)], 101n), block(101n));
    const restored = setup({ scope: checkpoint.scope, initial: checkpoint }).stream;
    expect(restored.cursor()).toEqual(block(100n));
    restored.applyPage(page([log(101n)], 101n), block(101n));
    expect(restored.snapshot()).toEqual(stream.snapshot());
  });
});

describe("state ownership", () => {
  it("detaches the initial cursor, map, and nested pool values", () => {
    const { stream, initial } = setup();
    initial.cursor.number = 1n;
    initial.states.get(poolA)!.ticks.set(0, -100n);
    initial.states.get(poolA)!.nested.seen.push(99);
    initial.states.clear();
    expect(stream.cursor()).toEqual(block(99n));
    expect(stream.getState(poolA)).toEqual(state());
  });

  it("detaches returned state and snapshot values", () => {
    const { stream } = setup();
    stream.getState(poolA)!.nested.seen.push(1);
    const snapshot = stream.snapshot();
    snapshot.states.get(poolA)!.ticks.set(0, -1n);
    (snapshot.states as Map<string, State>).clear();
    (snapshot.cursor as BlockRef).number = 0n;
    expect(stream.getState(poolA)).toEqual(state());
    expect(stream.cursor()).toEqual(block(99n));
    expect(Object.isFrozen(stream.cursor())).toBe(true);
    expect(Object.isFrozen(stream.scope)).toBe(true);
  });

  it("detaches committed values from retained reducer drafts", () => {
    let retained: State | undefined;
    const { stream } = setup({ applyEvent: (draft) => { retained = draft; draft.value++; return draft; } });
    stream.applyPage(page(), block(100n));
    retained!.value = 500n;
    retained!.nested.seen.push(50);
    retained!.ticks.set(0, -1n);
    expect(stream.getState(poolA)).toEqual({ ...state(), value: 1n });
  });

  it("keeps untouched pools unchanged and preserves input logs", () => {
    const { stream } = setup();
    const input = page([log(100n, 1), log(100n, 0)]);
    const before = structuredClone(input);
    stream.applyPage(input, block(100n));
    expect(stream.getState(poolB)).toEqual(state());
    expect(input).toEqual(before);
  });

  it("hands out the held states, where the same object means an unchanged pool", () => {
    const { stream } = setup();
    const held = () => [stream.states().get(poolA), stream.states().get(poolB)];
    const [a0, b0] = held();
    expect(held()).toEqual([a0, b0]);
    stream.applyPage(page([log(100n)]), block(100n));
    const [a1, b1] = held();
    expect(a1).not.toBe(a0); expect(b1).toBe(b0);
    // an older state is left as it was
    expect(a0!.value).toBe(0n);
    stream.admit([[poolC, state()]], block(100n));
    stream.markResyncing([poolB]);
    stream.evict([poolC]);
    expect(held()[0]).toBe(a1); expect(held()[1]).toBe(b0);
    stream.rollback(block(99n));
    expect(held()[0]).toBe(a0); expect(held()[1]).toBe(b0);
  });

  it("normalizes pool IDs and source addresses without changing their identity", () => {
    const mixed = toHex(0xabcdef, { size: 20 });
    const upper = `0x${mixed.slice(2).toUpperCase()}` as typeof mixed;
    const { stream } = setup({ initial: { cursor: block(99n), states: new Map([[upper, state()]]) } });
    stream.applyPage(page([log(100n, 0, mixed)]), block(100n));
    expect(stream.getState(upper)!.value).toBe(1n);
        expect(() => setup({ initial: { cursor: block(99n), states: new Map([[upper, state()], [mixed, state()]]) } })).toThrow("same pool");
  });

  it("isolates equal v4 pool IDs under different managers", () => {
    const poolId = hash("v4 pool id");
    const initial = { cursor: block(99n), states: new Map([[poolId, state()]]) };
    const decodeLog = () => ({ poolId, event: 1n });
    const a = setup({ scope: { chain: "ETH", family: "v4", stream: poolA }, initial, decodeLog }).stream;
    const b = setup({ scope: { chain: "ETH", family: "v4", stream: poolB }, initial, decodeLog }).stream;
    a.applyPage(page(), block(100n));
    expect(a.getState(poolId)!.value).toBe(1n);
    expect(b.getState(poolId)!.value).toBe(0n);
    expect(b.cursor()).toEqual(block(99n));
  });
});
