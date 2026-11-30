import { afterEach, describe, expect, it } from "bun:test";
import { zeroAddress } from "viem";
import { CexTokenSource } from "../cex";
import { FakeRedis } from "../cex/__fixtures__/fake-redis";
import { chainRow, RECORDED_AT, RECORDED_ROWS } from "../cex/__fixtures__/rows";
import { cexTokenEntries, parseCexTokens } from "../cex/parse";
import { readCexChainRows } from "../cex/read";

const ACX = "0x44108f0223a3c3028f5fe7aec7f9bb2e66bef82f";
const REKT = "0x4f8b986ecffe7bed5dbeb2b49310fb00ca85a539";
const REKT_ON_BASE = "0x8972ab69d499b5537a31576725f0af8f67203d38";
const ETH_ON_BSC = "0x2170ed0880ac9a755fd29b2688956bd959f933f8";
const K_OLD = "0x010700ab046dd8e92b0e3587842080df36364ed3";

describe("cex chain rows", () => {
  it("lists each contract once with the venues that list it, whatever their casing and deposit state", () => {
    expect(parseCexTokens(RECORDED_ROWS, "ETH").tokens).toEqual([
      { address: ACX, symbol: "ACX", venues: ["Bitget", "Gate"] },
      { address: REKT, symbol: "$REKT", venues: ["Bitget"] },
    ]);
  });

  it("reads only the networks cex resolved to the asked chain", () => {
    expect(parseCexTokens(RECORDED_ROWS, "BSC").tokens.map(({ address }) => address)).toEqual([ETH_ON_BSC, REKT]);
    expect(parseCexTokens(RECORDED_ROWS, "BASE").tokens.map(({ address }) => address)).toEqual([REKT_ON_BASE]);
    // the symbol keeps its own underscore: the key splits on the first one
    expect(parseCexTokens(RECORDED_ROWS, "ARBITRUM").tokens).toEqual([{ address: K_OLD, symbol: "K_OLD", venues: ["Gate"] }]);
    expect(parseCexTokens(RECORDED_ROWS, "ROBINHOOD").tokens).toEqual([]);
  });

  it("counts per venue what it skipped, and leaves retired venues out", () => {
    const { venues, retiredRows, malformedRows } = parseCexTokens(RECORDED_ROWS, "ETH");
    expect(Object.fromEntries(venues)).toEqual({
      Bitget: { assets: 4, tokens: 2, noContract: 0, badAddress: 2, lastChangeAt: RECORDED_AT },
      Gate: { assets: 3, tokens: 1, noContract: 0, badAddress: 1, lastChangeAt: RECORDED_AT },
      HTX: { assets: 1, tokens: 0, noContract: 0, badAddress: 0, lastChangeAt: RECORDED_AT },
      KuCoin: { assets: 1, tokens: 0, noContract: 1, badAddress: 0, lastChangeAt: RECORDED_AT },
    });
    expect({ retiredRows, malformedRows }).toEqual({ retiredRows: 1, malformedRows: 0 });
  });

  it("refuses the native currency's address, which would make it a target of its own", () => {
    const { tokens, venues } = parseCexTokens([chainRow("Gate:ETH", [{ chain: "ETH", contractAddress: zeroAddress }])], "ETH");
    expect(tokens).toEqual([]);
    expect(venues.get("Gate")).toMatchObject({ badAddress: 1 });
  });

  it("drops a delisted asset, which cex keeps as a row with no networks", () => {
    const { tokens, venues } = parseCexTokens([chainRow("Gate:ACX", []), chainRow("XT:ACX", [{ chain: "ETH", contractAddress: ACX }])], "ETH");
    expect(tokens).toEqual([{ address: ACX, symbol: "ACX", venues: ["XT"] }]);
    expect(venues.get("Gate")).toMatchObject({ assets: 0, tokens: 0 });
  });

  it("gives the same answer whatever order the rows come in", () => {
    const rows = [chainRow("XT:OLDNAME", [{ chain: "ETH", contractAddress: ACX }]), ...RECORDED_ROWS];
    expect(parseCexTokens(rows.toReversed(), "ETH")).toEqual(parseCexTokens(rows, "ETH"));
    expect(parseCexTokens(rows, "ETH").tokens[0]).toEqual({ address: ACX, symbol: "ACX", venues: ["Bitget", "Gate", "XT"] });
  });

  it("skips a few malformed rows and a key gone since the scan, and throws when most are malformed", () => {
    const good = chainRow("Gate:ACX", [{ chain: "ETH", contractAddress: ACX }]);
    const gone = { key: "cex:v2:chain:Gate_GONE", value: null };
    const junk = { key: "cex:v2:chain:Gate_X", value: "not json" };
    const unnamed = { ...good, key: "cex:v2:chain:Gate" };
    const noNetworks = chainRow("Gate:Y", undefined);
    expect(parseCexTokens([good, gone, junk], "ETH")).toMatchObject({ tokens: [{ address: ACX }], malformedRows: 1 });
    expect(() => parseCexTokens([good, junk, unnamed], "ETH")).toThrow("2 of 3 are malformed");
    expect(() => parseCexTokens([noNetworks], "ETH")).toThrow("1 of 1 are malformed");
  });

  it("ignores a network that is not an object", () => {
    expect(parseCexTokens([chainRow("Gate:ACX", [null, 7, { chain: "ETH", contractAddress: ACX }])], "ETH").tokens).toHaveLength(1);
  });

  it("turns tokens into targets that carry their venues", () => {
    expect(cexTokenEntries([{ address: ACX, symbol: "ACX", venues: ["Bitget", "Gate"] }], "ETH")).toEqual([
      { chain: "ETH", address: ACX, role: "target", symbol: "ACX", meta: { venues: ["Bitget", "Gate"] } },
    ]);
  });
});

describe("cex token source, over a real client", () => {
  const servers: FakeRedis[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.stop(); });

  function serve(...args: ConstructorParameters<typeof FakeRedis>) {
    const server = new FakeRedis(...args);
    servers.push(server);
    return server;
  }

  it("is the ten-minute source named cex", () => {
    expect(new CexTokenSource("redis://127.0.0.1:1")).toMatchObject({ id: "cex", refreshMs: 600_000 });
  });

  it("reads every row over several pages, once each, and returns the chain's targets", async () => {
    const server = serve(RECORDED_ROWS);
    expect((await new CexTokenSource(server.url).fetch("ETH")).map(({ address }) => address)).toEqual([ACX, REKT]);
    const read = server.commands.filter(([name]) => name!.toUpperCase() === "MGET").flatMap(([, ...keys]) => keys);
    expect(read.toSorted()).toEqual(RECORDED_ROWS.map(({ key }) => key).toSorted());
    expect(server.commands.filter(([name]) => name!.toUpperCase() === "SCAN").length).toBeGreaterThan(1);
  });

  it("sends nothing but reads", async () => {
    const server = serve(RECORDED_ROWS);
    await readCexChainRows(server.url);
    expect([...new Set(server.commands.map(([name]) => name!.toUpperCase()))].toSorted()).toEqual(["HELLO", "MGET", "SCAN"]);
  });

  it("closes its connection after a read and after a failed one", async () => {
    const good = serve(RECORDED_ROWS);
    await readCexChainRows(good.url);
    const bad = serve(RECORDED_ROWS, "refuseReads");
    await expect(readCexChainRows(bad.url)).rejects.toThrow("LOADING");
    await Bun.sleep(50);
    expect([good.open, bad.open]).toEqual([0, 0]);
  });

  it("rejects, and does not wait, when nothing listens", async () => {
    const server = new FakeRedis([]);
    const { url } = server;
    server.stop();
    const began = performance.now();
    await expect(readCexChainRows(url, 2_000)).rejects.toThrow();
    expect(performance.now() - began).toBeLessThan(2_500);
  });

  it("rejects when Redis accepts the connection and never answers", async () => {
    const server = serve(RECORDED_ROWS, "silent");
    await expect(readCexChainRows(server.url, 200)).rejects.toThrow();
    await Bun.sleep(50);
    expect(server.open).toBe(0);
  });

  it("answers no rows for an empty keyspace, which the whitelist manager ignores", async () => {
    expect(await new CexTokenSource(serve([]).url).fetch("ETH")).toEqual([]);
  });
});
