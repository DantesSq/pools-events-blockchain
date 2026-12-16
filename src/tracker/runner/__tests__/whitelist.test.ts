import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { Address } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import fixture from "@/sources/binance/__fixtures__/coin-list.json";
import { BanList } from "@/sources/bans";
import { bridgeTokensKey } from "@/sources/bridges/read";
import { FakeRedis } from "@/sources/cex/__fixtures__/fake-redis";
import { RECORDED_ROWS } from "@/sources/cex/__fixtures__/rows";
import { migrate } from "../../db/migrate";
import { openTrackerDb, type TrackerDb } from "../../db/open";
import { upsertPools } from "../../db/repositories/pools";
import { listWhitelistRows } from "../../db/repositories/whitelist";
import type { RegistryRecord } from "../../discovery/types";
import type { WhitelistManager } from "../../whitelist/manager";
import { startWhitelist } from "../whitelist";

const WETH = ETHEREUM.wrappedNative.address.toLowerCase() as Address;
// coins of the recorded Binance answer with a contract on ETH
const BINANCE_ON_ETH: Address[] = ["0xfab99fcf605fd8f4593edb70a43ba56542777777", "0xce24439f2d9c6a2289f741120fe202248b666666",
  "0xb8c77482e45f1f44de1745f52c74426c631bdd52", "0x2b915b505c017abb1547aa5ab355fbe69865cc6d"];
// the recorded cex rows' tokens on ETH; ACX is in the manual list too
const ACX: Address = "0x44108f0223a3c3028f5fe7aec7f9bb2e66bef82f";
const REKT: Address = "0x4f8b986ecffe7bed5dbeb2b49310fb00ca85a539";
const CONNECTOR: Address = "0x1111111111111111111111111111111111111111";
const BANNED: Address = "0x2222222222222222222222222222222222222222";
const BANNED_LINK: Address = "0x3333333333333333333333333333333333333333";
const BRIDGED: Address = "0xbdf43ecadc5cef51b7d1772f722e40596bc1788b";

function database() {
  const db = openTrackerDb(":memory:");
  migrate(db);
  return db;
}

function v2Pair(a: Address, b: Address, n: number): RegistryRecord {
  const [token0, token1] = a < b ? [a, b] : [b, a];
  return { chain: "ETH", family: "v2", protocol: "uniswap", sourceAddress: "0xfafafafafafafafafafafafafafafafafafafafa", poolId: `0x${n.toString(16).padStart(40, "0")}`,
    token0, token1, fee: null, tickSpacing: null, hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null, createdBlock: 1n, source: "logs" };
}

/** a ban list that answers these tokens and v2 pairs (by their number), or has no key when `list` is null */
function bans(db: TrackerDb, list: { tokens: Address[]; pools: number[] } | null): BanList {
  const value = list && {
    v: 1, complete: true,
    tokens: list.tokens.map((address) => ({ address, reason: "refuses-transfers", block: 1 })),
    pools: list.pools.map((n) => ({ stream: "v2", id: `0x${n.toString(16).padStart(40, "0")}`, token: ACX, reason: "token-refuses-pool", block: 1 })),
  };
  return new BanList({ db, chain: "ETH", read: async () => (value ? JSON.stringify(value) : null) });
}

/** the bridge list of ETH, as the cex Redis holds it beside cex's own rows */
function bridgeRow(...addresses: Address[]) {
  const tokens = addresses.map((address) => ({ address, symbol: "TKN", sources: ["layerzero"] }));
  return { key: bridgeTokensKey("ETH"), value: JSON.stringify({ v: 1, at: 1, chain: "ETH", tokens }) };
}

function listedBy(manager: WhitelistManager, source: string): Address[] {
  return [...manager.effective().tokens.values()].filter((token) => token.sources.includes(source)).map((token) => token.address);
}

describe("runner whitelist", () => {
  const ambientUrl = process.env.CEX_REDIS_URL;
  const servers: FakeRedis[] = [];
  afterEach(() => {
    mock.restore();
    for (const server of servers.splice(0)) server.stop();
    if (ambientUrl === undefined) delete process.env.CEX_REDIS_URL;
    else process.env.CEX_REDIS_URL = ambientUrl;
  });

  /** the real manual list of ETH, and Binance answered from the recorded fixture */
  async function start(options: { cexTargets?: boolean; binanceTargets?: boolean; bridgeTargets?: boolean; connectors?: boolean; banList?: BanList } = {}, db = database()) {
    spyOn(console, "info").mockImplementation(() => {});
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json(fixture.response)) as unknown as typeof fetch);
    const manager = await startWhitelist(db, ETHEREUM, { cexTargets: false, binanceTargets: false, bridgeTargets: false, connectors: false, ...options });
    manager.stop();
    return { db, manager, fetched, warned };
  }

  function serveCex(...args: ConstructorParameters<typeof FakeRedis>) {
    const server = new FakeRedis(...args);
    servers.push(server);
    process.env.CEX_REDIS_URL = server.url;
    return server;
  }

  it("applies only the manual list by default and asks neither Binance nor cex", async () => {
    const cex = serveCex(RECORDED_ROWS);
    const t = await start();
    expect(t.manager.effective().tokens.get(WETH)).toMatchObject({ role: "hub", sources: ["manual"] });
    expect([...listedBy(t.manager, "binance"), ...listedBy(t.manager, "cex")]).toEqual([]);
    expect(t.fetched).not.toHaveBeenCalled();
    expect(cex.commands).toEqual([]);
  });

  it("with Binance targets, applies that list too before the first step", async () => {
    const t = await start({ binanceTargets: true });
    expect(t.manager.effective().tokens.get(WETH)).toMatchObject({ role: "hub", sources: ["manual"] });
    expect(listedBy(t.manager, "binance").sort()).toEqual([...BINANCE_ON_ETH].sort());
  });

  it("ignores Binance rows of an earlier run when the flag is off", async () => {
    const first = await start({ binanceTargets: true });
    expect(listWhitelistRows(first.db, "ETH", "binance")).toHaveLength(BINANCE_ON_ETH.length);
    mock.restore();
    const second = await start({}, first.db);
    expect(listWhitelistRows(second.db, "ETH", "binance")).toHaveLength(BINANCE_ON_ETH.length);
    expect(listedBy(second.manager, "binance")).toEqual([]);
  });

  it("with CEX targets, applies cex's tokens before the first step, in place of Binance's of an earlier run", async () => {
    const { db } = await start({ binanceTargets: true });
    mock.restore();
    serveCex(RECORDED_ROWS);
    const t = await start({ cexTargets: true }, db);
    expect(listedBy(t.manager, "cex")).toEqual([ACX, REKT]);
    expect(listedBy(t.manager, "binance")).toEqual([]);
    expect(t.manager.effective().tokens.get(ACX)).toMatchObject({ role: "target", sources: ["cex", "manual"] });
    expect(t.fetched).not.toHaveBeenCalled();
    expect(t.warned).not.toHaveBeenCalled();
  });

  it("starts with the stored CEX tokens when cex cannot be read or answers none, and says so", async () => {
    serveCex(RECORDED_ROWS);
    const { db } = await start({ cexTargets: true });
    for (const [rows, mode, status] of [[RECORDED_ROWS, "refuseReads", "failed"], [[], "answers", "empty"]] as const) {
      mock.restore();
      serveCex(rows, mode);
      const t = await start({ cexTargets: true }, db);
      expect(listedBy(t.manager, "cex")).toEqual([ACX, REKT]);
      expect(t.warned.mock.calls.map(([line]) => line)).toContain(`[whitelist] cex: the first read was ${status}, starting with the 2 tokens stored before`);
    }
  });

  it("with bridge targets, applies the bridges' tokens before the first step, alone and beside cex's", async () => {
    serveCex([...RECORDED_ROWS, bridgeRow(REKT, BRIDGED)]);
    const alone = await start({ bridgeTargets: true });
    expect(listedBy(alone.manager, "bridges")).toEqual([REKT, BRIDGED]);
    expect(listedBy(alone.manager, "cex")).toEqual([]);
    expect(alone.warned.mock.calls.filter(([line]) => String(line).includes("bridges"))).toEqual([]);
    mock.restore();
    const both = await start({ cexTargets: true, bridgeTargets: true });
    expect(both.manager.effective().tokens.get(BRIDGED)).toMatchObject({ role: "target", sources: ["bridges"] });
    expect(both.manager.effective().tokens.get(REKT)).toMatchObject({ role: "target", sources: ["bridges", "cex"] });
  });

  it("starts without bridge tokens when their first read fails and none are stored, and says so", async () => {
    serveCex(RECORDED_ROWS);
    const t = await start({ cexTargets: true, bridgeTargets: true });
    expect(listedBy(t.manager, "bridges")).toEqual([]);
    expect(listedBy(t.manager, "cex")).toEqual([ACX, REKT]);
    expect(t.warned.mock.calls.map(([line]) => line)).toContain("[whitelist] bridges: refresh failed, keeping the last known good set");
    mock.restore();
    serveCex([], "refuseReads");
    const unreachable = await start({ bridgeTargets: true });
    expect(unreachable.manager.effective().tokens.get(WETH)).toMatchObject({ role: "hub" });
  });

  it("keeps the stored bridge tokens when the list is gone, and ignores them without the flag", async () => {
    serveCex([bridgeRow(BRIDGED)]);
    const { db } = await start({ bridgeTargets: true });
    mock.restore();
    serveCex([]);
    const gone = await start({ bridgeTargets: true }, db);
    expect(listedBy(gone.manager, "bridges")).toEqual([BRIDGED]);
    mock.restore();
    const off = await start({}, db);
    expect(listedBy(off.manager, "bridges")).toEqual([]);
  });

  it("makes connectors from the bridge tokens too", async () => {
    const db = database();
    upsertPools(db, [v2Pair(BRIDGED, CONNECTOR, 1), v2Pair(CONNECTOR, WETH, 2)]);
    serveCex([bridgeRow(BRIDGED)]);
    const t = await start({ bridgeTargets: true, connectors: true }, db);
    expect(listedBy(t.manager, "auto-connector")).toEqual([CONNECTOR]);
  });

  it("with connectors, works them out from the lists applied before them, before the first step", async () => {
    const db = database();
    upsertPools(db, [v2Pair(ACX, CONNECTOR, 1), v2Pair(CONNECTOR, WETH, 2)]);
    const without = await start({}, db);
    expect(without.manager.effective().tokens.has(CONNECTOR)).toBe(false);
    mock.restore();
    const t = await start({ connectors: true }, db);
    expect(t.manager.effective().tokens.get(CONNECTOR)).toMatchObject({ role: "connector", sources: ["auto-connector"] });
  });

  it("with a ban list, denies its tokens and takes no connector through its pools, before the first step", async () => {
    const db = database();
    upsertPools(db, [v2Pair(ACX, CONNECTOR, 1), v2Pair(CONNECTOR, WETH, 2), v2Pair(ACX, BANNED_LINK, 3), v2Pair(BANNED_LINK, WETH, 4), v2Pair(ACX, BANNED, 5), v2Pair(BANNED, WETH, 6)]);
    const banList = bans(db, { tokens: [BANNED, WETH], pools: [3] });
    const t = await start({ connectors: true, banList }, db);
    expect(listedBy(t.manager, "auto-connector")).toEqual([CONNECTOR]);
    expect(t.manager.effective().denied.has(BANNED)).toBe(true);
    // a ban never takes a hub
    expect(t.manager.effective().tokens.get(WETH)).toMatchObject({ role: "hub" });
    expect([...banList.pools("v2")]).toEqual([v2Pair(ACX, BANNED_LINK, 3).poolId]);
  });

  it("starts when the ban list cannot be read, with the bans stored before, and ignores them without the flag", async () => {
    const db = database();
    upsertPools(db, [v2Pair(ACX, CONNECTOR, 1), v2Pair(CONNECTOR, WETH, 2), v2Pair(ACX, BANNED, 5), v2Pair(BANNED, WETH, 6)]);
    await start({ connectors: true, banList: bans(db, { tokens: [BANNED], pools: [1] }) }, db);
    mock.restore();
    const unread = bans(db, null);
    const t = await start({ connectors: true, banList: unread }, db);
    expect(listedBy(t.manager, "auto-connector")).toEqual([]);
    expect(t.manager.effective().denied.has(BANNED)).toBe(true);
    expect(unread.pools("v2").size).toBe(1);
    expect(t.warned.mock.calls.map(([line]) => line)).toContain("[whitelist] bans: refresh failed, keeping the last known good set");
    mock.restore();
    const off = await start({ connectors: true }, db);
    expect(listedBy(off.manager, "auto-connector").sort()).toEqual([CONNECTOR, BANNED].sort());
  });

  it("refuses to start when cex cannot be read or answers none and no CEX token is stored", async () => {
    serveCex(RECORDED_ROWS, "refuseReads");
    await expect(start({ cexTargets: true })).rejects.toThrow("No CEX tokens for ETH: the first read was failed and none are stored");
    mock.restore();
    serveCex([]);
    await expect(start({ cexTargets: true })).rejects.toThrow("the first read was empty and none are stored");
  });
});
