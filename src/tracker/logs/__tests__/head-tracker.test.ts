import { describe, expect, it } from "bun:test";
import { BlockNotFoundError, keccak256, stringToHex, type Hash } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import type { EndpointClient } from "../../providers/endpoint-client";
import { createRpcPool } from "../../providers/pool";
import { HeadTracker } from "../head-tracker";
import type { BlockHeader } from "../types";

const hash = (label: string) => keccak256(stringToHex(label));

function branch(head: number, label = "a", prefix: BlockHeader[] = []): BlockHeader[] {
  const result = prefix.slice();
  for (let number = result.length; number <= head; number++) {
    result.push({ number: BigInt(number), hash: hash(`${label}:${number}`), parentHash: result.at(-1)?.hash ?? hash("before-genesis") });
  }
  return result;
}

type Query = { includeTransactions?: boolean; blockTag?: string; blockNumber?: bigint; blockHash?: Hash };

function harness(initial: BlockHeader[], endpointCount = 2, reorgDepth = 3) {
  const states = Array.from({ length: endpointCount }, (_, index) => ({
    url: `endpoint-${index}`,
    chain: initial,
    byHash: new Map(initial.map((header) => [header.hash, header])),
    missing: new Set<Hash>(),
    unavailable: false,
  }));
  const calls: { endpoint: number; query: Query }[] = [];
  let intercept: ((endpoint: number, query: Query) => Promise<void> | void) | undefined;
  const pool = createRpcPool({
    config: {
      ...ETHEREUM,
      rpcs: states.map(({ url }) => ({ url, roles: ["head"], measured: { ...ETHEREUM.rpcs[0]!.measured } })),
    },
    defaultMaxRequestsPerSecond: Infinity,
    log: { warn: () => {} },
    // its tests take every endpoint down to see what the caller does next; the pool's second round is tested with the pool
    retryWaitMaxMs: 0,
    createClient: (url, instrument) => {
      const index = states.findIndex((state) => state.url === url);
      const state = states[index]!;
      return {
        getBlock: async (query: Query) => {
          const response = await instrument(query.blockHash ? "eth_getBlockByHash" : "eth_getBlockByNumber", async () => {
            calls.push({ endpoint: index, query });
            await intercept?.(index, query);
            if (state.unavailable) throw new Error("fetch failed");
            if (query.blockHash) return state.missing.has(query.blockHash) ? null : state.byHash.get(query.blockHash) ?? null;
            return query.blockNumber === undefined ? state.chain.at(-1)! : state.chain[Number(query.blockNumber)] ?? null;
          });
          // viem throws after a successful null response, outside the transport instrument.
          if (!response) throw new BlockNotFoundError(query);
          return response;
        },
      } as unknown as EndpointClient;
    },
  });
  const tracker = new HeadTracker({ pool, config: { chain: ETHEREUM.chain, reorgDepth } });
  const setChain = (index: number, chain: BlockHeader[]) => {
    states[index]!.chain = chain;
    for (const header of chain) states[index]!.byHash.set(header.hash, header);
  };
  return { tracker, pool, calls, states, setChain, setAll: (chain: BlockHeader[]) => states.forEach((_, index) => setChain(index, chain)), intercept: (work: typeof intercept) => { intercept = work; } };
}

describe("head tracker", () => {
  it("initializes a bounded journal without returning a log replay range", async () => {
    const chain = branch(10);
    const t = harness(chain);
    expect(await t.tracker.poll()).toEqual({ kind: "initialized", head: chain[10]! });
    expect(t.tracker.headers()).toEqual(chain.slice(7));
    expect(t.calls.filter(({ query }) => query.blockNumber !== undefined)).toEqual([{ endpoint: 1, query: { blockNumber: 10n, includeTransactions: false } }]);
  });

  it("stops initialization at genesis", async () => {
    const chain = branch(1);
    const t = harness(chain);
    await t.tracker.poll();
    expect(t.tracker.headers()).toEqual(chain);
  });

  it("fast-forwards a gap when the previous head remains canonical", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const later = branch(100, "a", initial);
    t.setAll(later);
    const start = t.calls.length;
    expect(await t.tracker.poll()).toEqual({ kind: "advanced", previous: initial[10]!, head: later[100]!, range: { from: 11n, to: 100n } });
    expect(t.tracker.headers()).toEqual(later.slice(97));
    expect(t.calls.length - start).toBeLessThanOrEqual(9);
  });

  it("does not fetch a parent the journal already holds", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const requests = (start: number) => t.calls.slice(start).map(({ endpoint, query }) => [endpoint, query.blockTag ?? query.blockNumber ?? query.blockHash]);

    const one = branch(11, "a", initial);
    t.setAll(one);
    let start = t.calls.length;
    expect((await t.tracker.poll()).kind).toBe("advanced");
    // the head, then its confirmation on the second endpoint
    expect(requests(start)).toEqual([[0, "latest"], [1, 11n]]);

    const three = branch(13, "a", one);
    t.setAll(three);
    start = t.calls.length;
    expect(await t.tracker.poll()).toMatchObject({ kind: "advanced", range: { from: 12n, to: 13n } });
    expect(requests(start)).toEqual([[0, "latest"], [0, three[12]!.hash], [1, 13n]]);
    expect(t.tracker.headers()).toEqual(three.slice(10));
  });

  it("rejects a head that names a journal block as its parent at the wrong height", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    t.setAll([...initial, { number: 12n, hash: hash("skipped a height"), parentHash: initial[10]!.hash }]);
    await expect(t.tracker.poll()).rejects.toMatchObject({ kind: "behind-head" });
    expect(t.tracker.headers()).toEqual(initial.slice(7));
  });

  it("finds the last canonical retained ancestor across a gap and returns the complete replay range", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const fork = branch(100, "b", initial.slice(0, 9));
    t.setAll(fork);
    const update = await t.tracker.poll();
    expect(update).toEqual({ kind: "reorg", previous: initial[10]!, head: fork[100]!, ancestor: initial[8]!, range: { from: 9n, to: 100n }, removed: [initial[10]!, initial[9]!], added: fork.slice(97) });
    expect(t.tracker.headers()).toEqual(fork.slice(97));
  });

  it("leaves the journal intact when a gap has no retained canonical ancestor", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const before = t.tracker.headers();
    const fork = branch(100, "b", initial.slice(0, 7));
    t.setAll(fork);
    expect(await t.tracker.poll()).toMatchObject({ kind: "recovery-required", reason: "no-common-ancestor" });
    expect(t.tracker.headers()).toEqual(before);
  });

  it("returns behind for a lower head with the same retained hash", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    t.setChain(0, initial.slice(0, 10));
    expect(await t.tracker.poll()).toEqual({ kind: "behind", head: initial[10]!, observed: initial[9]! });
    expect(t.tracker.headers()).toEqual(initial.slice(7));
  });

  it("does not roll back to an orphaned lower head reported by a stale endpoint", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    t.setChain(0, branch(9, "orphan", initial.slice(0, 9)));
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(t.tracker.poll()).rejects.toMatchObject({ kind: "head-moved" });
      expect(t.tracker.headers()).toEqual(initial.slice(7));
    }
    expect(t.pool.stats().every((entry) => entry.coolingDownUntil === null)).toBe(true);
    expect(t.calls.filter(({ query }) => query.blockNumber === 9n).every(({ endpoint }) => endpoint === 1)).toBe(true);
  });

  it("commits a genuine lower-head reorg only after two consecutive verified polls", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const fork = branch(9, "b", initial.slice(0, 9));
    t.setAll(fork);
    expect(await t.tracker.poll()).toEqual({ kind: "pending-confirmation", head: initial[10]!, observed: fork[9]! });
    expect(t.tracker.headers()).toEqual(initial.slice(7));
    const update = await t.tracker.poll();
    expect(update).toEqual({ kind: "reorg", previous: initial[10]!, head: fork[9]!, ancestor: initial[8]!, range: { from: 9n, to: 9n }, removed: [initial[10]!, initial[9]!], added: [fork[9]!] });
    if (update.kind !== "reorg") throw new Error("Expected reorg");
    expect(update.head.number).toBeLessThan(update.previous.number);
    expect(t.tracker.headers().at(-1)).toEqual(fork[9]!);
  });

  it("resets lower-head confirmation after an intervening different observation", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const fork = branch(9, "b", initial.slice(0, 9));
    t.setAll(fork);
    expect((await t.tracker.poll()).kind).toBe("pending-confirmation");
    t.setAll(initial);
    expect((await t.tracker.poll()).kind).toBe("unchanged");
    t.setAll(fork);
    expect((await t.tracker.poll()).kind).toBe("pending-confirmation");
  });

  it("resets lower-head confirmation after a failed verification", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const fork = branch(9, "b", initial.slice(0, 9));
    t.setAll(fork);
    expect((await t.tracker.poll()).kind).toBe("pending-confirmation");
    t.setChain(1, initial);
    await expect(t.tracker.poll()).rejects.toMatchObject({ kind: "head-moved" });
    t.setChain(1, fork);
    expect((await t.tracker.poll()).kind).toBe("pending-confirmation");
  });

  it("does not self-verify when the alternative endpoint is unavailable", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const next = branch(11, "a", initial);
    t.setChain(0, next);
    t.states[1]!.unavailable = true;
    const start = t.calls.length;
    await expect(t.tracker.poll()).rejects.toThrow();
    expect(t.calls.slice(start).filter(({ query }) => query.blockNumber !== undefined).map(({ endpoint }) => endpoint)).toEqual([1]);
    expect(t.tracker.headers()).toEqual(initial.slice(7));
  });

  it("allows verification on the same endpoint when it is the only eligible one", async () => {
    const initial = branch(10);
    const t = harness(initial, 1);
    await t.tracker.poll();
    t.setAll(branch(11, "a", initial));
    expect((await t.tracker.poll()).kind).toBe("advanced");
  });

  for (const count of [1, 3]) {
    it(`orders removals and additions for a ${count}-block reorg`, async () => {
      const initial = branch(10);
      const t = harness(initial);
      await t.tracker.poll();
      const ancestor = 10 - count;
      const fork = branch(11, "b", initial.slice(0, ancestor + 1));
      t.setAll(fork);
      const update = await t.tracker.poll();
      expect(update.kind).toBe("reorg");
      if (update.kind !== "reorg") throw new Error("Expected reorg");
      expect(update.removed).toEqual(initial.slice(ancestor + 1).reverse());
      expect(update.added).toEqual(fork.slice(ancestor + 1));
      expect(update.range).toEqual({ from: BigInt(ancestor + 1), to: 11n });
      expect(t.tracker.headers()).toEqual(fork.slice(-4));
    });
  }

  it("fails over on a null getBlock response thrown above the transport", async () => {
    const initial = branch(10);
    const t = harness(initial);
    t.states[0]!.missing.add(initial[9]!.hash);
    expect((await t.tracker.poll()).kind).toBe("initialized");
    expect(t.calls.filter(({ query }) => query.blockHash === initial[9]!.hash).map(({ endpoint }) => endpoint)).toEqual([0, 1]);
  });

  it("leaves the journal untouched when every endpoint fails a parent read", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const next = branch(12, "a", initial);
    t.setAll(next);
    for (const state of t.states) state.missing.add(next[11]!.hash);
    await expect(t.tracker.poll()).rejects.toMatchObject({ kind: "behind-head" });
    expect(t.tracker.headers()).toEqual(initial.slice(7));
    for (const state of t.states) state.missing.clear();
    expect((await t.tracker.poll()).kind).toBe("advanced");
  });

  it("deduplicates concurrent polls without counting them as two confirmations", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    t.setAll(branch(9, "b", initial.slice(0, 9)));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    t.intercept((_endpoint, query) => query.blockTag ? gate : undefined);
    const first = t.tracker.poll();
    const second = t.tracker.poll();
    expect(first).toBe(second);
    release();
    expect((await first).kind).toBe("pending-confirmation");
    expect(t.tracker.headers()).toEqual(initial.slice(7));
  });

  it("rejects a changed canonical head without committing the candidate", async () => {
    const initial = branch(10);
    const t = harness(initial);
    await t.tracker.poll();
    const next = branch(11, "a", initial);
    t.setAll(next);
    t.intercept((endpoint, query) => {
      if (endpoint === 1 && query.blockNumber === 11n) t.setChain(1, branch(11, "b", initial));
    });
    await expect(t.tracker.poll()).rejects.toMatchObject({ kind: "head-moved" });
    expect(t.tracker.headers()).toEqual(initial.slice(7));
  });
});
