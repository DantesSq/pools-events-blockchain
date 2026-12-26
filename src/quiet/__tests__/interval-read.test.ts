import { describe, expect, it } from "bun:test";
import { toEventSelector } from "viem";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { address } from "@/tracker/discovery/__tests__/creation-fixtures";
import { TipAnswers } from "@/tracker/logs/tip-answers";
import { RpcError } from "@/tracker/providers/errors";
import { BloomMissError, IntervalRead } from "../interval-read";
import { FIRST, QUIET_CHAIN, QUIET_DEPTH, QuietWorld, SECOND } from "./quiet-world";

const BLOCKS_PER_READ = 5;
const START = 100;
const SYNC = toEventSelector(UNIV2_SYNC_EVENT);

/** A world whose tracker and stream are at the head after two reads, its calls so far forgotten. */
async function following(auditEvery = 0): Promise<QuietWorld> {
  const world = new QuietWorld(START, auditEvery);
  world.follow(START - 1);
  await world.cycle();
  world.mine(BLOCKS_PER_READ);
  await world.cycle();
  world.forget();
  return world;
}

/** The stream holds exactly the chain's logs up to the head. */
function expectTruth(world: QuietWorld): void {
  const { applied, truth, cursor } = world.applied(START - 1);
  expect(applied).toEqual(truth);
  expect(cursor).toBe(world.chain.at(-1)!.number);
}

describe("a read every five blocks", () => {
  it("costs the head, the four headers below it and the confirmation, and reads logs only of the blocks that have one", async () => {
    const world = await following();
    const from = world.chain.length;
    for (let read = 0; read < 10; read++) {
      world.mine(BLOCKS_PER_READ);
      expect((await world.cycle())?.kind).toBe("advanced");
    }
    const byUrl = (url: string) => world.headerCalls.filter((call) => call.url === url).map(({ query }) => query);
    expect(byUrl(FIRST).filter(({ blockTag }) => blockTag === "latest")).toHaveLength(10);
    expect(byUrl(FIRST).filter(({ blockNumber }) => blockNumber !== undefined)).toHaveLength(40);
    // the confirmation: the other endpoint is asked for the head by its number, once a read
    expect(byUrl(SECOND).map(({ blockNumber }) => blockNumber)).toEqual(Array.from({ length: 10 }, (_, read) => BigInt(from + BLOCKS_PER_READ * (read + 1) - 1)));
    // no parent is fetched by its hash: the head tracker walks down through the headers the read holds
    expect(world.headerCalls.filter(({ query }) => query.blockHash !== undefined)).toEqual([]);

    const withLogs = world.chain.slice(from).filter(({ hash }) => world.logged.has(hash)).map(({ hash }) => hash);
    expect(withLogs.length).toBeGreaterThan(5);
    expect(world.logCalls.map(({ byHash }) => byHash)).toEqual(withLogs);
    expectTruth(world);
    expect(world.reader.status()).toMatchObject({ reads: 12, flagged: world.logged.size > 0 ? expect.any(Number) : 0, flaggedWithoutLog: 0 });
  });

  it("reads no log at all through blocks without one, and still moves the stream to the head", async () => {
    const world = await following();
    for (let read = 0; read < 6; read++) {
      world.mine(BLOCKS_PER_READ, { logs: () => false });
      expect((await world.cycle())?.kind).toBe("advanced");
    }
    expect(world.logCalls).toEqual([]);
    expectTruth(world);
  });

  it("pays one read for a bloom that shows the event by coincidence, and takes no log from it", async () => {
    const world = await following();
    const marked = BigInt(world.chain.length + 2);
    world.mine(BLOCKS_PER_READ, { logs: () => false, bloom: (number) => number === marked ? [address(9), SYNC] : undefined });
    expect((await world.cycle())?.kind).toBe("advanced");
    expect(world.logCalls.map(({ byHash }) => byHash)).toEqual([world.chain[Number(marked)]!.hash]);
    expect(world.reader.status().flaggedWithoutLog).toBe(1);
    expectTruth(world);
  });

  it("asks only for the head while it stands still, and no other endpoint", async () => {
    const world = await following();
    expect((await world.cycle())?.kind).toBe("unchanged");
    expect(world.headerCalls).toEqual([{ url: FIRST, query: { blockTag: "latest", includeTransactions: false } }]);
    expect(world.logCalls).toEqual([]);
  });

  it("covers the blocks of two intervals after a read that failed", async () => {
    const world = await following();
    world.mine(BLOCKS_PER_READ);
    // the endpoint that confirms has not got the head yet
    world.at(SECOND).lag = 1;
    const failed = await world.cycle().catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(RpcError);
    expect((failed as RpcError).kind).toBe("behind-head");
    world.at(SECOND).lag = 0;
    world.mine(BLOCKS_PER_READ);
    expect((await world.cycle())?.kind).toBe("advanced");
    expectTruth(world);
  });
});

describe("what the endpoints may do", () => {
  it("takes a reorg that happened between two reads: the removed blocks are unwound and the new ones read", async () => {
    const world = await following();
    world.mine(BLOCKS_PER_READ);
    await world.cycle();
    world.reorg(3);
    world.mine(2);
    expect((await world.cycle())?.kind).toBe("reorg");
    expectTruth(world);
    world.mine(BLOCKS_PER_READ);
    expect((await world.cycle())?.kind).toBe("advanced");
    expectTruth(world);
  });

  it("fails over when an endpoint's blocks by number do not link up to its own head", async () => {
    const world = await following();
    world.mine(BLOCKS_PER_READ);
    const strange = world.chain.length - 3;
    world.at(FIRST).chain = world.chain.map((block, index) => index === strange ? { ...block, hash: block.hash.replace(/^0x../, "0xff") as `0x${string}` } : block);
    expect((await world.cycle())?.kind).toBe("advanced");
    expect(world.pool.stats().find(({ url }) => url === FIRST)!.errorsByKind["behind-head"]).toBe(1);
    expectTruth(world);
  });

  it("fails the read when no endpoint's blocks link, and goes on at the next", async () => {
    const world = await following();
    world.mine(BLOCKS_PER_READ);
    const strange = world.chain.length - 3;
    const broken = world.chain.map((block, index) => index === strange ? { ...block, hash: block.hash.replace(/^0x../, "0xff") as `0x${string}` } : block);
    world.at(FIRST).chain = broken;
    world.at(SECOND).chain = broken;
    const before = world.tracker.headers();
    expect(await world.cycle().catch((error: unknown) => error)).toBeInstanceOf(RpcError);
    expect(world.tracker.headers()).toEqual(before);
    world.at(FIRST).chain = undefined;
    world.at(SECOND).chain = undefined;
    expect((await world.cycle())?.kind).toBe("advanced");
    expectTruth(world);
  });

  it("judges no block when the endpoint is behind the journal: the head tracker calls it behind", async () => {
    const world = await following();
    world.at(FIRST).lag = 3;
    expect((await world.cycle())?.kind).toBe("behind");
    expect(world.logCalls).toEqual([]);
    world.at(FIRST).lag = 0;
    world.mine(BLOCKS_PER_READ);
    expect((await world.cycle())?.kind).toBe("advanced");
    expectTruth(world);
  });

  it("reads the head alone over a gap longer than a reorg window, and the stream catches up by itself", async () => {
    const world = await following();
    const headers = world.reader.status().headers;
    world.mine(QUIET_DEPTH + 10);
    await world.cycle();
    expect(world.reader.status().headers).toBe(headers + 1);
    expectTruth(world);
    world.mine(BLOCKS_PER_READ);
    expect((await world.cycle())?.kind).toBe("advanced");
    expectTruth(world);
  });
});

describe("the audit", () => {
  it("asks one range of the blocks judged since the last one, and passes blooms that told the truth", async () => {
    const world = await following(2);
    // the two reads of `following` were audited by its second
    expect(world.reader.status().audits).toBe(1);
    const from = BigInt(world.chain.length);
    world.mine(BLOCKS_PER_READ);
    await world.cycle();
    world.mine(BLOCKS_PER_READ);
    await world.cycle();
    expect(world.reader.status()).toMatchObject({ audits: 2, auditsFailed: 0 });
    expect(world.logCalls.filter(({ byHash }) => byHash === undefined).map(({ from: start, to }) => [start, to])).toEqual([[from, from + 9n]]);
    expectTruth(world);
  });

  it("stops on a log in a block whose bloom was empty", async () => {
    const world = await following(3);
    world.at(FIRST).noBlooms = true;
    world.at(SECOND).noBlooms = true;
    world.mine(BLOCKS_PER_READ);
    const hidden = world.chain.slice(-BLOCKS_PER_READ).find(({ hash }) => world.logged.has(hash))!;
    const failed = await world.cycle().catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(BloomMissError);
    expect((failed as Error).message).toContain(`Block ${hidden.number}`);
    expect((failed as BloomMissError).blockNumber).toBe(hidden.number);
    // not an RpcError: no later cycle cures it, so the runner does not try again
    expect(failed).not.toBeInstanceOf(RpcError);
  });

  it("keeps its blocks for the next read when the range could not be had", async () => {
    const world = await following(3);
    world.at(FIRST).noRanges = true;
    world.at(SECOND).noRanges = true;
    const from = BigInt(world.chain.length - BLOCKS_PER_READ);
    world.mine(BLOCKS_PER_READ);
    expect((await world.cycle())?.kind).toBe("advanced");
    expect(world.reader.status()).toMatchObject({ audits: 0, auditsFailed: 1 });
    world.at(FIRST).noRanges = false;
    world.at(SECOND).noRanges = false;
    world.forget();
    world.mine(BLOCKS_PER_READ);
    expect((await world.cycle())?.kind).toBe("advanced");
    expect(world.reader.status()).toMatchObject({ audits: 1, auditsFailed: 1 });
    const [audit] = world.logCalls.filter(({ byHash }) => byHash === undefined);
    // the first read's head block, START − 1, was judged too
    expect(audit!.from).toBeLessThanOrEqual(from);
    expect(audit!.to).toBe(BigInt(world.chain.length - 1));
    expectTruth(world);
  });
});

describe("an interval read", () => {
  it("is refused without events to look for: every bloom would say no", () => {
    expect(() => new IntervalRead({ pool: undefined as never, config: QUIET_CHAIN, answers: new TipAnswers(), events: [], auditEvery: 0 })).toThrow("needs the events");
  });
});
