import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REDIS_SERVER, TestRedis } from "@/redis/__fixtures__/test-redis";
import { headKey, headMatch } from "@/redis/contract";
import { RedisPublisher } from "@/redis/publisher";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb } from "@/tracker/db/open";
import { recordCoverage } from "@/tracker/db/repositories/coverage";
import { discoveryStreamId } from "@/tracker/discovery/run";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import type { BlockHeader } from "@/tracker/logs/types";
import { stateFamilies } from "@/tracker/runner/state-families";
import { branch } from "@/tracker/state/__tests__/fixtures/chain";
import { registryDb } from "@/tracker/v2/__tests__/fixtures/pairs";
import { createV2Stream } from "@/tracker/v2/state";
import { createV3Stream } from "@/tracker/v3/state";
import { createV4Stream } from "@/tracker/v4/state";
import { coverageLabel, readCoverage } from "../coverage";
import { expectedStreams, uniqueLabels } from "../expected";
import { HeadReader } from "../heads";

const quiet = { info() {}, warn() {}, error() {} };
const chain = branch(9);
const head: BlockHeader = { ...chain[9]!, timestamp: 1_700_000_108n };
const initial = { cursor: chain[9]!, states: new Map() };

const maybe = REDIS_SERVER ? describe : describe.skip;

maybe("the head records the watcher reads", () => {
  const redis = new TestRedis();
  beforeAll(() => redis.start());
  afterAll(() => redis.stop());

  it("are the ones the tracker's publisher writes, and no others", async () => {
    const publisher = new RedisPublisher({ url: redis.url, chain: "ETH", db: registryDb([]), tokens: new Map(), log: quiet, retryMs: 0 });
    const [v4] = stateFamilies("ETH", { v4: true, v3: true }).v4;
    expect((await publisher.publishV2(createV2Stream({ chain: "ETH", reorgDepth: 4, initial }), head)).kind).toBe("published");
    expect((await publisher.publishV3(createV3Stream({ chain: "ETH", reorgDepth: 4, initial }), head)).kind).toBe("published");
    expect((await publisher.publishV4(createV4Stream({ chain: "ETH", poolManager: v4!.poolManager, reorgDepth: 4, initial }), head)).kind).toBe("published");

    const reader = new HeadReader(redis.url);
    const streams = expectedStreams("ETH").map(({ id }) => id);
    const read = await reader.read("ETH", streams);
    const written = await redis.keys(headMatch("ETH"));
    reader.close();
    await publisher.close();
    expect(streams).toHaveLength(3);
    expect(written).toEqual(streams.map((stream) => headKey("ETH", stream)).sort());
    expect([...read.values()].map((record) => record?.block)).toEqual([9, 9, 9]);
  });

  it("are read only, and again once Redis is back", async () => {
    const reader = new HeadReader(redis.url);
    const commands = await redis.commandsDuring(() => reader.read("ETH", ["v2", "v3"]));
    // HELLO opens each connection, and ECHO is the fixture's own
    expect(commands.filter((command) => !command.startsWith("ECHO") && !command.startsWith("HELLO"))).toEqual([`MGET ${headKey("ETH", "v2")}`]);
    await redis.kill();
    await expect(reader.read("ETH", ["v2"])).rejects.toThrow();
    await redis.start();
    expect(await reader.read("ETH", ["v2"])).toEqual(new Map([["v2", null]]));
    reader.close();
  });
});

describe("the streams the watcher names", () => {
  it("name a v4 PoolManager by its protocol, as discovery names its deployments", () => {
    const [v4] = stateFamilies("ETH", { v4: true, v3: true }).v4;
    expect(expectedStreams("ETH")).toEqual([
      { id: "v2", label: "v2" },
      { id: "v3", label: "v3" },
      { id: `v4:${v4!.poolManager.toLowerCase()}`, label: "v4:uniswap" },
    ]);
  });

  it("keep their ids where two would share a label", () => {
    expect(uniqueLabels([
      { id: "v2", label: "v2" },
      { id: "v4:0xaa", label: "v4:uniswap" },
      { id: "v4:0xbb", label: "v4:uniswap" },
    ])).toEqual([
      { id: "v2", label: "v2" },
      { id: "v4:0xaa", label: "v4:0xaa" },
      { id: "v4:0xbb", label: "v4:0xbb" },
    ]);
  });
});

describe("the discovery coverage the watcher reads", () => {
  const directory = mkdtempSync(join(tmpdir(), "dex-watcher-"));
  const path = join(directory, "ETH.db");
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  it("is each deployment's coverage from its deploy block, read while the tracker holds the file", () => {
    const writer = openTrackerDb(path);
    migrate(writer);
    const [first, second] = discoveryDeployments("ETH");
    recordCoverage(writer, discoveryStreamId(first!.target), { from: first!.deployBlock, to: first!.deployBlock + 100n });
    // coverage that does not reach back to the deploy block is not the prefix discovery stands on
    recordCoverage(writer, discoveryStreamId(second!.target), { from: second!.deployBlock + 10n, to: second!.deployBlock + 50n });
    try {
      const coverage = readCoverage(path, "ETH");
      expect(coverage).toHaveLength(discoveryDeployments("ETH").length);
      expect(coverage[0]).toEqual({ deployment: `${first!.target.family}:${first!.target.protocol}`, coveredTo: Number(first!.deployBlock + 100n) });
      expect(coverage[1]).toEqual({ deployment: `${second!.target.family}:${second!.target.protocol}`, coveredTo: Number(second!.deployBlock - 1n) });
    } finally {
      writer.close();
    }
  });

  it("names a protocol's factories apart where a chain has several, so a stopped one is its own problem", () => {
    const deployments = discoveryDeployments("BASE");
    const labels = deployments.map((deployment) => coverageLabel(deployment, deployments));
    expect(new Set(labels).size).toBe(deployments.length);
    expect(labels).toContain("v3:uniswap");
    expect(labels.filter((label) => label.startsWith("v3:aerodrome:0x"))).toHaveLength(3);
  });

  it("cannot be read from a database that is not there, and none is made", () => {
    expect(() => readCoverage(join(directory, "BASE.db"), "ETH")).toThrow();
    expect(existsSync(join(directory, "BASE.db"))).toBe(false);
  });
});
