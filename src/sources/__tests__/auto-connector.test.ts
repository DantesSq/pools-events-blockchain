import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import type { ChainConfig } from "@/chains/types";
import { NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb, type TrackerDb } from "@/tracker/db/open";
import { listPoolsByTokens, listPoolsTouching, tokensOnMorePoolsThan, upsertPools } from "@/tracker/db/repositories/pools";
import type { RegistryRecord } from "@/tracker/discovery/types";
import { stateFamilies } from "@/tracker/runner/state-families";
import { selectEligible, trackedTokens } from "@/tracker/v2/selection";
import { selectV4Eligible } from "@/tracker/v4/selection";
import { v4Pool } from "@/tracker/v4/__tests__/fixtures/registry";
import { connectorLinks, withConnectors } from "@/tracker/whitelist/connector-links";
import { createWhitelistManager, type EffectiveWhitelist, type WhitelistConfig, type WhitelistManager } from "@/tracker/whitelist/manager";
import { AutoConnectorSource } from "../auto-connector";
import { AUTO_CONNECTOR_SOURCE_ID, type TokenEntry, type TokenSource } from "../types";

const address = (byte: string) => `0x${byte.repeat(20)}` as Address;
const WETH = ETHEREUM.wrappedNative.address.toLowerCase() as Address;
const USDC = address("01");
const [T, T2, T3, X, Y, Z, V, W, F, K, N, D] =
  ["aa", "ab", "ac", "bb", "cc", "dd", "ee", "e1", "f1", "f2", "f3", "ef"].map(address) as [Address, Address, Address, Address, Address, Address, Address, Address, Address, Address, Address, Address];
const MANAGER = stateFamilies("ETH", { v4: true, v3: true }).v4[0]!.poolManager.toLowerCase() as Address;
/** before swap with a returned delta, among others: the hooks rewrite the swap's amounts */
const HOOKS = "0x0000000000000000000000000000000000000fc8" as Address;
const DAY = 86_400_000;
const quiet = { info() {}, warn() {}, error() {} };

let pairs = 0;
/** a v2 registry row with an id of its own */
function v2Pair(a: Address, b: Address): RegistryRecord {
  const [token0, token1] = a < b ? [a, b] : [b, a];
  pairs += 1;
  return { chain: "ETH", family: "v2", protocol: "uniswap", sourceAddress: address("fa"), poolId: `0x${pairs.toString(16).padStart(40, "0")}`,
    token0, token1, fee: null, tickSpacing: null, hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null, createdBlock: 1n, source: "logs" };
}

const TX = v2Pair(T, X);
const X_WETH = v2Pair(X, WETH);
const TV = v4Pool(T, V, { manager: MANAGER });
const V_ETH = v4Pool(V, NATIVE_CURRENCY, { manager: MANAGER });
const T_T2 = v2Pair(T, T2);
const records: RegistryRecord[] = [
  TX, X_WETH, TV, V_ETH,
  // one hop only: Y is one pool from a connector, not from a target
  v2Pair(X, Y), v2Pair(Y, WETH),
  // a hub never expands: Z pairs with hubs only
  v2Pair(Z, WETH), v2Pair(Z, USDC),
  // denied
  v2Pair(T, D), v2Pair(D, WETH),
  // a target already
  T_T2, v2Pair(T2, WETH),
  // a pool not tracked links nothing: a 50% fee, hooks that rewrite amounts
  v4Pool(T, F, { manager: MANAGER, fee: 500_000, tickSpacing: 200 }), v4Pool(F, NATIVE_CURRENCY, { manager: MANAGER }),
  v4Pool(T, K, { manager: MANAGER, hooks: HOOKS }), v4Pool(K, WETH, { manager: MANAGER }),
  // the connector of a second target
  v2Pair(T3, W), v2Pair(W, USDC),
];

function source(id: string, entries: TokenEntry[]): TokenSource {
  return { id, refreshMs: 60_000, fetch: async () => [...entries] };
}

/** manual hubs and one denied token, three targets from a second source, and the connectors worked out from both */
function setup(clock = { now: 0 }) {
  const db = openTrackerDb(":memory:");
  migrate(db);
  upsertPools(db, records);
  const listed: WhitelistConfig = {
    chain: "ETH", wrappedNative: WETH, gracePeriodMs: DAY, massRemovalThreshold: 1,
    sources: { manual: { enabled: true }, targets: { enabled: true } },
  };
  const connectors = new AutoConnectorSource(db, ETHEREUM, listed);
  const targets: TokenEntry[] = [T, T2, T3].map((address) => ({ chain: "ETH", address, role: "target" }));
  const manager = createWhitelistManager({
    db, log: quiet, now: () => clock.now,
    config: { ...listed, sources: { ...listed.sources, [AUTO_CONNECTOR_SOURCE_ID]: { enabled: true, massRemovalThreshold: 1 } } },
    sources: [
      source("manual", [
        { chain: "ETH", address: WETH, role: "hub" },
        { chain: "ETH", address: USDC, role: "hub", meta: { stablecoin: true } },
        { chain: "ETH", address: D, role: "deny" },
      ]),
      source("targets", targets),
      connectors,
    ],
  });
  return { db, manager, connectors, targets, clock, listed };
}

async function refreshAll(manager: WhitelistManager) {
  for (const id of ["manual", "targets", AUTO_CONNECTOR_SOURCE_ID]) await manager.refresh(id);
}

function connectorsOf(manager: WhitelistManager): Address[] {
  return [...manager.effective().tokens.values()].filter(({ role }) => role === "connector").map(({ address }) => address).sort();
}

async function listedConnectors(connectors: AutoConnectorSource): Promise<Address[]> {
  return (await connectors.fetch()).map(({ address }) => address).sort();
}

/** what the source works the connectors out from: the other sources' tokens, its own left out */
function listedWhitelist({ db, listed }: Pick<ReturnType<typeof setup>, "db" | "listed">): EffectiveWhitelist {
  return createWhitelistManager({ db, log: quiet, config: listed, sources: [] }).effective();
}

/** T is on 6 of the registry's pools, X on 3, T2, V and W on 2, T3 on 1 */
function cappedAt(connectorMaxPoolsPerToken: number): ChainConfig {
  return { ...ETHEREUM, connectorMaxPoolsPerToken };
}

function v2Tracked(db: TrackerDb, manager: WhitelistManager) {
  const tokens = trackedTokens(manager.effective());
  return selectEligible(listPoolsByTokens(db, { chain: "ETH", family: "v2" }, tokens), tokens);
}

function v4Tracked(db: TrackerDb, manager: WhitelistManager) {
  const whitelist = manager.effective();
  return selectV4Eligible(listPoolsByTokens(db, { chain: "ETH", family: "v4" }, whitelist.tokens.keys()), whitelist, MANAGER);
}

describe("who a token's pools reach", () => {
  it("lists each pool of the family with either token in the set once, a pool with both included", () => {
    const { db } = setup();
    const pairsOf = (tokens: Address[]) => listPoolsTouching(db, { chain: "ETH", family: "v2" }, tokens).map(({ token0, token1 }) => `${token0.slice(2, 4)}/${token1.slice(2, 4)}`).sort();
    expect(pairsOf([T, T2])).toEqual(["aa/ab", "aa/bb", "aa/ef", "ab/c0"]);
    expect(pairsOf([X])).toEqual(["aa/bb", "bb/c0", "bb/cc"]);
    expect(listPoolsTouching(db, { chain: "ETH", family: "v4" }, [V]).map(({ poolId }) => poolId).sort()).toEqual([TV.poolId, V_ETH.poolId].sort());
  });

  it("names the tokens on more pools than a limit, every family counted and both sides", () => {
    const { db } = setup();
    // WETH as the chain file spells it: the registry's addresses are lowercase
    expect(tokensOnMorePoolsThan(db, "ETH", [T, X, V, T3, ETHEREUM.wrappedNative.address], 2).sort()).toEqual([T, X, WETH].sort());
    expect(tokensOnMorePoolsThan(db, "ETH", [T, X, V, T3], 6)).toEqual([]);
    expect(tokensOnMorePoolsThan(db, "ETH", [T, X, V, T3], 5)).toEqual([T]);
  });
});

describe("the auto-connector source", () => {
  it("makes every token one tracked pool from a target and one from a hub a connector, and its pools are tracked", async () => {
    const s = setup();
    await refreshAll(s.manager);
    expect(connectorsOf(s.manager)).toEqual([X, V, W].sort());
    expect([...v2Tracked(s.db, s.manager)]).toEqual(expect.arrayContaining([TX.poolId, X_WETH.poolId]));
    expect([...v4Tracked(s.db, s.manager).keys()]).toEqual(expect.arrayContaining([TV.poolId, V_ETH.poolId]));
  });

  it("reads the pools from the registry's file when the chain keeps it apart, and the other sources' tokens from the tracker's (D82)", async () => {
    const s = setup();
    await refreshAll(s.manager);
    // the tracker's file keeps the whitelist and no pool; the registry's has every pool and no whitelist
    const registry = openTrackerDb(":memory:");
    migrate(registry);
    upsertPools(registry, records);
    s.db.query("DELETE FROM pools").run();
    expect(await listedConnectors(new AutoConnectorSource(s.db, ETHEREUM, s.listed))).toEqual([]);
    expect(await listedConnectors(new AutoConnectorSource(s.db, ETHEREUM, s.listed, undefined, registry))).toEqual([X, V, W].sort());
  });

  it("goes one hop only: a connector makes no other, even once applied", async () => {
    const s = setup();
    await refreshAll(s.manager);
    await s.manager.refresh(AUTO_CONNECTOR_SOURCE_ID);
    expect(await listedConnectors(s.connectors)).toEqual([X, V, W].sort());
    expect(s.manager.effective().tokens.has(Y)).toBe(false);
  });

  it("never expands a hub, and never makes a denied token, a target or a hub a connector", async () => {
    const s = setup();
    await refreshAll(s.manager);
    const whitelist = s.manager.effective();
    expect(whitelist.tokens.has(Z)).toBe(false);
    expect(whitelist.tokens.has(D)).toBe(false);
    expect(whitelist.tokens.get(T2)).toMatchObject({ role: "target", sources: ["targets"] });
    expect(whitelist.tokens.get(WETH)).toMatchObject({ role: "hub", sources: ["manual"] });
  });

  it("takes no link through a pool with a fee of 50% or more, nor through a v4 pool whose hooks rewrite amounts", async () => {
    const s = setup();
    await refreshAll(s.manager);
    expect(s.manager.effective().tokens.has(F)).toBe(false);
    expect(s.manager.effective().tokens.has(K)).toBe(false);
  });

  it("makes a new registry pool's token a connector at the next refresh", async () => {
    const s = setup();
    await refreshAll(s.manager);
    upsertPools(s.db, [v2Pair(T, N), v2Pair(N, USDC)]);
    expect(s.manager.effective().tokens.has(N)).toBe(false);
    await s.manager.refresh(AUTO_CONNECTOR_SOURCE_ID);
    expect(s.manager.effective().tokens.get(N)).toMatchObject({ role: "connector", sources: [AUTO_CONNECTOR_SOURCE_ID] });
  });

  it("drops a connector a grace period after its target left, which has a grace period of its own", async () => {
    const s = setup();
    await refreshAll(s.manager);
    s.targets.splice(s.targets.findIndex(({ address }) => address === T3), 1);
    await refreshAll(s.manager);
    expect(await listedConnectors(s.connectors)).toEqual([X, V, W].sort());
    s.clock.now = DAY;
    await refreshAll(s.manager);
    expect(s.manager.effective().tokens.has(T3)).toBe(false);
    expect(await listedConnectors(s.connectors)).toEqual([X, V].sort());
    expect(connectorsOf(s.manager)).toEqual([X, V, W].sort());
    s.clock.now = 2 * DAY;
    await refreshAll(s.manager);
    expect(connectorsOf(s.manager)).toEqual([X, V].sort());
  });

  it("takes no link through a pool of the ban list, on either side of the connector (D65)", async () => {
    const s = setup();
    await refreshAll(s.manager);
    const without = (stream: string, poolId: string) =>
      listedConnectors(new AutoConnectorSource(s.db, ETHEREUM, s.listed, { pools: (asked) => new Set(asked === stream ? [poolId] : []) }));
    expect(await without("v2", TX.poolId)).toEqual([V, W].sort());
    expect(await without("v2", X_WETH.poolId)).toEqual([V, W].sort());
    expect(await without(`v4:${MANAGER}`, V_ETH.poolId)).toEqual([X, W].sort());
    // a ban names its stream: the same id on another one is another pool
    expect(await without("v3", TX.poolId)).toEqual([X, V, W].sort());
  });

  it("does not search a target on more pools than the chain's cap, which stays tracked through its pools with listed tokens (D81)", async () => {
    const s = setup();
    await refreshAll(s.manager);
    const whitelist = listedWhitelist(s);
    const links = connectorLinks(s.db, cappedAt(5), whitelist);
    expect([...links.connectors]).toEqual([W]);
    expect(links.unsearched).toEqual([T]);
    const tokens = trackedTokens(withConnectors(whitelist, links.connectors));
    const tracked = selectEligible(listPoolsByTokens(s.db, { chain: "ETH", family: "v2" }, tokens), tokens);
    expect(tracked.has(T_T2.poolId)).toBe(true);
    expect(tracked.has(TX.poolId)).toBe(false);
  });

  it("makes no connector of a token on more pools than the cap, and searches one on exactly that many (D81)", async () => {
    const s = setup();
    await refreshAll(s.manager);
    const whitelist = listedWhitelist(s);
    const atTheCap = connectorLinks(s.db, cappedAt(6), whitelist);
    expect([...atTheCap.connectors].sort()).toEqual([X, V, W].sort());
    expect(atTheCap.unsearched).toEqual([]);
    // T3's one pool is searched and reaches W, which is on two
    const tight = connectorLinks(s.db, cappedAt(1), whitelist);
    expect([...tight.connectors]).toEqual([]);
    expect(tight.unsearched).toEqual([T, T2, W]);
    expect(connectorLinks(s.db, ETHEREUM, whitelist).unsearched).toEqual([]);
  });

  it("makes no connector of a token the ban list denies (D65)", async () => {
    const s = setup();
    await refreshAll(s.manager);
    const withBans: WhitelistConfig = { ...s.listed, sources: { ...s.listed.sources, bans: { enabled: true, gracePeriodMs: 0, acceptsEmpty: true } } };
    const bans = createWhitelistManager({ db: s.db, log: quiet, config: withBans, sources: [source("bans", [{ chain: "ETH", address: X, role: "deny" }])] });
    expect((await bans.refresh("bans")).status).toBe("applied");
    expect(await listedConnectors(new AutoConnectorSource(s.db, ETHEREUM, withBans))).toEqual([V, W].sort());
  });
});
