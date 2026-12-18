import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { openTrackerDb } from "../../db/open";
import { migrate } from "../../db/migrate";
import { getCoverage, recordCoverage } from "../../db/repositories/coverage";
import { getCursor } from "../../db/repositories/cursors";
import { countPools, upsertPools } from "../../db/repositories/pools";
import { getFlavour, type DiscoveryTarget } from "../flavours";
import type { GraphqlClient } from "../graphql";
import { discoveryStreamId, runDiscovery } from "../run";
import { SubgraphDiscoverySource, SubgraphUnhealthyError } from "../subgraph-source";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const VENUE = resolveV2Venue("uniswap", "ETH");
const FACTORY = VENUE.deployment.factory.toLowerCase() as Address;
const TARGET: DiscoveryTarget = { chain: "ETH", family: "v2", protocol: "uniswap", sourceAddress: FACTORY };
const DEPLOY = 100n;
const HEAD = 10_000n;
const CONFIRMATIONS = 32;
const quiet = { warn() {} };

interface Row {
  id: string;
  token0: { id: string };
  token1: { id: string };
  createdAtBlockNumber: string;
}
/** the factory's real pairs of token 1 with 64 others, by address: a row's id is checked against CREATE2 */
const PAIRS = Array.from({ length: 64 }, (_, k) => {
  const [token0, token1] = [addr(1), addr(2 + k)];
  return { id: VENUE.protocol.pairAddress(VENUE.deployment, token0, token1).toLowerCase(), token0: { id: token0 }, token1: { id: token1 } };
}).sort((a, b) => (a.id < b.id ? -1 : 1));
/** pair #n: created at block 100+n, tokens sorted, ids ascending with n */
const pair = (n: number): Row => ({ ...PAIRS[n]!, createdAtBlockNumber: String(100 + n) });

/** An in-memory subgraph that honours the pin, `id_gt`, the block filter and `first`. */
function fakeSubgraph(rows: Row[], overrides: { indexed?: bigint; errors?: boolean; fields?: string[] } = {}) {
  const queries: { query: string; variables?: Record<string, unknown> }[] = [];
  let failOnPage: number | null = null;
  let pagesServed = 0;

  const client: GraphqlClient = {
    async query<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
      queries.push({ query, variables });
      if (query.includes("_meta")) {
        return {
          _meta: { block: { number: Number(overrides.indexed ?? HEAD) }, hasIndexingErrors: overrides.errors ?? false },
        } as T;
      }
      if (query.includes("__type")) {
        const fields = overrides.fields ?? ["id", "token0", "token1", "createdAtBlockNumber", "reserve0"];
        return { __type: { fields: fields.map((name) => ({ name })) } } as T;
      }
      pagesServed++;
      if (failOnPage === pagesServed) throw new Error("gateway died mid-run");
      const v = variables as { first: number; after: string; from: string; block: number };
      const visible = rows
        .filter((r) => BigInt(r.createdAtBlockNumber) <= BigInt(v.block)) // time travel
        .filter((r) => BigInt(r.createdAtBlockNumber) >= BigInt(v.from))
        .filter((r) => r.id > v.after)
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      return { rows: visible.slice(0, v.first) } as T;
    },
  };
  return { client, queries, crashOnPage: (n: number) => (failOnPage = n), pageQueries: () => queries.filter((q) => q.variables) };
}

function setup(rows: Row[], overrides: Parameters<typeof fakeSubgraph>[1] & { pageSize?: number; head?: bigint } = {}) {
  const db = openTrackerDb(":memory:");
  migrate(db);
  const subgraph = fakeSubgraph(rows, overrides);
  const source = new SubgraphDiscoverySource({
    client: subgraph.client,
    flavour: getFlavour("uniswap-v2"),
    target: TARGET,
    confirmations: CONFIRMATIONS,
    maxLagBlocks: 300,
    getHead: async () => overrides.head ?? HEAD,
    getBlockHash: async (n) => `0x${n.toString(16).padStart(64, "0")}`,
    pageSize: overrides.pageSize ?? 3,
    log: quiet,
  });
  const run = () => runDiscovery({ db, source, target: TARGET, deployBlock: DEPLOY });
  return { db, source, subgraph, run };
}

const pairs = (count: number) => Array.from({ length: count }, (_, n) => pair(n));
const flavourRecord = (row: Row) => getFlavour("uniswap-v2").toRecord(row, TARGET)!;
const scope = { chain: "ETH", family: "v2", sourceAddress: FACTORY } as const;

describe("subgraph source — health", () => {
  it("pins `confirmations` behind head, with the hash taken from the chain", async () => {
    const pin = await setup([]).source.pin();
    expect(pin.number).toBe(HEAD - 32n);
    expect(BigInt(pin.hash)).toBe(HEAD - 32n);
  });

  it("pins behind the SUBGRAPH when it trails the chain", async () => {
    expect((await setup([], { indexed: HEAD - 100n }).source.pin()).number).toBe(HEAD - 132n);
  });

  it("refuses a subgraph with indexing errors — before asking for a single row", async () => {
    const t = setup(pairs(5), { errors: true });
    await expect(t.run()).rejects.toBeInstanceOf(SubgraphUnhealthyError);
    expect(t.subgraph.pageQueries()).toHaveLength(0);
    expect(countPools(t.db, scope)).toBe(0);
  });

  it("refuses a subgraph lagging past the limit", async () => {
    await expect(setup([], { indexed: HEAD - 301n }).source.pin()).rejects.toThrow("301 blocks behind");
    expect((await setup([], { indexed: HEAD - 300n }).source.pin()).number).toBe(HEAD - 332n);
  });

  it("refuses a schema that lacks a mapped field instead of assuming it", async () => {
    await expect(setup([], { fields: ["id", "token0", "token1"] }).source.pin()).rejects.toThrow(
      "lacks createdAtBlockNumber"
    );
  });
});

describe("subgraph source — pagination", () => {
  it("walks every page with id_gt, never skip, and pins EVERY query to the same block", async () => {
    const t = setup(pairs(7)); // page size 3 → 3 + 3 + 1
    const result = await t.run();

    expect(result).toMatchObject({ status: "completed", pages: 3, seen: 7, inserted: 7, rejected: 0 });
    const pages = t.subgraph.pageQueries();
    expect(pages.map((q) => q.variables!.after)).toEqual(["", pair(2).id, pair(5).id]);
    expect(new Set(pages.map((q) => q.variables!.block))).toEqual(new Set([Number(HEAD - 32n)]));
    expect(pages.every((q) => q.query.includes("id_gt") && !q.query.includes("skip"))).toBe(true);
  });

  it("asks once more after a FULL last page, and stops on the empty answer", async () => {
    const t = setup(pairs(6));
    expect((await t.run()).pages).toBe(2);
    expect(t.subgraph.pageQueries()).toHaveLength(3);
  });

  it("does not see pools created after the pinned block", async () => {
    const late = { ...pair(50), createdAtBlockNumber: String(HEAD - 10n) };
    const t = setup([...pairs(2), late]);
    await t.run();
    expect(countPools(t.db, scope)).toBe(2);
  });
});

describe("runDiscovery", () => {
  it("stores registry rows and records coverage [deployBlock, N] only at the end", async () => {
    const t = setup(pairs(4));
    await t.run();

    expect(countPools(t.db, scope)).toBe(4);
    expect(getCoverage(t.db, discoveryStreamId(TARGET))).toEqual([{ from: DEPLOY, to: HEAD - 32n }]);
    const row = t.db.query("SELECT * FROM pools ORDER BY pool_id LIMIT 1").get() as Record<string, unknown>;
    expect(row).toMatchObject({
      chain: "ETH", family: "v2", protocol: "uniswap", source_address: FACTORY, pool_id: pair(0).id,
      token0: addr(1), token1: pair(0).token1.id, fee: null, hook_class: null, created_block: 100, source: "subgraph",
    });
  });

  it("is idempotent — a second run finds the range covered and asks the subgraph for no rows", async () => {
    const t = setup(pairs(4));
    await t.run();
    const before = t.subgraph.pageQueries().length;

    expect((await t.run()).status).toBe("up-to-date");
    expect(t.subgraph.pageQueries()).toHaveLength(before);
    expect(countPools(t.db, scope)).toBe(4);
  });

  it("after a crash: no coverage, the pin is parked, and the resume uses the SAME block and the last id", async () => {
    const t = setup(pairs(7));
    t.subgraph.crashOnPage(2);
    await expect(t.run()).rejects.toThrow("gateway died mid-run");

    const stream = discoveryStreamId(TARGET);
    expect(countPools(t.db, scope)).toBe(3); // page 1 committed
    expect(getCoverage(t.db, stream)).toEqual([]);
    expect(getCursor(t.db, `${stream}:pin:subgraph`)?.number).toBe(HEAD - 32n);

    // the chain moved on; a fresh pin would now be a different block
    t.source.pin = async () => ({ number: HEAD + 500n, hash: "0xdead" });
    const resumed = await runDiscovery({
      db: t.db,
      source: t.source,
      target: TARGET,
      deployBlock: DEPLOY,
    });
    expect(resumed).toMatchObject({ status: "completed", resumed: true, inserted: 4 });
    expect(resumed.pin.number).toBe(HEAD - 32n);
    const resumePage = t.subgraph.pageQueries().at(-2)!;
    expect(resumePage.variables).toMatchObject({ after: pair(2).id, block: Number(HEAD - 32n) });
    expect(getCoverage(t.db, stream)).toEqual([{ from: DEPLOY, to: HEAD - 32n }]);
    expect(getCursor(t.db, `${stream}:pin:subgraph`)).toBeNull();
  });

  it("fetches only what is not covered yet — a later run starts after the covered range", async () => {
    const t = setup(pairs(6));
    recordCoverage(t.db, discoveryStreamId(TARGET), { from: DEPLOY, to: 102n }); // pairs 0..2 known
    const result = await t.run();

    expect(result.from).toBe(103n);
    expect(result.seen).toBe(3);
    expect(t.subgraph.pageQueries()[0]!.variables!.from).toBe("103");
    expect(getCoverage(t.db, discoveryStreamId(TARGET))).toEqual([{ from: DEPLOY, to: HEAD - 32n }]);
  });

  it("REJECTS malformed rows, logs them, and then refuses to claim coverage", async () => {
    const unsorted = { ...pair(1), token0: { id: addr(9) }, token1: { id: addr(3) } };
    const checksummed = { ...pair(2), id: "0xABCDEF0000000000000000000000000000000001" };
    // a real pair of this factory under the tokens of another: the address is not CREATE2 of these two
    const mislabelled = { ...pair(4), token1: pair(5).token1 };
    const foreign = { ...pair(6), id: addr(0x1000) };
    const t = setup([pair(0), unsorted, checksummed, pair(3), mislabelled, foreign], { pageSize: 10 });
    const result = await t.run();

    expect(result).toMatchObject({ status: "incomplete", seen: 6, inserted: 2, rejected: 4 });
    expect(countPools(t.db, scope)).toBe(2);
    expect(getCoverage(t.db, discoveryStreamId(TARGET))).toEqual([]);
  });

  describe("verify — coverage waits for the chain to agree", () => {
    // the real case: Uniswap's v2 subgraph omitted 4 of 522,499 pairs, rejected nothing, flagged nothing
    const chainHas = 5; // pairs on-chain; the subgraph only ever returns 4 of them
    const verifyCount = (t: ReturnType<typeof setup>) => async () => countPools(t.db, scope) === chainHas;
    const runVerified = (t: ReturnType<typeof setup>) =>
      runDiscovery({ db: t.db, source: t.source, target: TARGET, deployBlock: DEPLOY, verify: verifyCount(t) });

    it("a source that silently OMITS pools gets no coverage, and its pin stays parked", async () => {
      const t = setup(pairs(4));
      const result = await runVerified(t);

      expect(result).toMatchObject({ status: "unverified", inserted: 4, rejected: 0 });
      expect(getCoverage(t.db, discoveryStreamId(TARGET))).toEqual([]);
      expect(getCursor(t.db, `${discoveryStreamId(TARGET)}:pin:subgraph`)?.number).toBe(HEAD - 32n);
    });

    it("after the repair, a re-run resumes at the SAME block, re-reads nothing, and records coverage", async () => {
      const t = setup(pairs(4));
      await runVerified(t);
      const pagesBefore = t.subgraph.pageQueries().length;

      // reconcile-v2's job: the missing pair, read from its PairCreated log
      upsertPools(t.db, [{ ...flavourRecord(pair(9)), source: "logs" }]);
      const rerun = await runVerified(t);

      expect(rerun).toMatchObject({ status: "completed", resumed: true, inserted: 0 });
      expect(rerun.pin.number).toBe(HEAD - 32n);
      // one page request, behind the last SUBGRAPH id — the logs row does not move the resume point
      const resumeQueries = t.subgraph.pageQueries().slice(pagesBefore);
      expect(resumeQueries).toHaveLength(1);
      expect(resumeQueries[0]!.variables!.after).toBe(pair(3).id);
      expect(getCoverage(t.db, discoveryStreamId(TARGET))).toEqual([{ from: DEPLOY, to: HEAD - 32n }]);
      expect(getCursor(t.db, `${discoveryStreamId(TARGET)}:pin:subgraph`)).toBeNull();
    });

    it("verify is not consulted when rows were rejected — that run is already incomplete", async () => {
      const t = setup([pair(0), { ...pair(1), id: "0xNOPE" }], { pageSize: 10 });
      let asked = false;
      const result = await runDiscovery({
        db: t.db, source: t.source, target: TARGET, deployBlock: DEPLOY,
        verify: async () => ((asked = true), true),
      });
      expect(result.status).toBe("incomplete");
      expect(asked).toBe(false);
    });
  });

  it("counts pools up to a block — the figure allPairsLength() at N must equal", async () => {
    const t = setup(pairs(5));
    await t.run();
    expect(countPools(t.db, scope, 102n)).toBe(3);
    expect(countPools(t.db, scope, HEAD)).toBe(5);
  });
});
