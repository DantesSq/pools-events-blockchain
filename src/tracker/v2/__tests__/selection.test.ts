import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { listPoolsByTokens } from "../../db/repositories/pools";
import type { RegistryRecord } from "../../discovery/types";
import { HeadTracker } from "../../logs/head-tracker";
import type { TrackedStatus } from "../../state/types";
import type { PoolId } from "../../state/undo-journal";
import { branch, chainHarness } from "../../state/__tests__/fixtures/chain";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { planMembership } from "../../state/plan-membership";
import { RegistryPools } from "../../state/registry-pools";
import { selectEligible, trackedTokens, updateTrackedPairs } from "../selection";
import { createV2Poller, createV2Stream } from "../state";
import { DAI, FACTORY, SCAM, TGT, USDC, WETH, record, registryDb, whitelist } from "./fixtures/pairs";

const registry = [record(TGT, WETH), record(TGT, USDC), record(WETH, USDC), record(TGT, DAI), record(TGT, SCAM), record(DAI, USDC)];
const ids = (...records: RegistryRecord[]) => records.map((r) => r.poolId).sort();
const hubsAndTarget = whitelist([[WETH, "hub"], [USDC, "hub"], [TGT, "target"]]);

describe("registry pools by token set", () => {
  it("returns the pools whose both tokens are in the set, regardless of address case", () => {
    const rows = listPoolsByTokens(registryDb(registry), { chain: "ETH", family: "v2" }, [WETH, USDC.toUpperCase().replace("0X", "0x") as Address, TGT]);
    expect(rows.map((row) => row.poolId).sort()).toEqual(ids(record(TGT, WETH), record(TGT, USDC), record(WETH, USDC)));
    expect(rows[0]).toMatchObject({ sourceAddress: FACTORY, protocol: "uniswap", fee: null });
  });

  it("answers nothing for an empty set or another chain", () => {
    expect(listPoolsByTokens(registryDb(registry), { chain: "ETH", family: "v2" }, [])).toEqual([]);
    expect(listPoolsByTokens(registryDb(registry), { chain: "BSC", family: "v2" }, [WETH, USDC])).toEqual([]);
  });
});

describe("eligibility and membership plan", () => {
  it("excludes the native alias from S and keeps hub/hub pairs", () => {
    const s = trackedTokens(hubsAndTarget);
    expect(s).toEqual(new Set([WETH, USDC, TGT]));
    expect([...selectEligible(registry, s)].sort()).toEqual(ids(record(TGT, WETH), record(TGT, USDC), record(WETH, USDC)));
  });

  it("a connector brings its target and hub pairs; a denied or unknown counterparty brings nothing", () => {
    const s = trackedTokens(whitelist([[WETH, "hub"], [USDC, "hub"], [TGT, "target"], [DAI, "connector"]]));
    const eligible = selectEligible(registry, s);
    expect(eligible.has(record(TGT, DAI).poolId)).toBe(true);
    expect(eligible.has(record(DAI, USDC).poolId)).toBe(true);
    expect(eligible.has(record(TGT, SCAM).poolId)).toBe(false);
  });

  it("leaves out a pair of the ban list (D65)", () => {
    const banned = new Set([record(TGT, WETH).poolId]);
    expect([...selectEligible(registry, trackedTokens(hubsAndTarget), banned)].sort()).toEqual(ids(record(TGT, USDC), record(WETH, USDC)));
  });

  it("plans admits for new eligible pools and evicts for pools no longer eligible", () => {
    const tracked = new Map<PoolId, TrackedStatus>([["0x01", "synced"], ["0x02", "synced"]]);
    expect(planMembership(tracked, new Set(["0x02", "0x03"]))).toEqual({ admit: ["0x03"], evict: ["0x01"], resync: [] });
  });

  it("re-reads resyncing pools still eligible and evicts resyncing pools that are not", () => {
    const tracked = new Map<PoolId, TrackedStatus>([["0x01", "resyncing"], ["0x02", "resyncing"], ["0x04", "synced"]]);
    expect(planMembership(tracked, new Set(["0x02", "0x03", "0x04"]))).toEqual({ admit: ["0x03"], evict: ["0x01"], resync: ["0x02"] });
  });
});

/** a v2 stream at block 9 of a 12-block chain with its poller; every registry pair answers getReserves */
function running() {
  const chain = branch(12);
  const t = chainHarness(chain);
  const tracker = new HeadTracker({ pool: t.pool, config: t.config });
  const stream = createV2Stream({ chain: "ETH", reorgDepth: t.config.reorgDepth, initial: { cursor: chain[9]!, states: new Map() } });
  t.onLogs(() => []);
  for (const r of registry) t.reserves.set(r.poolId, [1n, 2n, 0n]);
  const db = registryDb(registry);
  // one for every update, as the workflow holds it
  return { t, db, registry: new RegistryPools({ registry: db, scope: { chain: "ETH", family: "v2" } }), stream,
    poller: createV2Poller({ pool: t.pool, tracker, config: t.config, stream }) };
}

function update(x: ReturnType<typeof running>, effective: EffectiveWhitelist = hubsAndTarget, banned?: ReadonlySet<string>) {
  return updateTrackedPairs({ registry: x.registry, pool: x.t.pool, config: x.t.config, whitelist: effective, stream: x.stream, poller: x.poller, banned });
}

function tracked(x: ReturnType<typeof running>) {
  return [...x.stream.statuses().keys()].sort();
}

describe("updating the tracked pairs of a running stream", () => {
  it("admits every eligible pair at the cursor, then follows the whitelist in both directions", async () => {
    const x = running();
    await x.poller.poll(); await x.poller.poll();
    expect(await update(x)).toEqual({ admitted: 3, resynced: 0, evicted: 0, failed: [], eligible: 3 });
    expect(tracked(x)).toEqual(ids(record(TGT, WETH), record(TGT, USDC), record(WETH, USDC)));
    expect(x.stream.getState(record(TGT, WETH).poolId)).toEqual({ reserve0: 1n, reserve1: 2n, blockNumber: 12n });

    const withoutTarget = whitelist([[WETH, "hub"], [USDC, "hub"], [DAI, "connector"]]);
    expect(await update(x, withoutTarget)).toEqual({ admitted: 1, resynced: 0, evicted: 2, failed: [], eligible: 2 });
    expect(tracked(x)).toEqual(ids(record(WETH, USDC), record(DAI, USDC)));
  });

  it("evicts a pair the ban list names, though both its tokens are listed, and admits it again once the ban is lifted (D65)", async () => {
    const x = running();
    await x.poller.poll(); await x.poller.poll();
    await update(x);
    const banned = new Set([record(TGT, USDC).poolId]);
    expect(await update(x, hubsAndTarget, banned)).toEqual({ admitted: 0, resynced: 0, evicted: 1, failed: [], eligible: 2 });
    expect(tracked(x)).toEqual(ids(record(TGT, WETH), record(WETH, USDC)));
    expect(await update(x, hubsAndTarget, new Set())).toEqual({ admitted: 1, resynced: 0, evicted: 0, failed: [], eligible: 3 });
    expect(tracked(x)).toEqual(ids(record(TGT, WETH), record(TGT, USDC), record(WETH, USDC)));
  });

  it("reports pairs whose reserves could not be read and leaves them out until the next update", async () => {
    const x = running();
    await x.poller.poll(); await x.poller.poll();
    x.t.reserves.delete(record(TGT, USDC).poolId);
    expect(await update(x)).toEqual({ admitted: 2, resynced: 0, evicted: 0, failed: [record(TGT, USDC).poolId], eligible: 3 });
    x.t.reserves.set(record(TGT, USDC).poolId, [5n, 6n, 0n]);
    expect(await update(x)).toEqual({ admitted: 1, resynced: 0, evicted: 0, failed: [], eligible: 3 });
    expect(x.stream.getState(record(TGT, USDC).poolId)).toEqual({ reserve0: 5n, reserve1: 6n, blockNumber: 12n });
  });

  it("is a no-op when the stream already matches, spending no requests", async () => {
    const x = running();
    await x.poller.poll(); await x.poller.poll();
    await update(x);
    const before = x.t.multicallCalls.length;
    expect(await update(x)).toEqual({ admitted: 0, resynced: 0, evicted: 0, failed: [], eligible: 3 });
    expect(x.t.multicallCalls.length).toBe(before);
  });

  it("re-reads resyncing pairs in the admit batch; a failed re-read stays resyncing", async () => {
    const x = running();
    await x.poller.poll(); await x.poller.poll();
    await update(x);
    const [stale, unreadable] = [record(TGT, WETH).poolId, record(TGT, USDC).poolId];
    x.stream.markResyncing([stale, unreadable]);
    x.t.reserves.set(stale, [7n, 8n, 0n]);
    x.t.reserves.delete(unreadable);
    const before = x.t.multicallCalls.length;
    expect(await update(x)).toEqual({ admitted: 0, resynced: 1, evicted: 0, failed: [unreadable], eligible: 3 });
    expect(x.t.multicallCalls.slice(before).map(({ contracts }) => contracts)).toEqual([2]);
    expect(x.stream.getState(stale)).toEqual({ reserve0: 7n, reserve1: 8n, blockNumber: 12n });
    expect(x.stream.getStatus(stale)).toBe("synced");
    expect(x.stream.getStatus(unreadable)).toBe("resyncing");
  });
});
