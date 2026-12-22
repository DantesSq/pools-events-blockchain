import { describe, expect, it } from "bun:test";
import { toHex, type Address } from "viem";
import { getSqrtRatioAtTick } from "@/pools/v3/core/tick-math";
import { swapEvent } from "@/pools/v3/protocols/uniswap/__fixtures__/pool-events";
import { UNISWAP_V3 } from "@/pools/v3/protocols/uniswap/protocol";
import type { TokenEntry, TokenSource } from "@/sources/types";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { listPoolsByTokens, upsertPools } from "../../db/repositories/pools";
import type { RegistryRecord } from "../../discovery/types";
import { HeadTracker } from "../../logs/head-tracker";
import { RegistryPools } from "../../state/registry-pools";
import type { StateLog } from "../../state/stream";
import type { PoolId } from "../../state/undo-journal";
import { branch, chainHarness, log } from "../../state/__tests__/fixtures/chain";
import { createWhitelistManager } from "../../whitelist/manager";
import { selectV3Eligible, updateTrackedV3Pools } from "../selection";
import { createV3Poller, createV3Stream } from "../state";
import { answer, MULTICALL3, type FakePool } from "./fixtures/pool-contracts";
import { emptyPool, v3Pool } from "./fixtures/registry";

const token = (n: number): Address => toHex(0xc0 + n, { size: 20 });
const [WETH, USDC, USDT, TARGET, UNLISTED, DENIED] = [token(1), token(2), token(3), token(6), token(7), token(8)];
const quiet = { info() {}, warn() {}, error() {} };

const WETH_USDC = v3Pool(WETH, USDC, { fee: 500, tickSpacing: 10 });
const USDC_USDT = v3Pool(USDC, USDT, { fee: 100, tickSpacing: 1 });
const TARGET_WETH = v3Pool(TARGET, WETH);
const TARGET_USDC = v3Pool(TARGET, USDC, { fee: 10_000, tickSpacing: 200 });
// tiers no Uniswap factory enables, as a fork's could be
const FEE_UNDER_HALF = v3Pool(TARGET, USDT, { fee: 499_999, tickSpacing: 200 });
const FEE_HALF = v3Pool(TARGET, USDT, { fee: 500_000, tickSpacing: 200 });
const hubPools = [WETH_USDC, USDC_USDT];
const tracked = [...hubPools, TARGET_WETH, TARGET_USDC, FEE_UNDER_HALF];
const leftOut = [
  FEE_HALF,
  v3Pool(UNLISTED, USDC),
  v3Pool(DENIED, USDC),
  // a factory no v3 protocol registers
  v3Pool(TARGET, USDT, { factory: toHex(0xfac7, { size: 20 }), poolId: toHex(0xbad, { size: 20 }) }),
];
const ids = (records: readonly RegistryRecord[]) => records.map((record) => record.poolId).sort();

function source(id: string, entries: TokenEntry[]): TokenSource {
  return { id, refreshMs: 60_000, fetch: async () => entries };
}

/** the registry, and a whitelist of manual hubs (USDC and USDT stablecoins), one denied token, and one target from a second source */
async function setup() {
  const db = openTrackerDb(":memory:");
  migrate(db);
  upsertPools(db, [...tracked, ...leftOut]);
  const sources = { manual: { enabled: true }, targets: { enabled: true } };
  const manager = createWhitelistManager({
    db, log: quiet,
    config: { chain: "ETH", wrappedNative: WETH, gracePeriodMs: 0, massRemovalThreshold: 1, sources },
    sources: [
      source("manual", [
        { chain: "ETH", address: WETH, role: "hub" },
        { chain: "ETH", address: USDC, role: "hub", meta: { stablecoin: true } },
        { chain: "ETH", address: USDT, role: "hub", meta: { stablecoin: true } },
        { chain: "ETH", address: DENIED, role: "deny" },
      ]),
      source("targets", [{ chain: "ETH", address: TARGET, role: "target" }]),
    ],
  });
  await manager.refresh("manual");
  await manager.refresh("targets");
  return { db, manager, sources };
}

function eligibleOf(s: Awaited<ReturnType<typeof setup>>) {
  const whitelist = s.manager.effective();
  return selectV3Eligible(listPoolsByTokens(s.db, { chain: "ETH", family: "v3" }, whitelist.tokens.keys()), whitelist, "ETH");
}

/** a v3 stream at the head of a 12-block chain with its poller; every tracked pool exists on chain, all of them empty */
async function running() {
  const s = await setup();
  const chain = branch(12);
  const t = chainHarness(chain);
  const tracker = new HeadTracker({ pool: t.pool, config: t.config });
  const stream = createV3Stream({ chain: "ETH", reorgDepth: t.config.reorgDepth, initial: { cursor: chain[9]!, states: new Map() } });
  const poller = createV3Poller({ pool: t.pool, tracker, config: t.config, stream });
  const held = new Map<Address, FakePool>(tracked.map((record) => [record.poolId, emptyPool(record)]));
  t.onLogs(() => []);
  t.onMulticall((query) => query.contracts.map((call) => answer(held, call)));
  await poller.poll(); await poller.poll();
  // one for every update, as the workflow holds it
  return { ...s, t, stream, poller, held, registry: new RegistryPools({ registry: s.db, scope: { chain: "ETH", family: "v3" } }) };
}

function update(x: Awaited<ReturnType<typeof running>>, uninitialized: ReadonlySet<PoolId> = new Set(), banned?: ReadonlySet<string>) {
  return updateTrackedV3Pools({ registry: x.registry, pool: x.t.pool, multicall3: MULTICALL3, whitelist: x.manager.effective(),
    stream: x.stream, poller: x.poller, uninitialized, banned });
}

describe("v3 tracking rule", () => {
  it("selects every pool of a registered factory between whitelisted tokens, with its spacing and registry fee", async () => {
    const eligible = eligibleOf(await setup());
    expect([...eligible.keys()].sort()).toEqual(ids(tracked));
    expect(eligible.get(TARGET_USDC.poolId)).toMatchObject({ poolId: TARGET_USDC.poolId, tickSpacing: 200, fee: 10_000 });
  });

  it("selects the pools of every registered v3 fork beside Uniswap's, each with its own tier", async () => {
    const s = await setup();
    const forks = [
      v3Pool(WETH, USDT, { fee: 500, tickSpacing: 10, protocol: "sushiswap" }),
      v3Pool(WETH, USDT, { fee: 2500, tickSpacing: 50, protocol: "pancakeswap" }),
    ];
    upsertPools(s.db, forks);
    const eligible = eligibleOf(s);
    expect([...eligible.keys()].sort()).toEqual(ids([...tracked, ...forks]));
    for (const fork of forks) expect(eligible.get(fork.poolId)).toMatchObject({ fee: fork.fee, tickSpacing: fork.tickSpacing });
  });

  it("leaves out a pool with a fee of 50% or more", async () => {
    const eligible = eligibleOf(await setup());
    expect(eligible.get(FEE_UNDER_HALF.poolId)).toMatchObject({ fee: 499_999 });
    expect(eligible.has(FEE_HALF.poolId)).toBe(false);
  });

  it("leaves out a pool of the ban list, and a running stream evicts it until the ban is lifted (D65)", async () => {
    const x = await running();
    const whitelist = x.manager.effective();
    const banned = new Set<string>([TARGET_USDC.poolId]);
    const eligible = selectV3Eligible(listPoolsByTokens(x.db, { chain: "ETH", family: "v3" }, whitelist.tokens.keys()), whitelist, "ETH", banned);
    expect([...eligible.keys()].sort()).toEqual(ids(tracked.filter((pool) => pool !== TARGET_USDC)));
    await update(x);
    expect(await update(x, new Set(), banned)).toMatchObject({ admitted: 0, evicted: 1, eligible: tracked.length - 1 });
    expect(x.stream.statuses().has(TARGET_USDC.poolId)).toBe(false);
    expect(await update(x)).toMatchObject({ admitted: 1, evicted: 0, eligible: tracked.length });
  });

  it("gives each pool the band of its pair", async () => {
    const eligible = eligibleOf(await setup());
    // WETH is token0 and the base: its price in USDC may fall 30% and rise 60%
    expect(eligible.get(WETH_USDC.poolId)!.band).toEqual({ below: -3_567, above: 4_701 });
    expect(eligible.get(USDC_USDT.poolId)!.band).toEqual({ below: -513, above: 513 });
    // the target is token1 of a WETH/target pool, so the band is mirrored
    expect(eligible.get(TARGET_WETH.poolId)!.band).toEqual({ below: -9_164, above: 6_932 });
  });

  it("leaves out unclassified fee-mutability forks, and admits mutable-fee forks even with null registry fee", async () => {
    const s = await setup();
    const descriptor = Object.getOwnPropertyDescriptor(UNISWAP_V3, "feeMutability")!;
    try {
      Object.defineProperty(UNISWAP_V3, "feeMutability", { ...descriptor, value: "unclassified" });
      expect(eligibleOf(s).size).toBe(0);

      Object.defineProperty(UNISWAP_V3, "feeMutability", { ...descriptor, value: "mutable" });
      // mutable-fee forks admit pools regardless of registry fee (live fee is polled by V3PoolFees before publishing)
      expect(eligibleOf(s).size).toBe(tracked.length + 1); // includes FEE_HALF since live fee may have moved
    } finally {
      Object.defineProperty(UNISWAP_V3, "feeMutability", descriptor);
    }
    expect(eligibleOf(s).size).toBe(tracked.length);
  });
});

describe("updating the tracked pools of a running v3 stream", () => {
  it("admits every eligible pool, empty ones included, in three requests", async () => {
    const x = await running();
    x.held.get(WETH_USDC.poolId)!.liquidity = 7_000n;
    x.held.get(WETH_USDC.poolId)!.ticks.set(-600, [7_000n, 7_000n]);
    expect(await update(x)).toEqual({ admitted: tracked.length, resynced: 0, rebanded: 0, evicted: 0, failed: [], uninitialized: [], eligible: tracked.length });
    expect([...x.stream.statuses().keys()].sort()).toEqual(ids(tracked));
    // price and liquidity of every pool, then every band's words, then the one marked tick
    expect(x.t.multicallCalls).toHaveLength(3);
    expect(x.t.multicallCalls[0]!.contracts).toBe(tracked.length * 2);
    expect(x.t.multicallCalls[2]!.contracts).toBe(1);
    expect(x.stream.getState(WETH_USDC.poolId)).toMatchObject({ liquidity: 7_000n, fee: 500, blockNumber: 12n });
    expect(x.stream.getState(WETH_USDC.poolId)!.band!.sorted).toEqual([-600]);
    expect(x.stream.getState(TARGET_USDC.poolId)).toMatchObject({ liquidity: 0n, fee: 10_000, band: { sorted: [] } });
  });

  it("evicts the pools of a token that left the whitelist, and then spends nothing while it matches", async () => {
    const x = await running();
    await update(x);
    x.sources.targets.enabled = false;
    expect(await update(x)).toEqual({ admitted: 0, resynced: 0, rebanded: 0, evicted: tracked.length - hubPools.length, failed: [], uninitialized: [], eligible: hubPools.length });
    expect([...x.stream.statuses().keys()].sort()).toEqual(ids(hubPools));
    const before = x.t.multicallCalls.length;
    expect(await update(x)).toEqual({ admitted: 0, resynced: 0, rebanded: 0, evicted: 0, failed: [], uninitialized: [], eligible: hubPools.length });
    expect(x.t.multicallCalls.length).toBe(before);
  });

  it("reports a pool that could not be read and admits it on a later update", async () => {
    const x = await running();
    const missing = x.held.get(TARGET_WETH.poolId)!;
    x.held.delete(TARGET_WETH.poolId);
    expect(await update(x)).toEqual({ admitted: tracked.length - 1, resynced: 0, rebanded: 0, evicted: 0, failed: [TARGET_WETH.poolId], uninitialized: [], eligible: tracked.length });
    expect(x.stream.has(TARGET_WETH.poolId)).toBe(false);
    x.held.set(TARGET_WETH.poolId, missing);
    expect(await update(x)).toEqual({ admitted: 1, resynced: 0, rebanded: 0, evicted: 0, failed: [], uninitialized: [], eligible: tracked.length });
  });

  it("reports a pool never given a price as uninitialized, not failed, and reads nothing for it while told so", async () => {
    const x = await running();
    x.held.get(TARGET_WETH.poolId)!.slot0 = [0n, 0];
    expect(await update(x)).toEqual({ admitted: tracked.length - 1, resynced: 0, rebanded: 0, evicted: 0, failed: [], uninitialized: [TARGET_WETH.poolId], eligible: tracked.length });
    expect(x.stream.has(TARGET_WETH.poolId)).toBe(false);
    const before = x.t.multicallCalls.length;
    expect(await update(x, new Set([TARGET_WETH.poolId]))).toEqual({ admitted: 0, resynced: 0, rebanded: 0, evicted: 0, failed: [], uninitialized: [], eligible: tracked.length });
    expect(x.t.multicallCalls.length).toBe(before);
    x.held.get(TARGET_WETH.poolId)!.slot0 = [getSqrtRatioAtTick(0), 0];
    expect(await update(x)).toEqual({ admitted: 1, resynced: 0, rebanded: 0, evicted: 0, failed: [], uninitialized: [], eligible: tracked.length });
  });

  it("re-reads a resyncing pool in the same batch", async () => {
    const x = await running();
    await update(x);
    x.stream.markResyncing([USDC_USDT.poolId]);
    x.held.get(USDC_USDT.poolId)!.liquidity = 42n;
    expect(await update(x)).toEqual({ admitted: 0, resynced: 1, rebanded: 0, evicted: 0, failed: [], uninitialized: [], eligible: tracked.length });
    expect(x.stream.getStatus(USDC_USDT.poolId)).toBe("synced");
    expect(x.stream.getState(USDC_USDT.poolId)).toMatchObject({ liquidity: 42n });
  });

  it("re-reads the band of a pool whose price a Swap moved out of it, and keeps the pool synced", async () => {
    const x = await running();
    await update(x);
    const longer = branch(13);
    const moved = swapEvent({ sqrtPriceX96: getSqrtRatioAtTick(20_000), tick: 20_000, liquidity: 0n });
    const entry: StateLog = { ...log(longer[13]!), address: WETH_USDC.poolId, data: moved.data, topics: moved.topics as StateLog["topics"] };
    x.t.setAll(longer);
    x.t.onLogs((_endpoint, range) => range.fromBlock <= 13n && range.toBlock >= 13n ? [entry] : []);
    await x.poller.poll(); await x.poller.poll();
    x.held.get(WETH_USDC.poolId)!.slot0 = [getSqrtRatioAtTick(20_000), 20_000];
    expect(await update(x)).toEqual({ admitted: 0, resynced: 0, rebanded: 1, evicted: 0, failed: [], uninitialized: [], eligible: tracked.length });
    expect(x.stream.getStatus(WETH_USDC.poolId)).toBe("synced");
    const band = x.stream.getState(WETH_USDC.poolId)!.band!;
    expect(band.lower).toBeLessThanOrEqual(20_000 - 3_567);
    expect(band.upper).toBeGreaterThanOrEqual(20_000 + 4_701);
  });
});
