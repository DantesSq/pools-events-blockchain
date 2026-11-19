import { describe, expect, it } from "bun:test";
import { getAddress, toHex, type Address } from "viem";
import { modifyLiquidityEvent, protocolFeeEvent, swapEvent } from "@/pools/v4/core/__fixtures__/pool-events";
import type { EventLog } from "@/pools/v4/core/events";
import { getSqrtRatioAtTick } from "@/pools/v4/core/tick-math";
import { HeadTracker } from "../../logs/head-tracker";
import type { StateGap } from "../../state/poll";
import type { StateLog } from "../../state/stream";
import { branch, chainHarness, log } from "../../state/__tests__/fixtures/chain";
import {
  createV4Poller, createV4Stream, decodeV4Log, decodeV4State, encodeV4State, v4GapAction, v4StreamScope, V4_REPLAY_LIMIT_BLOCKS,
  type V4TrackedState,
} from "../state";

const MANAGER = toHex(0xabcd4444, { size: 20 });
const STRANGER = toHex(7, { size: 20 });
const POOL = toHex(1, { size: 32 });
const OTHER_POOL = toHex(2, { size: 32 });
const Q96 = 2n ** 96n;
const chain = branch(14);

function managerLog(number: number, event: EventLog, logIndex = 0, address: Address = MANAGER): StateLog {
  return { ...log(chain[number]!), address, logIndex, data: event.data, topics: event.topics as StateLog["topics"] };
}

function modify(number: number, tickLower: number, tickUpper: number, liquidityDelta: bigint, logIndex = 0): StateLog {
  return managerLog(number, modifyLiquidityEvent(POOL, tickLower, tickUpper, liquidityDelta), logIndex);
}

function swap(number: number, tick: number, liquidity: bigint, logIndex = 0): StateLog {
  return managerLog(number, swapEvent(POOL, { sqrtPriceX96: getSqrtRatioAtTick(tick), tick, liquidity }), logIndex);
}

/** price 1 at tick 0 with 1,000 in range: one position over [-60, 60], inside a band of [-120, 120] */
function initial(): V4TrackedState {
  return {
    sqrtPriceX96: Q96, tick: 0, protocolFee: 0, lpFee: 3000, liquidity: 1_000n, blockNumber: 9n,
    band: {
      lower: -120, upper: 120, sorted: [-60, 60],
      ticks: new Map([[-60, { liquidityGross: 1_000n, liquidityNet: 1_000n }], [60, { liquidityGross: 1_000n, liquidityNet: -1_000n }]]),
    },
  };
}

function stream(state: V4TrackedState = initial()) {
  return createV4Stream({ chain: "ETH", poolManager: MANAGER, reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map([[POOL, state]]) } });
}

function apply(s: ReturnType<typeof stream>, number: number, logs: StateLog[]) {
  const header = chain[number]!;
  return s.applyPage({ from: header.number, to: header.number, logs }, header, [header]);
}

function gapOf(blocks: bigint): StateGap {
  return { scope: v4StreamScope("ETH", MANAGER), cursor: chain[9]!, head: chain[10]!, range: { from: 10n, to: 9n + blocks } };
}

describe("v4 PoolManager stream", () => {
  it("names the stream after its PoolManager, in lowercase", () => {
    expect(v4StreamScope("ETH", MANAGER)).toEqual({ chain: "ETH", family: "v4", stream: MANAGER });
    const s = createV4Stream({ chain: "ETH", poolManager: getAddress(MANAGER), reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map() } });
    expect(s.scope).toEqual(v4StreamScope("ETH", MANAGER));
  });

  it("decodes the event's id as the pool, and refuses a log another contract emitted", () => {
    const fee = protocolFeeEvent(POOL, 5);
    expect(decodeV4Log(managerLog(10, fee), getAddress(MANAGER))).toEqual({ poolId: POOL, event: { kind: "protocol-fee", poolId: POOL, protocolFee: 5 } });
    expect(() => decodeV4Log(managerLog(10, fee, 0, STRANGER), MANAGER)).toThrow("not emitted by the PoolManager");
  });

  it("takes price, tick and liquidity from the last Swap of the block and leaves fees and band alone", () => {
    const s = stream();
    apply(s, 10, [swap(10, 1, 900n, 0), swap(10, 2, 800n, 1)]);
    expect(s.getState(POOL)).toEqual({ ...initial(), sqrtPriceX96: getSqrtRatioAtTick(2), tick: 2, liquidity: 800n, blockNumber: 10n });
    apply(s, 11, []);
    expect(s.getState(POOL)!.blockNumber).toBe(10n);
  });

  it("takes the protocol fee from ProtocolFeeUpdated", () => {
    const s = stream();
    apply(s, 10, [managerLog(10, protocolFeeEvent(POOL, 0x3e83e8))]);
    expect(s.getState(POOL)).toEqual({ ...initial(), protocolFee: 0x3e83e8, blockNumber: 10n });
  });

  it("adds an in-range position to the liquidity and to both of its band ticks", () => {
    const s = stream();
    apply(s, 10, [modify(10, -60, 60, 500n)]);
    expect(s.getState(POOL)).toEqual({
      ...initial(), liquidity: 1_500n, blockNumber: 10n,
      band: {
        lower: -120, upper: 120, sorted: [-60, 60],
        ticks: new Map([[-60, { liquidityGross: 1_500n, liquidityNet: 1_500n }], [60, { liquidityGross: 1_500n, liquidityNet: -1_500n }]]),
      },
    });
  });

  it("inserts newly initialized ticks in order, and leaves the liquidity alone when the position is out of range", () => {
    const s = stream();
    apply(s, 10, [modify(10, 20, 100, 300n, 0), modify(10, -100, -60, 200n, 1)]);
    const state = s.getState(POOL)!;
    expect(state.liquidity).toBe(1_000n);
    expect(state.band!.sorted).toEqual([-100, -60, 20, 60, 100]);
    expect(state.band!.ticks.get(-100)).toEqual({ liquidityGross: 200n, liquidityNet: 200n });
    expect(state.band!.ticks.get(-60)).toEqual({ liquidityGross: 1_200n, liquidityNet: 800n });
    expect(state.band!.ticks.get(100)).toEqual({ liquidityGross: 300n, liquidityNet: -300n });
  });

  it("counts a position as in range from its lower tick up to, not including, its upper tick", () => {
    const s = stream();
    apply(s, 10, [modify(10, 0, 60, 10n, 0), modify(10, -60, 0, 100n, 1)]);
    expect(s.getState(POOL)!.liquidity).toBe(1_010n);
  });

  it("uses the tick an earlier Swap of the same block moved the pool to", () => {
    const s = stream();
    apply(s, 10, [swap(10, 70, 0n, 0), modify(10, 60, 120, 40n, 1)]);
    expect(s.getState(POOL)).toMatchObject({ tick: 70, liquidity: 40n });
  });

  it("removes a tick from the band when its gross liquidity returns to zero", () => {
    const s = stream();
    apply(s, 10, [modify(10, 20, 100, 300n)]);
    apply(s, 11, [modify(11, 20, 100, -300n)]);
    expect(s.getState(POOL)).toEqual({ ...initial(), blockNumber: 11n });
  });

  it("updates only the position ends inside the band, both bounds included, and the liquidity wherever they are", () => {
    const s = stream();
    apply(s, 10, [modify(10, -6_000, 120, 500n, 0), modify(10, -120, 6_000, 5n, 1)]);
    const state = s.getState(POOL)!;
    expect(state.liquidity).toBe(1_505n);
    expect(state.band!.sorted).toEqual([-120, -60, 60, 120]);
    expect(state.band!.ticks.get(-120)).toEqual({ liquidityGross: 5n, liquidityNet: 5n });
    expect(state.band!.ticks.get(120)).toEqual({ liquidityGross: 500n, liquidityNet: -500n });
  });

  it("changes nothing on a ModifyLiquidity with a zero delta", () => {
    const s = stream();
    apply(s, 10, [modify(10, -60, 60, 0n)]);
    expect(s.getState(POOL)).toEqual(initial());
  });

  for (const [name, tickLower, tickUpper, liquidityDelta] of [
    ["removes liquidity from a band tick that holds none", 60, 100, -1n],
    ["removes more liquidity than is in range", -600, 600, -1_001n],
    ["clears a band tick that still has net liquidity", 60, 600, -1_000n],
  ] as const) it(`marks the pool inconsistent and drops its band when a log ${name}`, () => {
    const s = stream();
    apply(s, 10, [modify(10, tickLower, tickUpper, liquidityDelta)]);
    expect(s.getState(POOL)).toMatchObject({ inconsistent: true, blockNumber: 10n });
    expect(s.getState(POOL)!.band).toBeUndefined();
  });

  it("stays inconsistent through later events", () => {
    const s = stream();
    apply(s, 10, [modify(10, 60, 100, -1n)]);
    apply(s, 11, [swap(11, 5, 900n, 0), modify(11, -60, 60, 100n, 1)]);
    expect(s.getState(POOL)).toMatchObject({ inconsistent: true, tick: 5, liquidity: 1_000n, blockNumber: 11n });
    expect(s.getState(POOL)!.band).toBeUndefined();
  });

  it("restores the band of each block on rollback, untouched by the edits made after it", () => {
    const s = stream();
    apply(s, 10, [modify(10, 20, 100, 300n)]);
    apply(s, 11, [modify(11, 20, 100, 50n, 0), modify(11, -60, 60, -1_000n, 1)]);
    const fork = branch(11, "fork", chain.slice(0, 11));
    expect(s.rollback(fork[10]!)).toMatchObject({ kind: "rolled-back", removedBlocks: 1n });
    expect(s.getState(POOL)!.liquidity).toBe(1_000n);
    expect(s.getState(POOL)!.band!.sorted).toEqual([-60, 20, 60, 100]);
    expect(s.getState(POOL)!.band!.ticks.get(20)).toEqual({ liquidityGross: 300n, liquidityNet: 300n });
    expect(s.rollback(chain[9]!)).toMatchObject({ kind: "rolled-back", removedBlocks: 1n });
    expect(s.getState(POOL)).toEqual(initial());
  });

  it("drops events of pools it does not hold", () => {
    const s = stream();
    expect(apply(s, 10, [managerLog(10, protocolFeeEvent(OTHER_POOL, 5))])).toMatchObject({ appliedLogs: 0 });
    expect(s.has(OTHER_POOL)).toBe(false);
  });

  it("fails the page on a log from another emitter or one that does not decode", () => {
    const s = stream();
    expect(() => apply(s, 10, [managerLog(10, protocolFeeEvent(POOL, 5), 0, STRANGER)])).toThrow("not emitted by the PoolManager");
    expect(() => apply(s, 10, [{ ...managerLog(10, protocolFeeEvent(POOL, 5)), data: "0x" }])).toThrow();
    expect(s.cursor()).toMatchObject({ number: 9n, hash: chain[9]!.hash });
    expect(s.getState(POOL)).toEqual(initial());
  });
});

describe("v4 checkpoint codec", () => {
  it("round-trips a state with its band, at the widest values", () => {
    const state = { ...initial(), sqrtPriceX96: (1n << 160n) - 1n, tick: -887_272, liquidity: (1n << 128n) - 1n, blockNumber: 23_000_000n };
    expect(JSON.parse(encodeV4State(state)).band).toEqual({ lower: -120, upper: 120, ticks: [[-60, "1000", "1000"], [60, "1000", "-1000"]] });
    expect(decodeV4State(encodeV4State(state))).toEqual(state);
  });

  it("round-trips a state without a band, and one marked inconsistent", () => {
    const { band: _band, ...bare } = initial();
    expect(decodeV4State(encodeV4State(bare))).toEqual(bare);
    expect(decodeV4State(encodeV4State({ ...bare, inconsistent: true }))).toEqual({ ...bare, inconsistent: true });
  });

  const valid = JSON.parse(encodeV4State(initial()));
  const broken: [string, unknown][] = [
    ["a number instead of a decimal string", { ...valid, liquidity: 1000 }],
    ["a missing field", { ...valid, lpFee: undefined }],
    ["a negative unsigned value", { ...valid, sqrtPriceX96: "-1" }],
    ["a fractional tick", { ...valid, tick: 0.5 }],
    ["band ticks out of order", { ...valid, band: { ...valid.band, ticks: [[60, "1", "-1"], [-60, "1", "1"]] } }],
    ["a band tick outside the band", { ...valid, band: { ...valid.band, ticks: [[180, "1", "1"]] } }],
    ["a band tick without gross liquidity", { ...valid, band: { ...valid.band, ticks: [[60, "0", "0"]] } }],
    ["an inconsistent flag that is not true", { ...valid, inconsistent: "yes" }],
    ["a non-object", "state"],
  ];
  for (const [name, value] of broken) it(`rejects ${name}`, () => {
    expect(() => decodeV4State(JSON.stringify(value))).toThrow();
  });
});

describe("v4 poller", () => {
  it("replays a gap up to the replay limit and asks for a snapshot beyond it", () => {
    expect(v4GapAction(gapOf(V4_REPLAY_LIMIT_BLOCKS))).toBe("replay");
    expect(v4GapAction(gapOf(V4_REPLAY_LIMIT_BLOCKS + 1n))).toBe("resnapshot");
  });

  it("follows the PoolManager's logs to the head", async () => {
    const t = chainHarness(branch(12));
    const tracker = new HeadTracker({ pool: t.pool, config: t.config });
    const s = createV4Stream({ chain: "ETH", poolManager: MANAGER, reorgDepth: t.config.reorgDepth, initial: { cursor: chain[9]!, states: new Map([[POOL, initial()]]) } });
    t.onLogs((_endpoint, range) => range.fromBlock <= 11n && range.toBlock >= 11n ? [swap(11, 1, 900n)] : []);
    const poller = createV4Poller({ pool: t.pool, tracker, config: t.config, stream: s });
    await poller.poll(); await poller.poll();
    expect(s.cursor().number).toBe(12n);
    expect(s.getState(POOL)).toMatchObject({ tick: 1, liquidity: 900n, blockNumber: 11n });
  });
});
