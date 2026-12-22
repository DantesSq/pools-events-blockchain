import { describe, expect, it } from "bun:test";
import { keccak256, stringToHex, type Address } from "viem";
import { openTrackerDb } from "../../db/open";
import { migrate } from "../../db/migrate";
import { upsertPools } from "../../db/repositories/pools";
import { getFlavour, type DiscoveryTarget } from "../flavours";
import type { GraphqlClient } from "../graphql";
import type { RpcPool } from "../../providers/pool";
import { createdPoolIdsReader, firstSampledBlock, sampleWindows, spotCheck } from "../spot-check";
import { SubgraphDiscoverySource } from "../subgraph-source";
import { discoveryDeployments } from "../targets";
import type { DiscoveryPage, RegistryRecord } from "../types";
import { ScriptedDiscoverySource } from "./creation-fixtures";
import v4Fixture from "../__fixtures__/uniswap-v4.ETH.json";

const MANAGER = v4Fixture.sourceAddress as Address;
const TARGET: DiscoveryTarget = { chain: "ETH", family: "v4", protocol: "uniswap", sourceAddress: MANAGER };
const flavour = getFlavour("v4-fee-field");

/** the real rows of the recording — every one re-derives to its own id */
const realRows = v4Fixture.exchanges.flatMap((e) => ((e.data as { rows?: Record<string, unknown>[] }).rows ?? []));
const real = realRows[0]!;

describe("v4 flavour — a third-party index is never trusted about a key", () => {
  it("accepts the real rows", () => {
    expect(realRows.length).toBeGreaterThan(0);
    for (const row of realRows) expect(flavour.toRecord(row, TARGET)).not.toBeNull();
  });

  it("REJECTS a row whose id does not derive from its own key — any field tampered", () => {
    const tampered: Record<string, unknown>[] = [
      { ...real, fee: (real.fee as number) + 1 },
      { ...real, tickSpacing: (real.tickSpacing as number) + 1 },
      { ...real, hooks: "0x0000000000000000000000000000000000000080" },
      { ...real, token0: real.token1, token1: real.token0 },
      { ...real, id: `0x${"ab".repeat(32)}` },
    ];
    for (const row of tampered) expect(flavour.toRecord(row, TARGET)).toBeNull();
  });

  it("rejects malformed rows instead of throwing", () => {
    const malformed: unknown[] = [
      {},
      { ...real, id: (real.id as string).toUpperCase() },
      { ...real, fee: "500" },
      { ...real, fee: 2 ** 24 }, // outside uint24 — cannot be a real key
      { ...real, hooks: "0x123" },
      { ...real, createdAtBlockNumber: 21_700_000 },
      { ...real, token0: { id: "native" } },
    ];
    for (const row of malformed) expect(flavour.toRecord(row, TARGET)).toBeNull();
  });

  it("accepts a checksummed `hooks` string — the field is a String, not Bytes — and stores it lowercase", () => {
    const hooked = realRows.find((row) => !/^0x0{40}$/.test(row.hooks as string));
    if (!hooked) return; // the first ten pools by id happen to be hookless in some recordings
    const record = flavour.toRecord({ ...hooked, hooks: (hooked.hooks as string).toUpperCase().replace("0X", "0x") }, TARGET);
    expect(record?.hooks).toBe((hooked.hooks as string).toLowerCase() as Address);
  });
});

describe("String-typed block field", () => {
  const source = new SubgraphDiscoverySource({
    client: { query: async () => ({ rows: [] }) } as unknown as GraphqlClient,
    flavour,
    target: TARGET,
    confirmations: 32,
    maxLagBlocks: 300,
    getHead: async () => 0n,
    getBlockHash: async () => "0x00",
  });
  const drain = async (from: bigint, to: bigint) => {
    await source.page({ from, pin: { number: to, hash: "0x00" } });
  };

  it("sends the variable as String, matching the schema", async () => {
    let sent = "";
    const spy = new SubgraphDiscoverySource({
      client: { query: async (q: string) => ((sent = q), { rows: [] }) } as unknown as GraphqlClient,
      flavour, target: TARGET, confirmations: 32, maxLagBlocks: 300,
      getHead: async () => 0n, getBlockHash: async () => "0x00",
    });
    await spy.page({ from: 21_688_329n, pin: { number: 26_000_000n, hash: "0x00" } });
    expect(sent).toContain("$from: String!");
  });

  it("runs while the whole range has one digit count", async () => {
    await expect(drain(21_688_329n, 99_999_999n)).resolves.toBeUndefined();
  });

  it("REFUSES a range that crosses a digit boundary, where a lexical _gte silently drops pools", async () => {
    await expect(drain(9_999_000n, 10_000_500n)).rejects.toThrow("crosses a digit boundary");
    await expect(drain(21_688_329n, 100_000_000n)).rejects.toThrow("crosses a digit boundary");
  });
});

describe("discoveryDeployments", () => {
  it("lists every registered v2, v3 and v4 deployment of a chain, with its creation event", () => {
    const all = discoveryDeployments("ETH");
    expect(all.map((d) => `${d.target.family}:${d.target.protocol}`).sort()).toEqual([
      "v2:pancakeswap", "v2:sushiswap", "v2:uniswap", "v3:pancakeswap", "v3:sushiswap", "v3:uniswap", "v4:uniswap",
    ]);
    for (const d of all) {
      expect(d.target.sourceAddress).toBe(d.target.sourceAddress.toLowerCase() as Address);
      expect(d.deployBlock).toBeGreaterThan(0n);
      expect([d.creationEvent.event.name, d.creationEvent.poolIdArg]).toEqual(
        { v2: ["PairCreated", "pair"], v3: ["PoolCreated", "pool"], v4: ["Initialize", "id"], algebra: ["Pool", "pool"] }[d.target.family]
      );
    }
    expect(all.filter((d) => d.subgraph).map((d) => d.target.protocol)).toEqual(["uniswap", "uniswap"]);
  });
});

describe("sampleWindows", () => {
  it("always includes the first and the last window, evenly spaced between", () => {
    const windows = sampleWindows(1_000n, 101_000n, 10_000n, 5);
    expect(windows[0]).toEqual({ from: 1_000n, to: 10_999n });
    expect(windows.at(-1)).toEqual({ from: 91_001n, to: 101_000n }); // ends exactly at the pin
    expect(windows).toHaveLength(5);
    for (const w of windows) expect(w.to - w.from + 1n).toBe(10_000n);
  });

  it("collapses to one window when the range is smaller than a window", () => {
    expect(sampleWindows(100n, 500n, 10_000n, 6)).toEqual([{ from: 100n, to: 500n }]);
  });
});

describe("firstSampledBlock", () => {
  const NITRO = 22_207_817n;
  const arbitrum = (family: string, protocol: string) =>
    discoveryDeployments("ARBITRUM").find(({ target }) => target.family === family && target.protocol === protocol)!;

  it("starts a v2 factory older than the chain's state one block after it, so the count before the window can be read", () => {
    expect(arbitrum("v2", "sushiswap").deployBlock).toBe(70n);
    expect(firstSampledBlock(arbitrum("v2", "sushiswap"), NITRO)).toBe(NITRO + 1n);
  });

  it("leaves a younger v2 factory, every v3 and v4 deployment and a chain with all its state at the deploy block", () => {
    expect(firstSampledBlock(arbitrum("v2", "pancakeswap"), NITRO)).toBe(101_022_992n);
    expect(firstSampledBlock(arbitrum("v3", "uniswap"), NITRO)).toBe(165n);
    expect(firstSampledBlock(arbitrum("v2", "sushiswap"))).toBe(70n);
    expect(firstSampledBlock({ ...arbitrum("v2", "sushiswap"), deployBlock: NITRO }, NITRO)).toBe(NITRO);
  });
});

describe("spotCheck", () => {
  const id = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
  const record = (n: number, block: bigint): RegistryRecord => ({
    chain: "ETH", family: "v4", protocol: "uniswap", sourceAddress: MANAGER, poolId: id(n) as `0x${string}`,
    token0: "0x0000000000000000000000000000000000000001", token1: "0x0000000000000000000000000000000000000002",
    fee: 500, tickSpacing: 10, hooks: "0x0000000000000000000000000000000000000000",
    hookFlags: 0, isDynamicFee: false, hookClass: 0, createdBlock: block, source: "subgraph",
  });
  const deployment = discoveryDeployments("ETH").find((d) => d.target.family === "v4")!;

  function setup(registry: [number, bigint][]) {
    const db = openTrackerDb(":memory:");
    migrate(db);
    upsertPools(db, registry.map(([n, block]) => record(n, block)));
    return db;
  }

  it("matches when the registry holds exactly the pools the chain logged in the window", async () => {
    const db = setup([[1, 100n], [2, 150n], [3, 999n]]); // #3 is outside the window
    const [w] = await spotCheck({
      db, deployment, windows: [{ from: 100n, to: 199n }],
      readCreatedPoolIds: async () => [id(1), id(2)],
    });
    expect(w).toMatchObject({ onChain: 2, inRegistry: 2, missing: [], extra: [] });
  });

  it("reports BOTH directions: a pool the source lost, and one it invented or misdated", async () => {
    const db = setup([[1, 100n], [7, 120n]]);
    const [w] = await spotCheck({
      db, deployment, windows: [{ from: 100n, to: 199n }],
      readCreatedPoolIds: async () => [id(1), id(2)],
    });
    expect(w).toMatchObject({ missing: [id(2)], extra: [id(7)] });
  });

  it("reads the chain once per window", async () => {
    const asked: unknown[] = [];
    await spotCheck({
      db: setup([]), deployment, windows: [{ from: 1n, to: 5n }, { from: 9n, to: 12n }],
      readCreatedPoolIds: async (window) => (asked.push(window), []),
    });
    expect(asked).toEqual([{ from: 1n, to: 5n }, { from: 9n, to: 12n }]);
  });
});

describe("createdPoolIdsReader", () => {
  const hash = keccak256(stringToHex("spot-check-head"));
  const records = realRows.slice(0, 2).map((row, index): RegistryRecord => ({
    ...flavour.toRecord(row, TARGET)!, source: "logs", createdBlock: index === 0 ? 11n : 18n,
  }));

  function setupReader(pages: DiscoveryPage[]) {
    const blockReads: unknown[] = [];
    const pool = {
      use: async (selector: unknown, work: (client: unknown) => Promise<unknown>) => work({
        getBlock: async (parameters: { blockNumber: bigint }) => {
          blockReads.push({ selector, parameters });
          return { number: parameters.blockNumber, hash };
        },
      }),
    } as unknown as RpcPool;
    // a fixed spot-check window must not choose a fresh pin
    const source = new ScriptedDiscoverySource(undefined, pages);
    return { read: createdPoolIdsReader(pool, source), blockReads, scans: source.requests, source };
  }

  it("pins the requested window and combines validated records across empty and populated pages", async () => {
    expect(records).toHaveLength(2);
    const reader = setupReader([
      { records: [records[0]!], rejected: 0, cursor: "12", range: { from: 10n, to: 12n } },
      { records: [], rejected: 0, cursor: "16", range: { from: 13n, to: 16n } },
      { records: [records[1]!], rejected: 0, cursor: "20", range: { from: 17n, to: 20n } },
    ]);
    expect(await reader.read({ from: 10n, to: 20n })).toEqual(records.map((record) => record.poolId));
    expect(reader.blockReads).toEqual([{ selector: { role: "head" }, parameters: { blockNumber: 20n, includeTransactions: false } }]);
    const pin = { number: 20n, hash };
    expect(reader.scans).toEqual([10n, 13n, 17n].map((from) => ({ from, to: 20n, pin })));
    expect(reader.source.pinChecks).toEqual([pin]);
  });

  it("fails the entire window if a later page contains a rejected creation", async () => {
    const reader = setupReader([
      { records: [records[0]!], rejected: 0, cursor: "12", range: { from: 10n, to: 12n } },
      { records: [], rejected: 1, cursor: "20", range: { from: 13n, to: 20n } },
    ]);
    await expect(reader.read({ from: 10n, to: 20n })).rejects.toThrow("Rejected creation logs");
  });
});
