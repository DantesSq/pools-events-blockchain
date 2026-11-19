import { describe, expect, it } from "bun:test";
import { toHex } from "viem";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { HeadTracker } from "../../logs/head-tracker";
import { createTrackerMetrics } from "../../metrics/collector";
import { StatePoller } from "../poll";
import { StateStream } from "../stream";
import { branch, chainHarness, hash, log, pair } from "./fixtures/chain";

type State = { events: string[] };
const pairB = toHex(2, { size: 20 });
const pairC = toHex(3, { size: 20 });

function stream(initial = branch(12), cursor = 9) {
  return new StateStream<State, string>({
    scope: { chain: "ETH", family: "v2", stream: "v2" },
    reorgDepth: 4,
    initial: { cursor: initial[cursor]!, states: new Map([[pair, { events: [] }]]) },
    decodeLog: (entry) => ({ poolId: entry.address, event: entry.blockHash }),
    applyEvent: (draft, event) => { draft.events.push(event); return draft; },
  });
}

/** apply block `number` of `chain` with one Sync log per listed pool */
function advance(s: ReturnType<typeof stream>, chain: ReturnType<typeof branch>, number: number, pools = [pair]) {
  const header = chain[number]!;
  const logs = pools.map((address, logIndex) => ({ ...log(header), address, logIndex }));
  s.applyPage({ from: header.number, to: header.number, logs }, header, [header]);
}

describe("stream membership", () => {
  it("admits pools at the cursor and applies their logs from the next block on", () => {
    const chain = branch(12);
    const s = stream(chain);
    advance(s, chain, 10, [pair, pairB]);
    expect(s.has(pairB)).toBe(false);
    expect(s.admit([[pairB, { events: ["snapshot"] }]], chain[10]!)).toEqual({ admitted: 1, cursor: s.cursor() });
    advance(s, chain, 11, [pair, pairB]);
    expect(s.getState(pairB)).toEqual({ events: ["snapshot", chain[11]!.hash] });
    expect(s.getStatus(pairB)).toBe("synced");
  });

  it("refuses a snapshot pinned to any block but the cursor", () => {
    const chain = branch(12);
    const s = stream(chain);
    advance(s, chain, 10);
    expect(() => s.admit([[pairB, { events: [] }]], chain[9]!)).toThrow("does not match the processing cursor");
    expect(() => s.admit([[pairB, { events: [] }]], { ...chain[10]!, hash: hash("other") })).toThrow("does not match");
    expect(s.has(pairB)).toBe(false);
  });

  it("marks a pool resyncing when a rollback removes the block its snapshot was pinned to", () => {
    const chain = branch(12);
    const s = stream(chain);
    advance(s, chain, 10);
    s.admit([[pairB, { events: ["at 10"] }]], chain[10]!);
    advance(s, chain, 11, [pair, pairB]);
    advance(s, chain, 12, [pair, pairB]);

    // back to 10: the admit block survives, the pool stays synced with its before-image restored
    expect(s.rollback(chain[10]!)).toMatchObject({ kind: "rolled-back", resyncing: [] });
    expect(s.getState(pairB)).toEqual({ events: ["at 10"] });
    expect(s.getStatus(pairB)).toBe("synced");

    // back to 9: the admit block is gone; the snapshot proves nothing any more
    expect(s.rollback(chain[9]!)).toMatchObject({ kind: "rolled-back", resyncing: [pairB] });
    expect(s.getStatus(pairB)).toBe("resyncing");
    expect(s.getStatus(pair)).toBe("synced");
  });

  it("re-admitting a resyncing pool makes it synced again", () => {
    const chain = branch(12);
    const s = stream(chain);
    advance(s, chain, 10);
    expect(s.markResyncing([pair, pairC])).toEqual({ marked: 1 });
    expect(s.getStatus(pair)).toBe("resyncing");
    advance(s, chain, 11);
    expect(s.getState(pair)!.events).toEqual([chain[10]!.hash, chain[11]!.hash]); // logs still apply
    s.admit([[pair, { events: ["fresh"] }]], chain[11]!);
    expect(s.getStatus(pair)).toBe("synced");
    expect(s.getState(pair)).toEqual({ events: ["fresh"] });
  });

  it("evicts pools, and a later rollback does not resurrect them", () => {
    const chain = branch(12);
    const s = stream(chain);
    advance(s, chain, 10);
    advance(s, chain, 11);
    expect(s.evict([pair, pairC])).toEqual({ evicted: 1 });
    expect(s.has(pair)).toBe(false);
    expect(s.rollback(chain[9]!)).toMatchObject({ kind: "rolled-back", changedPools: 0 });
    expect(s.has(pair)).toBe(false);
    expect(s.statuses().size).toBe(0);
  });

  it("carries statuses through the snapshot and back into a new stream", () => {
    const chain = branch(12);
    const s = stream(chain);
    s.markResyncing([pair]);
    const snapshot = s.snapshot();
    expect(snapshot.statuses).toEqual(new Map([[pair, "resyncing"]]));
    const restored = new StateStream<State, string>({
      scope: snapshot.scope, reorgDepth: 4, initial: snapshot,
      decodeLog: () => null, applyEvent: (draft) => draft,
    });
    expect(restored.getStatus(pair)).toBe("resyncing");
  });
});

describe("poller membership and status", () => {
  function setup(initial = branch(12)) {
    const t = chainHarness(initial);
    const tracker = new HeadTracker({ pool: t.pool, config: t.config });
    const s = stream(initial);
    const poller = new StatePoller({ pool: t.pool, tracker, config: t.config, stream: s,
      metrics: createTrackerMetrics("ETH").stream("test:membership"),
      request: { streamId: "test:membership", shape: "dense-topic", event: UNIV2_SYNC_EVENT },
    });
    return { ...t, tracker, stream: s, poller };
  }

  it("layers `stale` over the stream's own status", async () => {
    const t = setup();
    expect(t.poller.poolStatus(pair)).toBe("stale");
    await t.poller.poll(); await t.poller.poll();
    expect(t.poller.poolStatus(pair)).toBe("synced");
    expect(t.poller.poolStatus(pairB)).toBeUndefined();
    t.stream.markResyncing([pair]);
    expect(t.poller.poolStatus(pair)).toBe("resyncing");
    t.setChain(0, branch(11));
    await t.poller.poll();
    expect(t.poller.status()).toEqual({ stale: true, reason: "behind" });
    expect(t.poller.statuses()).toEqual(new Map([[pair, "resyncing"]]));
  });

  it("admits a batch read at the held cursor, refusing polls meanwhile", async () => {
    const t = setup();
    await t.poller.poll(); await t.poller.poll();
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { release = resolve; });
    const admitted = t.poller.admit(async (at) => {
      expect(at).toEqual({ number: 12n, hash: branch(12)[12]!.hash });
      await reading;
      return [[pairB, { events: ["pinned"] }]];
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await t.poller.poll()).toMatchObject({ kind: "waiting", reason: "admit-pending" });
    release();
    expect(await admitted).toEqual({ admitted: 1, cursor: t.stream.cursor() });
    expect(t.poller.poolStatus(pairB)).toBe("synced");
    t.setAll(branch(13));
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", cursor: { number: 13n } });
  });

  it("verifies the cursor is still canonical before admitting", async () => {
    const t = setup();
    await t.poller.poll(); await t.poller.poll();
    t.setAll(branch(13, "fork", branch(12).slice(0, 11)));
    await expect(t.poller.admit(async () => [[pairB, { events: [] }]])).rejects.toMatchObject({ kind: "head-moved" });
    expect(t.stream.has(pairB)).toBe(false);
  });

  it("two streams share one head tracker: one head request per cycle, both see the reorg", async () => {
    const initial = branch(12);
    const t = chainHarness(initial);
    const tracker = new HeadTracker({ pool: t.pool, config: t.config });
    const make = (streamId: string) => new StatePoller({ pool: t.pool, tracker, config: t.config, stream: stream(initial),
      request: { streamId, shape: "dense-topic", event: UNIV2_SYNC_EVENT } });
    const pollers = [make("a"), make("b")];
    const cycle = async () => {
      const update = await tracker.poll();
      return Promise.all(pollers.map((poller) => poller.poll(update)));
    };
    await cycle(); await cycle();
    const heads = () => t.blockCalls.filter(({ query }) => query.blockTag === "latest").length;
    const before = heads();
    t.setAll(branch(13, "fork", initial.slice(0, 11)));
    const results = await cycle();
    expect(heads() - before).toBe(1);
    expect(results.map((result) => result.kind)).toEqual(["processed", "processed"]);
    expect(results.map((result) => "removedBlocks" in result && result.removedBlocks)).toEqual([2n, 2n]);
  });
});
