import { describe, expect, it } from "bun:test";
import { toHex, type Address } from "viem";
import type { StateLog } from "../../state/stream";
import type { PoolId } from "../../state/undo-journal";
import { branch, pair } from "../../state/__tests__/fixtures/chain";
import { createV2Stream, decodeSyncLog, decodeV2State, encodeV2State, v2StreamScope, type V2TrackedState } from "../state";
import { syncLog } from "./fixtures/pairs";

const pairB = toHex(2, { size: 20 });
const chain = branch(14);

function sync(number: number, address: Address, reserve0: bigint, reserve1: bigint, logIndex = 0): StateLog {
  return syncLog(chain[number]!, address, reserve0, reserve1, logIndex);
}

function stream(states: ReadonlyMap<PoolId, V2TrackedState> = new Map([[pair, { reserve0: 1n, reserve1: 2n, blockNumber: 9n }]])) {
  return createV2Stream({ chain: "ETH", reorgDepth: 4, initial: { cursor: chain[9]!, states } });
}

function apply(s: ReturnType<typeof stream>, number: number, logs: StateLog[]) {
  const header = chain[number]!;
  return s.applyPage({ from: header.number, to: header.number, logs }, header, [header]);
}

describe("v2 Sync stream", () => {
  it("names the chain-wide stream after its family", () => {
    expect(v2StreamScope("ETH")).toEqual({ chain: "ETH", family: "v2", stream: "v2" });
    expect(stream().scope).toEqual(v2StreamScope("ETH"));
  });

  it("decodes the emitter as the pool and the reserves as the event", () => {
    expect(decodeSyncLog(sync(10, pairB, 5n, 7n))).toEqual({ poolId: pairB, event: { reserve0: 5n, reserve1: 7n } });
  });

  it("overwrites reserves with the last Sync of the block and stamps its number", () => {
    const s = stream();
    apply(s, 10, [sync(10, pair, 100n, 200n, 0), sync(10, pair, 110n, 190n, 1)]);
    expect(s.getState(pair)).toEqual({ reserve0: 110n, reserve1: 190n, blockNumber: 10n });
    apply(s, 11, []);
    expect(s.getState(pair)).toEqual({ reserve0: 110n, reserve1: 190n, blockNumber: 10n });
  });

  it("drops Syncs from pairs it does not hold, without a snapshot they cannot join", () => {
    const s = stream();
    expect(apply(s, 10, [sync(10, pairB, 5n, 7n)])).toMatchObject({ appliedLogs: 0 });
    expect(s.has(pairB)).toBe(false);
  });

  it("drops a malformed Sync of a pair it does not hold, so a stranger cannot fail the page", () => {
    const s = stream();
    expect(apply(s, 10, [{ ...sync(10, pairB, 1n, 1n), data: "0x" }, sync(10, pair, 3n, 4n, 1)])).toMatchObject({ appliedLogs: 1 });
    expect(s.getState(pair)).toEqual({ reserve0: 3n, reserve1: 4n, blockNumber: 10n });
  });

  it("fails the page on a Sync that does not decode, instead of guessing", () => {
    const s = stream();
    expect(() => apply(s, 10, [{ ...sync(10, pair, 1n, 1n), data: "0x" }])).toThrow();
    expect(s.cursor()).toMatchObject({ number: 9n, hash: chain[9]!.hash });
  });

  it("restores the previous reserves on rollback", () => {
    const s = stream();
    apply(s, 10, [sync(10, pair, 100n, 200n)]);
    apply(s, 11, [sync(11, pair, 300n, 400n)]);
    const fork = branch(11, "fork", chain.slice(0, 11));
    expect(s.rollback(fork[10]!)).toMatchObject({ kind: "rolled-back", removedBlocks: 1n });
    expect(s.getState(pair)).toEqual({ reserve0: 100n, reserve1: 200n, blockNumber: 10n });
  });
});

describe("v2 checkpoint codec", () => {
  it("round-trips through decimal strings, including the uint112 maximum", () => {
    const state = { reserve0: (1n << 112n) - 1n, reserve1: 0n, blockNumber: 23_000_000n };
    expect(JSON.parse(encodeV2State(state))).toEqual({ reserve0: String((1n << 112n) - 1n), reserve1: "0", blockNumber: "23000000" });
    expect(decodeV2State(encodeV2State(state))).toEqual(state);
  });

  for (const [name, json] of [
    ["a number instead of a string", '{"reserve0":1,"reserve1":"2","blockNumber":"3"}'],
    ["a missing field", '{"reserve0":"1","reserve1":"2"}'],
    ["a negative value", '{"reserve0":"-1","reserve1":"2","blockNumber":"3"}'],
    ["a leading zero", '{"reserve0":"01","reserve1":"2","blockNumber":"3"}'],
    ["a non-object", '"state"'],
  ] as const) it(`rejects ${name}`, () => {
    expect(() => decodeV2State(json)).toThrow();
  });
});
