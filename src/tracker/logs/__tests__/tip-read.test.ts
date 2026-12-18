import { describe, expect, it } from "bun:test";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { TipAnswers } from "../tip-answers";
import { TipRead } from "../tip-read";
import { CYCLE_MS, FAST_CHAIN, HEADERS, OTHER_SOCKET, REORG_DEPTH, SHORT, SHORT_RANGE, SHORT_SOCKET, TipWorld, WIDE } from "./tip-world";

const BLOCKS_PER_CYCLE = 10;

/** A world whose tracker and stream are at the head, its calls so far forgotten. */
async function following(length = 300, cursor = length - 20): Promise<TipWorld> {
  const world = new TipWorld(length);
  world.mine(1);
  world.follow(cursor);
  await world.cycle();
  world.mine(BLOCKS_PER_CYCLE);
  await world.cycle();
  forget(world);
  return world;
}

function forget(world: TipWorld): void {
  world.logCalls.length = 0;
  world.headerCalls.length = 0;
}

/** The stream holds exactly the chain's logs up to the head, and the short-range endpoint was never asked for more than it serves. */
function expectTruth(world: TipWorld, from: number): void {
  const { applied, truth, cursor } = world.applied(from);
  expect(applied).toEqual(truth);
  expect(cursor).toBe(world.visibleHead().number);
  expect(world.logCalls.filter(({ url, blocks }) => url === SHORT && blocks > SHORT_RANGE)).toEqual([]);
}

describe("with the sockets up", () => {
  it("follows the chain with one request a cycle", async () => {
    const world = await following();
    for (let cycle = 0; cycle < 30; cycle++) {
      world.mine(BLOCKS_PER_CYCLE);
      expect((await world.cycle())?.kind).toBe("advanced");
    }
    expect(world.logCalls).toHaveLength(30);
    expect(world.logCalls.every(({ url, to }) => url === SHORT && to === "latest")).toBe(true);
    expect(world.headerCalls).toEqual([]);
    expectTruth(world, 280);
  });

  it("leaves an empty newest block to the next cycle", async () => {
    const world = await following();
    do world.mine(2); while (!world.empty.has(world.chain.at(-1)!.hash));
    const update = await world.cycle();
    expect(update).toMatchObject({ kind: "advanced", head: { number: world.chain.at(-1)!.number - 1n } });
    expect((await world.cycle())?.kind).toBe("unchanged");
    world.mine(1);
    expect(await world.cycle()).toMatchObject({ kind: "advanced", head: { number: world.chain.at(-1)!.number } });
    expect(world.tracker.headers().at(-2)!.hash).toBe(world.chain.at(-2)!.hash);
    expect(world.headerCalls).toEqual([]);
    expectTruth(world, 280);
  });

  it("takes no head from an endpoint on a fork of its own", async () => {
    const world = await following();
    world.mine(BLOCKS_PER_CYCLE);
    const before = world.tracker.headers();
    // the endpoint's newest block is one nobody else knows
    const own = { ...world.visibleHead(), hash: world.visibleHead().hash.replace(/^0x../, "0xff") as `0x${string}` };
    world.at(SHORT).chain = world.chain.map((block) => block.number === own.number ? own : block);
    expect(await world.cycle()).toBeUndefined();
    expect(world.tracker.headers()).toEqual(before);
    world.at(SHORT).chain = undefined;
    expect((await world.cycle())?.kind).toBe("advanced");
    expectTruth(world, 280);
  });

  for (const sockets of ["up", "down"]) it(`keeps following while the first log endpoint stands still or stays on a fork of its own, sockets ${sockets}`, async () => {
    for (const trouble of ["still", "fork"]) {
      const world = await following();
      if (sockets === "down") world.loseSockets(SHORT_SOCKET, OTHER_SOCKET);
      let own = world.chain.slice();
      const heads: bigint[] = [];
      for (let cycle = 0; cycle < 20; cycle++) {
        world.mine(BLOCKS_PER_CYCLE);
        if (trouble === "fork") {
          for (const { number, parentHash } of world.chain.slice(own.length)) own = [...own, { number, parentHash, hash: `0x${number.toString(16).padStart(64, "f")}` }];
        }
        world.at(SHORT).chain = own;
        await world.cycle();
        heads.push(world.tracker.headers().at(-1)!.number);
      }
      // two cycles in a row without a new head at most, once the standstill has shown
      const moved = heads.slice(4).map((head, index, all) => index === 0 || head > all[index - 1]!);
      expect(moved.some((each, index) => !each && moved[index + 1] === false && moved[index + 2] === false)).toBe(false);
      const { applied, truth, cursor } = world.applied(280);
      expect(applied).toEqual(truth);
      expect(world.visibleHead().number - cursor).toBeLessThanOrEqual(BigInt(2 * BLOCKS_PER_CYCLE));
    }
  });

  it("asks an endpoint it doubts last, and still takes its answer when the others fail", async () => {
    const world = await following();
    world.mine(BLOCKS_PER_CYCLE);
    const own = { ...world.visibleHead(), hash: world.visibleHead().hash.replace(/^0x../, "0xff") as `0x${string}` };
    world.at(SHORT).chain = world.chain.map((block) => block.number === own.number ? own : block);
    expect(await world.cycle()).toBeUndefined();
    world.at(SHORT).chain = undefined;
    world.at(WIDE).down = true;
    forget(world);
    expect((await world.cycle())?.kind).toBe("advanced");
    expect(world.logCalls.map(({ url }) => url)).toEqual([WIDE, SHORT]);
    expect(world.tipRead.status().doubted).toBe(1);
    expectTruth(world, 280);
  });

  it("reads the window again after a reorg and rolls the stream back", async () => {
    const world = await following();
    world.reorg(5);
    world.mine(BLOCKS_PER_CYCLE, "fork");
    expect((await world.cycle())?.kind).toBe("reorg");
    expect(world.tipRead.status().windowReads).toBe(2);
    expect(world.logCalls.some(({ byHash }) => byHash)).toBe(false);
    expectTruth(world, 280);
  });

  it("goes to the next endpoint when one fails, or lags behind the last finished block", async () => {
    for (const trouble of [{ down: true }, { lag: 15 }]) {
      const world = await following();
      Object.assign(world.at(SHORT), trouble);
      world.mine(BLOCKS_PER_CYCLE);
      expect((await world.cycle())?.kind).toBe("advanced");
      expect(world.logCalls.map(({ url }) => url)).toEqual([SHORT, WIDE]);
      expectTruth(world, 280);
    }
  });

  it("asks another operator over HTTP while only the log endpoint's own socket is left", async () => {
    const world = await following();
    world.loseSockets(OTHER_SOCKET);
    for (let cycle = 0; cycle < 5; cycle++) {
      world.mine(BLOCKS_PER_CYCLE);
      await world.cycle();
    }
    // its headers still link the blocks in between
    expect(world.headerCalls).toHaveLength(5);
    expect(world.headerCalls.every(({ url, query }) => url !== SHORT && query !== "number" && query.blockNumber !== undefined)).toBe(true);
    expectTruth(world, 280);

    const other = await following();
    other.loseSockets(SHORT_SOCKET);
    other.mine(BLOCKS_PER_CYCLE);
    await other.cycle();
    expect(other.headerCalls).toEqual([]);
    expectTruth(other, 280);
  });
});

describe("plan B: no socket at all", () => {
  it("follows the chain for five minutes, through a reorg, and goes back to the sockets", async () => {
    const world = await following();
    world.loseSockets(SHORT_SOCKET, OTHER_SOCKET);
    const cycles = 5 * 60_000 / CYCLE_MS;
    const kinds: (string | undefined)[] = [];
    for (let cycle = 0; cycle < cycles; cycle++) {
      if (cycle === cycles / 2) world.reorg(6);
      world.mine(BLOCKS_PER_CYCLE, cycle >= cycles / 2 ? "fork" : "a");
      kinds.push((await world.cycle())?.kind);
    }
    expect(kinds.filter((kind) => kind === "reorg")).toHaveLength(1);
    expect(kinds.every((kind) => kind === "advanced" || kind === "reorg")).toBe(true);
    expect(world.logCalls.some(({ byHash }) => byHash)).toBe(false);
    // the head of each cycle, and two headers around each block without a log (one in seven here); the reorg's window adds its own
    const emptyBlocks = cycles * BLOCKS_PER_CYCLE / 7;
    expect(world.headerCalls.length).toBeLessThan(cycles + 2 * emptyBlocks + 2 * REORG_DEPTH);
    expectTruth(world, 280);

    world.socketsDown.clear();
    world.now += 60_000;
    world.feed.check();
    for (let cycle = 0; cycle < 3; cycle++) {
      world.mine(BLOCKS_PER_CYCLE, "fork");
      await world.cycle();
    }
    forget(world);
    world.mine(BLOCKS_PER_CYCLE, "fork");
    expect((await world.cycle())?.kind).toBe("advanced");
    expect(world.headerCalls).toEqual([]);
    expectTruth(world, 280);
  });

  it("checks a head on an operator other than the one that gave it, whichever answered", async () => {
    const world = await following();
    world.loseSockets(SHORT_SOCKET, OTHER_SOCKET);
    world.at(SHORT).down = true;
    world.mine(BLOCKS_PER_CYCLE);
    await world.cycle();
    const checks = world.headerCalls.filter(({ query }) => query !== "number" && query.blockNumber !== undefined);
    expect(checks.map(({ url }) => url)).toEqual([HEADERS]);
  });
});

describe("starts and gaps", () => {
  it("starts with one window read, and serves a stream inside it without another log request", async () => {
    const world = new TipWorld(300);
    world.mine(BLOCKS_PER_CYCLE);
    world.follow(290);
    expect((await world.cycle())?.kind).toBe("initialized");
    expect(world.tracker.headers()).toHaveLength(REORG_DEPTH + 1);
    expect(world.logCalls).toHaveLength(1);
    expect(world.logCalls[0]!.url).toBe(WIDE);
    expect((await world.cycle())?.kind).toBe("unchanged");
    expect(world.logCalls).toHaveLength(2);
    expect(world.logCalls.some(({ byHash }) => byHash)).toBe(false);
    expectTruth(world, 290);
  });

  it("starts without sockets too, asking for few headers", async () => {
    const world = new TipWorld(300);
    world.loseSockets(SHORT_SOCKET, OTHER_SOCKET);
    await world.cycle();
    expect(world.tracker.headers().map((header) => header.hash)).toEqual(
      world.chain.slice(0, Number(world.visibleHead().number) + 1).slice(-(REORG_DEPTH + 1)).map((header) => header.hash));
    // the chain's height, the head, and two around each block without a log
    expect(world.headerCalls.length).toBeLessThanOrEqual(2 + 2 * Math.ceil(REORG_DEPTH / 7));
  });

  it("brings a stream restored far behind to the head by range, then from the window", async () => {
    const world = new TipWorld(1_000);
    world.mine(1);
    world.follow(400);
    await world.cycle();
    await world.cycle();
    expect(world.logCalls.some(({ byHash }) => byHash)).toBe(false);
    expectTruth(world, 400);
  });

  it("recovers from a pause longer than a reorg window", async () => {
    const world = await following();
    world.mine(REORG_DEPTH * 4);
    expect(await world.cycle()).toMatchObject({ kind: "advanced" });
    expect(world.logCalls[0]!.url).toBe(WIDE);
    expect(world.logCalls.some(({ byHash }) => byHash)).toBe(false);
    expectTruth(world, 280);
  });

  it("stays at the head of a chain that stands still", async () => {
    const world = await following();
    for (let cycle = 0; cycle < 30; cycle++) {
      world.now += CYCLE_MS;
      expect((await world.cycle())?.kind).toBe("unchanged");
    }
    world.now += 600_000;
    expect((await world.cycle())?.kind).toBe("unchanged");
    expect(world.headerCalls.filter(({ query }) => query === "number")).toHaveLength(1);
    world.mine(BLOCKS_PER_CYCLE);
    expect((await world.cycle())?.kind).toBe("advanced");
    expectTruth(world, 280);
  });
});

describe("a config the tip read refuses", () => {
  const build = (rpcs: typeof FAST_CHAIN.rpcs) => new TipRead({ pool: new TipWorld(5).pool, config: { ...FAST_CHAIN, rpcs },
    feed: { header: () => undefined, newest: () => undefined }, answers: new TipAnswers(), events: [UNIV2_SYNC_EVENT] });

  it("has no endpoint for a whole reorg window", () => {
    expect(() => build(FAST_CHAIN.rpcs.filter(({ url }) => url !== WIDE))).toThrow("no block-logs endpoint serves the 77 blocks");
  });

  it("has no other operator to check a head", () => {
    expect(() => build(FAST_CHAIN.rpcs.filter(({ url }) => url !== HEADERS))).toThrow("no other operator's head endpoint can check the head wide.test gives");
  });
});
