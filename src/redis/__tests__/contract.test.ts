import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOKEN_ROLES } from "@/sources/types";
import {
  MAX_POOL_BANS, MAX_TOKEN_BANS, WIRE_TOKEN_ROLES, bansKey, changesKey, epochKey, headKey, headMatch, parseBanList, parseChange, parseEpoch, parseHead,
  parsePool, parseTokenTable, parseTokenTableRev, poolKey, poolMatch, tokensKey, tokensRevKey,
} from "../contract";

const TOKEN = `0x${"ab".repeat(20)}`;
const tokenBan = { address: TOKEN, reason: "refuses-transfers", block: 26_610_649, note: "transfer(0) reverts for every sender" };
const v2Ban = { stream: "v2", id: `0x${"8c".repeat(20)}`, token: `0x${"a0".repeat(20)}`, reason: "token-refuses-pool", block: 26_610_649, note: "isBlacklisted(pair)" };
const algebraBan = { ...v2Ban, stream: "algebra", id: `0x${"9d".repeat(20)}` };
const v4Ban = { ...v2Ban, stream: `v4:0x${"44".repeat(20)}`, id: `0x${"1b".repeat(32)}` };
const banList = { v: 1, complete: true, tokens: [tokenBan], pools: [v2Ban, algebraBan, v4Ban] };

const token = { address: "0x01", decimals: 18, symbol: null };
const base = { v: 1, chain: "ETH", stream: "v2", id: "0xaa", protocol: "uniswap", token0: token, token1: token, block: 9 };
const v2 = { ...base, family: "v2", factory: "0xfa", reserve0: "1", reserve1: "2", feeBps: 30 };
const solidly = { ...base, protocol: "aerodrome", family: "solidly", factory: "0xfa", reserve0: "1", reserve1: "2", stable: true, feeBps: 5 };
const solidlyV1 = { ...base, chain: "ARBITRUM", protocol: "ramses", family: "solidly-v1", factory: "0xfa", reserve0: "1", reserve1: "2", stable: true, feeBps: 5 };
const camelot = { ...base, chain: "ARBITRUM", protocol: "camelot", family: "camelot", factory: "0xfa", reserve0: "1", reserve1: "2", stable: false, fee0: 300, fee1: 500 };
const ticks = { sqrtPriceX96: "1", tick: -5, liquidity: "0", tickSpacing: 60, band: { lower: -120, upper: 120 }, ticks: [[-60, "-7"]] };
const v3 = { ...base, ...ticks, stream: "v3", family: "v3", factory: "0xfa", fee: 3000 };
const algebra = { ...base, ...ticks, chain: "ARBITRUM", protocol: "camelot-v3", stream: "algebra", family: "algebra", factory: "0xfa", feeZto: 100, feeOtz: 250, tickStepMode: "raw-bitmap" };
const algebraCompressed = { ...algebra, chain: "POLYGON", protocol: "quickswap-v3", tickStepMode: "compressed" };
const v4 = { ...base, ...ticks, stream: "v4:0xma", family: "v4", poolManager: "0xma", hooks: "0x0000000000000000000000000000000000000000", lpFee: 3000, protocolFee: 0 };

describe("dex:v3 contract", () => {
  it("imports nothing, so a consumer can copy it", () => {
    expect(readFileSync(join(import.meta.dir, "../contract.ts"), "utf8")).not.toMatch(/^import /m);
  });

  it("names its keys", () => {
    expect(epochKey("ETH")).toBe("dex:v3:epoch:ETH");
    expect(changesKey("ETH")).toBe("dex:v3:changes:ETH");
    expect(headKey("ETH", "v2")).toBe("dex:v3:head:ETH:v2");
    expect(poolKey("ETH", "v4:0xma", "0xaa")).toBe("dex:v3:pool:ETH:v4:0xma:0xaa");
    expect(poolMatch("ETH")).toBe("dex:v3:pool:ETH:*");
    expect(tokensKey("ETH")).toBe("dex:v3:tokens:ETH");
    expect(tokensRevKey("ETH")).toBe("dex:v3:tokens-rev:ETH");
    // a scan of the heads would take the table for a stream; one of the pools, for a pool
    for (const key of [tokensKey("ETH"), tokensRevKey("ETH")]) {
      for (const pattern of [headMatch("ETH"), poolMatch("ETH")]) expect(new Bun.Glob(pattern).match(key)).toBe(false);
    }
  });

  it("reads each family's record back", () => {
    for (const record of [v2, solidly, solidlyV1, camelot, v3, algebra, algebraCompressed, v4]) expect(parsePool(JSON.stringify(record))).toEqual(record as never);
  });

  it("refuses solidly, solidly-v1, and camelot records without their curve or fees", () => {
    for (const value of [
      { ...solidly, stable: undefined }, { ...solidly, stable: 1 }, { ...solidly, feeBps: "5" }, { ...solidly, reserve1: undefined },
      { ...solidlyV1, stable: undefined }, { ...solidlyV1, feeBps: undefined },
      { ...camelot, stable: undefined }, { ...camelot, fee0: undefined }, { ...camelot, fee1: "500" },
    ]) {
      expect(parsePool(JSON.stringify(value))).toBeNull();
    }
  });

  it("refuses what is missing, foreign or malformed", () => {
    const refused: unknown[] = [
      null, "x", [], { ...v2, v: 2 }, { ...v2, reserve0: 1 }, { ...v2, reserve0: "-1" }, { ...v2, reserve0: "0x1" }, { ...v2, feeBps: undefined },
      { ...v2, token0: { address: "0x01" } }, { ...v2, family: "v5" }, { ...v3, fee: undefined }, { ...v3, band: undefined }, { ...v3, ticks: undefined },
      { ...v4, protocolFee: undefined }, { ...v4, sqrtPriceX96: undefined }, { ...v4, hooks: undefined },
      { ...algebra, feeZto: undefined }, { ...algebra, feeOtz: "250" }, { ...algebra, tickStepMode: "unknown" },
    ];
    for (const value of refused) expect(parsePool(JSON.stringify(value))).toBeNull();
    expect(parsePool(null)).toBeNull();
    expect(parsePool("{")).toBeNull();
  });

  it("reads epochs, heads and changes, and refuses others", () => {
    const head = { v: 1, epoch: 5, stream: "v2", block: 9, hash: "0x01", blockTime: null, publishedAt: 7, pools: 3 };
    expect(parseHead(JSON.stringify(head))).toEqual(head);
    expect(parseHead(JSON.stringify({ ...head, epoch: undefined }))).toBeNull();
    expect(parseEpoch(JSON.stringify({ v: 1, epoch: 5, startedAt: 5 }))).toEqual({ v: 1, epoch: 5, startedAt: 5 });
    expect(parseEpoch(JSON.stringify({ v: 2, epoch: 5, startedAt: 5 }))).toBeNull();
    const step = { v: 1, epoch: 5, seq: 1, kind: "step", stream: "v2", block: 9, changed: ["0xaa"], removed: [] };
    expect(parseChange(JSON.stringify(step))).toEqual(step as never);
    expect(parseChange(JSON.stringify({ v: 1, epoch: 5, seq: 0, kind: "reset" }))).toEqual({ v: 1, epoch: 5, seq: 0, kind: "reset" });
    for (const value of [{ ...step, seq: undefined }, { ...step, changed: undefined }, { ...step, kind: "other" }]) expect(parseChange(JSON.stringify(value))).toBeNull();
  });

  it("reads a token table and its marker, and refuses a table with one bad entry", () => {
    const hub = { address: "0x01", role: "hub", stablecoin: true, aliasOf: null };
    const native = { address: "0x0000000000000000000000000000000000000000", role: "hub", stablecoin: false, aliasOf: "0x02" };
    const table = { v: 1, epoch: 5, rev: 2, tokens: [native, hub] };
    expect(parseTokenTable(JSON.stringify(table))).toEqual(table as never);
    expect(parseTokenTable(JSON.stringify({ ...table, tokens: [] }))).toEqual({ ...table, tokens: [] });
    const refused: unknown[] = [
      { ...table, v: 2 }, { ...table, epoch: undefined }, { ...table, rev: undefined }, { ...table, tokens: undefined },
      { ...table, tokens: [hub, { ...hub, role: "deny" }] }, { ...table, tokens: [{ ...hub, stablecoin: undefined }] },
      { ...table, tokens: [{ ...hub, aliasOf: undefined }] }, { ...table, tokens: [{ ...hub, address: 1 }] }, { ...table, tokens: [null] },
    ];
    for (const value of refused) expect(parseTokenTable(JSON.stringify(value))).toBeNull();
    expect(parseTokenTable(null)).toBeNull();
    expect(parseTokenTableRev(JSON.stringify({ v: 1, epoch: 5, rev: 2 }))).toEqual({ v: 1, epoch: 5, rev: 2 });
    for (const value of [{ v: 2, epoch: 5, rev: 2 }, { v: 1, epoch: 5 }, { v: 1, rev: 2 }]) expect(parseTokenTableRev(JSON.stringify(value))).toBeNull();
  });

  it("names the whitelist's roles but deny: a denied token has no pools", () => {
    expect([...WIRE_TOKEN_ROLES]).toEqual(TOKEN_ROLES.filter((role) => role !== "deny"));
  });

  it("names the ban list's key outside the keys a new epoch deletes", () => {
    expect(bansKey("ETH")).toBe("dex:v3:bans:ETH");
    for (const pattern of [headMatch("ETH"), poolMatch("ETH")]) expect(new Bun.Glob(pattern).match(bansKey("ETH"))).toBe(false);
    for (const key of [tokensKey("ETH"), tokensRevKey("ETH"), epochKey("ETH"), changesKey("ETH")]) expect(bansKey("ETH")).not.toBe(key);
  });

  it("reads a ban list, an empty one included", () => {
    expect(parseBanList(JSON.stringify(banList))).toEqual({ list: banList } as never);
    const none = { v: 1, complete: true, tokens: [], pools: [] };
    expect(parseBanList(JSON.stringify(none))).toEqual({ list: none } as never);
    const noNotes = { ...banList, tokens: [{ ...tokenBan, note: undefined }], pools: [{ ...v2Ban, note: undefined }] };
    expect("list" in parseBanList(JSON.stringify(noNotes))).toBe(true);
  });

  it("refuses a whole ban list for one bad entry, and says why", () => {
    const refused: [unknown, string][] = [
      [{ ...banList, v: 2 }, "contract version"],
      [{ ...banList, complete: false }, "complete"],
      [{ ...banList, complete: undefined }, "complete"],
      [{ ...banList, pools: undefined }, "arrays"],
      [{ ...banList, tokens: [tokenBan, null] }, "lowercase address"],
      [{ ...banList, tokens: [{ ...tokenBan, address: TOKEN.toUpperCase() }] }, "lowercase address"],
      [{ ...banList, tokens: [{ ...tokenBan, address: "0x0000000000000000000000000000000000000000" }] }, "native currency"],
      [{ ...banList, tokens: [{ ...tokenBan, reason: "disliked" }] }, "unknown reason"],
      [{ ...banList, tokens: [{ ...tokenBan, block: -1 }] }, "block"],
      [{ ...banList, tokens: [{ ...tokenBan, block: "9" }] }, "block"],
      [{ ...banList, tokens: [{ ...tokenBan, note: 5 }] }, "note"],
      [{ ...banList, tokens: [tokenBan, tokenBan] }, "banned twice"],
      [{ ...banList, pools: [{ ...v2Ban, stream: "v5" }] }, "unknown stream"],
      [{ ...banList, pools: [{ ...v2Ban, stream: "v4:0xma" }] }, "unknown stream"],
      [{ ...banList, pools: [{ ...v2Ban, id: v4Ban.id }] }, "pool id of v2"],
      [{ ...banList, pools: [{ ...v4Ban, id: v2Ban.id }] }, "pool id of v4"],
      [{ ...banList, pools: [{ ...v2Ban, id: v2Ban.id.toUpperCase() }] }, "pool id of v2"],
      [{ ...banList, pools: [{ ...v2Ban, token: undefined }] }, "token that refuses"],
      [{ ...banList, pools: [{ ...v2Ban, token: "0x0000000000000000000000000000000000000000" }] }, "token that refuses"],
      [{ ...banList, pools: [{ ...v2Ban, reason: "refuses-transfers" }] }, "unknown reason"],
      [{ ...banList, pools: [{ ...v2Ban, block: 1.5 }] }, "block"],
      [{ ...banList, pools: [v2Ban, v2Ban] }, "banned twice"],
      [{ ...banList, tokens: Array.from({ length: MAX_TOKEN_BANS + 1 }, (_, i) => ({ ...tokenBan, address: `0x${i.toString(16).padStart(40, "0")}` })) }, "token bans"],
      [{ ...banList, pools: Array.from({ length: MAX_POOL_BANS + 1 }, (_, i) => ({ ...v2Ban, id: `0x${i.toString(16).padStart(40, "0")}` })) }, "pool bans"],
    ];
    for (const [value, why] of refused) expect(parseBanList(JSON.stringify(value))).toEqual({ problem: expect.stringContaining(why) });
    expect(parseBanList(null)).toEqual({ problem: expect.any(String) });
    expect(parseBanList("{")).toEqual({ problem: expect.any(String) });
  });

  it("takes the same pool id on two streams as two bans", () => {
    const v3Ban = { ...v2Ban, stream: "v3" };
    expect("list" in parseBanList(JSON.stringify({ ...banList, pools: [v2Ban, v3Ban] }))).toBe(true);
  });
});
