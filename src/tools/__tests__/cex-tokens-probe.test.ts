import { describe, expect, it } from "bun:test";
import { zeroAddress, type Address } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { resolveV3Venue } from "@/pools/v3/protocols/registry";
import { resolveV4Venue } from "@/pools/v4/protocols/registry";
import { cexTokenEntries, parseCexTokens } from "@/sources/cex/parse";
import { chainRow } from "@/sources/cex/__fixtures__/rows";
import { BINANCE_SOURCE_ID, CEX_SOURCE_ID, type TokenEntry } from "@/sources/types";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb } from "@/tracker/db/open";
import { upsertPools } from "@/tracker/db/repositories/pools";
import { applySourceRefresh } from "@/tracker/db/repositories/whitelist";
import type { RegistryRecord } from "@/tracker/discovery/types";
import { countSelectedPools, probe, storedWhitelist, whitelistOf } from "../cex-tokens-probe";

const lower = (address: Address) => address.toLowerCase() as Address;
const WETH = lower(ETHEREUM.wrappedNative.address);
const A: Address = `0x${"aa".repeat(20)}`;
const B: Address = `0x${"bb".repeat(20)}`;
const v3Factory = lower(resolveV3Venue("uniswap", "ETH").deployment.factory);
const poolManager = lower(resolveV4Venue("uniswap", "ETH").deployment.poolManager);

const manual: TokenEntry[] = [{ chain: "ETH", address: WETH, role: "hub", symbol: "WETH" }];
const targets = (...addresses: Address[]): TokenEntry[] => addresses.map((address) => ({ chain: "ETH", address, role: "target" }));

function pool(family: RegistryRecord["family"], id: string, token0: Address, token1: Address, hooks: Address = zeroAddress): RegistryRecord {
  const v2 = family === "v2";
  return {
    chain: "ETH", family, protocol: "uniswap", sourceAddress: v2 ? `0x${"f2".repeat(20)}` : family === "v3" ? v3Factory : poolManager,
    poolId: `0x${id.repeat(family === "v4" ? 32 : 20)}`, token0, token1, fee: v2 ? null : 3_000, tickSpacing: v2 ? null : 60,
    hooks: family === "v4" ? hooks : null, hookFlags: null, isDynamicFee: null, hookClass: null, createdBlock: 1n, source: "logs",
  };
}

/** Per family one pool A/WETH and one B/WETH; v4 also A against the native currency, and a hooked pool never tracked. */
function registry() {
  const db = openTrackerDb(":memory:");
  migrate(db);
  upsertPools(db, [
    pool("v2", "21", A, WETH), pool("v2", "22", B, WETH),
    pool("v3", "31", A, WETH), pool("v3", "32", B, WETH),
    pool("v4", "41", A, WETH), pool("v4", "42", B, WETH), pool("v4", "43", zeroAddress, A), pool("v4", "44", A, WETH, `0x${"cc".repeat(20)}`),
  ]);
  return db;
}

describe("cex tokens probe", () => {
  it("counts, per family, the pools the tracker's own rules select", async () => {
    const db = registry();
    const onlyA = await whitelistOf(ETHEREUM, new Map([["manual", manual], [CEX_SOURCE_ID, targets(A)]]));
    expect(countSelectedPools(db, ETHEREUM, onlyA)).toEqual({ v2: 1, v3: 1, v4: 2 });
    const both = await whitelistOf(ETHEREUM, new Map([["manual", manual], [CEX_SOURCE_ID, targets(A, B)]]));
    expect(countSelectedPools(db, ETHEREUM, both)).toEqual({ v2: 2, v3: 2, v4: 3 });
    db.close();
  });

  it("counts no v3 or v4 pool on a chain that registers neither", async () => {
    const db = registry();
    const bsc = { ...ETHEREUM, chain: "BSC" as const };
    const whitelist = await whitelistOf(bsc, new Map([["manual", [{ ...manual[0]!, chain: "BSC" as const }]]]));
    expect(countSelectedPools(db, bsc, whitelist)).toEqual({ v2: 0, v3: 0, v4: 0 });
    db.close();
  });

  it("refuses a list the tracker's manager would not apply", async () => {
    const checksummed = targets("0x44108f0223A3C3028F5Fe7AEC7f9bb2E66beF82F");
    await expect(whitelistOf(ETHEREUM, new Map([[CEX_SOURCE_ID, checksummed]]))).rejects.toThrow("cex list was not applied");
  });

  it("builds a list the manager accepts out of cex's rows", async () => {
    const { tokens } = parseCexTokens([chainRow("Gate:A", [{ chain: "ETH", contractAddress: `0x${"AA".repeat(20)}` }])], "ETH");
    const whitelist = await whitelistOf(ETHEREUM, new Map([[CEX_SOURCE_ID, cexTokenEntries(tokens, "ETH")]]));
    expect([...whitelist.tokens.keys()]).toEqual([A]);
  });

  it("reports today's set beside cex's, by how many venues list a token", async () => {
    const db = registry();
    const now = Date.now();
    applySourceRefresh(db, { chain: "ETH", source: "manual", entries: manual, now, gracePeriodMs: 0 });
    applySourceRefresh(db, { chain: "ETH", source: BINANCE_SOURCE_ID, entries: targets(A), now, gracePeriodMs: 0 });
    expect(storedWhitelist(db, ETHEREUM, [BINANCE_SOURCE_ID]).tokens.has(A)).toBe(true);
    const cex = parseCexTokens([
      chainRow("Gate:A", [{ chain: "ETH", contractAddress: A }]), chainRow("XT:A", [{ chain: "ETH", contractAddress: A }]),
      chainRow("Gate:B", [{ chain: "ETH", contractAddress: B }]),
    ], "ETH");
    const lines = (await probe(db, ETHEREUM, cex)).map((line) => line.trim().split(/\s{2,}/));
    expect(lines[0]![0]).toContain("2 tokens from 2 venues, 1 of them tracked today");
    expect(lines.find(([label]) => label === "today (manual + Binance)")!.slice(2)).toEqual(["1", "1", "2"]);
    expect(lines.find(([label]) => label === "manual + cex, 1+ venues")!.slice(2)).toEqual(["2", "2", "3"]);
    expect(lines.find(([label]) => label === "manual + cex, 2+ venues")!.slice(2)).toEqual(["1", "1", "2"]);
    expect(lines.some(([label]) => label === "manual + cex, 3+ venues")).toBe(false);
    db.close();
  });
});
