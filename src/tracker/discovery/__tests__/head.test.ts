import { afterEach, describe, expect, it } from "bun:test";
import { toEventSelector, type Address } from "viem";
import { BASE } from "@/chains/base";
import { ETHEREUM } from "@/chains/ethereum";
import type { NormalizedChain } from "@/types/chains";
import { migrate } from "../../db/migrate";
import { openTrackerDb, type TrackerDb } from "../../db/open";
import { getCoverage, recordCoverage } from "../../db/repositories/coverage";
import { countPools } from "../../db/repositories/pools";
import type { LogRangeRequest } from "../../logs/get-logs";
import type { BlockHeader, LogPage, LogSource } from "../../logs/types";
import { RpcError } from "../../providers/errors";
import type { RpcPool } from "../../providers/pool";
import type { CreationLog } from "../creation-logs/shared";
import { HeadDiscovery, type HeadDiscoveryResult } from "../head";
import { discoveryLogStreamId, discoveryStreamId } from "../run/streams";
import { discoveryDeployments, findDiscoveryDeployment, type DiscoveryDeployment } from "../targets";
import { address, aerodromeV2, hash, initializeLog, pairLog, pancakeV3, poolCreatedLog, solidlyPoolLog, sushiV3, v2, v3, v4 } from "./creation-fixtures";

const sushi = findDiscoveryDeployment("ETH", "v2", "sushiswap");
const pancake = findDiscoveryDeployment("ETH", "v2", "pancakeswap");
const all = [v2, pancake, sushi, v3, sushiV3, pancakeV3, v4];
const pairCreated = toEventSelector(v2.creationEvent.event);
const solidlyPoolCreated = toEventSelector(aerodromeV2.creationEvent.event);

const databases: TrackerDb[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

/** Answers from a fixed set of logs, filtered by the requested addresses and blocks; `maxSpan` stops a page early. */
class WorldLogSource implements LogSource {
  readonly chain: NormalizedChain;
  readonly requests: LogRangeRequest[] = [];
  maxSpan: bigint | undefined;
  /** returned whatever the request asked for */
  stray: CreationLog[] = [];
  private readonly logs: readonly CreationLog[];

  constructor(logs: readonly CreationLog[], chain: NormalizedChain) {
    this.logs = logs;
    this.chain = chain;
  }

  async page(request: LogRangeRequest): Promise<LogPage> {
    this.requests.push(request);
    const span = request.toBlock - request.fromBlock + 1n;
    const to = this.maxSpan !== undefined && span > this.maxSpan ? request.fromBlock + this.maxSpan - 1n : request.toBlock;
    const addresses = new Set((request.address as Address[]).map((entry) => entry.toLowerCase()));
    return { from: request.fromBlock, to, logs: [...this.stray, ...this.logs.filter((entry) =>
      addresses.has(entry.address.toLowerCase()) && entry.blockNumber >= request.fromBlock && entry.blockNumber <= to)] };
  }
}

/** Factory counts follow the fixture's v2 creation logs; `countOffsets` adds to one factory's answer. */
function setup(options: { pin?: bigint; logs?: CreationLog[]; maxLag?: number; countEvery?: number; chain?: "ETH" | "BASE" } = {}) {
  const chainConfig = options.chain === "BASE" ? BASE : ETHEREUM;
  const pin = { number: options.pin ?? v4.deployBlock + 100n, hash: hash("pin") };
  const db = openTrackerDb(":memory:"); databases.push(db); migrate(db);
  const logs = options.logs ?? [];
  const headers: BlockHeader[] = [];
  for (let number = pin.number; number <= pin.number + BigInt(chainConfig.discoveryConfirmations); number++) {
    headers.push({ number, hash: number === pin.number ? pin.hash : hash(`journal:${number}`), parentHash: hash(`journal:${number - 1n}`) });
  }
  const countOffsets = new Map<Address, bigint>();
  const multicalls: { blockNumber: bigint; factories: string[] }[] = [];
  const countFunctions: string[][] = [];
  const state = { failMulticall: false };
  const client = {
    async multicall(query: { blockNumber: bigint; contracts: { address: Address; functionName: string }[] }) {
      if (state.failMulticall) throw new RpcError("endpoint failed", { method: "eth_call", knownKind: "timeout" });
      multicalls.push({ blockNumber: query.blockNumber, factories: query.contracts.map((contract) => contract.address) });
      countFunctions.push(query.contracts.map((contract) => contract.functionName));
      return query.contracts.map(({ address: factory }) => BigInt(logs.filter((entry) => entry.address === factory &&
        (entry.topics[0] === pairCreated || entry.topics[0] === solidlyPoolCreated) && entry.blockNumber <= query.blockNumber).length) + (countOffsets.get(factory) ?? 0n));
    },
  };
  const pool = { async use(_selector, work) { return work(client as never, {} as never); }, stats: () => [] } satisfies RpcPool;
  const source = new WorldLogSource(logs, chainConfig.chain);
  const warnings: string[] = [];
  const discovery = new HeadDiscovery({ db, pool, logs: source,
    config: { ...chainConfig, discoveryMaxLagBlocks: options.maxLag ?? chainConfig.discoveryMaxLagBlocks, pairCountEveryBlocks: options.countEvery },
    tracker: { headers: () => headers }, log: { warn: (message) => warnings.push(message) } });
  /** moves the journal, and so the pin, `blocks` further */
  const advance = (blocks: bigint) => {
    for (let step = 0n; step < blocks; step++) {
      const number = headers.at(-1)!.number + 1n;
      headers.push({ number, hash: hash(`journal:${number}`), parentHash: headers.at(-1)!.hash });
    }
  };
  return { db, pin, pool, source, discovery, warnings, multicalls, countFunctions, countOffsets, state, advance };
}

function cover(db: TrackerDb, deployment: DiscoveryDeployment, to: bigint) {
  recordCoverage(db, discoveryStreamId(deployment.target), { from: deployment.deployBlock, to });
}

const coverage = (db: TrackerDb, deployment: DiscoveryDeployment) =>
  [getCoverage(db, discoveryStreamId(deployment.target)), getCoverage(db, discoveryLogStreamId(deployment.target))];

const statuses = (result: HeadDiscoveryResult) =>
  result.deployments.map(({ family, protocol, status }) => `${family}:${protocol}:${status}`);

const of = (result: HeadDiscoveryResult, deployment: DiscoveryDeployment) =>
  result.deployments.find(({ sourceAddress }) => sourceAddress === deployment.target.sourceAddress)!;

/** One creation log per deployment except pancake, in the last two blocks; every deployment covered to two blocks before the pin. */
function tipWorld(overrides: { v3Data?: `0x${string}`; uniswapPairCount?: bigint } = {}) {
  const pin = v4.deployBlock + 100n;
  const v3Log = poolCreatedLog({ blockNumber: pin });
  const t = setup({ pin, logs: [
    pairLog({ deployment: v2, blockNumber: pin - 1n, pairCount: overrides.uniswapPairCount ?? 1n }),
    pairLog({ deployment: sushi, blockNumber: pin, token1: address(3) }),
    { ...v3Log, data: overrides.v3Data ?? v3Log.data },
    initializeLog({ blockNumber: pin - 1n }),
  ] });
  for (const deployment of all) cover(t.db, deployment, pin - 2n);
  return t;
}

describe("head discovery at the tip", () => {
  it("reads every deployment in one request and routes each log to its own deployment", async () => {
    const t = tipWorld();
    const result = await t.discovery.run();
    expect(result.deployments.map(({ sourceAddress }) => sourceAddress))
      .toEqual(discoveryDeployments("ETH").map(({ target }) => target.sourceAddress));
    expect(result.pages).toBe(1);
    expect(t.source.requests).toHaveLength(1);
    const [request] = t.source.requests;
    expect(request).toMatchObject({ shape: "address", fromBlock: t.pin.number - 1n, toBlock: t.pin.number, strict: false });
    expect(request!.address).toEqual(all.map(({ target }) => target.sourceAddress));
    expect(request!.events!.map((event) => toEventSelector(event)))
      .toEqual([pairCreated, toEventSelector(v3.creationEvent.event), toEventSelector(v4.creationEvent.event)]);
    expect(t.multicalls).toEqual([{ blockNumber: t.pin.number, factories: [v2, pancake, sushi].map(({ target }) => target.sourceAddress) }]);
    expect(result.deployments.map(({ status, inserted }) => [status, inserted]))
      .toEqual([["committed", 1], ["committed", 0], ["committed", 1], ["committed", 1], ["committed", 0], ["committed", 0], ["committed", 1]]);
    for (const deployment of all) {
      expect(coverage(t.db, deployment)).toEqual([[{ from: deployment.deployBlock, to: t.pin.number }],
        [{ from: t.pin.number - 1n, to: t.pin.number }]]);
      expect(countPools(t.db, deployment.target)).toBe([pancake, sushiV3, pancakeV3].includes(deployment) ? 0 : 1);
    }
  });

  it("routes the PoolCreated logs of every v3 factory, one topic for all, each to its own deployment", async () => {
    const pin = v4.deployBlock + 100n;
    const forks = [v3, sushiV3, pancakeV3];
    const t = setup({ pin, logs: forks.map((deployment, logIndex) => poolCreatedLog({ deployment, blockNumber: pin, logIndex })) });
    for (const deployment of all) cover(t.db, deployment, pin - 1n);
    const result = await t.discovery.run();
    expect(t.source.requests).toHaveLength(1);
    expect(t.source.requests[0]!.events!.map((event) => toEventSelector(event)))
      .toEqual([pairCreated, toEventSelector(v3.creationEvent.event), toEventSelector(v4.creationEvent.event)]);
    for (const deployment of forks) {
      expect(of(result, deployment)).toMatchObject({ status: "committed", inserted: 1 });
      expect(countPools(t.db, deployment.target)).toBe(1);
    }
  });

  it("is up to date once covered to the pin, and sends nothing", async () => {
    const t = tipWorld();
    for (const deployment of all) cover(t.db, deployment, t.pin.number);
    const result = await t.discovery.run();
    expect(result.deployments.every(({ status }) => status === "up-to-date")).toBe(true);
    expect(t.source.requests).toEqual([]);
    expect(t.multicalls).toEqual([]);
  });

  it("withholds only the deployment whose log is rejected", async () => {
    const t = tipWorld({ v3Data: "0x" });
    const result = await t.discovery.run();
    expect(statuses(result)).toEqual(["v2:uniswap:committed", "v2:pancakeswap:committed", "v2:sushiswap:committed",
      "v3:uniswap:incomplete", "v3:sushiswap:committed", "v3:pancakeswap:committed", "v4:uniswap:committed"]);
    expect(of(result, v3)).toMatchObject({ rejected: 1, coveredTo: t.pin.number - 2n });
    expect(coverage(t.db, v3)[0]).toEqual([{ from: v3.deployBlock, to: t.pin.number - 2n }]);
    expect(countPools(t.db, v3.target)).toBe(0);
    expect(t.warnings.some((message) => message.includes("withheld"))).toBe(true);
  });

  it("withholds a factory whose count differs from the chain, and keeps the others", async () => {
    const t = tipWorld();
    t.countOffsets.set(v2.target.sourceAddress, 1n);
    const result = await t.discovery.run();
    expect(of(result, v2)).toMatchObject({ status: "incomplete", inserted: 0 });
    expect(of(result, sushi)).toMatchObject({ status: "committed", inserted: 1 });
    expect(countPools(t.db, v2.target)).toBe(0);
    expect(coverage(t.db, v2)[0]).toEqual([{ from: v2.deployBlock, to: t.pin.number - 2n }]);
  });

  it("withholds a factory whose PairCreated counts skip a number", async () => {
    const t = tipWorld({ uniswapPairCount: 2n });
    const result = await t.discovery.run();
    expect(of(result, v2).status).toBe("incomplete");
    expect(countPools(t.db, v2.target)).toBe(0);
  });

  it("records only as far as a page that stops early", async () => {
    const t = tipWorld();
    t.source.maxSpan = 1n;
    const result = await t.discovery.run();
    expect(result.deployments.every(({ coveredTo }) => coveredTo === t.pin.number - 1n)).toBe(true);
    expect(t.multicalls[0]!.blockNumber).toBe(t.pin.number - 1n);
    expect(countPools(t.db, v2.target)).toBe(1);
    expect(countPools(t.db, sushi.target)).toBe(0);
  });
});

describe("head discovery with a Solidly factory", () => {
  const deployments = discoveryDeployments("BASE");
  const pin = deployments.reduce((max, { deployBlock }) => (deployBlock > max ? deployBlock : max), 0n) + 100n;

  function baseWorld(stablePoolCount: bigint) {
    const t = setup({ chain: "BASE", pin, logs: [
      solidlyPoolLog({ blockNumber: pin - 1n, stable: false, poolCount: 1n }),
      solidlyPoolLog({ blockNumber: pin, stable: true, poolCount: stablePoolCount }),
    ] });
    for (const deployment of deployments) cover(t.db, deployment, pin - 2n);
    return t;
  }

  it("commits both pools of one pair, its count read beside Uniswap's and SushiSwap's under its own name", async () => {
    const t = baseWorld(2n);
    const result = await t.discovery.run();
    expect(statuses(result).every((status) => status.endsWith(":committed"))).toBe(true);
    expect(of(result, aerodromeV2)).toMatchObject({ status: "committed", inserted: 2 });
    expect(countPools(t.db, aerodromeV2.target)).toBe(2);
    expect(t.countFunctions).toEqual([["allPairsLength", "allPairsLength", "allPoolsLength"]]);
    expect(coverage(t.db, aerodromeV2)[0]).toEqual([{ from: aerodromeV2.deployBlock, to: pin }]);
  });

  it("withholds it when its pool counts skip a number, and keeps the others", async () => {
    const t = baseWorld(3n);
    const result = await t.discovery.run();
    expect(of(result, aerodromeV2)).toMatchObject({ status: "incomplete", inserted: 0 });
    expect(statuses(result).filter((status) => status.endsWith(":committed"))).toHaveLength(deployments.length - 1);
    expect(countPools(t.db, aerodromeV2.target)).toBe(0);
  });
});

describe("head discovery's v2 factory counts", () => {
  const blocksOf = (multicalls: { blockNumber: bigint }[]) => multicalls.map(({ blockNumber }) => blockNumber);

  it("reads them again once 128 blocks have passed since they last matched", async () => {
    const t = setup({ logs: [pairLog({ deployment: v2, blockNumber: v4.deployBlock + 100n, pairCount: 1n })] });
    for (const deployment of all) cover(t.db, deployment, t.pin.number - 1n);
    await t.discovery.run();
    t.advance(127n);
    expect(of(await t.discovery.run(), v2)).toMatchObject({ status: "committed", coveredTo: t.pin.number + 127n });
    t.advance(1n);
    await t.discovery.run();
    expect(blocksOf(t.multicalls)).toEqual([t.pin.number, t.pin.number + 128n]);
  });

  it("reads them as seldom as the chain sets", async () => {
    const t = setup({ countEvery: 300 });
    for (const deployment of all) cover(t.db, deployment, t.pin.number - 1n);
    await t.discovery.run();
    for (const blocks of [299n, 1n]) { t.advance(blocks); await t.discovery.run(); }
    expect(blocksOf(t.multicalls)).toEqual([t.pin.number, t.pin.number + 300n]);
  });

  it("reads them every cycle while one differs from the registry, and stops once it matches", async () => {
    const t = setup();
    for (const deployment of all) cover(t.db, deployment, t.pin.number - 1n);
    t.countOffsets.set(sushi.target.sourceAddress, 1n);
    expect(of(await t.discovery.run(), sushi).status).toBe("incomplete");
    // withheld, sushi reads behind the others from now on, and only its count is owed
    t.advance(1n);
    expect(of(await t.discovery.run(), sushi).status).toBe("incomplete");
    t.countOffsets.clear();
    t.advance(1n);
    expect(of(await t.discovery.run(), sushi)).toMatchObject({ status: "committed", coveredTo: t.pin.number + 1n });
    t.advance(1n);
    await t.discovery.run();
    expect(t.multicalls.map(({ blockNumber, factories }) => [blockNumber, factories.length]))
      .toEqual([[t.pin.number, 3], [t.pin.number, 1], [t.pin.number + 1n, 1]]);
  });

  it("withholds a factory whose PairCreated count skips a pair between reads, without reading it", async () => {
    const t = setup({ logs: [pairLog({ deployment: v2, blockNumber: v4.deployBlock + 100n, pairCount: 1n }),
      pairLog({ deployment: v2, blockNumber: v4.deployBlock + 101n, pairCount: 3n, token1: address(3) })] });
    for (const deployment of all) cover(t.db, deployment, t.pin.number - 1n);
    await t.discovery.run();
    t.advance(1n);
    const result = await t.discovery.run();
    expect(of(result, v2)).toMatchObject({ status: "incomplete", coveredTo: t.pin.number });
    expect(of(result, sushi).status).toBe("committed");
    expect(countPools(t.db, v2.target)).toBe(1);
    expect(t.warnings.some((message) => message.includes("(not read)"))).toBe(true);
    expect(blocksOf(t.multicalls)).toEqual([t.pin.number]);
  });
});

describe("head discovery lag", () => {
  it("leaves deployments beyond the lag to the tool and catches up the rest beside the tip", async () => {
    const t = setup({ maxLag: 10 });
    cover(t.db, v2, t.pin.number - 10n);
    cover(t.db, sushi, t.pin.number - 11n);
    cover(t.db, pancake, t.pin.number - 1n);
    cover(t.db, v4, t.pin.number);
    const result = await t.discovery.run();
    expect(statuses(result)).toEqual(["v2:uniswap:committed", "v2:pancakeswap:committed", "v2:sushiswap:waiting",
      "v3:uniswap:waiting", "v3:sushiswap:waiting", "v3:pancakeswap:waiting", "v4:uniswap:up-to-date"]);
    expect(result.pages).toBe(2);
    expect(t.source.requests.map(({ streamId, fromBlock, toBlock, address }) => [streamId, fromBlock, toBlock, address])).toEqual([
      ["discovery:head", t.pin.number, t.pin.number, [pancake.target.sourceAddress]],
      ["discovery:catch-up", t.pin.number - 9n, t.pin.number - 1n, [v2.target.sourceAddress]],
    ]);

    // caught up to the tip group's end, it reads with that group from now on
    const next = await t.discovery.run();
    expect(of(next, v2)).toMatchObject({ status: "committed", coveredTo: t.pin.number });
    expect(t.source.requests.at(-1)).toMatchObject({ streamId: "discovery:head", fromBlock: t.pin.number,
      address: [v2.target.sourceAddress] });
  });

  it("starts a deployment's coverage at its deploy block when the shared page starts earlier", async () => {
    const deployBlock = v4.deployBlock;
    const t = setup({ pin: deployBlock + 3n, maxLag: 10, logs: [initializeLog({ blockNumber: deployBlock })] });
    cover(t.db, v2, deployBlock - 5n);
    cover(t.db, pancake, deployBlock + 2n);
    cover(t.db, sushi, t.pin.number);
    const result = await t.discovery.run();
    expect(t.source.requests.at(-1)).toMatchObject({ streamId: "discovery:catch-up", fromBlock: deployBlock - 4n, toBlock: deployBlock + 2n });
    expect(of(result, v4)).toMatchObject({ status: "committed", inserted: 1, range: { from: deployBlock, to: deployBlock + 2n } });
    expect(coverage(t.db, v4)).toEqual([[{ from: deployBlock, to: deployBlock + 2n }], [{ from: deployBlock, to: deployBlock + 2n }]]);
  });

  it("reads nothing for a deployment when the page ends before its deploy block", async () => {
    const deployBlock = v4.deployBlock;
    const t = setup({ pin: deployBlock + 3n, maxLag: 10 });
    cover(t.db, v2, deployBlock - 5n);
    cover(t.db, pancake, deployBlock + 2n);
    cover(t.db, sushi, t.pin.number);
    t.source.maxSpan = 2n;
    const result = await t.discovery.run();
    expect(of(result, v2)).toMatchObject({ status: "committed", coveredTo: deployBlock - 3n });
    expect(of(result, v4)).toMatchObject({ status: "up-to-date", coveredTo: deployBlock - 1n });
    expect(coverage(t.db, v4)).toEqual([[], []]);
  });
});

describe("head discovery failures", () => {
  it("fails the pass on an endpoint error, committing nothing", async () => {
    const t = tipWorld();
    t.state.failMulticall = true;
    await expect(t.discovery.run()).rejects.toThrow("endpoint failed");
    for (const deployment of all) expect(countPools(t.db, deployment.target)).toBe(0);
  });

  it("fails the pass on a log from an address it did not ask for", async () => {
    const t = tipWorld();
    t.source.stray = [{ ...initializeLog({ blockNumber: t.pin.number }), address: address(999) }];
    await expect(t.discovery.run()).rejects.toThrow("unrequested");
  });

  it("refuses a chain without a lag limit", () => {
    const t = tipWorld();
    expect(() => new HeadDiscovery({ db: t.db, pool: t.pool, logs: t.source,
      config: { ...ETHEREUM, discoveryMaxLagBlocks: undefined } })).toThrow("discoveryMaxLagBlocks");
  });
});
