import { describe, expect, it } from "bun:test";
import { toEventSelector, toHex, type Address } from "viem";
import { getSqrtRatioAtTick } from "@/pools/v3/core/tick-math";
import { pancakeSwapEvent } from "@/pools/v3/protocols/pancakeswap/__fixtures__/pool-events";
import { PANCAKE_V3_SWAP_EVENT } from "@/pools/v3/protocols/pancakeswap/abi";
import { PANCAKESWAP_V3 } from "@/pools/v3/protocols/pancakeswap/protocol";
import { burnEvent, mintEvent, poolEventLog, swapEvent } from "@/pools/v3/protocols/uniswap/__fixtures__/pool-events";
import { UNISWAP_V3_BURN_EVENT, UNISWAP_V3_INITIALIZE_EVENT, UNISWAP_V3_MINT_EVENT, UNISWAP_V3_SWAP_EVENT } from "@/pools/v3/protocols/uniswap/abi";
import { UNISWAP_V3 } from "@/pools/v3/protocols/uniswap/protocol";
import type { EventLog } from "@/pools/v3/protocols/protocol";
import { HeadTracker } from "../../logs/head-tracker";
import type { StateLog } from "../../state/stream";
import { branch, chainHarness, log } from "../../state/__tests__/fixtures/chain";
import {
  createV3Poller, createV3Stream, decodeV3Log, decodeV3State, encodeV3State, v3StateEvents, v3StreamScope,
  type V3TrackedState,
} from "../state";

const POOL = toHex(0xabc3, { size: 20 });
const OTHER_POOL = toHex(0xdef3, { size: 20 });
const Q96 = 2n ** 96n;
const chain = branch(14);

function poolLog(number: number, event: EventLog, logIndex = 0, address: Address = POOL): StateLog {
  return { ...log(chain[number]!), address, logIndex, data: event.data, topics: event.topics as StateLog["topics"] };
}

const mint = (number: number, tickLower: number, tickUpper: number, amount: bigint, logIndex = 0) =>
  poolLog(number, mintEvent(tickLower, tickUpper, amount), logIndex);
const burn = (number: number, tickLower: number, tickUpper: number, amount: bigint, logIndex = 0) =>
  poolLog(number, burnEvent(tickLower, tickUpper, amount), logIndex);
const swap = (number: number, tick: number, liquidity: bigint, logIndex = 0) =>
  poolLog(number, swapEvent({ sqrtPriceX96: getSqrtRatioAtTick(tick), tick, liquidity }), logIndex);

/** price 1 at tick 0 with 1,000 in range: one position over [-60, 60], inside a band of [-120, 120] */
function initial(): V3TrackedState {
  return {
    sqrtPriceX96: Q96, tick: 0, fee: 3000, liquidity: 1_000n, blockNumber: 9n,
    band: {
      lower: -120, upper: 120, sorted: [-60, 60],
      ticks: new Map([[-60, { liquidityGross: 1_000n, liquidityNet: 1_000n }], [60, { liquidityGross: 1_000n, liquidityNet: -1_000n }]]),
    },
  };
}

function stream(state: V3TrackedState = initial()) {
  return createV3Stream({ chain: "ETH", reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map([[POOL, state]]) } });
}

function apply(s: ReturnType<typeof stream>, number: number, logs: StateLog[]) {
  const header = chain[number]!;
  return s.applyPage({ from: header.number, to: header.number, logs }, header, [header]);
}

describe("v3 state events of a chain", () => {
  it("asks for every registered protocol's Swap, Mint and Burn, each topic read by its one decoder", () => {
    const { events, decoders } = v3StateEvents("ETH");
    // Sushi's are Uniswap's own; Pancake adds only its Swap
    expect(events).toEqual([UNISWAP_V3_SWAP_EVENT, UNISWAP_V3_MINT_EVENT, UNISWAP_V3_BURN_EVENT, PANCAKE_V3_SWAP_EVENT]);
    expect([...decoders.keys()]).toEqual(events.map((event) => toEventSelector(event)));
    expect([...decoders.values()]).toEqual([...Object.values(UNISWAP_V3.poolEventDecoders), PANCAKESWAP_V3.poolEventDecoders.swap]);
  });

  it("refuses a chain with no v3 protocol", () => {
    expect(() => v3StateEvents("BSC")).toThrow("No v3 protocol is registered for BSC");
  });
});

describe("v3 pool stream", () => {
  it("is one stream per chain, named after the family", () => {
    expect(v3StreamScope("ETH")).toEqual({ chain: "ETH", family: "v3", stream: "v3" });
    expect(stream().scope).toEqual(v3StreamScope("ETH"));
  });

  it("takes the emitter, in lowercase, as the pool", () => {
    const { decoders } = v3StateEvents("ETH");
    const upper = `0x${POOL.slice(2).toUpperCase()}` as Address;
    expect(decodeV3Log(poolLog(10, burnEvent(-60, 60, 0n), 0, upper), decoders))
      .toEqual({ poolId: POOL, event: { kind: "liquidity", tickLower: -60, tickUpper: 60, liquidityDelta: 0n } });
  });

  it("refuses a topic the stream did not ask for, and a log without topics", () => {
    const { decoders } = v3StateEvents("ETH");
    expect(() => decodeV3Log(poolLog(10, poolEventLog(UNISWAP_V3_INITIALIZE_EVENT, { sqrtPriceX96: Q96, tick: 0 })), decoders))
      .toThrow("not a v3 pool event");
    expect(() => decodeV3Log({ ...poolLog(10, burnEvent(-60, 60, 1n)), topics: [] }, decoders)).toThrow("not a v3 pool event");
  });

  it("takes price, tick and liquidity from the last Swap of the block and leaves fee and band alone", () => {
    const s = stream();
    apply(s, 10, [swap(10, 1, 900n, 0), swap(10, 2, 800n, 1)]);
    expect(s.getState(POOL)).toEqual({ ...initial(), sqrtPriceX96: getSqrtRatioAtTick(2), tick: 2, liquidity: 800n, blockNumber: 10n });
  });

  it("takes a Pancake Swap the same way", () => {
    const s = stream();
    apply(s, 10, [swap(10, 1, 900n, 0), poolLog(10, pancakeSwapEvent({ sqrtPriceX96: getSqrtRatioAtTick(-3), tick: -3, liquidity: 700n }), 1)]);
    expect(s.getState(POOL)).toEqual({ ...initial(), sqrtPriceX96: getSqrtRatioAtTick(-3), tick: -3, liquidity: 700n, blockNumber: 10n });
  });

  it("adds a Mint in range to the liquidity and both band ticks, and a Burn takes it back off", () => {
    const s = stream();
    apply(s, 10, [mint(10, -60, 60, 500n)]);
    expect(s.getState(POOL)).toMatchObject({ liquidity: 1_500n, blockNumber: 10n });
    expect(s.getState(POOL)!.band!.ticks.get(-60)).toEqual({ liquidityGross: 1_500n, liquidityNet: 1_500n });
    apply(s, 11, [burn(11, -60, 60, 500n)]);
    expect(s.getState(POOL)).toEqual({ ...initial(), blockNumber: 11n });
  });

  it("leaves the liquidity alone for a position out of range and orders its new ticks", () => {
    const s = stream();
    apply(s, 10, [mint(10, 20, 100, 300n, 0), mint(10, -100, -60, 200n, 1)]);
    expect(s.getState(POOL)!.liquidity).toBe(1_000n);
    expect(s.getState(POOL)!.band!.sorted).toEqual([-100, -60, 20, 60, 100]);
  });

  it("changes nothing on a Burn of nothing, which only settles fees", () => {
    const s = stream();
    apply(s, 10, [burn(10, -60, 60, 0n)]);
    expect(s.getState(POOL)).toEqual(initial());
  });

  for (const [name, entry] of [
    ["burns liquidity from a band tick that holds none", () => burn(10, 60, 100, 1n)],
    ["burns more liquidity than is in range", () => burn(10, -600, 600, 1_001n)],
  ] as const) it(`marks the pool inconsistent and drops its band when a log ${name}`, () => {
    const s = stream();
    apply(s, 10, [entry()]);
    expect(s.getState(POOL)).toMatchObject({ inconsistent: true, blockNumber: 10n });
    expect(s.getState(POOL)!.band).toBeUndefined();
  });

  it("restores each block's band on rollback", () => {
    const s = stream();
    apply(s, 10, [mint(10, 20, 100, 300n)]);
    apply(s, 11, [burn(11, -60, 60, 1_000n)]);
    const fork = branch(11, "fork", chain.slice(0, 11));
    expect(s.rollback(fork[10]!)).toMatchObject({ kind: "rolled-back", removedBlocks: 1n });
    expect(s.getState(POOL)!.band!.sorted).toEqual([-60, 20, 60, 100]);
    expect(s.rollback(chain[9]!)).toMatchObject({ kind: "rolled-back", removedBlocks: 1n });
    expect(s.getState(POOL)).toEqual(initial());
  });

  it("drops the events of pools it does not hold", () => {
    const s = stream();
    expect(apply(s, 10, [poolLog(10, swapEvent({ sqrtPriceX96: Q96, tick: 0, liquidity: 1n }), 0, OTHER_POOL)])).toMatchObject({ appliedLogs: 0 });
    expect(s.has(OTHER_POOL)).toBe(false);
  });

  it("drops a malformed log of a pool it does not hold, so a stranger cannot fail the page", () => {
    const s = stream();
    const stranger = { ...poolLog(10, swapEvent({ sqrtPriceX96: Q96, tick: 0, liquidity: 1n }), 0, OTHER_POOL), data: "0x" as const };
    expect(apply(s, 10, [stranger, swap(10, 1, 900n, 1)])).toMatchObject({ appliedLogs: 1 });
    expect(s.getState(POOL)).toMatchObject({ tick: 1, liquidity: 900n });
  });

  it("fails the page on a log that does not decode, and keeps its state", () => {
    const s = stream();
    expect(() => apply(s, 10, [{ ...mint(10, -60, 60, 1n), data: "0x" }])).toThrow();
    expect(s.cursor()).toMatchObject({ number: 9n, hash: chain[9]!.hash });
    expect(s.getState(POOL)).toEqual(initial());
  });
});

describe("v3 checkpoint codec", () => {
  it("round-trips a state with its band, at the widest values", () => {
    const state = { ...initial(), sqrtPriceX96: (1n << 160n) - 1n, tick: -887_272, liquidity: (1n << 128n) - 1n, blockNumber: 23_000_000n };
    expect(JSON.parse(encodeV3State(state)).band).toEqual({ lower: -120, upper: 120, ticks: [[-60, "1000", "1000"], [60, "1000", "-1000"]] });
    expect(decodeV3State(encodeV3State(state))).toEqual(state);
  });

  it("round-trips a state without a band, and one marked inconsistent", () => {
    const { band: _band, ...bare } = initial();
    expect(decodeV3State(encodeV3State(bare))).toEqual(bare);
    expect(decodeV3State(encodeV3State({ ...bare, inconsistent: true }))).toEqual({ ...bare, inconsistent: true });
  });

  const valid = JSON.parse(encodeV3State(initial()));
  const broken: [string, unknown][] = [
    ["a number instead of a decimal string", { ...valid, liquidity: 1000 }],
    ["a missing fee", { ...valid, fee: undefined }],
    ["a negative unsigned value", { ...valid, sqrtPriceX96: "-1" }],
    ["a fractional tick", { ...valid, tick: 0.5 }],
    ["band ticks out of order", { ...valid, band: { ...valid.band, ticks: [[60, "1", "-1"], [-60, "1", "1"]] } }],
    ["an inconsistent flag that is not true", { ...valid, inconsistent: "yes" }],
    ["a non-object", "state"],
  ];
  for (const [name, value] of broken) it(`rejects ${name}`, () => {
    expect(() => decodeV3State(JSON.stringify(value))).toThrow("v3 checkpoint state");
  });
});

describe("v3 poller", () => {
  it("follows the chain-wide pool events to the head", async () => {
    const t = chainHarness(branch(12));
    const tracker = new HeadTracker({ pool: t.pool, config: t.config });
    const s = createV3Stream({ chain: "ETH", reorgDepth: t.config.reorgDepth, initial: { cursor: chain[9]!, states: new Map([[POOL, initial()]]) } });
    t.onLogs((_endpoint, range) => range.fromBlock <= 11n && range.toBlock >= 11n
      ? [swap(11, 1, 900n, 0), poolLog(11, swapEvent({ sqrtPriceX96: Q96, tick: 0, liquidity: 1n }), 1, OTHER_POOL)] : []);
    const poller = createV3Poller({ pool: t.pool, tracker, config: t.config, stream: s });
    await poller.poll(); await poller.poll();
    expect(s.cursor().number).toBe(12n);
    expect(s.getState(POOL)).toMatchObject({ tick: 1, liquidity: 900n, blockNumber: 11n });
  });
});
