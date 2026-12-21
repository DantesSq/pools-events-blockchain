import { describe, expect, it } from "bun:test";
import { toHex, type Address, type Hex } from "viem";
import { NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import { MIN_TICK } from "@/pools/v4/core/tick-math";
import full from "@/sources/binance/__fixtures__/coin-list.all.json";
import fixture from "@/sources/binance/__fixtures__/coin-list.json";
import { parseBinanceTokens } from "@/sources/binance/parse";
import type { TokenEntry, TokenSource } from "@/sources/types";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { listPoolsByTokens, upsertPools } from "../../db/repositories/pools";
import type { RegistryRecord } from "../../discovery/types";
import { HeadTracker } from "../../logs/head-tracker";
import { branch, chainHarness } from "../../state/__tests__/fixtures/chain";
import { RegistryPools } from "../../state/registry-pools";
import { createWhitelistManager } from "../../whitelist/manager";
import { planRepairs } from "../../clmm/repairs";
import { selectV4Eligible, updateTrackedV4Pools } from "../selection";
import { createV4Poller, createV4Stream, type V4TrackedState } from "../state";
import { emptyPool, MANAGER, v4Pool } from "./fixtures/registry";
import { deployment, Q96, success, type FakePool } from "./fixtures/state-view";

const OTHER_MANAGER = toHex(0xabcd5555, { size: 20 });
// the low 14 bits are the hooks' permissions: before add liquidity; before swap; before swap with a returned delta
const [HOOKS_CLASS_0, HOOKS_CLASS_1, HOOKS_CLASS_3] = [0xbeef0800, 0xbeef0080, 0xbeef0088].map((n) => toHex(n, { size: 20 }));
const hub = (n: number): Address => toHex(0xc0 + n, { size: 20 });
const [WETH, USDC, USDT, UNLISTED, DENIED] = [hub(1), hub(2), hub(3), hub(4), hub(5)];
/** every token of the recorded Binance coin list that has an ETH contract */
const TARGETS = parseBinanceTokens(fixture.response, "ETH").map((entry) => entry.address);
const quiet = { info() {}, warn() {}, error() {} };

const perTarget = TARGETS.flatMap((target) => [
  v4Pool(NATIVE_CURRENCY, target),
  v4Pool(target, USDC, { fee: 10_000, tickSpacing: 200 }),
  v4Pool(target, WETH, { fee: 500, tickSpacing: 10 }),
]);
const ETH_USDC = v4Pool(NATIVE_CURRENCY, USDC, { fee: 500, tickSpacing: 10 });
const USDC_USDT = v4Pool(USDC, USDT, { fee: 100, tickSpacing: 1 });
const WETH_USDT = v4Pool(WETH, USDT);
const TARGET_PAIR = v4Pool(TARGETS[0]!, TARGETS[1]!);
const FEE_UNDER_HALF = v4Pool(TARGETS[0]!, USDC, { fee: 499_999, tickSpacing: 200 });
const FEE_HALF = v4Pool(TARGETS[0]!, USDC, { fee: 500_000, tickSpacing: 200 });
const FEE_98_PERCENT = v4Pool(TARGETS[0]!, USDC, { fee: 980_000, tickSpacing: 200 });
const HOOKED_CLASS_0 = v4Pool(NATIVE_CURRENCY, TARGETS[0]!, { hooks: HOOKS_CLASS_0 });
const HOOKED_CLASS_1 = v4Pool(NATIVE_CURRENCY, TARGETS[0]!, { hooks: HOOKS_CLASS_1 });
const HOOKED_CLASS_3 = v4Pool(NATIVE_CURRENCY, TARGETS[0]!, { hooks: HOOKS_CLASS_3 });
const hubPools = [ETH_USDC, USDC_USDT, WETH_USDT];
const tracked = [...perTarget, ...hubPools, TARGET_PAIR, FEE_UNDER_HALF, HOOKED_CLASS_0, HOOKED_CLASS_1];
const leftOut = [
  FEE_HALF,
  FEE_98_PERCENT,
  v4Pool(NATIVE_CURRENCY, WETH, { fee: 100, tickSpacing: 1 }),
  HOOKED_CLASS_3,
  // a dynamic fee (class 2): the flag is above the fee cap
  v4Pool(NATIVE_CURRENCY, TARGETS[0]!, { hooks: HOOKS_CLASS_1, fee: 0x800000 }),
  v4Pool(UNLISTED, USDC),
  v4Pool(DENIED, USDC),
  // the same key, so the same pool id, under another PoolManager
  v4Pool(USDC, USDT, { fee: 100, tickSpacing: 1, manager: OTHER_MANAGER }),
];
const ids = (records: readonly RegistryRecord[]) => records.map((record) => record.poolId).sort();

function source(id: string, entries: TokenEntry[]): TokenSource {
  return { id, refreshMs: 60_000, fetch: async () => entries };
}

/** every other ETH token of the WHOLE recorded Binance list, each with an ETH, a USDC and a WETH pool */
function wholeBinanceList() {
  const addresses = new Set(parseBinanceTokens(full.response, "ETH").map((entry) => entry.address));
  for (const target of TARGETS) addresses.delete(target);
  const targets = [...addresses].map((address): TokenEntry => ({ chain: "ETH", address, role: "target" }));
  const pools = targets.flatMap(({ address }) => [
    v4Pool(NATIVE_CURRENCY, address),
    v4Pool(address, USDC, { fee: 10_000, tickSpacing: 200 }),
    v4Pool(address, WETH, { fee: 500, tickSpacing: 10 }),
  ]);
  return { targets, pools };
}

/** the registry, and a whitelist of manual hubs (USDC and USDT marked stablecoins) plus the Binance list's targets */
async function setup(more: ReturnType<typeof wholeBinanceList> = { targets: [], pools: [] }) {
  const db = openTrackerDb(":memory:");
  migrate(db);
  upsertPools(db, [...tracked, ...leftOut, ...more.pools]);
  const sources = { manual: { enabled: true }, binance: { enabled: true } };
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
      source("binance", [...parseBinanceTokens(fixture.response, "ETH"), ...more.targets]),
    ],
  });
  await manager.refresh("manual");
  await manager.refresh("binance");
  return { db, manager, sources };
}

/** a v4 stream at the head of a 12-block chain with its poller; StateView holds every tracked pool, all of them empty */
async function running(more: ReturnType<typeof wholeBinanceList> = { targets: [], pools: [] }, harness: Parameters<typeof chainHarness>[1] = {}) {
  const s = await setup(more);
  const chain = branch(12);
  const t = chainHarness(chain, harness);
  const tracker = new HeadTracker({ pool: t.pool, config: t.config });
  const stream = createV4Stream({ chain: "ETH", poolManager: MANAGER, reorgDepth: t.config.reorgDepth, initial: { cursor: chain[9]!, states: new Map() } });
  const poller = createV4Poller({ pool: t.pool, tracker, config: t.config, stream });
  const held = new Map<Hex, FakePool>([...tracked, ...more.pools].map((record) => [record.poolId, emptyPool(record)]));
  t.onLogs(() => []);
  t.onMulticall((query) => query.contracts.map((call) => success(held, call)));
  await poller.poll(); await poller.poll();
  // one for every update, as the workflow holds it
  return { ...s, t, stream, poller, held, registry: new RegistryPools({ registry: s.db, scope: { chain: "ETH", family: "v4" } }) };
}

function update(x: Awaited<ReturnType<typeof running>>, banned?: ReadonlySet<string>) {
  return updateTrackedV4Pools({ registry: x.registry, pool: x.t.pool, deployment, whitelist: x.manager.effective(), stream: x.stream, poller: x.poller, banned });
}

describe("v4 tracking rule", () => {
  it("selects every pool of the PoolManager between whitelisted tokens with a fee under 50%, whose hooks leave the swap to the pool", async () => {
    const { db, manager } = await setup();
    const whitelist = manager.effective();
    const eligible = selectV4Eligible(listPoolsByTokens(db, { chain: "ETH", family: "v4" }, whitelist.tokens.keys()), whitelist, MANAGER);
    expect([...eligible.keys()].sort()).toEqual(ids(tracked));
    expect(eligible.get(FEE_UNDER_HALF.poolId)).toMatchObject({ poolId: FEE_UNDER_HALF.poolId, tickSpacing: 200 });
    expect(eligible.has(FEE_HALF.poolId)).toBe(false);
    expect(eligible.has(FEE_98_PERCENT.poolId)).toBe(false);
  });

  it("leaves out a pool of the ban list, and a running stream evicts it until the ban is lifted (D65)", async () => {
    const x = await running();
    const whitelist = x.manager.effective();
    const banned = new Set<string>([FEE_UNDER_HALF.poolId]);
    const eligible = selectV4Eligible(listPoolsByTokens(x.db, { chain: "ETH", family: "v4" }, whitelist.tokens.keys()), whitelist, MANAGER, banned);
    expect([...eligible.keys()].sort()).toEqual(ids(tracked.filter((pool) => pool !== FEE_UNDER_HALF)));
    await update(x);
    expect(await update(x, banned)).toMatchObject({ admitted: 0, evicted: 1, eligible: tracked.length - 1 });
    expect(x.stream.statuses().has(FEE_UNDER_HALF.poolId)).toBe(false);
    expect(await update(x)).toMatchObject({ admitted: 1, evicted: 0, eligible: tracked.length });
  });

  it("takes hooks that never touch the swap or only run beside it, and leaves out those that rewrite its amounts", async () => {
    const { db, manager } = await setup();
    const whitelist = manager.effective();
    const eligible = selectV4Eligible(listPoolsByTokens(db, { chain: "ETH", family: "v4" }, whitelist.tokens.keys()), whitelist, MANAGER);
    expect(eligible.has(HOOKED_CLASS_0.poolId)).toBe(true);
    expect(eligible.has(HOOKED_CLASS_1.poolId)).toBe(true);
    expect(eligible.has(HOOKED_CLASS_3.poolId)).toBe(false);
  });

  it("reads each registry pool with its fee", async () => {
    const { db, manager } = await setup();
    const rows = listPoolsByTokens(db, { chain: "ETH", family: "v4" }, manager.effective().tokens.keys());
    expect(rows.find((row) => row.poolId === FEE_98_PERCENT.poolId)).toMatchObject({ fee: 980_000, tickSpacing: 200 });
  });

  it("gives each pool the band of its pair", async () => {
    const { db, manager } = await setup();
    const whitelist = manager.effective();
    const eligible = selectV4Eligible(listPoolsByTokens(db, { chain: "ETH", family: "v4" }, whitelist.tokens.keys()), whitelist, MANAGER);
    // native ETH is token0 and the base: its price in USDC may fall 30% and rise 60%
    expect(eligible.get(ETH_USDC.poolId)!.band).toEqual({ below: -3_567, above: 4_701 });
    expect(eligible.get(WETH_USDT.poolId)!.band).toEqual({ below: -3_567, above: 4_701 });
    expect(eligible.get(USDC_USDT.poolId)!.band).toEqual({ below: -513, above: 513 });
    // the target is token1 of an ETH/target pool, so the band is mirrored
    expect(eligible.get(perTarget[0]!.poolId)!.band).toEqual({ below: -9_164, above: 6_932 });
    expect(eligible.get(TARGET_PAIR.poolId)!.band).toEqual({ below: -9_164, above: 9_164 });
  });
});

describe("v4 pools that need a new read", () => {
  const asked = { below: -3_567, above: 4_701 };
  const eligible = new Map([[ETH_USDC.poolId, { poolId: ETH_USDC.poolId, tickSpacing: 10, band: asked }]]);

  function held(tick: number, extra: Partial<V4TrackedState> = {}): Map<Hex, V4TrackedState> {
    const band = { lower: -5_120, upper: 5_110, ticks: new Map(), sorted: [] };
    return new Map([[ETH_USDC.poolId, { sqrtPriceX96: Q96, tick, protocolFee: 0, lpFee: 500, liquidity: 0n, blockNumber: 12n, band, ...extra }]]);
  }

  it("leaves a pool alone while the band asked for around its tick fits inside the band it holds", () => {
    expect(planRepairs(held(0), eligible)).toEqual({ inconsistent: [], drifted: [] });
    // 409 + 4,701 is exactly the band's upper end
    expect(planRepairs(held(409), eligible)).toEqual({ inconsistent: [], drifted: [] });
  });

  it("reads a band again once the price has moved out of it, on either side", () => {
    expect(planRepairs(held(410), eligible)).toEqual({ inconsistent: [], drifted: [ETH_USDC.poolId] });
    expect(planRepairs(held(-1_554), eligible)).toEqual({ inconsistent: [], drifted: [ETH_USDC.poolId] });
  });

  it("does not ask for ticks beyond the end of the tick range", () => {
    const atTheEnd = held(MIN_TICK + 100, { band: { lower: MIN_TICK, upper: MIN_TICK + 6_000, ticks: new Map(), sorted: [] } });
    expect(planRepairs(atTheEnd, eligible)).toEqual({ inconsistent: [], drifted: [] });
  });

  it("reports an inconsistent pool, and a pool without a band, as not trusted", () => {
    expect(planRepairs(held(0, { inconsistent: true, band: undefined }), eligible)).toEqual({ inconsistent: [ETH_USDC.poolId], drifted: [] });
    expect(planRepairs(held(0, { band: undefined }), eligible)).toEqual({ inconsistent: [ETH_USDC.poolId], drifted: [] });
  });

  it("ignores a pool that is no longer eligible: it is evicted, not repaired", () => {
    expect(planRepairs(held(410, { inconsistent: true }), new Map())).toEqual({ inconsistent: [], drifted: [] });
  });
});

describe("updating the tracked pools of a running v4 stream", () => {
  it("admits every eligible pool, empty ones included, in three requests", async () => {
    const x = await running();
    x.held.get(ETH_USDC.poolId)!.liquidity = 7_000n;
    x.held.get(ETH_USDC.poolId)!.ticks.set(-600, [7_000n, 7_000n]);
    expect(await update(x)).toEqual({ admitted: tracked.length, resynced: 0, rebanded: 0, evicted: 0, failed: [], eligible: tracked.length });
    expect([...x.stream.statuses().keys()].sort()).toEqual(ids(tracked));
    // price and liquidity of every pool, then every band's words, then the one marked tick
    expect(x.t.multicallCalls).toHaveLength(3);
    expect(x.t.multicallCalls[0]!.contracts).toBe(tracked.length * 2);
    expect(x.t.multicallCalls[2]!.contracts).toBe(1);
    expect(x.stream.getState(ETH_USDC.poolId)).toMatchObject({ liquidity: 7_000n, lpFee: 500, blockNumber: 12n });
    expect(x.stream.getState(ETH_USDC.poolId)!.band!.sorted).toEqual([-600]);
    expect(x.stream.getState(TARGET_PAIR.poolId)).toMatchObject({ liquidity: 0n, band: { sorted: [] } });
  });

  it("evicts the pools of tokens that left the whitelist, and then spends nothing while it matches", async () => {
    const x = await running();
    await update(x);
    x.sources.binance.enabled = false;
    expect(await update(x)).toEqual({ admitted: 0, resynced: 0, rebanded: 0, evicted: tracked.length - hubPools.length, failed: [], eligible: hubPools.length });
    expect([...x.stream.statuses().keys()].sort()).toEqual(ids(hubPools));
    const before = x.t.multicallCalls.length;
    expect(await update(x)).toEqual({ admitted: 0, resynced: 0, rebanded: 0, evicted: 0, failed: [], eligible: hubPools.length });
    expect(x.t.multicallCalls.length).toBe(before);
  });

  it("reports a pool that could not be read and admits it on a later update", async () => {
    const x = await running();
    const missing = x.held.get(TARGET_PAIR.poolId)!;
    x.held.delete(TARGET_PAIR.poolId);
    expect(await update(x)).toEqual({ admitted: tracked.length - 1, resynced: 0, rebanded: 0, evicted: 0, failed: [TARGET_PAIR.poolId], eligible: tracked.length });
    expect(x.stream.has(TARGET_PAIR.poolId)).toBe(false);
    x.held.set(TARGET_PAIR.poolId, missing);
    expect(await update(x)).toEqual({ admitted: 1, resynced: 0, rebanded: 0, evicted: 0, failed: [], eligible: tracked.length });
  });

  it("admits the pools of the whole Binance list, some 400 ETH tokens, page by page: 256 calls a request on unmeasured endpoints", async () => {
    const more = wholeBinanceList();
    expect(more.targets.length).toBeGreaterThan(390);
    const x = await running(more, { maxMulticallCalls: null });
    const pools = tracked.length + more.pools.length;
    expect(await update(x)).toEqual({ admitted: pools, resynced: 0, rebanded: 0, evicted: 0, failed: [], eligible: pools });
    expect(x.stream.statuses().size).toBe(pools);
    const sizes = x.t.multicallCalls.map((call) => call.contracts);
    // two calls a pool in the first round: full pages, then the rest
    const fullPages = Math.floor(pools * 2 / 256);
    expect(sizes.slice(0, fullPages + 1)).toEqual([...Array(fullPages).fill(256), pools * 2 - fullPages * 256]);
    expect(Math.max(...sizes)).toBe(256);
    expect(x.t.multicallCalls.every((call) => call.blockNumber === 12n)).toBe(true);
  });

  it("re-reads a resyncing pool in the same batch", async () => {
    const x = await running();
    await update(x);
    x.stream.markResyncing([USDC_USDT.poolId]);
    x.held.get(USDC_USDT.poolId)!.liquidity = 42n;
    expect(await update(x)).toEqual({ admitted: 0, resynced: 1, rebanded: 0, evicted: 0, failed: [], eligible: tracked.length });
    expect(x.stream.getStatus(USDC_USDT.poolId)).toBe("synced");
    expect(x.stream.getState(USDC_USDT.poolId)).toMatchObject({ liquidity: 42n });
  });
});
