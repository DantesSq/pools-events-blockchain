import { describe, expect, it } from "bun:test";
import { toHex, type Address } from "viem";
import { MIN_TICK } from "@/pools/v3/core/tick-math";
import { mintEvent } from "@/pools/v3/protocols/uniswap/__fixtures__/pool-events";
import { HeadTracker } from "../../logs/head-tracker";
import type { StateLog } from "../../state/stream";
import { branch, chainHarness, log } from "../../state/__tests__/fixtures/chain";
import { readV3Snapshot } from "../snapshot";
import { createV3Poller, createV3Stream } from "../state";
import { answer, MULTICALL3, Q96, type FakePool } from "./fixtures/pool-contracts";

const POOL = toHex(0xa1, { size: 20 });
const OTHER = toHex(0xa2, { size: 20 });
const NO_CODE = toHex(0xa3, { size: 20 });
const UNINITIALIZED = toHex(0xa4, { size: 20 });
const chain = branch(12);
const around = { below: -200, above: 200 };

/** POOL: spacing 60 at tick 100, ticks at -120, 60 and 15,300. OTHER: spacing 1 at tick 0, no ticks. UNINITIALIZED: no price yet. */
function pools(): Map<Address, FakePool> {
  return new Map<Address, FakePool>([
    [POOL, { tickSpacing: 60, slot0: [Q96, 100], liquidity: 5_000n, ticks: new Map([[-120, [700n, 700n]], [60, [900n, -200n]], [15_300, [500n, -500n]]]) }],
    [OTHER, { tickSpacing: 1, slot0: [Q96, 0], liquidity: 0n, ticks: new Map() }],
    [UNINITIALIZED, { tickSpacing: 60, slot0: [0n, 0], liquidity: 0n, ticks: new Map() }],
  ]);
}

const request = (poolId: Address, tickSpacing: number, band = around) => ({ poolId, tickSpacing, fee: 3000, band });
const sizes = (t: ReturnType<typeof chainHarness>) => t.multicallCalls.map(({ blockNumber, contracts }) => [blockNumber, contracts]);

describe("v3 snapshot", () => {
  it("reads price, liquidity and the band's initialized ticks from the pool itself, in three requests", async () => {
    const t = chainHarness(chain);
    const held = pools();
    t.onMulticall((query) => query.contracts.map((call) => answer(held, call)));
    const snapshot = await readV3Snapshot(t.pool, MULTICALL3, [request(POOL, 60)], chain[12]!);
    expect(snapshot.failed).toEqual([]);
    // ticks -100…300 lie in words -1 and 0, so the band is those two whole words; the fee is the registry's
    expect(snapshot.states).toEqual(new Map([[POOL, {
      sqrtPriceX96: Q96, tick: 100, fee: 3000, liquidity: 5_000n, blockNumber: 12n,
      band: {
        lower: -15_360, upper: 15_359, sorted: [-120, 60, 15_300],
        ticks: new Map([
          [-120, { liquidityGross: 700n, liquidityNet: 700n }],
          [60, { liquidityGross: 900n, liquidityNet: -200n }],
          [15_300, { liquidityGross: 500n, liquidityNet: -500n }],
        ]),
      },
    }]]));
    expect(sizes(t)).toEqual([[12n, 2], [12n, 2], [12n, 3]]);
  });

  it("pages each round by the endpoint's multicall limit", async () => {
    const t = chainHarness(chain, { maxMulticallCalls: 3 });
    const held = pools();
    t.onMulticall((query) => query.contracts.map((call) => answer(held, call)));
    const snapshot = await readV3Snapshot(t.pool, MULTICALL3, [request(POOL, 60), request(OTHER, 1, { below: -10, above: 10 })], chain[12]!);
    expect([...snapshot.states.keys()]).toEqual([POOL, OTHER]);
    expect(snapshot.states.get(OTHER)!.band).toEqual({ lower: -256, upper: 255, ticks: new Map(), sorted: [] });
    // 4 price calls, 4 bitmap words, 3 ticks
    expect(sizes(t).map(([, contracts]) => contracts)).toEqual([3, 1, 3, 1, 3]);
  });

  it("reports an address without a pool, a pool never initialized and one with a failed call, and reads no further for them", async () => {
    const t = chainHarness(chain);
    const held = pools();
    held.get(OTHER)!.ticks.set(5, [1n, 1n]);
    t.onMulticall((query) => query.contracts.map((call) => (
      call.functionName === "tickBitmap" && call.address === OTHER && call.args![0] === 0
        ? { status: "failure", error: new Error("execution reverted") }
        : answer(held, call)
    )));
    const snapshot = await readV3Snapshot(t.pool, MULTICALL3, [
      request(NO_CODE, 60), request(UNINITIALIZED, 60), request(OTHER, 1, { below: -10, above: 10 }), request(POOL, 60),
    ], chain[12]!);
    // an address without code fails its call; a pool never initialized answers, with no price
    expect(snapshot.failed).toEqual([NO_CODE, OTHER]);
    expect(snapshot.uninitialized).toEqual([UNINITIALIZED]);
    expect([...snapshot.states.keys()]).toEqual([POOL]);
    // 8 price calls; words for OTHER and POOL only; ticks for POOL only
    expect(sizes(t).map(([, contracts]) => contracts)).toEqual([8, 4, 3]);
  });

  it("fails a pool whose bitmap marks a tick that holds no liquidity", async () => {
    const t = chainHarness(chain);
    const held = pools();
    held.get(POOL)!.ticks.set(120, [0n, 0n]);
    t.onMulticall((query) => query.contracts.map((call) => answer(held, call)));
    expect(await readV3Snapshot(t.pool, MULTICALL3, [request(POOL, 60)], chain[12]!)).toEqual({ states: new Map(), failed: [POOL], uninitialized: [] });
  });

  it("stops the band at the end of the tick range", async () => {
    const t = chainHarness(chain);
    const held = new Map<Address, FakePool>([[POOL, { tickSpacing: 200, slot0: [Q96, MIN_TICK + 100], liquidity: 1n, ticks: new Map([[-887_200, [1n, 1n]]]) }]]);
    t.onMulticall((query) => query.contracts.map((call) => answer(held, call)));
    const snapshot = await readV3Snapshot(t.pool, MULTICALL3, [request(POOL, 200, { below: -6_932, above: 9_164 })], chain[12]!);
    expect(snapshot.states.get(POOL)!.band).toEqual({
      lower: MIN_TICK, upper: -870_401, sorted: [-887_200], ticks: new Map([[-887_200, { liquidityGross: 1n, liquidityNet: 1n }]]),
    });
  });

  it("sends nothing for an empty list", async () => {
    const t = chainHarness(chain);
    expect(await readV3Snapshot(t.pool, MULTICALL3, [], chain[12]!)).toEqual({ states: new Map(), failed: [], uninitialized: [] });
    expect(t.multicallCalls).toEqual([]);
  });

  it("admits a pool into a running stream at its cursor, and a later Mint moves its band", async () => {
    const t = chainHarness(chain);
    const held = pools();
    t.onMulticall((query) => query.contracts.map((call) => answer(held, call)));
    t.onLogs(() => []);
    const tracker = new HeadTracker({ pool: t.pool, config: t.config });
    const stream = createV3Stream({ chain: "ETH", reorgDepth: t.config.reorgDepth, initial: { cursor: chain[9]!, states: new Map() } });
    const poller = createV3Poller({ pool: t.pool, tracker, config: t.config, stream });
    await poller.poll(); await poller.poll();
    const admitted = await poller.admit(async (at) => (await readV3Snapshot(t.pool, MULTICALL3, [request(POOL, 60)], at)).states);
    expect(admitted).toMatchObject({ admitted: 1, cursor: { number: 12n } });
    expect(stream.getState(POOL)).toMatchObject({ tick: 100, liquidity: 5_000n, fee: 3000, blockNumber: 12n });

    const longer = branch(13);
    const position = mintEvent(60, 180, 100n);
    const added: StateLog = { ...log(longer[13]!), address: POOL, data: position.data, topics: position.topics as StateLog["topics"] };
    t.setAll(longer);
    t.onLogs((_endpoint, range) => range.fromBlock <= 13n && range.toBlock >= 13n ? [added] : []);
    await poller.poll(); await poller.poll();
    const state = stream.getState(POOL)!;
    expect(state).toMatchObject({ liquidity: 5_100n, blockNumber: 13n });
    expect(state.band!.sorted).toEqual([-120, 60, 180, 15_300]);
    expect(state.band!.ticks.get(180)).toEqual({ liquidityGross: 100n, liquidityNet: -100n });
  });
});
