import { describe, expect, it } from "bun:test";
import { toHex, type Address } from "viem";
import { NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { listTokens, storeTokens } from "../../db/repositories/tokens";
import { branch, chainHarness } from "../../state/__tests__/fixtures/chain";
import { TokenCatalog } from "..";

const token = (n: number): Address => toHex(n, { size: 20 });
const tokens = (count: number) => Array.from({ length: count }, (_, i) => token(i + 1));
const chain = branch(12);
const at = chain[12]!;

/** every token answers 18 and TOKEN but the `silent` ones; `refuse` makes that request fail, counted from 1 */
function setup(silent: ReadonlySet<Address> = new Set(), refuse?: number) {
  const db = openTrackerDb(":memory:");
  migrate(db);
  const t = chainHarness(chain, { maxMulticallCalls: 256 });
  let request = 0;
  t.onMulticall((query) => {
    request++;
    // both endpoints refuse it
    if (refuse !== undefined && (request === refuse || request === refuse + 1)) throw new Error("rate limit");
    return query.contracts.map(({ address, functionName }) => silent.has(address)
      ? { status: "failure", error: new Error("execution reverted") }
      : { status: "success", result: functionName === "decimals" ? 18 : "TOKEN" });
  });
  return { ...t, db, catalog: () => new TokenCatalog({ db, pool: t.pool, config: t.config }) };
}

describe("token catalog", () => {
  it("reads each token once and knows it after a restart", async () => {
    const t = setup();
    const first = t.catalog();
    expect(await first.update([token(1), token(2)], at)).toEqual({ found: 2, unreadable: 0 });
    expect(first.get(token(1))).toEqual({ decimals: 18, symbol: "TOKEN" });
    expect(await first.update([token(1), token(2), token(3)], at)).toEqual({ found: 1, unreadable: 0 });
    const asked = t.multicallCalls.length;
    const second = t.catalog();
    expect(await second.update(tokens(3), at)).toEqual({ found: 0, unreadable: 0 });
    expect(second.get(token(3))).toEqual({ decimals: 18, symbol: "TOKEN" });
    expect(t.multicallCalls.length).toBe(asked);
  });

  it("takes the native currency from its wrapped token and never asks for it", async () => {
    const t = setup();
    const catalog = t.catalog();
    expect(await catalog.update([NATIVE_CURRENCY], at)).toEqual({ found: 0, unreadable: 0 });
    expect(catalog.get(NATIVE_CURRENCY)).toEqual({ decimals: 18, symbol: "WETH" });
    expect(t.multicallCalls).toEqual([]);
    expect(listTokens(t.db, "ETH").size).toBe(0);
  });

  it("does not ask an unreadable token again until the next start", async () => {
    const t = setup(new Set([token(2)]));
    const first = t.catalog();
    expect(await first.update([token(1), token(2)], at)).toEqual({ found: 1, unreadable: 1 });
    expect(first.unreadable).toEqual([token(2)]);
    expect(first.get(token(2))).toBeUndefined();
    const asked = t.multicallCalls.length;
    expect(await first.update([token(1), token(2)], at)).toEqual({ found: 0, unreadable: 0 });
    expect(t.multicallCalls.length).toBe(asked);
    expect(await t.catalog().update([token(1), token(2)], at)).toEqual({ found: 0, unreadable: 1 });
  });

  it("keeps what it read before a request that failed, and reads the rest next time", async () => {
    const t = setup(new Set(), 2);
    const catalog = t.catalog();
    await expect(catalog.update(tokens(300), at)).rejects.toMatchObject({ kind: "rate-limited" });
    expect(listTokens(t.db, "ETH").size).toBe(128);
    expect(catalog.unreadable).toEqual([]);
    expect(await catalog.update(tokens(300), at)).toEqual({ found: 172, unreadable: 0 });
    expect(catalog.size).toBe(301);
  });
});

describe("stored tokens", () => {
  it("belong to one chain, and storing them again leaves their trust columns alone", () => {
    const { db } = setup();
    storeTokens(db, "ETH", new Map([[token(1), { decimals: 18, symbol: null }]]));
    db.query("UPDATE tokens SET is_restricted = 1 WHERE address = ?").run(token(1));
    storeTokens(db, "ETH", new Map([[token(1), { decimals: 6, symbol: "USDC" }]]));
    expect(listTokens(db, "ETH")).toEqual(new Map([[token(1), { decimals: 6, symbol: "USDC" }]]));
    expect(listTokens(db, "BASE").size).toBe(0);
    expect(db.query("SELECT is_restricted FROM tokens").get()).toEqual({ is_restricted: 1 });
  });

  it("leaves out a row whose decimals were never read", () => {
    const { db } = setup();
    db.query("INSERT INTO tokens (chain, address, is_restricted) VALUES ('ETH', ?, 1)").run(token(1));
    expect(listTokens(db, "ETH").size).toBe(0);
  });
});
