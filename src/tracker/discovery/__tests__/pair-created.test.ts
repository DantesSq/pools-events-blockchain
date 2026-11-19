import { describe, expect, it } from "bun:test";
import { decodeCreationLog } from "../creation-logs";
import { checkMinedCreationLog } from "../creation-logs/envelope";
import type { CreationLog } from "../creation-logs/shared";
import { decodePairCreated } from "@/pools/v2/protocols/univ2-events";
import { address, pairLog, v2 } from "./creation-fixtures";

describe("shared PairCreated decoder", () => {
  it("decodes an unknown factory without imposing a registered factory's CREATE2 scheme", () => {
    const log = { ...pairLog({ pair: address(999), pairCount: 17n }), address: address(888) };
    checkMinedCreationLog(log);
    expect(decodePairCreated(log)).toEqual({ token0: address(1), token1: address(2), pair: address(999), pairCount: 17n });
    expect(() => decodeCreationLog(v2, log)).toThrow("deployment and event");
    expect(() => decodeCreationLog(v2, { ...log, address: v2.target.sourceAddress })).toThrow("CREATE2");
  });
});

describe("shared mined creation validation", () => {
  it("accepts block zero and an unknown emitter without deployment constraints", () => {
    expect(() => checkMinedCreationLog({ ...pairLog(), address: address(888), blockNumber: 0n })).not.toThrow();
  });

  const invalid: [string, Partial<CreationLog>][] = [
    ["removed log", { removed: true }], ["pending log", { blockNumber: null as never }],
    ["negative block", { blockNumber: -1n }], ["numeric block", { blockNumber: 1 as never }],
    ["missing block hash", { blockHash: null as never }],
    ["missing transaction hash", { transactionHash: null as never }],
    ["negative log index", { logIndex: -1 }], ["fractional log index", { logIndex: 0.5 }],
    ["missing log index", { logIndex: null as never }],
    ["negative transaction index", { transactionIndex: -1 }],
    ["unsafe transaction index", { transactionIndex: Number.MAX_SAFE_INTEGER + 1 }],
  ];
  for (const [name, overrides] of invalid) it(`rejects ${name}`, () => {
    expect(() => checkMinedCreationLog({ ...pairLog(), ...overrides })).toThrow("not a valid mined log");
  });
});
