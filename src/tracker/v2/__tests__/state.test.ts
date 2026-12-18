import { describe, expect, it } from "bun:test";
import { encodeAbiParameters, toEventSelector, toHex, type AbiEvent, type Address } from "viem";
import { AERODROME_SYNC_EVENT } from "@/pools/v2/protocols/aerodrome/abi";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { HeadTracker } from "../../logs/head-tracker";
import type { StateLog } from "../../state/stream";
import type { PoolId } from "../../state/undo-journal";
import { branch, chainHarness, pair } from "../../state/__tests__/fixtures/chain";
import { createV2Poller, createV2Stream, decodeSyncLog, decodeV2State, encodeV2State, v2StreamScope, v2SyncEvents, type V2TrackedState } from "../state";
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
    expect(decodeSyncLog(sync(10, pairB, 5n, 7n), v2SyncEvents("ETH"))).toEqual({ poolId: pairB, event: { reserve0: 5n, reserve1: 7n } });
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

describe("a chain's Sync events", () => {
  const wideSync = (address: Address, reserve0: bigint, reserve1: bigint, logIndex = 0): StateLog => ({
    ...sync(10, address, 0n, 0n, logIndex), topics: [toEventSelector(AERODROME_SYNC_EVENT)],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [reserve0, reserve1]),
  });

  it("are Uniswap's alone on ETH, asked for with the one-event filter the chain has always sent", async () => {
    expect([...v2SyncEvents("ETH").values()]).toEqual([UNIV2_SYNC_EVENT]);
    const blocks = branch(12);
    const t = chainHarness(blocks);
    const queries: object[] = [];
    t.onLogs((_endpoint, query) => { queries.push(query); return []; });
    const poller = createV2Poller({ pool: t.pool, tracker: new HeadTracker({ pool: t.pool, config: t.config }), config: t.config,
      stream: createV2Stream({ chain: "ETH", reorgDepth: t.config.reorgDepth, initial: { cursor: blocks[9]!, states: new Map() } }) });
    await poller.poll(); await poller.poll();
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(query).toMatchObject({ event: UNIV2_SYNC_EVENT });
      expect(query).not.toHaveProperty("events");
    }
  });

  it("are asked for together on BASE, in one filter of both", async () => {
    const blocks = branch(12);
    const t = chainHarness(blocks);
    const config = { ...t.config, chain: "BASE" as const };
    const queries: { events?: readonly AbiEvent[] }[] = [];
    t.onLogs((_endpoint, query: object) => { queries.push(query); return []; });
    const poller = createV2Poller({ pool: t.pool, tracker: new HeadTracker({ pool: t.pool, config }), config,
      stream: createV2Stream({ chain: "BASE", reorgDepth: config.reorgDepth, initial: { cursor: blocks[9]!, states: new Map() } }) });
    await poller.poll(); await poller.poll();
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(query.events).toEqual([UNIV2_SYNC_EVENT, AERODROME_SYNC_EVENT]);
      expect(query).not.toHaveProperty("event");
    }
  });

  it("add Aerodrome's wider Sync on BASE, where one stream applies both", () => {
    expect([...v2SyncEvents("BASE").keys()]).toEqual([toEventSelector(UNIV2_SYNC_EVENT), toEventSelector(AERODROME_SYNC_EVENT)]);
    const held = { reserve0: 1n, reserve1: 2n, blockNumber: 9n };
    const s = createV2Stream({ chain: "BASE", reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map([[pair, held], [pairB, held]]) } });
    expect(apply(s, 10, [sync(10, pair, 3n, 4n), wideSync(pairB, 2n ** 200n, 7n, 1)])).toMatchObject({ appliedLogs: 2 });
    expect(s.getState(pair)).toEqual({ reserve0: 3n, reserve1: 4n, blockNumber: 10n });
    expect(s.getState(pairB)).toEqual({ reserve0: 2n ** 200n, reserve1: 7n, blockNumber: 10n });
  });

  it("fail an ETH page holding a Sync the chain's query never asked for", () => {
    const s = stream();
    expect(() => apply(s, 10, [wideSync(pair, 3n, 4n)])).toThrow("not a Sync this stream asked for");
    expect(s.cursor()).toMatchObject({ number: 9n, hash: chain[9]!.hash });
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
