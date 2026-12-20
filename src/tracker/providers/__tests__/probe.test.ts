import { describe, expect, it } from "bun:test";
import { parseAbiItem } from "viem";
import { probeEndpoint, toCapabilities, type ProbeClient, type ProbeSpec } from "../probe";

const SPARSE = parseAbiItem("event PairCreated(address indexed token0, address indexed token1, address pair, uint256 pairCount)");
const DENSE = parseAbiItem("event Sync(uint112 reserve0, uint112 reserve1)");

const SPEC: ProbeSpec = {
  chainId: 1,
  emitter: "0x00000000000000000000000000000000000000f1",
  sparseEvent: SPARSE,
  denseEvent: DENSE,
  ranges: [1, 10, 100, 1_000],
  multicall3: "0x00000000000000000000000000000000000000ca",
  multicallSizes: [10, 100, 1_000],
};

const HEAD = 20_000_000n;
const BLOCK_HASH = `0x${"cd".repeat(32)}` as const;

interface LogsCall {
  address?: string;
  event: { name: string };
  fromBlock?: bigint;
  toBlock?: bigint;
  blockHash?: string;
}

/** A scripted viem client: per-capability behaviour, everything else healthy. */
function fakeClient(behaviour: {
  chainId?: number;
  archive?: boolean;
  /** the first block this node answers old state at; replaces `archive` */
  stateFrom?: bigint;
  recentState?: boolean;
  maxByAddress?: number;
  maxBySparseTopic?: number;
  maxByDenseTopic?: number;
  logsByBlockHash?: boolean;
  maxMulticall?: number;
  error?: string;
  unreachable?: boolean;
}) {
  const logsCalls: LogsCall[] = [];
  const multicalls: { functionName: string; calls: number }[] = [];
  let requests = 0;
  const reach = () => {
    requests++;
    if (behaviour.unreachable) throw new Error("fetch failed");
  };

  const client = {
    getChainId: async () => (reach(), behaviour.chainId ?? 1),
    getBlockNumber: async () => (reach(), HEAD),
    getBalance: async ({ blockNumber }: { blockNumber: bigint }) => {
      reach();
      const recent = blockNumber === HEAD - 1_000n;
      const old = behaviour.stateFrom === undefined ? behaviour.archive ?? true : blockNumber >= behaviour.stateFrom;
      const ok = recent ? behaviour.recentState ?? true : old;
      if (!ok) throw new Error("missing trie node");
      return 0n;
    },
    getBlock: async () => (reach(), { hash: BLOCK_HASH }),
    getLogs: async (args: LogsCall) => {
      reach();
      logsCalls.push(args);
      if (args.blockHash) {
        if (behaviour.logsByBlockHash === false) throw new Error("invalid argument 0: blockHash is not supported");
        return [];
      }
      const range = Number(args.toBlock! - args.fromBlock!) + 1;
      const max = args.address
        ? behaviour.maxByAddress ?? Infinity
        : args.event.name === SPARSE.name
          ? behaviour.maxBySparseTopic ?? Infinity
          : behaviour.maxByDenseTopic ?? Infinity;
      if (range > max) throw new Error(behaviour.error ?? "query returned more than 10000 results");
      return Array.from({ length: range }, () => ({}));
    },
    multicall: async (args: { contracts: { functionName: string; args?: [bigint] }[] }) => {
      reach();
      multicalls.push({ functionName: args.contracts[0]!.functionName, calls: args.contracts.length });
      if (args.contracts.length > (behaviour.maxMulticall ?? Infinity)) throw new Error("out of gas");
      return args.contracts.map((call) => call.functionName === "allPairs"
        ? `0x${(Number(call.args![0]) + 1).toString(16).padStart(40, "0")}`
        : { status: "success", result: [1n, 2n, 3n] });
    },
  } as unknown as ProbeClient;

  const ranged = () => logsCalls.filter((call) => !call.blockHash);
  return { client, logsCalls, ranged, multicalls, requests: () => requests };
}

const probe = (behaviour: Parameters<typeof fakeClient>[0]) => probeEndpoint(fakeClient(behaviour).client, "u", SPEC);

describe("probeEndpoint", () => {
  it("stores successful batch support as a measured capability", async () => {
    const base = fakeClient({});
    const batch = fakeClient({});
    const report = await probeEndpoint(base.client, "u", SPEC, batch.client);
    expect(report.supportsBatch).toBe(true);
    expect(batch.requests()).toBe(2);
    expect(toCapabilities(report, "2026-09-21").supportsBatch).toBe(true);
  });

  it("records failed batching without discarding working unbatched capabilities", async () => {
    const report = await probeEndpoint(fakeClient({}).client, "u", SPEC, fakeClient({ unreachable: true }).client);
    expect(report.supportsBatch).toBe(false);
    expect(report.batchError).toBe("fetch failed");
    expect(report.usable).toBe(true);
    expect(report.logsByAddress.maxRange).toBe(1_000);
    expect(toCapabilities(report, "2026-09-21").supportsBatch).toBe(false);
  });

  it("does not claim batch support when it was not measured", async () => {
    expect((await probe({})).supportsBatch).toBeUndefined();
  });

  it("rejects a batch response from the wrong chain", async () => {
    const report = await probeEndpoint(fakeClient({}).client, "u", SPEC, fakeClient({ chainId: 56 }).client);
    expect(report.supportsBatch).toBe(false);
    expect(report.batchError).toContain("invalid chain or head");
  });

  it("reports a fully capable endpoint, with every ladder exhausted", async () => {
    const report = await probe({});
    expect(report).toMatchObject({
      usable: true,
      head: HEAD,
      archive: true,
      recentState: true,
      supportsLogsByBlockHash: true,
      logsByAddress: { maxRange: 1_000, logsAtMax: 1_000 },
      logsBySparseTopic: { maxRange: 1_000, logsAtMax: 1_000 },
      logsByDenseTopic: { maxRange: 1_000, logsAtMax: 1_000 },
      multicall: { maxCalls: 1_000 },
    });
    expect(report.logsByDenseTopic.stoppedBy).toBeUndefined();
    expect(report.multicall.stoppedBy).toBeUndefined();
  });

  it("climbs the multicall ladder over real pairs, fetching them in chunks no larger than the last working rung", async () => {
    const fake = fakeClient({ maxMulticall: 100 });
    const report = await probeEndpoint(fake.client, "u", SPEC);
    expect(report.multicall).toEqual({ maxCalls: 100, stoppedBy: "1000 calls: out of gas" });
    expect(fake.multicalls).toEqual([
      { functionName: "allPairs", calls: 10 }, { functionName: "getReserves", calls: 10 },
      { functionName: "allPairs", calls: 10 }, { functionName: "allPairs", calls: 10 }, { functionName: "allPairs", calls: 10 },
      { functionName: "allPairs", calls: 10 }, { functionName: "allPairs", calls: 10 }, { functionName: "allPairs", calls: 10 },
      { functionName: "allPairs", calls: 10 }, { functionName: "allPairs", calls: 10 }, { functionName: "allPairs", calls: 10 },
      { functionName: "getReserves", calls: 100 },
      ...Array.from({ length: 9 }, () => ({ functionName: "allPairs", calls: 100 })),
      { functionName: "getReserves", calls: 1_000 },
    ]);
  });

  it("reports 0 multicall calls when even the smallest rung is refused", async () => {
    expect((await probe({ maxMulticall: 5 })).multicall).toEqual({ maxCalls: 0, stoppedBy: "10 calls: out of gas" });
  });

  it("stops each ladder at the first refusal and keeps the provider's message verbatim", async () => {
    const fake = fakeClient({ maxByAddress: 100, maxByDenseTopic: 10 });
    const report = await probeEndpoint(fake.client, "u", SPEC);

    expect(report.logsByAddress.maxRange).toBe(100);
    expect(report.logsByDenseTopic).toEqual({
      maxRange: 10,
      logsAtMax: 10,
      stoppedBy: "range 100: query returned more than 10000 results",
    });
    // by address 1,10,100,1000(refused) = 4; sparse 1,10,100,1000 = 4; dense 1,10,100(refused) = 3
    expect(fake.ranged()).toHaveLength(11);
  });

  it("separates the provider's RANGE cap from its RESULT cap", async () => {
    // mevblocker's real shape: 10k blocks of a rare topic are fine, 1k blocks of Sync overflow
    const report = await probe({ maxByDenseTopic: 100 });
    expect(report.logsBySparseTopic.maxRange).toBe(1_000);
    expect(report.logsByDenseTopic.maxRange).toBe(100);
  });

  it("reports 0 when topic-only filters are refused outright, while address filters work", async () => {
    const report = await probe({ maxBySparseTopic: 0, maxByDenseTopic: 0, error: "Please specify an address in your request" });
    expect(report.logsByAddress.maxRange).toBe(1_000);
    expect(report.logsBySparseTopic.maxRange).toBe(0);
    expect(report.logsByDenseTopic.stoppedBy).toContain("specify an address");
  });

  it("detects an endpoint that refuses getLogs by blockHash", async () => {
    const report = await probe({ logsByBlockHash: false });
    expect(report.supportsLogsByBlockHash).toBe(false);
    expect(report.logsByBlockHashError).toContain("blockHash is not supported");
  });

  it("asks by the hash of a block behind head, with the dense event", async () => {
    const fake = fakeClient({});
    await probeEndpoint(fake.client, "u", SPEC);
    const byHash = fake.logsCalls.find((call) => call.blockHash)!;
    expect([byHash.blockHash, byHash.event.name, byHash.address]).toEqual([BLOCK_HASH, "Sync", undefined]);
  });

  it("tells a pruned node from an archive node, and a node with no usable history from both", async () => {
    const pruned = await probe({ archive: false });
    expect([pruned.archive, pruned.recentState]).toEqual([false, true]);
    expect(pruned.archiveError).toContain("missing trie node");

    const headOnly = await probe({ archive: false, recentState: false });
    expect([headOnly.archive, headOnly.recentState]).toEqual([false, false]);
  });

  it("tests old state at the chain's first block with state, where block 1 is one no node serves", async () => {
    const fromNitro = { stateFrom: 22_207_817n };
    expect((await probe(fromNitro)).archive).toBe(false);

    const spec = { ...SPEC, stateHistoryFromBlock: 22_207_817n };
    expect((await probeEndpoint(fakeClient(fromNitro).client, "u", spec)).archive).toBe(true);
    const later = await probeEndpoint(fakeClient({ stateFrom: 22_207_818n }).client, "u", spec);
    expect([later.archive, later.recentState]).toEqual([false, true]);
  });

  it("ends every log window at the same block behind head, so ranges are nested supersets", async () => {
    const fake = fakeClient({});
    await probeEndpoint(fake.client, "u", SPEC);
    expect(new Set(fake.ranged().map((call) => call.toBlock))).toEqual(new Set([HEAD - 100n]));
    expect(fake.ranged()[3]!.fromBlock).toBe(HEAD - 100n - 999n); // inclusive: 1000 blocks
  });

  it("filters the address ladder by the emitter and the topic-only ladders by nothing", async () => {
    const fake = fakeClient({});
    await probeEndpoint(fake.client, "u", SPEC);
    const shapes = new Set(fake.ranged().map((call) => `${call.address ?? "any"}:${call.event.name}`));
    expect(shapes).toEqual(new Set([`${SPEC.emitter}:PairCreated`, "any:PairCreated", "any:Sync"]));
  });

  it("marks a wrong-chain endpoint unusable and probes nothing further", async () => {
    const fake = fakeClient({ chainId: 56 });
    const report = await probeEndpoint(fake.client, "u", SPEC);
    expect(report.usable).toBe(false);
    expect(report.fatal).toBe("serves chain 56, expected 1");
    expect(fake.requests()).toBe(1);
  });

  it("marks an unreachable endpoint unusable instead of throwing", async () => {
    expect(await probe({ unreachable: true })).toMatchObject({ usable: false, fatal: "fetch failed", head: null });
  });
});

describe("toCapabilities", () => {
  it("reduces a report to what the chain config stores", async () => {
    expect(toCapabilities(await probe({ archive: false, maxByDenseTopic: 10 }), "2026-09-19")).toEqual({
      probedAt: "2026-09-19",
      archive: false,
      recentState: true,
      supportsLogsByBlockHash: true,
      maxLogsRangeByAddress: 1_000,
      maxLogsRangeBySparseTopic: 1_000,
      maxLogsRangeByDenseTopic: 10,
      maxMulticallCalls: 1_000,
    });
  });
});
