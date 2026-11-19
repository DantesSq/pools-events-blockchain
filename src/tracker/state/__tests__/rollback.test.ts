import { describe, expect, it } from "bun:test";
import { keccak256, stringToHex, toHex } from "viem";
import type { BlockHeader, LogPage } from "../../logs/types";
import { PageValidationError } from "../prepare-page";
import { StateStream, type StateStreamOptions } from "../stream";

type State = { events: number[]; balances: Map<number, bigint> };
type Options = StateStreamOptions<State, number>;
const hash = (label: string) => keccak256(stringToHex(label));
const poolA = toHex(1, { size: 20 });
const poolB = toHex(2, { size: 20 });
const header = (number: bigint): BlockHeader => ({ number, hash: hash(`block:${number}`), parentHash: hash(`block:${number - 1n}`) });
const emptyState = (): State => ({ events: [], balances: new Map() });

function entry(number: bigint, logIndex = 0, address = poolA): LogPage["logs"][number] {
  return {
    address, blockNumber: number, blockHash: header(number).hash,
    transactionHash: hash(`tx:${number}`), transactionIndex: 0, logIndex,
    data: "0x", topics: [], removed: false,
  };
}

const page = (from: bigint, to: bigint, logs: LogPage["logs"] = []): LogPage => ({ from, to, logs });
const headers = (from: bigint, to: bigint) => {
  const result: BlockHeader[] = [];
  for (let number = from; number <= to; number++) result.push(header(number));
  return result;
};

function setup(overrides: Partial<Options> = {}) {
  return new StateStream<State, number>({
    scope: { chain: "ETH", family: "v2", stream: "v2" },
    reorgDepth: 4,
    initial: { cursor: header(99n), states: new Map([[poolA, emptyState()], [poolB, emptyState()]]) },
    decodeLog: (log) => ({ poolId: log.address, event: Number(log.blockNumber) * 10 + log.logIndex }),
    applyEvent: (draft, event) => {
      draft.events.push(event);
      draft.balances.set(event, BigInt(event));
      return draft;
    },
    ...overrides,
  });
}

describe("state rollback", () => {
  it("restores the first before-image after repeated changes to a pool in one block", () => {
    const stream = setup();
    const before = stream.snapshot();
    stream.applyPage(page(100n, 100n, [entry(100n), entry(100n, 1), entry(100n, 2, poolB)]), header(100n));
    expect(stream.rollback(header(99n))).toMatchObject({ kind: "rolled-back", removedBlocks: 1n, changedPools: 2 });
    expect(stream.snapshot()).toEqual(before);
  });

  it("restores multiple pools across blocks, then can undo the remaining prefix", () => {
    const stream = setup();
    const initial = stream.snapshot();
    stream.applyPage(page(100n, 100n, [entry(100n)]), header(100n));
    const at100 = stream.snapshot();
    stream.applyPage(page(101n, 103n, [entry(101n), entry(102n, 0, poolB), entry(103n)]), header(103n), headers(101n, 103n));
    expect(stream.rollback(header(100n))).toMatchObject({ kind: "rolled-back", removedBlocks: 3n, changedPools: 2 });
    expect(stream.snapshot()).toEqual(at100);
    expect(stream.rollback(header(99n)).kind).toBe("rolled-back");
    expect(stream.snapshot()).toEqual(initial);
  });

  it("rolls back to an empty interior block with a supplied witness", () => {
    const stream = setup();
    stream.applyPage(page(100n, 103n, [entry(100n), entry(103n)]), header(103n), headers(100n, 103n));
    expect(stream.rollback(header(102n))).toMatchObject({ kind: "rolled-back", removedBlocks: 1n });
    expect(stream.getState(poolA)!.events).toEqual([1000]);
    expect(stream.rollback(header(101n))).toMatchObject({ kind: "rolled-back", changedPools: 0 });
    expect(stream.cursor().number).toBe(101n);
  });

  it("rolls back an entirely empty page without changing pool state", () => {
    const stream = setup();
    const before = stream.snapshot();
    stream.applyPage(page(100n, 103n), header(103n), headers(100n, 103n));
    expect(stream.rollback(header(99n))).toMatchObject({ kind: "rolled-back", removedBlocks: 4n, changedPools: 0 });
    expect(stream.snapshot()).toEqual(before);
  });

  it("requires recovery for an unwitnessed interior block without changing state", () => {
    const stream = setup();
    stream.applyPage(page(100n, 102n, [entry(100n), entry(102n)]), header(102n));
    const before = stream.snapshot();
    expect(stream.rollback(header(101n))).toMatchObject({ kind: "recovery-required", reason: "missing-witness" });
    expect(stream.snapshot()).toEqual(before);
    expect(stream.rollback(header(99n)).kind).toBe("rolled-back");
    expect(stream.getState(poolA)).toEqual(emptyState());
  });

  it("rejects a mismatched ancestor and a future ancestor without changing state", () => {
    const stream = setup();
    stream.applyPage(page(100n, 100n, [entry(100n)]), header(100n));
    const before = stream.snapshot();
    expect(stream.rollback({ number: 99n, hash: hash("other") })).toMatchObject({ kind: "recovery-required", reason: "hash-mismatch" });
    expect(() => stream.rollback(header(101n))).toThrow(PageValidationError);
    expect(stream.snapshot()).toEqual(before);
    expect(stream.rollback(header(100n)).kind).toBe("unchanged");
    expect(stream.applyPage(page(100n, 100n, [entry(100n)]), header(100n)).kind).toBe("duplicate");
  });

  it("keeps the depth boundary and never resurrects pruned history after rollback", () => {
    const stream = setup({ reorgDepth: 2 });
    stream.applyPage(page(100n, 104n, [100n, 101n, 102n, 103n, 104n].map((number) => entry(number))), header(104n), headers(100n, 104n));
    const before = stream.snapshot();
    expect(stream.rollback(header(101n))).toMatchObject({ kind: "recovery-required", reason: "outside-retention" });
    expect(stream.snapshot()).toEqual(before);
    expect(stream.rollback(header(102n)).kind).toBe("rolled-back");
    expect(stream.getState(poolA)!.events).toEqual([1000, 1010, 1020]);
    stream.applyPage(page(103n, 103n, [entry(103n)]), header(103n), [header(103n)]);
    expect(stream.rollback(header(101n))).toMatchObject({ kind: "recovery-required", reason: "outside-retention" });
    expect(stream.rollback(header(102n)).kind).toBe("rolled-back");
  });

  it("handles a huge empty catch-up range while retaining only its tail", () => {
    const stream = setup({ reorgDepth: 2 });
    const end = 1_000_000_000n;
    stream.applyPage(page(100n, end), header(end), headers(end - 2n, end));
    expect(stream.rollback(header(end - 2n))).toMatchObject({ kind: "rolled-back", changedPools: 0 });
    expect(stream.rollback(header(99n))).toMatchObject({ kind: "recovery-required", reason: "outside-retention" });
  });

  it("accepts a replacement branch whose head is below the previous head", () => {
    const stream = setup();
    const initial = stream.snapshot();
    stream.applyPage(page(100n, 102n, [entry(100n), entry(102n)]), header(102n), headers(100n, 102n));
    expect(stream.rollback(header(99n)).kind).toBe("rolled-back");
    const replacement = { number: 100n, hash: hash("replacement:100"), parentHash: header(99n).hash };
    const replacementPage = page(100n, 100n, [{ ...entry(100n, 1), blockHash: replacement.hash }]);
    expect(stream.applyPage(replacementPage, replacement, [replacement]).kind).toBe("applied");
    expect(stream.cursor()).toEqual({ number: replacement.number, hash: replacement.hash });
    expect(stream.getState(poolA)!.events).toEqual([1001]);
    expect(stream.applyPage(replacementPage, replacement, [replacement]).kind).toBe("duplicate");
    expect(stream.rollback(header(99n)).kind).toBe("rolled-back");
    expect(stream.snapshot()).toEqual(initial);
  });

  it("does not restore the memory-only journal from a checkpoint snapshot", () => {
    const stream = setup();
    stream.applyPage(page(100n, 101n, [entry(100n), entry(101n)]), header(101n), headers(100n, 101n));
    const checkpoint = stream.snapshot();
    const restored = setup({ initial: checkpoint });
    expect(restored.rollback(header(100n))).toMatchObject({ kind: "recovery-required", reason: "outside-retention" });
    restored.applyPage(page(102n, 102n, [entry(102n)]), header(102n));
    expect(restored.rollback(header(101n)).kind).toBe("rolled-back");
    expect(restored.snapshot()).toEqual(checkpoint);
  });

  it("isolates before-images from reducer references and returned state", () => {
    const retained: State[] = [];
    const stream = setup({ applyEvent: (draft, event) => {
      retained.push(draft);
      draft.events.push(event);
      draft.balances.set(event, BigInt(event));
      return draft;
    } });
    stream.applyPage(page(100n, 102n, [entry(100n), entry(101n), entry(102n)]), header(102n), headers(100n, 102n));
    for (const draft of retained) { draft.events.push(-1); draft.balances.clear(); }
    stream.getState(poolA)!.events.push(-2);
    stream.snapshot().states.get(poolA)!.balances.clear();
    stream.rollback(header(100n));
    expect(stream.getState(poolA)).toEqual({ events: [1000], balances: new Map([[1000, 1000n]]) });
  });

  for (const failure of ["decoder", "reducer", "clone", "witness"] as const) {
    it(`preserves prior undo history after a later ${failure} failure`, () => {
      let fail = false;
      const stream = setup({
        decodeLog: (log) => {
          if (fail && failure === "decoder" && log.blockNumber === 102n) throw new Error("Injected decoder");
          return { poolId: log.address, event: Number(log.blockNumber) };
        },
        applyEvent: (draft, event) => {
          draft.events.push(event);
          if (fail && event === 102) {
            if (failure === "reducer") throw new Error("Injected reducer");
            if (failure === "clone") return { ...draft, uncloneable: () => {} };
          }
          return draft;
        },
      });
      const initial = stream.snapshot();
      stream.applyPage(page(100n, 100n, [entry(100n)]), header(100n));
      const before = stream.snapshot();
      const input = page(101n, 102n, [entry(101n), entry(102n)]);
      const witnesses = headers(101n, 102n);
      if (failure === "witness") witnesses[0] = { ...header(101n), parentHash: hash("bad parent") };
      fail = true;
      expect(() => stream.applyPage(input, header(102n), witnesses)).toThrow();
      expect(stream.snapshot()).toEqual(before);
      fail = false;
      expect(stream.applyPage(input, header(102n), headers(101n, 102n)).kind).toBe("applied");
      expect(stream.rollback(header(99n)).kind).toBe("rolled-back");
      expect(stream.snapshot()).toEqual(initial);
    });
  }

  it("rejects rollback reentrancy and releases the mutation guard after failure", () => {
    let stream!: ReturnType<typeof setup>;
    let reenter = true;
    stream = setup({ applyEvent: (draft) => {
      draft.events.push(1);
      if (reenter) stream.rollback(header(99n));
      return draft;
    } });
    const initial = stream.snapshot();
    expect(() => stream.applyPage(page(100n, 100n, [entry(100n)]), header(100n))).toThrow("reentrant");
    expect(stream.snapshot()).toEqual(initial);
    reenter = false;
    stream.applyPage(page(100n, 100n, [entry(100n)]), header(100n));
    expect(stream.rollback(header(99n)).kind).toBe("rolled-back");
    expect(stream.snapshot()).toEqual(initial);
  });
});
