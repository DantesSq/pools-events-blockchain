import { describe, expect, it } from "bun:test";
import { ScriptedLogSource } from "../../logs/__tests__/scripted-source";
import type { BlockHeader, LogPage } from "../../logs/types";
import type { RpcPool } from "../../providers/pool";
import { LogDiscoverySource } from "../log-source";
import type { DiscoveryDeployment } from "../targets";
import type { BlockRef } from "../types";
import { address, aerodromeV2, hash, initializeLog, pairLog, readPages, solidlyPoolLog, v2, v4 } from "./creation-fixtures";

/** A head journal from `pin.number` to 32 blocks above it, holding `pinHash` at the pin's height. */
function journal(pin: BlockRef, pinHash = pin.hash) {
  const headers: BlockHeader[] = [];
  for (let number = pin.number; number <= pin.number + 32n; number++) {
    headers.push({ number, hash: number === pin.number ? pinHash : hash(`journal:${number}`), parentHash: hash(`journal:${number - 1n}`) });
  }
  return { headers: () => headers };
}

function setup(deployment: DiscoveryDeployment, pages: LogPage[], tracker?: { headers(): readonly BlockHeader[] }) {
  const pin = { number: deployment.deployBlock + 9n, hash: hash("pin") };
  const headers: bigint[] = [];
  const counts: bigint[] = [];
  const warnings: string[] = [];
  const state = { head: pin.number + 32n, pinHash: pin.hash, headerNumber: pin.number, changeOnRead: 0, headCache: -1 };
  const factoryCounts = new Map<bigint, bigint>();
  const client = {
    async getBlockNumber(args: { cacheTime: number }) { state.headCache = args.cacheTime; return state.head; },
    async getBlock(args: { blockNumber: bigint; includeTransactions: boolean }) {
      headers.push(args.blockNumber);
      expect(args.includeTransactions).toBe(false);
      return { number: state.headerNumber, hash: headers.length === state.changeOnRead ? hash("changed") : state.pinHash };
    },
    async readContract(args: { blockNumber: bigint; functionName: string; address: string }) {
      expect(args.functionName).toBe(deployment === aerodromeV2 ? "allPoolsLength" : "allPairsLength");
      expect(args.address).toBe(deployment.target.sourceAddress);
      counts.push(args.blockNumber);
      if (!factoryCounts.has(args.blockNumber)) throw new Error("Unconfigured pinned count");
      return factoryCounts.get(args.blockNumber)!;
    },
  };
  const pool = { async use(selector, work) {
    if (selector.role === "state") expect(selector.needsArchive).toBe(true);
    return work(client as never, {} as never);
  }, stats: () => [] } satisfies RpcPool;
  const logs = new ScriptedLogSource(pages, deployment.target.chain);
  const source = new LogDiscoverySource({ pool, logs, deployment, confirmations: 32, log: { warn: (message) => warnings.push(message) }, tracker });
  return { source, pin, requests: logs.requests, headers, counts, warnings, state, factoryCounts, pool, logs };
}

describe("log discovery source pinning", () => {
  it("pins confirmations behind an uncached head", async () => {
    const t = setup(v4, []);
    expect(await t.source.pin()).toEqual(t.pin);
    expect(t.state.headCache).toBe(0);
    expect(t.headers).toEqual([t.pin.number]);
  });
  it("refuses a pin before deployment", async () => {
    const t = setup(v4, []); t.state.head = v4.deployBlock + 31n;
    await expect(t.source.pin()).rejects.toThrow("confirmation depth");
    expect(t.headers).toEqual([]);
  });
  it("checks the pin without reading logs", async () => {
    const t = setup(v4, []);
    await t.source.checkPin(t.pin);
    expect(t.headers).toEqual([t.pin.number]);
    expect(t.requests).toEqual([]);
  });
  it("aborts before returning if the pin moves during the page", async () => {
    const t = setup(v4, [{ from: v4.deployBlock, to: v4.deployBlock, logs: [initializeLog()] }]);
    t.state.changeOnRead = 2;
    await t.source.checkPin(t.pin);
    await expect(t.source.page({ from: v4.deployBlock, to: t.pin.number, pin: t.pin })).rejects.toMatchObject({ kind: "head-moved" });
  });
  it("classifies a wrong numbered header as behind-head", async () => {
    const t = setup(v4, []); t.state.headerNumber--;
    await expect(t.source.checkPin(t.pin)).rejects.toMatchObject({ kind: "behind-head" });
    expect(t.requests).toEqual([]);
  });
  it("refuses intervals outside the deployment or beyond the pin", async () => {
    const t = setup(v4, []);
    for (const overrides of [{ from: v4.deployBlock - 1n }, { to: t.pin.number + 1n }, { from: t.pin.number, to: t.pin.number - 1n }]) {
      await expect(t.source.page({ from: v4.deployBlock, to: t.pin.number, pin: t.pin, ...overrides })).rejects.toThrow("Invalid discovery interval");
    }
    expect(t.requests).toEqual([]);
  });
});

describe("log discovery source with the runner's head journal", () => {
  const pin = { number: v4.deployBlock + 9n, hash: hash("pin") };

  it("pins and checks the pin from the journal without header requests", async () => {
    const t = setup(v4, [{ from: v4.deployBlock, to: v4.deployBlock, logs: [initializeLog()] }], journal(pin));
    expect(await t.source.pin()).toEqual(pin);
    await t.source.checkPin(pin);
    await t.source.page({ from: v4.deployBlock, to: v4.deployBlock, pin });
    expect(t.state.headCache).toBe(-1);
    expect(t.headers).toEqual([]);
  });

  it("aborts without requests when the journal holds another block at the pin's height", async () => {
    const t = setup(v4, [], journal(pin, hash("reorged")));
    await expect(t.source.checkPin(pin)).rejects.toMatchObject({ kind: "head-moved" });
    expect(t.headers).toEqual([]);
  });

  it("checks a pin the journal no longer holds over the network", async () => {
    const t = setup(v4, [], journal({ number: pin.number + 5n, hash: hash("newer") }));
    await t.source.checkPin(pin);
    expect(t.headers).toEqual([pin.number]);
  });
});

describe("log discovery source pages", () => {
  it("preserves empty pages and uses an explicit bounded address stream", async () => {
    const from = v4.deployBlock;
    const t = setup(v4, [{ from, to: from + 1n, logs: [] }, { from: from + 2n, to: from + 3n,
      logs: [initializeLog({ blockNumber: from + 2n })] }]);
    const pages = await readPages(t.source, { from, to: from + 3n, pin: t.pin });
    expect(pages.map((p) => p.records.length)).toEqual([0, 1]);
    expect(pages.map((p) => p.range)).toEqual([{ from, to: from + 1n }, { from: from + 2n, to: from + 3n }]);
    expect(t.requests).toEqual([from, from + 2n].map((fromBlock) => ({ streamId: `discovery:v4:${v4.target.sourceAddress}`,
      shape: "address", address: v4.target.sourceAddress, event: v4.creationEvent.event, strict: false, fromBlock, toBlock: from + 3n })));
    expect(t.headers).toEqual([t.pin.number, t.pin.number, t.pin.number]);
    expect(t.counts).toEqual([]);
  });
  const first = initializeLog();
  const invalid = [
    ["duplicate position", initializeLog({ currency1: address(3) })],
    ["duplicate pool", { ...first, logIndex: 1 }],
    ["conflicting block hash", { ...initializeLog({ currency1: address(3), logIndex: 1 }), blockHash: hash("other branch") }],
    ["out of range", initializeLog({ blockNumber: v4.deployBlock + 1n })],
    ["wrong PoolId", initializeLog({ id: hash("wrong PoolId"), logIndex: 1 })],
  ] as const;
  for (const [name, bad] of invalid) it(`logs ${name}, reports rejection, and stops before another page`, async () => {
    const from = v4.deployBlock;
    const t = setup(v4, [{ from, to: from, logs: [first, bad] }, { from: from + 1n, to: from + 1n, logs: [] }]);
    const pages = await readPages(t.source, { from, to: t.pin.number, pin: t.pin });
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ rejected: 1, records: [expect.objectContaining({ poolId: first.topics[1] })] });
    expect(t.warnings).toHaveLength(1);
    expect(t.warnings[0]).toContain("REJECTED");
  });
});

describe("v2 page completeness", () => {
  it("sorts logs, checks factory count deltas at page boundaries, and accepts empty blocks", async () => {
    const from = v2.deployBlock;
    const first = pairLog();
    const second = pairLog({ token1: address(3), pairCount: 2n, logIndex: 1 });
    const t = setup(v2, [{ from, to: from, logs: [second, first] }, { from: from + 1n, to: from + 2n, logs: [] }]);
    t.factoryCounts.set(from, 2n); t.factoryCounts.set(from + 2n, 2n);
    const pages = await readPages(t.source, { from, to: from + 2n, pin: t.pin });
    expect(pages.map((p) => p.records.length)).toEqual([2, 0]);
    expect(pages[0]!.records.map((r) => r.token1)).toEqual([address(2), address(3)]);
    expect(t.counts).toEqual([from, from + 2n]);
  });
  it("reads the baseline at from-1 when resuming beyond deployment", async () => {
    const from = v2.deployBlock + 3n;
    const t = setup(v2, [{ from, to: from, logs: [pairLog({ blockNumber: from, pairCount: 11n })] }]);
    t.factoryCounts.set(from - 1n, 10n); t.factoryCounts.set(from, 11n);
    expect((await readPages(t.source, { from, to: from, pin: t.pin }))[0]!.records).toHaveLength(1);
    expect(t.counts).toEqual([from - 1n, from]);
  });
  for (const [name, logs, count] of [
    ["silently missing log", [pairLog()], 2n], ["empty truncated response", [], 1n],
    ["wrong ordinal despite matching count", [pairLog({ pairCount: 2n })], 1n],
  ] as const) it(`rejects ${name} before returning coverage`, async () => {
    const from = v2.deployBlock;
    const t = setup(v2, [{ from, to: from, logs: [...logs] }]); t.factoryCounts.set(from, count);
    await expect(t.source.page({ from, to: from, pin: t.pin })).rejects.toThrow("Incomplete PairCreated page");
  });
  it("takes both pools of one Solidly pair, counted by the factory's allPoolsLength", async () => {
    const from = aerodromeV2.deployBlock;
    const volatile = solidlyPoolLog({ stable: false, poolCount: 1n });
    const stable = solidlyPoolLog({ stable: true, poolCount: 2n, logIndex: 1 });
    const t = setup(aerodromeV2, [{ from, to: from, logs: [stable, volatile] }]);
    t.factoryCounts.set(from, 2n);
    const [page] = await readPages(t.source, { from, to: from, pin: t.pin });
    expect(page!.records.map(({ token0, token1 }) => [token0, token1])).toEqual([[address(1), address(2)], [address(1), address(2)]]);
    expect(new Set(page!.records.map(({ poolId }) => poolId)).size).toBe(2);
    expect(t.counts).toEqual([from]);
  });
  it("rejects a Solidly page whose pool counts skip a number", async () => {
    const from = aerodromeV2.deployBlock;
    const t = setup(aerodromeV2, [{ from, to: from, logs: [solidlyPoolLog({ poolCount: 1n }), solidlyPoolLog({ stable: true, poolCount: 3n, logIndex: 1 })] }]);
    t.factoryCounts.set(from, 2n);
    await expect(t.source.page({ from, to: from, pin: t.pin })).rejects.toThrow("Incomplete PairCreated page");
  });
});
