import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zeroAddress } from "viem";
import { UNIV2_PAIR_CREATED_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { migrate } from "../../db/migrate";
import { CENSUS_V2_MIGRATIONS } from "../../db/migrations/census/003-creation-position";
import { openTrackerDb, type TrackerDb } from "../../db/open";
import { commitCensusPage, listCensusPools } from "../../db/repositories/census";
import { getCoverage, recordCoverage } from "../../db/repositories/coverage";
import { getCursor, setCursor } from "../../db/repositories/cursors";
import { address, hash, pairLog, v2 } from "../../discovery/__tests__/creation-fixtures";
import type { CreationLog } from "../../discovery/creation-logs/shared";
import { ScriptedLogSource } from "../../logs/__tests__/scripted-source";
import type { BlockHeader, LogPage } from "../../logs/types";
import { RpcError } from "../../providers/errors";
import type { RpcPool } from "../../providers/pool";
import { runV2Discovery } from "../run";

const stream = "census:v2:pair-created";
const pinStream = `${stream}:pin`;
const pin = { number: 109n, hash: hash("block:109") };
const factory = address(888);
const databases = new Set<TrackerDb>();
const directories: string[] = [];

afterEach(() => {
  for (const db of databases) db.close();
  databases.clear();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A head journal of `from..to`; `hashAt` fixes the hash of chosen heights. */
function journal(from: bigint, to: bigint, hashAt = new Map<bigint, `0x${string}`>()) {
  const headers: BlockHeader[] = [];
  for (let number = from; number <= to; number++) {
    headers.push({ number, hash: hashAt.get(number) ?? hash(`journal:${number}`), parentHash: hash(`journal:${number - 1n}`) });
  }
  return { headers: () => headers };
}

function candidate(blockNumber = 100n, pair = address(999)): CreationLog {
  return { ...pairLog({ blockNumber, pair }), address: factory };
}

function setup(pages: LogPage[] = [], path = ":memory:") {
  const db = openTrackerDb(path);
  databases.add(db);
  migrate(db, CENSUS_V2_MIGRATIONS);
  const headers: bigint[] = [];
  const warnings: string[] = [];
  const state = { head: 141n, headReads: 0, changeOnRead: 0, failOnRead: 0,
    headerNumber: pin.number, headerHash: pin.hash };
  const client = {
    async getBlockNumber(args: { cacheTime: number }) {
      expect(args.cacheTime).toBe(0); state.headReads++; return state.head;
    },
    async getBlock(args: { blockNumber: bigint; includeTransactions: boolean }) {
      headers.push(args.blockNumber);
      expect(args.includeTransactions).toBe(false);
      if (headers.length === state.failOnRead) throw new Error("header unavailable");
      return { number: state.headerNumber, hash: headers.length >= state.changeOnRead && state.changeOnRead > 0
        ? hash("other branch") : state.headerHash };
    },
  };
  const pool = { async use(selector, work) {
    expect(selector.role).toBe("head"); return work(client as never, {} as never);
  }, stats: () => [] } satisfies RpcPool;
  const logs = new ScriptedLogSource(pages);
  const options = { db, pool, logs, config: { chain: "ETH" as const, discoveryConfirmations: 32 },
    fromBlock: 100n, log: { warn: (message: string) => warnings.push(message) } };
  return { db, options, state, requests: logs.requests, headers, warnings, pages };
}

describe("v2 census scanner", () => {
  it("discovers unknown factories, commits empty ranges, and reports progress only after commit", async () => {
    const t = setup([{ from: 100n, to: 104n, logs: [candidate()] }, { from: 105n, to: 109n, logs: [] }]);
    const progress: bigint[] = [];
    const result = await runV2Discovery({ ...t.options, onPage: (page) => {
      expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: page.to }]);
      expect(getCursor(t.db, pinStream)).toEqual(pin);
      progress.push(page.to);
    } });
    expect(result).toEqual({ status: "completed", pin, from: 100n, resumed: false, pages: 2, seen: 1, inserted: 1, rejected: 0 });
    expect(listCensusPools(t.db, factory)).toEqual([{ factory, pair: address(999), token0: address(1), token1: address(2), blockNumber: 100n, logIndex: 0 }]);
    expect(t.requests).toEqual([100n, 105n].map((fromBlock) => ({ streamId: stream, shape: "sparse-topic",
      event: UNIV2_PAIR_CREATED_EVENT, strict: false, fromBlock, toBlock: 109n })));
    expect(progress).toEqual([104n, 109n]);
    expect(t.headers.every((number) => number === pin.number)).toBe(true);
    expect(getCursor(t.db, pinStream)).toBeNull();
  });

  it("accepts unordered creation logs and keeps identical pairs from different emitters separate", async () => {
    const otherFactory = address(889);
    const t = setup([{ from: 100n, to: 109n, logs: [
      { ...candidate(101n), address: otherFactory }, candidate(),
    ] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ inserted: 2, rejected: 0 });
    expect(listCensusPools(t.db, factory)).toHaveLength(1);
    expect(listCensusPools(t.db, otherFactory)).toHaveLength(1);
  });

  it("resumes the parked pin and requests only missing intervals", async () => {
    const t = setup();
    setCursor(t.db, pinStream, pin);
    recordCoverage(t.db, stream, { from: 100n, to: 101n });
    recordCoverage(t.db, stream, { from: 105n, to: 106n });
    t.options.logs.page = async (request) => {
      t.requests.push(request); return { from: request.fromBlock, to: request.toBlock, logs: [] };
    };
    t.state.head = 1000n;
    expect(await runV2Discovery(t.options)).toMatchObject({ resumed: true, from: 102n, pin, pages: 2 });
    expect(t.requests.map((request) => [request.fromBlock, request.toBlock])).toEqual([[102n, 104n], [107n, 109n]]);
    expect(t.state.headReads).toBe(0);
    expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 109n }]);
  });

  it("resumes after closing and reopening a database interrupted after a committed page", async () => {
    const directory = mkdtempSync(join(tmpdir(), "census-run-")); directories.push(directory);
    const path = join(directory, "ETH.census.db");
    const first = setup([{ from: 100n, to: 104n, logs: [candidate()] }], path);
    await expect(runV2Discovery({ ...first.options, onPage() { throw new Error("interrupted"); } })).rejects.toThrow("interrupted");
    first.db.close(); databases.delete(first.db);

    const resumed = setup([{ from: 105n, to: 109n, logs: [candidate(109n, address(1000))] }], path);
    expect(await runV2Discovery(resumed.options)).toMatchObject({ status: "completed", resumed: true, from: 105n, inserted: 1 });
    expect(resumed.state.headReads).toBe(0);
    expect(listCensusPools(resumed.db, factory)).toHaveLength(2);
    expect(getCoverage(resumed.db, stream)).toEqual([{ from: 100n, to: 109n }]);
    expect(getCursor(resumed.db, pinStream)).toBeNull();
  });

  it("rechecks a fully covered parked pin without fetching logs", async () => {
    const t = setup(); setCursor(t.db, pinStream, pin);
    recordCoverage(t.db, stream, { from: 100n, to: 109n });
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "up-to-date", resumed: true, pages: 0 });
    expect(t.requests).toEqual([]); expect(t.headers).toEqual([109n, 109n]);
    expect(getCursor(t.db, pinStream)).toBeNull();
  });

  it("retains the pin if the final verification fails after all coverage was committed", async () => {
    const t = setup([{ from: 100n, to: 109n, logs: [candidate()] }]); t.state.failOnRead = 4;
    await expect(runV2Discovery(t.options)).rejects.toThrow("header unavailable");
    expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 109n }]);
    expect(getCursor(t.db, pinStream)).toEqual(pin);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "up-to-date", resumed: true, pages: 0 });
    expect(t.requests).toHaveLength(1);
  });

  it("rolls back the page if coverage persistence fails", async () => {
    const t = setup([{ from: 100n, to: 109n, logs: [candidate()] }]);
    t.db.exec("CREATE TRIGGER fail_coverage BEFORE INSERT ON coverage BEGIN SELECT RAISE(ABORT, 'coverage failure'); END");
    await expect(runV2Discovery(t.options)).rejects.toThrow("coverage failure");
    expect(listCensusPools(t.db, factory)).toEqual([]); expect(getCoverage(t.db, stream)).toEqual([]);
    expect(getCursor(t.db, pinStream)).toEqual(pin);
    t.db.exec("DROP TRIGGER fail_coverage");
    expect(await runV2Discovery(t.options)).toMatchObject({ resumed: true, inserted: 1 });
  });

  it("aborts conflicting persisted pair metadata without committing the next page", async () => {
    const knownFactory = v2.target.sourceAddress;
    const t = setup([{ from: 105n, to: 109n, logs: [{ ...candidate(105n), address: knownFactory }] }]);
    const stored = { factory: knownFactory, pair: address(999), token0: address(1), token1: address(3), blockNumber: 100n, logIndex: 0 };
    commitCensusPage(t.db, { streamId: stream, range: { from: 100n, to: 104n }, pools: [stored] });
    await expect(runV2Discovery(t.options)).rejects.toThrow("Conflicting census pool");
    expect(listCensusPools(t.db, knownFactory)).toEqual([stored]);
    expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 104n }]);
    expect(getCursor(t.db, pinStream)).toEqual(pin);
  });

  it("keeps saved unknown metadata on a later conflicting claim and advances coverage", async () => {
    const t = setup([{ from: 105n, to: 109n, logs: [candidate(105n)] }]);
    const stored = { factory, pair: address(999), token0: address(1), token1: address(3), blockNumber: 100n, logIndex: 0 };
    commitCensusPage(t.db, { streamId: stream, range: { from: 100n, to: 104n }, pools: [stored] });
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "completed", inserted: 0, rejected: 1 });
    expect(listCensusPools(t.db, factory)).toEqual([stored]);
    expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 109n }]);
    expect(t.warnings[0]).toContain("SKIPPED conflicting saved candidate");
  });
});

describe("v2 census page rejection", () => {
  const invalid: [string, CreationLog][] = [
    ["duplicate position", candidate(100n, address(1000))],
    ["conflicting block hash", { ...candidate(100n, address(1000)), logIndex: 1, blockHash: hash("other") }],
    ["outside range", candidate(105n)],
    ["removed log", { ...candidate(), removed: true }],
    ["pending log", { ...candidate(), blockNumber: null as never }],
    ["zero factory", { ...candidate(), address: zeroAddress }],
    ["malformed known-factory event", { ...candidate(), address: v2.target.sourceAddress, logIndex: 1, data: "0x" }],
    ["another event", { ...candidate(), topics: [hash("another event")] }],
  ];
  for (const [name, bad] of invalid) it(`rejects ${name} and does not fetch the following page`, async () => {
    const t = setup([{ from: 100n, to: 104n, logs: [candidate(), bad] }, { from: 105n, to: 109n, logs: [] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "incomplete", pages: 1, seen: 2, inserted: 0, rejected: 1 });
    expect(listCensusPools(t.db, factory)).toEqual([]); expect(getCoverage(t.db, stream)).toEqual([]);
    expect(getCursor(t.db, pinStream)).toEqual(pin); expect(t.options.logs.served).toBe(1);
    expect(t.warnings).toHaveLength(1); expect(t.warnings[0]).toContain("REJECTED");
  });

  it("keeps earlier committed pages when a later log disagrees with the pin hash", async () => {
    const t = setup([{ from: 100n, to: 104n, logs: [candidate()] }, { from: 105n, to: 109n,
      logs: [{ ...candidate(109n, address(1000)), blockHash: hash("orphan") }] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "incomplete", inserted: 1, rejected: 1 });
    expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 104n }]);
    expect(listCensusPools(t.db, factory)).toHaveLength(1);
  });

  for (const [name, page] of [
    ["skipped prefix", { from: 101n, to: 109n, logs: [] }],
    ["reversed range", { from: 100n, to: 99n, logs: [] }],
    ["past the pin", { from: 100n, to: 110n, logs: [] }],
  ] as const) it(`rejects a page with ${name}`, async () => {
    const t = setup([{ ...page, logs: [] }]);
    await expect(runV2Discovery(t.options)).rejects.toThrow("requested prefix");
    expect(getCoverage(t.db, stream)).toEqual([]); expect(getCursor(t.db, pinStream)).toEqual(pin);
  });

  it("keeps the pages before a failed read and leaves the run parked", async () => {
    const t = setup([{ from: 100n, to: 104n, logs: [] }]);
    await expect(runV2Discovery(t.options)).rejects.toThrow("No more fixture pages");
    expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 104n }]);
    expect(getCursor(t.db, pinStream)).toEqual(pin);
  });

  it("propagates stuck-stream without retrying or recording coverage", async () => {
    const t = setup();
    t.options.logs.page = async () => {
      throw new RpcError("Single block exceeds the result limit", { method: "eth_getLogs", knownKind: "stuck-stream" });
    };
    await expect(runV2Discovery(t.options)).rejects.toMatchObject({ kind: "stuck-stream" });
    expect(getCoverage(t.db, stream)).toEqual([]); expect(getCursor(t.db, pinStream)).toEqual(pin);
  });
});

describe("repeated census candidates", () => {
  it("keeps one unknown candidate emitted in separate transactions and counts the skipped repetition", async () => {
    const t = setup([{ from: 100n, to: 109n, logs: [candidate(), candidate(101n)] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "completed", seen: 2, inserted: 1, rejected: 1 });
    expect(listCensusPools(t.db, factory)).toHaveLength(1);
    expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 109n }]);
    expect(getCursor(t.db, pinStream)).toBeNull();
    expect(t.warnings).toHaveLength(1); expect(t.warnings[0]).toContain("SKIPPED repeated candidate");
  });

  it("does not treat changed ordinals as different persisted candidates", async () => {
    const repeated = { ...pairLog({ blockNumber: 101n, pair: address(999), pairCount: 2n }), address: factory };
    const t = setup([{ from: 100n, to: 109n, logs: [candidate(), repeated] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "completed", inserted: 1, rejected: 1 });
  });

  it("rejects a registered factory emitting the same pair twice within one page", async () => {
    const t = setup([{ from: 100n, to: 109n, logs: [pairLog({ blockNumber: 100n }), pairLog({ blockNumber: 101n })] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "incomplete", inserted: 0, rejected: 1 });
    expect(getCoverage(t.db, stream)).toEqual([]); expect(getCursor(t.db, pinStream)).toEqual(pin);
    expect(t.warnings[0]).toContain("Duplicate creation log from known factory");
  });

  for (const [name, fields] of [
    ["token0", { token0: address(1), token1: address(4) }],
    ["token1", { token0: address(2), token1: address(3) }],
  ] as const) it(`keeps the earlier unknown candidate when ${name} conflicts, regardless of response order`, async () => {
    const first = { ...pairLog({ blockNumber: 100n, pair: address(999), token0: address(2), token1: address(4) }), address: factory };
    const second = { ...pairLog({ blockNumber: 101n, pair: address(999), ...fields }), address: factory };
    const t = setup([{ from: 100n, to: 109n, logs: [second, first] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "completed", inserted: 1, rejected: 1 });
    expect(listCensusPools(t.db, factory)).toEqual([{ factory, pair: address(999), token0: address(2), token1: address(4), blockNumber: 100n, logIndex: 0 }]);
    expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 109n }]);
    expect(t.warnings[0]).toContain("SKIPPED conflicting candidate");
  });

  it("still rejects conflicting fields from a known factory within one page", async () => {
    const t = setup([{ from: 100n, to: 109n, logs: [
      pairLog({ blockNumber: 100n, pair: address(999) }),
      pairLog({ blockNumber: 101n, pair: address(999), token1: address(3) }),
    ] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "incomplete", inserted: 0, rejected: 1 });
    expect(getCoverage(t.db, stream)).toEqual([]); expect(t.warnings[0]).toContain("Conflicting candidate token fields");
  });

  it("still rejects duplicate log positions even when their candidate fields are identical", async () => {
    const first = candidate();
    const t = setup([{ from: 100n, to: 109n, logs: [first, first] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "incomplete", inserted: 0 });
    expect(getCoverage(t.db, stream)).toEqual([]); expect(t.warnings[0]).toContain("REJECTED page");
  });
});

describe("unknown factory rejection policy", () => {
  const invalid = [
    ["reversed tokens", pairLog({ blockNumber: 100n, token0: address(2), token1: address(1) })],
    ["zero count", pairLog({ blockNumber: 100n, pairCount: 0n })],
    ["zero pair", pairLog({ blockNumber: 100n, pair: zeroAddress })],
    ["malformed ABI", { ...candidate(), data: "0x" as const }],
  ] as const;
  for (const [name, entry] of invalid) {
    it(`skips unknown ${name}, commits valid peers and continues to the next page`, async () => {
      const t = setup([{ from: 100n, to: 104n, logs: [candidate(), { ...entry, address: factory, logIndex: 1 }] },
        { from: 105n, to: 109n, logs: [candidate(109n, address(1000))] }]);
      expect(await runV2Discovery(t.options)).toMatchObject({ status: "completed", pages: 2, seen: 3, inserted: 2, rejected: 1 });
      expect(listCensusPools(t.db, factory)).toHaveLength(2);
      expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 109n }]);
      expect(getCursor(t.db, pinStream)).toBeNull();
      expect(t.warnings).toHaveLength(1); expect(t.warnings[0]).toContain("SKIPPED unknown factory");
    });

    it(`stops on known-factory ${name} without committing valid peers`, async () => {
      const t = setup([{ from: 100n, to: 109n, logs: [candidate(), { ...entry, address: v2.target.sourceAddress, logIndex: 1 }] }]);
      expect(await runV2Discovery(t.options)).toMatchObject({ status: "incomplete", inserted: 0, rejected: 1 });
      expect(getCoverage(t.db, stream)).toEqual([]); expect(listCensusPools(t.db, factory)).toEqual([]);
      expect(getCursor(t.db, pinStream)).toEqual(pin); expect(t.warnings[0]).toContain("REJECTED known factory");
    });
  }

  for (const [name, change] of [
    ["duplicate position", { logIndex: 0 }],
    ["conflicting block hash", { logIndex: 1, blockHash: hash("orphan") }],
    ["wrong topic", { logIndex: 1, topics: [hash("wrong event")] as CreationLog["topics"] }],
  ] as const) it(`does not hide ${name} inside an invalid unknown event`, async () => {
    const malformed = { ...candidate(), data: "0x" as const, ...change };
    const t = setup([{ from: 100n, to: 109n, logs: [malformed, candidate()] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "incomplete", inserted: 0 });
    expect(getCoverage(t.db, stream)).toEqual([]); expect(t.warnings[0]).toContain("REJECTED page");
    expect(t.warnings.some((warning) => warning.includes("SKIPPED"))).toBe(false);
  });

  it("records coverage for a page containing only rejected unknown events", async () => {
    const t = setup([{ from: 100n, to: 109n, logs: [{ ...candidate(), data: "0x" }] }]);
    expect(await runV2Discovery(t.options)).toMatchObject({ status: "completed", inserted: 0, rejected: 1 });
    expect(getCoverage(t.db, stream)).toEqual([{ from: 100n, to: 109n }]);
    expect(listCensusPools(t.db, factory)).toEqual([]);
  });
});

describe("v2 census with the runner's head journal", () => {
  it("takes the pin and every pin check from the journal without header requests", async () => {
    const t = setup([{ from: 100n, to: 109n, logs: [candidate()] }]);
    const tracker = journal(109n, 141n, new Map([[pin.number, pin.hash]]));
    expect(await runV2Discovery({ ...t.options, tracker })).toMatchObject({ status: "completed", pin, inserted: 1 });
    expect(t.state.headReads).toBe(0);
    expect(t.headers).toEqual([]);
  });

  it("checks a parked pin the journal no longer holds over the network", async () => {
    const t = setup([{ from: 100n, to: 109n, logs: [candidate()] }]);
    setCursor(t.db, pinStream, pin);
    expect(await runV2Discovery({ ...t.options, tracker: journal(120n, 141n) })).toMatchObject({ status: "completed", resumed: true });
    expect(t.headers).toEqual([109n, 109n, 109n]);
  });

  it("aborts when the journal holds another block at the parked pin's height", async () => {
    const t = setup([{ from: 100n, to: 109n, logs: [candidate()] }]);
    setCursor(t.db, pinStream, pin);
    await expect(runV2Discovery({ ...t.options, tracker: journal(100n, 141n) })).rejects.toMatchObject({ kind: "head-moved" });
    expect(t.requests).toEqual([]); expect(t.headers).toEqual([]);
    expect(getCursor(t.db, pinStream)).toEqual(pin);
  });
});

describe("v2 census pin validation", () => {
  for (const [name, read] of [["before scanning", 1], ["before page commit", 2], ["at completion", 3]] as const) {
    it(`aborts a changed parked pin ${name}`, async () => {
      const t = setup([{ from: 100n, to: 109n, logs: [candidate()] }]);
      setCursor(t.db, pinStream, pin); t.state.changeOnRead = read;
      await expect(runV2Discovery(t.options)).rejects.toMatchObject({ kind: "head-moved" });
      expect(getCursor(t.db, pinStream)).toEqual(pin);
      expect(getCoverage(t.db, stream)).toEqual(read === 3 ? [{ from: 100n, to: 109n }] : []);
      expect(listCensusPools(t.db, factory)).toHaveLength(read === 3 ? 1 : 0);
      if (read === 1) expect(t.requests).toEqual([]);
    });
  }

  it("classifies a wrong numbered header as behind-head without starting the scan", async () => {
    const t = setup(); t.state.headerNumber--;
    await expect(runV2Discovery(t.options)).rejects.toMatchObject({ kind: "behind-head" });
    expect(t.requests).toEqual([]); expect(getCursor(t.db, pinStream)).toBeNull();
  });

  for (const confirmations of [-1, 0.5, Number.NaN]) it(`rejects invalid confirmations ${confirmations} before RPC`, async () => {
    const t = setup(); t.options.config.discoveryConfirmations = confirmations;
    await expect(runV2Discovery(t.options)).rejects.toThrow("Invalid census confirmations");
    expect(t.state.headReads).toBe(0); expect(getCursor(t.db, pinStream)).toBeNull();
  });

  it("rejects another chain or a negative start before RPC", async () => {
    const t = setup();
    await expect(runV2Discovery({ ...t.options, logs: new ScriptedLogSource([], "ROBINHOOD") })).rejects.toThrow("another chain");
    await expect(runV2Discovery({ ...t.options, fromBlock: -1n })).rejects.toThrow("start block");
    expect(t.state.headReads).toBe(0);
  });

  it("rejects a pin before the requested start without parking it", async () => {
    const t = setup();
    await expect(runV2Discovery({ ...t.options, fromBlock: 110n })).rejects.toThrow("precedes");
    expect(getCursor(t.db, pinStream)).toBeNull(); expect(t.requests).toEqual([]);
  });
});
