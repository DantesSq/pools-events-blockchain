import { describe, expect, it } from "bun:test";
import { bansKey, type WireBanList } from "@/redis/contract";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb, type TrackerDb } from "@/tracker/db/open";
import { listPoolBans, replacePoolBans } from "@/tracker/db/repositories/pool-bans";
import { BanList } from "../bans";
import { BANS_SOURCE_ID } from "../types";

const TOKEN = `0x${"d2".repeat(20)}`;
const USDC = `0x${"a0".repeat(20)}`;
const KAG = `0x${"56".repeat(20)}`;
const MANAGER = `0x${"44".repeat(20)}`;
const PAIR = { stream: "v2", id: `0x${"8c".repeat(20)}`, token: USDC, reason: "token-refuses-pool", block: 100, note: "isBlacklisted(pair)" } as const;
const OTHER_PAIR = { stream: "v2", id: `0x${"3b".repeat(20)}`, token: KAG, reason: "token-refuses-pool", block: 101 } as const;
const V4_POOL = { stream: `v4:${MANAGER}`, id: `0x${"1b".repeat(32)}`, token: KAG, reason: "token-refuses-pool", block: 102 } as const;
const LIST: WireBanList = {
  v: 1, complete: true,
  tokens: [{ address: TOKEN, reason: "refuses-transfers", block: 99, note: "transfer(0) reverts" }],
  pools: [PAIR, OTHER_PAIR, V4_POOL],
};

/** a ban list whose next answer the test sets: a list, null for no key, text as it is, or an error to throw */
function setup(db: TrackerDb = database()) {
  const state: { next: WireBanList | string | null | Error; now: number } = { next: LIST, now: 1_000 };
  const logged: string[] = [];
  const bans = new BanList({
    db, chain: "ETH", now: () => state.now, log: { info: (line: string) => logged.push(line) },
    read: async () => {
      if (state.next instanceof Error) throw state.next;
      return state.next === null || typeof state.next === "string" ? state.next : JSON.stringify(state.next);
    },
  });
  return { db, bans, state, logged };
}

function database(): TrackerDb {
  const db = openTrackerDb(":memory:");
  migrate(db);
  return db;
}

describe("the ban list as a source (D65)", () => {
  it("gives its tokens as deny entries with their evidence, and holds its pools by stream", async () => {
    const { bans, db } = setup();
    expect(bans.id).toBe(BANS_SOURCE_ID);
    expect(await bans.fetch()).toEqual([{ chain: "ETH", address: TOKEN as never, role: "deny", meta: { reason: "refuses-transfers", block: 99, note: "transfer(0) reverts" } }]);
    expect([...bans.pools("v2")].sort()).toEqual([OTHER_PAIR.id, PAIR.id]);
    expect([...bans.pools(`v4:${MANAGER}`)]).toEqual([V4_POOL.id]);
    expect(bans.pools("v3").size).toBe(0);
    expect(listPoolBans(db, "ETH")).toEqual([OTHER_PAIR, PAIR, V4_POOL]);
  });

  it("changes nothing when there is no list, or one it cannot take, and says which", async () => {
    const { bans, db, state } = setup();
    await bans.fetch();
    state.next = null;
    await expect(bans.fetch()).rejects.toThrow(`no ban list at ${bansKey("ETH")}`);
    state.next = JSON.stringify({ ...LIST, complete: false });
    await expect(bans.fetch()).rejects.toThrow("ban list refused: `complete` is not true");
    state.next = JSON.stringify({ ...LIST, pools: [{ ...PAIR, id: "0xAB" }] });
    await expect(bans.fetch()).rejects.toThrow("ban list refused: not a lowercase pool id of v2");
    state.next = new Error("dex Redis: no answer within 10000 ms");
    await expect(bans.fetch()).rejects.toThrow("no answer");
    expect(bans.pools("v2").size).toBe(2);
    expect(listPoolBans(db, "ETH")).toHaveLength(3);
  });

  it("lifts a pool the next list leaves out, and every ban with an empty list", async () => {
    const { bans, db, state } = setup();
    await bans.fetch();
    state.next = { ...LIST, pools: [PAIR] };
    await bans.fetch();
    expect([...bans.pools("v2")]).toEqual([PAIR.id]);
    expect(bans.pools(`v4:${MANAGER}`).size).toBe(0);
    expect(listPoolBans(db, "ETH")).toEqual([PAIR]);
    state.next = { v: 1, complete: true, tokens: [], pools: [] };
    expect(await bans.fetch()).toEqual([]);
    expect(bans.pools("v2").size).toBe(0);
    expect(listPoolBans(db, "ETH")).toEqual([]);
  });

  it("holds the stored pools from the start, before any read", async () => {
    const first = setup();
    await first.bans.fetch();
    const restarted = setup(first.db);
    restarted.state.next = null;
    expect([...restarted.bans.pools("v2")].sort()).toEqual([OTHER_PAIR.id, PAIR.id]);
    await expect(restarted.bans.fetch()).rejects.toThrow("no ban list");
    expect([...restarted.bans.pools(`v4:${MANAGER}`)]).toEqual([V4_POOL.id]);
  });

  it("reports its counts when they change, not on every read", async () => {
    const { bans, state, logged } = setup();
    await bans.fetch();
    await bans.fetch();
    state.next = { ...LIST, pools: [PAIR] };
    await bans.fetch();
    expect(logged).toEqual(["[bans] ETH: 1 banned tokens, 3 banned pools", "[bans] ETH: 1 banned tokens, 1 banned pools"]);
  });
});

describe("stored pool bans", () => {
  it("replaces one chain's bans and leaves another's, keeping when a ban that stays was first seen", () => {
    const db = database();
    replacePoolBans(db, "ETH", [PAIR, OTHER_PAIR], 1_000);
    replacePoolBans(db, "BSC", [PAIR], 1_000);
    replacePoolBans(db, "ETH", [{ ...PAIR, block: 200, note: undefined }, V4_POOL], 2_000);
    expect(listPoolBans(db, "ETH")).toEqual([{ stream: PAIR.stream, id: PAIR.id, token: PAIR.token, reason: PAIR.reason, block: 200 }, V4_POOL]);
    expect(listPoolBans(db, "BSC")).toEqual([PAIR]);
    const seen = db.query<{ pool_id: string; first_seen: number }, []>("SELECT pool_id, first_seen FROM pool_bans WHERE chain = 'ETH' ORDER BY first_seen").all();
    expect(seen).toEqual([{ pool_id: PAIR.id, first_seen: 1_000 }, { pool_id: V4_POOL.id, first_seen: 2_000 }]);
  });
});
