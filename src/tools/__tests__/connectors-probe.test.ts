import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb } from "@/tracker/db/open";
import { writeCheckpoint } from "@/tracker/db/repositories/checkpoints";
import { upsertPools } from "@/tracker/db/repositories/pools";
import type { BlockRef, RegistryRecord } from "@/tracker/discovery/types";
import { stateFamilies, stateStreamScopes } from "@/tracker/runner/state-families";
import { v2StreamScope } from "@/tracker/v2/state";
import { v3Pool } from "@/tracker/v3/__tests__/fixtures/registry";
import { v4Pool } from "@/tracker/v4/__tests__/fixtures/registry";
import type { FamilyPool } from "@/tracker/whitelist/connector-links";
import type { EffectiveToken, EffectiveWhitelist } from "@/tracker/whitelist/manager";
import { findCandidates, nativeStablePools, poolKey } from "../connectors-probe/candidates";
import { checkpointPrices, sharedCheckpointBlock } from "../connectors-probe/checkpoint";
import { twoSidedDepth, v2Price, type PoolPrice } from "../connectors-probe/depth";
import { applyGate } from "../connectors-probe/gates";
import { hubValues } from "../connectors-probe/hub-values";
import { directDepths, hubLinkDepths, routeDepths, type Route } from "../connectors-probe/routes";
import { appendSaved, loadSaved } from "../connectors-probe/saved";

const address = (byte: string) => `0x${byte.repeat(20)}` as Address;
const WETH = ETHEREUM.wrappedNative.address.toLowerCase() as Address;
const USDC = address("01");
const [T, T2, X, Y, Z, W, D] = [address("aa"), address("ab"), address("bb"), address("cc"), address("dd"), address("ee"), address("ef")];
const MANAGER = stateFamilies("ETH", { v4: true, v3: true }).v4[0]!.poolManager.toLowerCase() as Address;
/** before swap with a returned delta, among others: the hooks rewrite the swap's amounts */
const HOOKS = "0x0000000000000000000000000000000000000fc8" as Address;
const E18 = 10n ** 18n;
/** what comes out of one side as a price moves 2% through constant liquidity, as a share of that side's virtual reserve */
const MOVE = 1 - 1 / 1.00995;

function whitelist(): EffectiveWhitelist {
  const entries: EffectiveToken[] = [
    { address: WETH, role: "hub", sources: ["manual"] },
    { address: USDC, role: "hub", sources: ["manual"], stablecoin: true },
    { address: NATIVE_CURRENCY, role: "hub", sources: ["manual"], aliasOf: WETH },
    { address: T, role: "target", sources: ["cex"] },
    { address: T2, role: "target", sources: ["cex"] },
  ];
  return { tokens: new Map(entries.map((entry) => [entry.address, entry])), denied: new Set([D]) };
}

/** a v2 registry row, its id from `n` */
function v2Pair(a: Address, b: Address, n: number): RegistryRecord {
  const [token0, token1] = a < b ? [a, b] : [b, a];
  return { chain: "ETH", family: "v2", protocol: "uniswap", sourceAddress: address("fa"), poolId: `0x${n.toString(16).padStart(40, "0")}`,
    token0, token1, fee: null, tickSpacing: null, hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null, createdBlock: 1n, source: "logs" };
}

const ids = (pools: readonly FamilyPool[]) => pools.map(({ family, token0, token1 }) => `${family} ${token0.slice(0, 4)}/${token1.slice(0, 4)}`).sort();

describe("the connectors probe's depth", () => {
  it("is 0.985% of a v2 reserve, on either side", () => {
    const price = v2Price(1_000n * E18, 3_000_000n * 10n ** 6n)!;
    expect(Number(twoSidedDepth(price, 1)) / 3_000_000e6).toBeCloseTo(MOVE, 6);
    expect(Number(twoSidedDepth(price, 0)) / 1_000e18).toBeCloseTo(MOVE, 6);
  });

  it("takes a concentrated pool's in-range liquidity across the 2% when its ticks are unknown", () => {
    const price: PoolPrice = { sqrtPriceX96: 2n ** 96n, liquidity: E18 };
    expect(Number(twoSidedDepth(price, 1)) / 1e18).toBeCloseTo(MOVE, 6);
  });

  it("stops counting where the liquidity ends", () => {
    const initialized = [{ tick: -100, liquidityNet: E18 }, { tick: 100, liquidityNet: -E18 }];
    const price: PoolPrice = { sqrtPriceX96: 2n ** 96n, liquidity: E18, ticks: { current: 0, initialized } };
    expect(Number(twoSidedDepth(price, 1)) / 1e18).toBeCloseTo(1 - 1.0001 ** -50, 6);
  });

  it("reads a pool funded on one side only as empty", () => {
    const initialized = [{ tick: 0, liquidityNet: E18 }, { tick: 1_000, liquidityNet: -E18 }];
    const price: PoolPrice = { sqrtPriceX96: 2n ** 96n, liquidity: E18, ticks: { current: 0, initialized } };
    expect(twoSidedDepth(price, 0)).toBe(0n);
    expect(twoSidedDepth(price, 1)).toBe(0n);
  });

  it("gives an empty pair no price", () => {
    expect(v2Price(0n, E18)).toBeUndefined();
    expect(v2Price(E18, 0n)).toBeUndefined();
  });
});

describe("the connectors probe's candidates", () => {
  const records: RegistryRecord[] = [
    v2Pair(T, X, 1), v2Pair(X, WETH, 2),
    // no hub pool: no route
    v3Pool(T, Y),
    // denied
    v2Pair(T, D, 3), v2Pair(D, WETH, 4),
    v2Pair(T, WETH, 5),
    v4Pool(T, Z, { manager: MANAGER }), v4Pool(Z, NATIVE_CURRENCY, { manager: MANAGER }),
    // a pool whose hooks rewrite amounts is not tracked, so it links nothing
    v4Pool(T, W, { manager: MANAGER, hooks: HOOKS }), v4Pool(W, WETH, { manager: MANAGER }),
    v2Pair(T, T2, 6),
    v3Pool(WETH, USDC),
  ];
  const db = openTrackerDb(":memory:");
  migrate(db);
  upsertPools(db, records);
  const candidates = findCandidates(db, ETHEREUM, whitelist());

  it("are tokens one tracked pool from a target and one from a hub, neither listed nor denied", () => {
    expect([...candidates.connectors].sort()).toEqual([X, Z]);
    expect(ids(candidates.targetLinks)).toEqual(["v2 0xaa/0xbb", "v4 0xaa/0xdd"]);
    expect(ids(candidates.hubLinks)).toEqual(["v2 0xbb/0xc0", "v4 0x00/0xdd"]);
  });

  it("come with the target-hub pools followed today, and the native currency's stablecoin pools", () => {
    expect(ids(candidates.direct)).toEqual(["v2 0xaa/0xc0"]);
    expect(ids(nativeStablePools(db, ETHEREUM, whitelist()))).toEqual(["v3 0x01/0xc0"]);
  });
});

/** a v2 pool between two tokens, with its price */
function pair(a: Address, amountA: bigint, b: Address, amountB: bigint): { pool: FamilyPool; price: PoolPrice } {
  const [token0, token1, reserve0, reserve1] = a < b ? [a, b, amountA, amountB] : [b, a, amountB, amountA];
  const poolId = `0x${token0.slice(2, 22)}${token1.slice(2, 22)}` as Address;
  const pool: FamilyPool = { family: "v2", poolId, sourceAddress: address("fa"), protocol: "uniswap", token0, token1, tickSpacing: null, hooks: null, fee: null };
  return { pool, price: v2Price(reserve0, reserve1)! };
}

describe("the connectors probe's routes", () => {
  const list = whitelist();
  // ETH at $3,000: 1,000 WETH against 3,000,000 USDC
  const ethUsdc = pair(WETH, 1_000n * E18, USDC, 3_000_000n * 10n ** 6n);
  // X at 0.001 WETH, $3: 1,000 WETH deep
  const xWeth = pair(X, 1_000_000n * E18, WETH, 1_000n * E18);
  const tX = pair(T, 500n * E18, X, 100_000n * E18);
  const tWeth = pair(T, 10n * E18, WETH, 2n * E18);
  const prices = new Map([ethUsdc, xWeth, tX, tWeth].map(({ pool, price }) => [poolKey(pool), price]));
  const decimals = new Map<Address, number>([[USDC, 6], [WETH, 18]]);
  const { values, nativeUsd } = hubValues(list, decimals, WETH, [ethUsdc.pool], prices);

  it("value the hubs: a stablecoin at a dollar, the native currency by its deepest stablecoin pool", () => {
    expect(nativeUsd!).toBeCloseTo(3_000, 6);
    expect(values.get(USDC)).toBe(1e-6);
    expect(values.get(WETH)! * 1e18).toBeCloseTo(3_000, 6);
    expect(values.get(NATIVE_CURRENCY)).toBe(values.get(WETH)!);
  });

  it("are the shallower of the target's pool with the candidate and the candidate's hub pools", () => {
    const hubLinks = hubLinkDepths([xWeth.pool], prices, list, values);
    expect(hubLinks.get(X)!.depthUsd).toBeCloseTo(1_000 * MOVE * 3_000, 0);
    expect(hubLinks.get(X)!.usdPerRaw * 1e18).toBeCloseTo(3, 6);
    const [route] = routeDepths([tX.pool], prices, list, hubLinks);
    expect(route!.target).toBe(T);
    expect(route!.connector).toBe(X);
    expect(route!.targetLinkUsd).toBeCloseTo(100_000 * MOVE * 3, 0);
    expect(route!.depthUsd).toBe(route!.targetLinkUsd);
    expect(directDepths([tWeth.pool], prices, list, values).get(T)).toBeCloseTo(2 * MOVE * 3_000, 0);
  });
});

describe("the connectors probe's checkpoint", () => {
  const db = openTrackerDb(":memory:");
  migrate(db);
  const older: BlockRef = { number: 10n, hash: `0x${"0a".repeat(32)}` };
  const tWeth = pair(T, 10n * E18, WETH, 2n * E18);
  const inconsistent: FamilyPool = { ...tWeth.pool, family: "v4", poolId: `0x${"77".repeat(32)}`, sourceAddress: MANAGER, fee: 3_000, tickSpacing: 60 };
  const absent = pair(T2, E18, WETH, E18).pool;
  for (const scope of stateStreamScopes("ETH")) {
    const states = new Map<RegistryRecord["poolId"], string>();
    if (scope.family === "v2") states.set(tWeth.pool.poolId, JSON.stringify({ reserve0: String(10n * E18), reserve1: String(2n * E18), blockNumber: "10" }));
    if (scope.family === "v4") states.set(inconsistent.poolId, JSON.stringify({ sqrtPriceX96: String(2n ** 96n), tick: 0, protocolFee: 0, lpFee: 3_000, liquidity: String(E18), blockNumber: "10", inconsistent: true }));
    writeCheckpoint(db, { scope, cursor: older, states, statuses: new Map() });
  }
  writeCheckpoint(db, { scope: v2StreamScope("ETH"), cursor: { number: 11n, hash: `0x${"0b".repeat(32)}` }, states: new Map(), statuses: new Map() });

  it("is the newest block every state stream kept", () => {
    expect(sharedCheckpointBlock(db, ETHEREUM)).toEqual(older);
  });

  it("prices the followed pools it holds, and counts the rest unread", () => {
    const { prices, unread } = checkpointPrices(db, ETHEREUM, [tWeth.pool, inconsistent, absent], older);
    expect([...prices]).toEqual([[poolKey(tWeth.pool), tWeth.price]]);
    expect(unread).toBe(2);
  });
});

describe("the connectors probe's saved prices", () => {
  it("come back as written, unpriced pools included, and only at their own block", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "connectors-probe-")), "prices.jsonl");
    const at: BlockRef = { number: 10n, hash: `0x${"0a".repeat(32)}` };
    const banded: PoolPrice = { sqrtPriceX96: 2n ** 96n, liquidity: E18, ticks: { current: 5, initialized: [{ tick: -60, liquidityNet: -E18 }] } };
    const flat: PoolPrice = { sqrtPriceX96: 3n * 2n ** 96n, liquidity: 7n };
    expect((await loadSaved(path, at)).size).toBe(0);
    await appendSaved(path, [["v4:a:1", banded], ["v2:b:2", null]]);
    await appendSaved(path, [["v3:c:3", flat]]);
    expect([...await loadSaved(path, at)]).toEqual([["v4:a:1", banded], ["v2:b:2", null], ["v3:c:3", flat]]);
    await expect(loadSaved(path, { ...at, number: 11n })).rejects.toThrow("another block");
  });
});

describe("the connectors probe's gate", () => {
  const route = (target: Address, connector: Address, depthUsd: number, hubLinkUsd: number): Route =>
    ({ target, connector, targetLinkUsd: depthUsd, hubLinkUsd, depthUsd: Math.min(depthUsd, hubLinkUsd) });
  const routes = [
    route(T, X, 50_000, 100_000), route(T, Y, 20_000, 100_000), route(T, Z, 90_000, 2_000),
    route(T2, X, 3_000, 100_000),
  ];

  it("admits candidates whose hub pools pass the floor, the K deepest routes per target", () => {
    const outcome = applyGate(routes, new Map([[T, 500], [T2, 1_000_000]]), { floorUsd: 10_000, perTarget: 1 });
    expect([...outcome.connectors]).toEqual([X]);
    expect(outcome.targets).toBe(2);
    // T2's own pools are deep, and T's best route passes the floor
    expect(outcome.helped).toBe(1);
  });

  it("keeps more per target as K grows, and fewer as the floor rises", () => {
    expect([...applyGate(routes, new Map(), { floorUsd: 1_000, perTarget: 3 }).connectors].sort()).toEqual([X, Y, Z].sort());
    expect(applyGate(routes, new Map(), { floorUsd: 200_000, perTarget: 3 }).targets).toBe(0);
  });
});
