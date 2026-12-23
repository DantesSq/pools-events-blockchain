import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toHex } from "viem";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { migrate } from "../../db/migrate";
import { openTrackerDb, type TrackerDb } from "../../db/open";
import { listCheckpoints, writeCheckpoint } from "../../db/repositories/checkpoints";
import { setCursor } from "../../db/repositories/cursors";
import type { BlockRef } from "../../discovery/types";
import { restoreCheckpoint } from "../checkpoints/restore";
import { saveCheckpoint } from "../checkpoints/save";
import { HeadTracker } from "../../logs/head-tracker";
import { StatePoller } from "../poll";
import { StateStream, type StateStreamOptions } from "../stream";
import { branch, chainHarness, hash, log, pair } from "./fixtures/chain";

const dir = mkdtempSync(join(tmpdir(), "state-checkpoints-"));
const handles: TrackerDb[] = [];
afterAll(() => { for (const db of handles) db.close(); rmSync(dir, { recursive: true, force: true }); });
let serial = 0;
type State = { events: string[]; liquidity: bigint; ticks: Map<number, bigint> };
const encode = (state: State) => JSON.stringify({ events: state.events, liquidity: state.liquidity.toString(), ticks: [...state.ticks].map(([tick, value]) => [tick, value.toString()]) });
function decode(json: string): State {
  const state = JSON.parse(json) as { events: string[]; liquidity: string; ticks: [number, string][] };
  return { events: state.events, liquidity: BigInt(state.liquidity), ticks: new Map(state.ticks.map(([tick, value]) => [tick, BigInt(value)])) };
}
function fixture() {
  const chain = branch(15);
  const t = chainHarness(chain);
  const path = join(dir, `${serial++}.db`);
  const db = openTrackerDb(path);
  handles.push(db);
  migrate(db);
  type Initial = StateStreamOptions<State, string>["initial"];
  const seed: Initial = { cursor: { number: 9n, hash: chain[9]!.hash }, states: new Map([[pair, { events: [] as string[], liquidity: 1n << 150n, ticks: new Map([[-10, -12n], [10, 12n]]) }]]) };
  function create(initial: Initial & { scope?: unknown } = seed) {
    return new StateStream({
      scope: { chain: "ETH", family: "v2", stream: "v2" }, reorgDepth: 4, initial,
      decodeLog: (entry) => ({ poolId: entry.address, event: entry.blockHash }),
      applyEvent(draft, event) { draft.events.push(event); draft.liquidity++; return draft; },
    });
  }
  const stream = create();
  function advance(number: number) {
    const header = chain[number]!;
    stream.applyPage({ from: header.number, to: header.number, logs: [log(header)] }, header);
  }
  const save = () => saveCheckpoint({ db, stream, encodeState: encode });
  const restore = (decodeState = decode) => restoreCheckpoint({ db, pool: t.pool, scope: stream.scope, decodeState });
  return { ...t, db, path, stream, chain, create, advance, save, restore };
}

describe("checkpoint state encoding", () => {
  it("round-trips large signed bigint values and Maps without changing the live state", async () => {
    const t = fixture();
    t.advance(10);
    const expected = t.stream.snapshot();
    expect(t.save()).toEqual(expected.cursor);
    expect(t.stream.snapshot()).toEqual(expected);
    const result = await t.restore();
    expect(result.kind).toBe("restored");
    if (result.kind !== "restored") throw new Error("Expected checkpoint");
    expect<unknown>(result.snapshot).toEqual(expected);
    expect(result.replayFrom).toBe(11n);
    const restored = t.create(result.snapshot);
    expect(restored.rollback(t.chain[9]!)).toMatchObject({ kind: "recovery-required", reason: "outside-retention" });
  });

  it("encodes outside the transaction and discards all writes if an encoder throws", () => {
    const t = fixture();
    t.save();
    t.advance(10);
    const extraPair = toHex(2, { size: 20 });
    const snapshot = t.stream.snapshot();
    const initial = {
      ...snapshot,
      states: new Map([...snapshot.states, [extraPair, structuredClone(snapshot.states.get(pair)!)]]),
      statuses: new Map([...snapshot.statuses, [extraPair, "synced" as const]]),
    };
    const stream = t.create(initial);
    let calls = 0;
    expect(() => saveCheckpoint({ db: t.db, stream, encodeState(state) {
      expect(t.db.inTransaction).toBe(false);
      if (++calls === 2) throw new Error("encode failure");
      state.events.push("encoder mutation");
      return encode(state);
    } })).toThrow("encode failure");
    expect(listCheckpoints(t.db, stream.scope).map(({ cursor }) => cursor.number)).toEqual([9n]);
    expect(stream.snapshot()).toEqual(initial);
  });

  it("does not expose partially decoded state or fall back on a corrupt canonical checkpoint", async () => {
    const t = fixture();
    t.save(); t.advance(10); t.save();
    await expect(t.restore(() => { throw new Error("decode failure"); })).rejects.toThrow("decode failure");
    expect(t.blockCalls.map(({ query }) => query.blockNumber)).toEqual([10n]);
    expect(listCheckpoints(t.db, t.stream.scope)).toHaveLength(2);
  });

  it("detaches returned values from references retained by the decoder", async () => {
    const t = fixture();
    t.save();
    const retained: State[] = [];
    const result = await t.restore((json) => { const state = decode(json); retained.push(state); return state; });
    if (result.kind !== "restored") throw new Error("Expected checkpoint");
    retained[0]!.events.push("mutated"); retained[0]!.ticks.clear();
    expect<unknown>(result.snapshot).toEqual(t.stream.snapshot());
  });
});

describe("a save that holds the process", () => {
  it("is told with the stream, the block, the size and the time of each part", () => {
    const t = fixture();
    t.advance(10);
    const lines: string[] = [];
    saveCheckpoint({ db: t.db, stream: t.stream, encodeState: encode, slowMs: 0, log: { info: (line: string) => { lines.push(line); } } });
    const stateKb = Math.round(encode(t.stream.getState(pair)!).length / 1000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(
      `^\\[checkpoint\\] ETH v2 block 10: 1 pools, ${stateKb} kB of state, held the process \\d+ ms \\(copy \\d+, encode \\d+, rows \\d+, prune \\d+, commit \\d+\\)$`));
  });

  it("names a v4 stream by its PoolManager", () => {
    const t = fixture();
    const manager = toHex(4, { size: 20 });
    const stream = new StateStream<State, string>({
      scope: { chain: "ETH", family: "v4", stream: manager }, reorgDepth: 4, initial: { cursor: t.chain[9]!, states: new Map() },
      decodeLog: (entry) => ({ poolId: entry.address, event: entry.blockHash }), applyEvent: (draft) => draft,
    });
    const lines: string[] = [];
    saveCheckpoint({ db: t.db, stream, encodeState: encode, slowMs: 0, log: { info: (line: string) => { lines.push(line); } } });
    expect(lines[0]).toStartWith(`[checkpoint] ETH v4:${manager} block 9: 0 pools, 0 kB of state, `);
  });

  it("says nothing about a fast one", () => {
    const t = fixture();
    const lines: string[] = [];
    saveCheckpoint({ db: t.db, stream: t.stream, encodeState: encode, slowMs: 60_000, log: { info: (line: string) => { lines.push(line); } } });
    expect(lines).toEqual([]);
  });
});

describe("canonical checkpoint selection", () => {
  it("selects the newest complete canonical version without mixing pool states", async () => {
    const t = fixture();
    const expected = new Map<bigint, ReturnType<typeof t.stream.snapshot>>();
    for (const number of [10, 11, 12]) { t.advance(number); t.save(); expected.set(BigInt(number), t.stream.snapshot()); }
    t.setAll(branch(15, "fork", t.chain.slice(0, 11)));
    const result = await t.restore();
    expect<unknown>(result).toEqual({ kind: "restored", snapshot: expected.get(10n)!, replayFrom: 11n });
    expect(t.blockCalls.map(({ query }) => query.blockNumber)).toEqual([12n, 11n, 10n, 10n]);
    expect(t.pool.stats().every((endpoint) => Object.keys(endpoint.errorsByKind).length === 0)).toBe(true);
  });

  it("returns snapshot-required without RPCs when no checkpoint exists", async () => {
    const t = fixture();
    expect(await t.restore()).toEqual({ kind: "snapshot-required", reason: "no-checkpoints" });
    expect(t.blockCalls).toEqual([]);
  });

  it("returns snapshot-required if all three saved versions are orphaned", async () => {
    const t = fixture();
    for (const number of [10, 11, 12]) { t.advance(number); t.save(); }
    t.setAll(branch(15, "fork"));
    expect(await t.restore()).toEqual({ kind: "snapshot-required", reason: "no-canonical-checkpoint" });
    expect(t.blockCalls.map(({ query }) => query.blockNumber)).toEqual([12n, 11n, 10n]);
  });

  it("aborts on unavailable headers instead of treating them as proof of an orphan", async () => {
    const t = fixture();
    t.save(); t.advance(10); t.save();
    t.onBlock((_endpoint, query) => query.blockNumber === 10n ? null : undefined);
    await expect(t.restore()).rejects.toMatchObject({ kind: "behind-head" });
    expect(t.blockCalls.map(({ query }) => query.blockNumber)).toEqual([10n, 10n]);
  });

  it("fails over on an invalid verification header without downgrading the checkpoint", async () => {
    const t = fixture();
    t.advance(10); t.save();
    t.onBlock((endpoint, query) => endpoint === 0 && query.blockNumber === 10n ? t.chain[11]! : undefined);
    expect(await t.restore()).toMatchObject({ kind: "restored", replayFrom: 11n });
    expect(t.pool.stats()[0]!.errorsByKind["invalid-response"]).toBe(2);
  });

  it("aborts if the selected block changes during decoding and leaves storage untouched", async () => {
    const t = fixture();
    t.advance(10); t.save();
    const headers = listCheckpoints(t.db, t.stream.scope);
    await expect(t.restore((json) => { t.setAll(branch(15, "fork")); return decode(json); })).rejects.toMatchObject({ kind: "head-moved" });
    expect(listCheckpoints(t.db, t.stream.scope)).toEqual(headers);
    expect(t.pool.stats().every((endpoint) => endpoint.coolingDownUntil === null)).toBe(true);
  });

  it("does not keep a database transaction open while waiting for RPC", async () => {
    const t = fixture();
    t.save();
    t.onBlock(() => { expect(t.db.inTransaction).toBe(false); });
    expect(await t.restore()).toMatchObject({ kind: "restored" });
  });

  it("detects a checkpoint replacement while canonical verification is pending", async () => {
    const t = fixture();
    t.save();
    let replaced = false;
    t.onBlock(() => {
      if (replaced) return;
      replaced = true;
      writeCheckpoint(t.db, { scope: t.stream.scope, cursor: { number: 9n, hash: hash("replacement") }, states: new Map(), statuses: new Map() });
    });
    await expect(t.restore()).rejects.toThrow("changed or was pruned");
  });

  it("restores an empty tracked set at its saved block", async () => {
    const t = fixture();
    writeCheckpoint(t.db, { scope: t.stream.scope, cursor: t.chain[10]!, states: new Map(), statuses: new Map() });
    const result = await t.restore();
    expect(result).toMatchObject({ kind: "restored", replayFrom: 11n });
    if (result.kind !== "restored") throw new Error("Expected checkpoint");
    expect(result.snapshot.states.size).toBe(0);
  });
});

describe("checkpoint replay", () => {
  it("ignores a newer unrelated cursor and matches uninterrupted processing after reopening storage", async () => {
    const t = fixture();
    for (const number of [10, 11, 12]) { t.advance(number); t.save(); }
    t.advance(13);
    setCursor(t.db, "test:checkpoint-replay", { number: 14n, hash: t.chain[14]!.hash });
    t.db.close(); handles.splice(handles.indexOf(t.db), 1);
    const db = openTrackerDb(t.path); handles.push(db);
    const restored = await restoreCheckpoint({ db, pool: t.pool, scope: t.stream.scope, decodeState: decode });
    expect(restored).toMatchObject({ kind: "restored", replayFrom: 13n });
    if (restored.kind !== "restored") throw new Error("Expected checkpoint");
    const stream = t.create(restored.snapshot);
    const poller = new StatePoller({ pool: t.pool, tracker: new HeadTracker({ pool: t.pool, config: t.config }), config: t.config, stream,
      request: { streamId: "test:checkpoint-replay", shape: "address", address: pair, event: UNIV2_SYNC_EVENT },
    });
    expect(await poller.poll()).toMatchObject({ kind: "initialized" });
    expect(await poller.poll()).toMatchObject({ kind: "processed" });
    t.advance(14); t.advance(15);
    expect(stream.snapshot()).toEqual(t.stream.snapshot());
    expect(t.logCalls[0]!.from).toBe(13n);
    expect(listCheckpoints(db, stream.scope)[0]!.cursor.number).toBe(12n);
  });
});
