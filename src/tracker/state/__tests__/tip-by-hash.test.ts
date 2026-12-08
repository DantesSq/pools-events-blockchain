import { describe, expect, it } from "bun:test";
import { parseAbiItem, toEventSelector, type Hash } from "viem";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { BlockLogs } from "../../logs/block-logs";
import { HeadTracker } from "../../logs/head-tracker";
import type { BlockHeader } from "../../logs/types";
import { readAll } from "../../logs/__tests__/read-all";
import { JournalLogSource } from "../../logs/journal-source";
import { StatePoller } from "../poll";
import { StateStream } from "../stream";
import { branch, chainHarness, hash, pair } from "./fixtures/chain";

const request = { streamId: "state:v2", shape: "dense-topic" as const, event: UNIV2_SYNC_EVENT };

describe("journal log source: by hash inside the reorg window", () => {
  it("reads journaled blocks one by one by hash, and everything below them by range", async () => {
    const chain = branch(20);
    const t = chainHarness(chain, { range: 5, tipByBlockHash: true });
    const source = new JournalLogSource({ pool: t.pool, config: t.config, tracker: { headers: () => chain.slice(17) } });
    const pages = await readAll(source, { ...request, fromBlock: 5n, toBlock: 20n });
    expect(pages.map(({ from, to }) => [from, to])).toEqual([[5n, 9n], [10n, 14n], [15n, 16n], [17n, 17n], [18n, 18n], [19n, 19n], [20n, 20n]]);
    expect(t.logCalls.map((call) => call.byHash ?? "range")).toEqual(["range", "range", "range", chain[17]!.hash, chain[18]!.hash, chain[19]!.hash, chain[20]!.hash]);
    expect(pages.at(-1)!.logs.map((log) => log.blockHash)).toEqual([chain[20]!.hash]);
    // only a page read by hash says which block it is pinned to
    expect(pages.map((page) => page.blockHash)).toEqual([undefined, undefined, undefined, chain[17]!.hash, chain[18]!.hash, chain[19]!.hash, chain[20]!.hash]);
  });

  it("asks for a new head poll when no endpoint knows a journaled hash", async () => {
    const chain = branch(12);
    const t = chainHarness(chain, { tipByBlockHash: true });
    for (const endpoint of t.endpoints) endpoint.missing.add(chain[12]!.hash);
    const source = new JournalLogSource({ pool: t.pool, config: t.config, tracker: { headers: () => chain.slice(9) } });
    await expect(source.page({ ...request, fromBlock: 12n, toBlock: 12n })).rejects.toMatchObject({ kind: "head-moved" });
    expect(t.logCalls.map((call) => call.endpoint)).toEqual([0, 1]);
  });

  it("uses only hashes when the whole request lies inside the journal", async () => {
    const chain = branch(12);
    const t = chainHarness(chain, { tipByBlockHash: true });
    const source = new JournalLogSource({ pool: t.pool, config: t.config, tracker: { headers: () => chain.slice(9) } });
    expect((await readAll(source, { ...request, fromBlock: 10n, toBlock: 12n })).map(({ from }) => from)).toEqual([10n, 11n, 12n]);
    expect(t.logCalls.every((call) => call.byHash)).toBe(true);
  });

  it("an endpoint that does not know the hash fails over instead of answering empty", async () => {
    const chain = branch(12);
    const t = chainHarness(chain, { tipByBlockHash: true });
    t.endpoints[0]!.missing.add(chain[12]!.hash);
    const source = new JournalLogSource({ pool: t.pool, config: t.config, tracker: { headers: () => chain.slice(9) } });
    const pages = await readAll(source, { ...request, fromBlock: 12n, toBlock: 12n });
    expect(pages[0]!.logs).toHaveLength(1);
    expect(t.logCalls.map((call) => call.endpoint)).toEqual([0, 1]);
    expect(t.pool.stats()[0]!.errorsByKind).toEqual({ "behind-head": 1 });
  });

  it("rejects an answer whose logs belong to another block", async () => {
    const chain = branch(12);
    const t = chainHarness(chain, { tipByBlockHash: true });
    t.onLogs((endpoint, _query, logs) => endpoint === 0 ? logs.map((entry) => ({ ...entry, blockHash: hash("other") })) : logs);
    const source = new JournalLogSource({ pool: t.pool, config: t.config, tracker: { headers: () => chain.slice(9) } });
    expect((await readAll(source, { ...request, fromBlock: 12n, toBlock: 12n }))[0]!.logs[0]!.blockHash).toBe(chain[12]!.hash);
    expect(t.pool.stats()[0]!.errorsByKind).toEqual({ "invalid-response": 1 });
  });

  it("with a by-hash limit, reads a longer request as one range page and a short one by hash", async () => {
    const chain = branch(12);
    const t = chainHarness(chain, { range: 5, tipByBlockHash: true });
    const source = new JournalLogSource({ pool: t.pool, config: t.config, tracker: { headers: () => chain.slice(9) }, maxBlocksByHash: 2 });
    expect((await readAll(source, { ...request, fromBlock: 10n, toBlock: 12n })).map(({ from, to }) => [from, to])).toEqual([[10n, 12n]]);
    expect((await readAll(source, { ...request, fromBlock: 11n, toBlock: 12n })).map(({ from, to }) => [from, to])).toEqual([[11n, 11n], [12n, 12n]]);
    expect(t.logCalls.map((call) => call.byHash ?? "range")).toEqual(["range", chain[11]!.hash, chain[12]!.hash]);
  });

  it("switches to hashes once a range page leaves no more than the limit", async () => {
    const chain = branch(12);
    const t = chainHarness(chain, { range: 2, tipByBlockHash: true });
    const source = new JournalLogSource({ pool: t.pool, config: t.config, tracker: { headers: () => chain.slice(9) }, maxBlocksByHash: 1 });
    expect((await readAll(source, { ...request, fromBlock: 10n, toBlock: 12n })).map(({ from, to }) => [from, to])).toEqual([[10n, 11n], [12n, 12n]]);
    expect(t.logCalls.map((call) => call.byHash ?? "range")).toEqual(["range", chain[12]!.hash]);
  });

  it("rejects an invalid by-hash limit", () => {
    const chain = branch(12);
    const t = chainHarness(chain, { tipByBlockHash: true });
    for (const maxBlocksByHash of [0, 1.5]) {
      expect(() => new JournalLogSource({ pool: t.pool, config: t.config, tracker: { headers: () => chain }, maxBlocksByHash })).toThrow("Invalid by-hash block limit");
    }
  });

  it("refuses to guess a block the journal does not hold", async () => {
    const chain = branch(12);
    const t = chainHarness(chain, { tipByBlockHash: true });
    const source = new JournalLogSource({ pool: t.pool, config: t.config, tracker: { headers: () => [chain[10]!, chain[12]!] } });
    await expect(readAll(source, { ...request, fromBlock: 10n, toBlock: 12n })).rejects.toMatchObject({ kind: "head-moved" });
  });
});

describe("journal log sources sharing one read per block (D55)", () => {
  function shared(chain: BlockHeader[]) {
    const t = chainHarness(chain, { tipByBlockHash: true });
    // the harness's logs carry no topic: give them the requested event's, as a node's would have
    t.onLogs((_endpoint, _query, logs) => logs.map((entry) => ({ ...entry, topics: [toEventSelector(UNIV2_SYNC_EVENT)] })));
    const tracker = { headers: () => chain.slice(9) };
    const blockLogs = new BlockLogs({ pool: t.pool, tracker });
    return { ...t, tracker, blockLogs };
  }

  it("reads a journaled block once for every source, a source further behind included", async () => {
    const chain = branch(12);
    const t = shared(chain);
    const head = new JournalLogSource({ pool: t.pool, config: t.config, tracker: t.tracker, blockLogs: t.blockLogs });
    const behind = new JournalLogSource({ pool: t.pool, config: t.config, tracker: t.tracker, blockLogs: t.blockLogs, maxBlocksByHash: 2 });
    const first = await readAll(head, { ...request, fromBlock: 10n, toBlock: 12n });
    const second = await readAll(behind, { ...request, fromBlock: 11n, toBlock: 12n });
    expect(t.logCalls.map((call) => call.byHash)).toEqual([chain[10]!.hash, chain[11]!.hash, chain[12]!.hash]);
    expect(second.map(({ logs }) => logs)).toEqual(first.slice(1).map(({ logs }) => logs));
    expect(second.map(({ blockHash }) => blockHash)).toEqual([chain[11]!.hash, chain[12]!.hash]);
  });

  it("asks for a new head poll when no endpoint knows a journaled hash", async () => {
    const chain = branch(12);
    const t = shared(chain);
    for (const endpoint of t.endpoints) endpoint.missing.add(chain[12]!.hash);
    const source = new JournalLogSource({ pool: t.pool, config: t.config, tracker: t.tracker, blockLogs: t.blockLogs });
    await expect(source.page({ ...request, fromBlock: 12n, toBlock: 12n })).rejects.toMatchObject({ kind: "head-moved" });
  });

  it("gives two state pollers one read of each new block, each applying only its own logs", async () => {
    const chain = branch(12);
    const t = chainHarness(chain, { tipByBlockHash: true });
    const other = parseAbiItem("event Other(uint256 value)");
    const [sync, otherTopic] = [toEventSelector(UNIV2_SYNC_EVENT), toEventSelector(other)];
    t.onLogs((_endpoint, _query, logs) => logs.flatMap((entry) => [{ ...entry, topics: [sync] as [Hash] },
      { ...entry, transactionHash: hash(`other:${entry.blockHash}`), transactionIndex: 1, logIndex: 1, topics: [otherTopic] as [Hash] }]));
    const tracker = new HeadTracker({ pool: t.pool, config: t.config });
    const blockLogs = new BlockLogs({ pool: t.pool, tracker });
    const pollers = [{ family: "v2" as const, request }, { family: "v3" as const, request: { ...request, streamId: "state:other", event: other } }]
      .map(({ family, request: each }) => {
        const stream = new StateStream({
          scope: { chain: "ETH", family, stream: family }, reorgDepth: t.config.reorgDepth,
          initial: { cursor: chain[9]!, states: new Map([[pair, { events: [] as string[] }]]) },
          decodeLog: (entry) => ({ poolId: entry.address, event: entry.topics[0]! }),
          applyEvent: (draft, event) => { draft.events.push(event); return draft; },
        });
        return { stream, poller: new StatePoller({ pool: t.pool, tracker, config: t.config, stream, request: each, blockLogs }) };
      });
    for (let cycle = 0; cycle < 2; cycle++) {
      const update = await tracker.poll();
      for (const { poller } of pollers) await poller.poll(update);
    }
    t.setAll(branch(13));
    const before = t.logCalls.length;
    const update = await tracker.poll();
    for (const { poller } of pollers) expect(await poller.poll(update)).toMatchObject({ kind: "processed", pages: 1, cursor: { number: 13n } });
    expect(t.logCalls.slice(before).map((call) => call.byHash)).toEqual([branch(13)[13]!.hash]);
    expect(pollers.map(({ stream }) => stream.getState(pair)!.events)).toEqual([Array(4).fill(sync), Array(4).fill(otherTopic)]);
  });
});

describe("state poller in by-hash mode", () => {
  function setup(initial = branch(12)) {
    const t = chainHarness(initial, { tipByBlockHash: true });
    const tracker = new HeadTracker({ pool: t.pool, config: t.config });
    const stream = new StateStream({
      scope: { chain: "ETH", family: "v2", stream: "v2" }, reorgDepth: t.config.reorgDepth,
      initial: { cursor: initial[9]!, states: new Map([[pair, { events: [] as string[] }]]) },
      decodeLog: (entry) => ({ poolId: entry.address, event: entry.blockHash }),
      applyEvent: (draft, event) => { draft.events.push(event); return draft; },
    });
    const poller = new StatePoller({ pool: t.pool, tracker, config: t.config, stream, request });
    return { ...t, tracker, stream, poller };
  }

  /** One cycle as the runner drives it: a shared head update, then the poller. Reports the poller's own header requests. */
  async function cycle(t: ReturnType<typeof setup>) {
    const update = await t.tracker.poll();
    const before = t.blockCalls.length;
    const result = await t.poller.poll(update);
    return { result, headerRequests: t.blockCalls.slice(before) };
  }

  it("catches up by hash and follows each new block without a header request of its own", async () => {
    const chain = branch(12);
    const t = setup(chain);
    await cycle(t);
    const caughtUp = await cycle(t);
    expect(caughtUp.result).toMatchObject({ kind: "processed", pages: 3, cursor: { number: 12n } });
    expect(t.logCalls.map((call) => call.byHash)).toEqual([chain[10]!.hash, chain[11]!.hash, chain[12]!.hash]);
    // the journal holds the cursor and every witness, and a page read by hash needs no re-check
    expect(caughtUp.headerRequests).toEqual([]);
    expect(t.stream.getState(pair)!.events).toEqual(chain.slice(10).map((header) => header.hash));

    t.setAll(branch(13));
    const followed = await cycle(t);
    expect(followed.result).toMatchObject({ kind: "processed", pages: 1, cursor: { number: 13n } });
    expect(followed.headerRequests).toEqual([]);
    expect(t.logCalls.at(-1)!.byHash).toBe(branch(13)[13]!.hash);

    const idle = await cycle(t);
    expect(idle.result).toMatchObject({ kind: "processed", pages: 0 });
    expect(idle.headerRequests).toEqual([]);
    expect(t.logCalls).toHaveLength(4);
  });

  it("applies a head orphaned right after the head poll, and the next poll rolls it back", async () => {
    const initial = branch(12);
    const t = setup(initial);
    await cycle(t); await cycle(t);
    const next = branch(13, "a", initial);
    const fork = branch(13, "fork", initial);
    t.setAll(next);
    const update = await t.tracker.poll();
    t.setChain(0, fork); // endpoint 1 still serves the orphaned block by its hash
    expect(await t.poller.poll(update)).toMatchObject({ kind: "processed", cursor: { number: 13n, hash: next[13]!.hash } });
    t.setAll(fork);
    expect((await cycle(t)).result).toMatchObject({ kind: "processed", removedBlocks: 1n, cursor: { number: 13n, hash: fork[13]!.hash } });
    expect(t.stream.getState(pair)!.events).toEqual([...initial.slice(10), fork[13]!].map((header) => header.hash));
  });

  it("retries when no endpoint knows the orphaned head any more, then follows the new branch", async () => {
    const initial = branch(12);
    const t = setup(initial);
    await cycle(t); await cycle(t);
    const fork = branch(13, "fork", initial);
    t.setAll(branch(13, "a", initial));
    const update = await t.tracker.poll();
    t.setAll(fork);
    expect(await t.poller.poll(update)).toMatchObject({ kind: "retry", reason: "head-moved", pages: 0, cursor: { number: 12n } });
    expect((await cycle(t)).result).toMatchObject({ kind: "processed", removedBlocks: 0n, cursor: { number: 13n, hash: fork[13]!.hash } });
    expect(t.stream.getState(pair)!.events).toEqual([...initial.slice(10), fork[13]!].map((header) => header.hash));
  });

  it("rolls back on a reorg and re-reads the new branch by its hashes", async () => {
    const initial = branch(12);
    const t = setup(initial);
    await t.poller.poll(); await t.poller.poll();
    const fork = branch(13, "fork", initial.slice(0, 11));
    t.setAll(fork);
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", removedBlocks: 2n, cursor: { number: 13n } });
    expect(t.logCalls.slice(-3).map((call) => call.byHash)).toEqual([fork[11]!.hash, fork[12]!.hash, fork[13]!.hash]);
    expect(t.stream.getState(pair)!.events).toEqual(fork.slice(10).map((header) => header.hash));
  });

  it("a lagging endpoint cannot hand the stream an empty block", async () => {
    const chain = branch(12);
    const t = setup(chain);
    await t.poller.poll();
    t.endpoints[0]!.missing.add(chain[12]!.hash); // endpoint 0's log backend has not seen block 12 yet
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", cursor: { number: 12n } });
    expect(t.stream.getState(pair)!.events).toContain(chain[12]!.hash);
    expect(t.logCalls.filter((call) => call.byHash === chain[12]!.hash).map((call) => call.endpoint)).toEqual([0, 1]);
  });
});
