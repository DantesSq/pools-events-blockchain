import { describe, expect, it } from "bun:test";
import { keccak256, stringToHex, zeroAddress, type Log } from "viem";
import type { BlockInterval } from "../../logs/intervals";
import type { BlockHeader, LogPage } from "../../logs/types";
import { PageValidationError, prepareStatePage, type PageValidationReason } from "../prepare-page";

const hash = (label: string) => keccak256(stringToHex(label));
const expected = { from: 100n, to: 102n };

function minedLog(blockNumber = 100n, transactionIndex = 0, logIndex = 0): LogPage["logs"][number] {
  return {
    address: zeroAddress,
    blockNumber,
    blockHash: hash(`block:${blockNumber}`),
    transactionHash: hash(`transaction:${blockNumber}:${transactionIndex}`),
    transactionIndex,
    logIndex,
    removed: false,
    data: "0x",
    topics: [],
  };
}

function header(number: bigint): BlockHeader {
  return { number, hash: hash(`block:${number}`), parentHash: hash(`block:${number - 1n}`) };
}

function page(logs: LogPage["logs"] = [], range = expected): LogPage {
  return { ...range, logs };
}

function expectFailure(
  input: LogPage,
  reason: PageValidationReason,
  offending?: Log,
  journal: readonly BlockHeader[] = [],
  range: BlockInterval = expected
): void {
  let failure: unknown;
  try {
    prepareStatePage(input, range, journal);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(PageValidationError);
  if (!(failure instanceof PageValidationError)) throw new Error("Expected PageValidationError");
  expect(failure.name).toBe("PageValidationError");
  expect(failure.reason).toBe(reason);
  expect(failure.coordinates).toEqual(offending ? {
    blockNumber: offending.blockNumber,
    transactionIndex: offending.transactionIndex,
    logIndex: offending.logIndex,
  } : undefined);
}

describe("state page ranges and ordering", () => {
  it("accepts an empty page and returns a separate array", () => {
    const input = page();
    const result = prepareStatePage(input, expected, []);
    expect(result).toEqual([]);
    expect(result).not.toBe(input.logs);
  });

  it("accepts a partial page ending before the requested upper bound", () => {
    const entry = minedLog();
    expect(prepareStatePage(page([entry], { from: 100n, to: 100n }), expected, [])).toEqual([entry]);
  });

  it("accepts an empty partial page", () => {
    expect(prepareStatePage(page([], { from: 100n, to: 101n }), expected, [])).toEqual([]);
  });

  for (const [name, range] of [
    ["overlapping prefix", { from: 99n, to: 100n }],
    ["skipped prefix", { from: 101n, to: 102n }],
    ["reversed page", { from: 100n, to: 99n }],
    ["page past the requested end", { from: 100n, to: 103n }],
  ] as const) it(`classifies ${name} as a range error without log coordinates`, () => {
    expectFailure(page([], range), "range");
  });

  for (const range of [{ from: -1n, to: 102n }, { from: 103n, to: 102n }]) {
    it(`rejects invalid requested interval ${range.from}..${range.to}`, () => {
      expectFailure(page([], range), "range", undefined, [], range);
    });
  }

  it("sorts by block, transaction, and log index without changing the input", () => {
    const sorted = [minedLog(100n, 0, 1), minedLog(100n, 0, 4), minedLog(100n, 2, 8), minedLog(102n, 0, 0)];
    const input = page([sorted[3]!, sorted[2]!, sorted[1]!, sorted[0]!]);
    const before = structuredClone(input);
    input.logs.forEach(Object.freeze);
    Object.freeze(input.logs);
    Object.freeze(input);
    const result = prepareStatePage(input, expected, [header(100n), header(101n), header(102n)]);
    expect(result).toEqual(sorted);
    expect(result).not.toBe(input.logs);
    expect(input).toEqual(before);
  });

  it("leaves the input untouched when a later log fails validation", () => {
    const bad = { ...minedLog(), removed: true };
    const input = page([minedLog(102n), bad]);
    const before = structuredClone(input);
    expectFailure(input, "malformed", bad);
    expect(input).toEqual(before);
  });
});

describe("state log shape and journal witnesses", () => {
  it("accepts an omitted removed field", () => {
    const { removed: _removed, ...withoutRemoved } = minedLog();
    const entry = withoutRemoved as LogPage["logs"][number];
    expect(Object.hasOwn(entry, "removed")).toBe(false);
    expect(prepareStatePage(page([entry]), expected, [])).toEqual([entry]);
  });

  const malformed: [string, Partial<Log>][] = [
    ["removed log", { removed: true }],
    ["pending block number", { blockNumber: null }],
    ["negative block number", { blockNumber: -1n }],
    ["missing block hash", { blockHash: null }],
    ["missing transaction hash", { transactionHash: null }],
    ["missing transaction index", { transactionIndex: null }],
    ["missing log index", { logIndex: null }],
    ["negative transaction index", { transactionIndex: -1 }],
    ["negative log index", { logIndex: -1 }],
    ["fractional transaction index", { transactionIndex: 0.5 }],
    ["fractional log index", { logIndex: 0.5 }],
    ["unsafe transaction index", { transactionIndex: Number.MAX_SAFE_INTEGER + 1 }],
    ["unsafe log index", { logIndex: Number.MAX_SAFE_INTEGER + 1 }],
  ];
  for (const [name, overrides] of malformed) it(`rejects ${name} with its coordinates`, () => {
    const entry = { ...minedLog(), ...overrides } as LogPage["logs"][number];
    expectFailure(page([entry]), "malformed", entry);
  });

  for (const blockNumber of [99n, 103n]) it(`rejects a log outside its page at block ${blockNumber}`, () => {
    const entry = minedLog(blockNumber);
    expectFailure(page([entry]), "inconsistent", entry);
  });

  it("classifies a journal hash mismatch separately from endpoint corruption", () => {
    const entry = { ...minedLog(), blockHash: hash("other branch") };
    expectFailure(page([entry]), "journal-mismatch", entry, [header(100n)]);
  });

  it("accepts logs outside the retained journal", () => {
    const entries = [minedLog(100n), minedLog(101n), minedLog(102n)];
    expect(prepareStatePage(page(entries), expected, [header(102n)])).toEqual(entries);
  });

  it("compares hash values without depending on hex letter case", () => {
    const entry = minedLog();
    const witness = header(100n);
    const uppercase = { ...witness, hash: `0x${witness.hash.slice(2).toUpperCase()}` as typeof witness.hash };
    expect(prepareStatePage(page([entry]), expected, [uppercase])).toEqual([entry]);
  });
});

describe("state page internal consistency", () => {
  it("rejects two block hashes at one height outside the journal", () => {
    const first = minedLog();
    const second = { ...minedLog(100n, 1, 1), blockHash: hash("other block") };
    expectFailure(page([second, first]), "inconsistent", second);
  });

  it("rejects an identical log repeated twice", () => {
    const entry = minedLog();
    expectFailure(page([entry, { ...entry }]), "inconsistent", entry);
  });

  it("rejects a duplicate block-wide log index across transaction positions", () => {
    const first = minedLog(100n, 0, 2);
    const second = minedLog(100n, 1, 2);
    expectFailure(page([second, first]), "inconsistent", second);
  });

  it("rejects a nonadjacent repeated log index through the ordering cross-check", () => {
    const entries = [minedLog(100n, 0, 1), minedLog(100n, 0, 3), minedLog(100n, 1, 1)];
    expectFailure(page(entries), "inconsistent", entries[2]);
  });

  it("rejects transaction order that contradicts distinct log indexes", () => {
    const entries = [minedLog(100n, 0, 5), minedLog(100n, 1, 4)];
    expectFailure(page(entries), "inconsistent", entries[1]);
  });

  it("rejects one transaction hash at nonadjacent positions", () => {
    const first = minedLog();
    const middle = minedLog(100n, 1, 1);
    const last = { ...minedLog(100n, 2, 2), transactionHash: first.transactionHash };
    expectFailure(page([last, middle, first]), "inconsistent", last);
  });

  it("rejects one transaction hash in different blocks", () => {
    const first = minedLog();
    const second = { ...minedLog(102n), transactionHash: first.transactionHash };
    expectFailure(page([second, first]), "inconsistent", second);
  });

  it("rejects two transaction hashes at the same transaction position", () => {
    const first = minedLog();
    const second = { ...minedLog(100n, 0, 1), transactionHash: hash("different transaction") };
    expectFailure(page([second, first]), "inconsistent", second);
  });

  it("accepts several logs from one transaction and index resets in the next block", () => {
    const entries = [minedLog(100n, 0, 1), minedLog(100n, 0, 3), minedLog(101n, 0, 0)];
    expect(prepareStatePage(page(entries), expected, [])).toEqual(entries);
  });
});
