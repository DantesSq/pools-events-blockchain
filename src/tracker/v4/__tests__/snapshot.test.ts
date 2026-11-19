import { describe, expect, it } from "bun:test";
import { BaseError, ContractFunctionExecutionError, multicall3Abi, toHex, type Hex } from "viem";
import { modifyLiquidityEvent } from "@/pools/v4/core/__fixtures__/pool-events";
import { MIN_TICK } from "@/pools/v4/core/tick-math";
import { HeadTracker } from "../../logs/head-tracker";
import type { StateLog } from "../../state/stream";
import { branch, chainHarness, log } from "../../state/__tests__/fixtures/chain";
import { readV4Snapshot } from "../snapshot";
import { createV4Poller, createV4Stream } from "../state";
import { deployment, Q96, success, type FakePool } from "./fixtures/state-view";

const MANAGER = toHex(0xabcd4444, { size: 20 });
const POOL = toHex(1, { size: 32 });
const OTHER = toHex(2, { size: 32 });
const UNKNOWN = toHex(3, { size: 32 });
const chain = branch(12);
const around = { below: -200, above: 200 };

/** POOL: spacing 60 at tick 100, with initialized ticks at -120, 60 and 15,300. OTHER: spacing 1 at tick 0, no ticks. */
function pools(): Map<Hex, FakePool> {
  return new Map<Hex, FakePool>([
    [POOL, { tickSpacing: 60, slot0: [Q96, 100, 0x3e83e8, 3000], liquidity: 5_000n, ticks: new Map([[-120, [700n, 700n]], [60, [900n, -200n]], [15_300, [500n, -500n]]]) }],
    [OTHER, { tickSpacing: 1, slot0: [Q96, 0, 0, 100], liquidity: 0n, ticks: new Map() }],
  ]);
}

function requestSizes(t: ReturnType<typeof chainHarness>) {
  return t.multicallCalls.map(({ blockNumber, contracts }) => [blockNumber, contracts]);
}

describe("v4 snapshot", () => {
  it("reads price, liquidity and the band's initialized ticks at the pinned block, in three requests", async () => {
    const t = chainHarness(chain);
    const held = pools();
    t.onMulticall((query) => query.contracts.map((call) => success(held, call)));
    const snapshot = await readV4Snapshot(t.pool, deployment, [{ poolId: POOL, tickSpacing: 60, band: around }], chain[12]!);
    expect(snapshot.failed).toEqual([]);
    // ticks -100…300 lie in words -1 and 0, so the band is those two whole words
    expect(snapshot.states).toEqual(new Map([[POOL, {
      sqrtPriceX96: Q96, tick: 100, protocolFee: 0x3e83e8, lpFee: 3000, liquidity: 5_000n, blockNumber: 12n,
      band: {
        lower: -15_360, upper: 15_359, sorted: [-120, 60, 15_300],
        ticks: new Map([
          [-120, { liquidityGross: 700n, liquidityNet: 700n }],
          [60, { liquidityGross: 900n, liquidityNet: -200n }],
          [15_300, { liquidityGross: 500n, liquidityNet: -500n }],
        ]),
      },
    }]]));
    expect(requestSizes(t)).toEqual([[12n, 2], [12n, 2], [12n, 3]]);
  });

  it("pages each round by the endpoint's multicall limit", async () => {
    const t = chainHarness(chain, { maxMulticallCalls: 3 });
    const held = pools();
    t.onMulticall((query) => query.contracts.map((call) => success(held, call)));
    const snapshot = await readV4Snapshot(t.pool, deployment, [
      { poolId: POOL, tickSpacing: 60, band: around },
      { poolId: OTHER, tickSpacing: 1, band: { below: -10, above: 10 } },
    ], chain[12]!);
    expect([...snapshot.states.keys()]).toEqual([POOL, OTHER]);
    expect(snapshot.states.get(OTHER)!.band).toEqual({ lower: -256, upper: 255, ticks: new Map(), sorted: [] });
    // 4 price calls, 4 bitmap words, 3 ticks
    expect(requestSizes(t).map(([, contracts]) => contracts)).toEqual([3, 1, 3, 1, 3]);
  });

  it("reports a pool the PoolManager does not hold and a pool with a failed call, and reads no further for them", async () => {
    const t = chainHarness(chain);
    const held = pools();
    held.get(OTHER)!.ticks.set(5, [1n, 1n]);
    t.onMulticall((query) => query.contracts.map((call) => (
      call.functionName === "getTickBitmap" && call.args![0] === OTHER && call.args![1] === 0
        ? { status: "failure", error: new Error("execution reverted") }
        : success(held, call)
    )));
    const snapshot = await readV4Snapshot(t.pool, deployment, [
      { poolId: UNKNOWN, tickSpacing: 60, band: around },
      { poolId: OTHER, tickSpacing: 1, band: { below: -10, above: 10 } },
      { poolId: POOL, tickSpacing: 60, band: around },
    ], chain[12]!);
    expect(snapshot.failed).toEqual([UNKNOWN, OTHER]);
    expect([...snapshot.states.keys()]).toEqual([POOL]);
    // 6 price calls; words for OTHER and POOL only; ticks for POOL only
    expect(requestSizes(t).map(([, contracts]) => contracts)).toEqual([6, 4, 3]);
  });

  it("reads a page again from another endpoint when the request itself failed, instead of failing its pools", async () => {
    const t = chainHarness(chain);
    const held = pools();
    // what viem's multicall answers when the eth_call was refused: the request's error on every call
    const refused = new ContractFunctionExecutionError(new BaseError("HTTP request failed. Status: 429"), { abi: multicall3Abi, functionName: "aggregate3", args: [[]] });
    let refusals = 1;
    t.onMulticall((query) => refusals-- > 0
      ? query.contracts.map(() => ({ status: "failure", error: refused }))
      : query.contracts.map((call) => success(held, call)));
    const snapshot = await readV4Snapshot(t.pool, deployment, [{ poolId: POOL, tickSpacing: 60, band: around }], chain[12]!);
    expect(snapshot.failed).toEqual([]);
    expect([...snapshot.states.keys()]).toEqual([POOL]);
    // the first round goes out twice, to two endpoints; then the words and the ticks
    expect(requestSizes(t).map(([, contracts]) => contracts)).toEqual([2, 2, 2, 3]);
    expect(t.multicallCalls[0]!.endpoint).not.toBe(t.multicallCalls[1]!.endpoint);
  });

  it("fails a pool whose bitmap marks a tick that holds no liquidity", async () => {
    const t = chainHarness(chain);
    const held = pools();
    held.get(POOL)!.ticks.set(120, [0n, 0n]);
    t.onMulticall((query) => query.contracts.map((call) => success(held, call)));
    const snapshot = await readV4Snapshot(t.pool, deployment, [{ poolId: POOL, tickSpacing: 60, band: around }], chain[12]!);
    expect(snapshot).toEqual({ states: new Map(), failed: [POOL] });
  });

  it("stops the band at the end of the tick range", async () => {
    const t = chainHarness(chain);
    const held = new Map<Hex, FakePool>([[POOL, { tickSpacing: 200, slot0: [Q96, MIN_TICK + 100, 0, 3000], liquidity: 1n, ticks: new Map([[-887_200, [1n, 1n]]]) }]]);
    t.onMulticall((query) => query.contracts.map((call) => success(held, call)));
    const snapshot = await readV4Snapshot(t.pool, deployment, [{ poolId: POOL, tickSpacing: 200, band: { below: -6_932, above: 9_164 } }], chain[12]!);
    expect(snapshot.states.get(POOL)!.band).toEqual({
      lower: MIN_TICK, upper: -870_401, sorted: [-887_200], ticks: new Map([[-887_200, { liquidityGross: 1n, liquidityNet: 1n }]]),
    });
    expect(requestSizes(t).map(([, contracts]) => contracts)).toEqual([2, 1, 1]);
  });

  it("sends nothing for an empty list", async () => {
    const t = chainHarness(chain);
    expect(await readV4Snapshot(t.pool, deployment, [], chain[12]!)).toEqual({ states: new Map(), failed: [] });
    expect(t.multicallCalls).toEqual([]);
  });

  it("admits a pool into a running stream at its cursor, and a later log moves its band", async () => {
    const t = chainHarness(chain);
    const held = pools();
    t.onMulticall((query) => query.contracts.map((call) => success(held, call)));
    t.onLogs(() => []);
    const tracker = new HeadTracker({ pool: t.pool, config: t.config });
    const stream = createV4Stream({ chain: "ETH", poolManager: MANAGER, reorgDepth: t.config.reorgDepth, initial: { cursor: chain[9]!, states: new Map() } });
    const poller = createV4Poller({ pool: t.pool, tracker, config: t.config, stream });
    await poller.poll(); await poller.poll();
    const admitted = await poller.admit(async (at) => (await readV4Snapshot(t.pool, deployment, [{ poolId: POOL, tickSpacing: 60, band: around }], at)).states);
    expect(admitted).toMatchObject({ admitted: 1, cursor: { number: 12n } });
    expect(stream.getState(POOL)).toMatchObject({ tick: 100, liquidity: 5_000n, blockNumber: 12n });

    const longer = branch(13);
    const position = modifyLiquidityEvent(POOL, 60, 180, 100n);
    const added: StateLog = { ...log(longer[13]!), address: MANAGER, data: position.data, topics: position.topics as StateLog["topics"] };
    t.setAll(longer);
    t.onLogs((_endpoint, range) => range.fromBlock <= 13n && range.toBlock >= 13n ? [added] : []);
    await poller.poll(); await poller.poll();
    const state = stream.getState(POOL)!;
    expect(state).toMatchObject({ liquidity: 5_100n, blockNumber: 13n });
    expect(state.band!.sorted).toEqual([-120, 60, 180, 15_300]);
    expect(state.band!.ticks.get(60)).toEqual({ liquidityGross: 1_000n, liquidityNet: -100n });
    expect(state.band!.ticks.get(180)).toEqual({ liquidityGross: 100n, liquidityNet: -100n });
  });
});
