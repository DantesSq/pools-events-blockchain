import { afterEach, describe, expect, it } from "bun:test";
import { zeroAddress } from "viem";
import { BridgeTokenSource } from "../bridges";
import { bridgeTokenEntries, parseBridgeTokens } from "../bridges/parse";
import { bridgeTokensKey } from "../bridges/read";
import { FakeRedis } from "../cex/__fixtures__/fake-redis";

const SEI = "0xbdf43ecadc5cef51b7d1772f722e40596bc1788b";
const XDC = "0x11a72d2a88468c09f1bb63fc729d8649e84275a9";
const LISTED = [{ address: SEI, symbol: "SEI", sources: ["layerzero"] }, { address: XDC, symbol: "XDC", sources: ["ccip", "squidrouter"] }];

function list(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ v: 1, at: 1_797_463_363_281, chain: "ETH", tokens: LISTED, ...over });
}

describe("bridge token list", () => {
  it("gives every token with the bridges that carry it", () => {
    expect(parseBridgeTokens(list(), "ETH")).toEqual({
      tokens: [{ address: SEI, symbol: "SEI", bridges: ["layerzero"] }, { address: XDC, symbol: "XDC", bridges: ["ccip", "squidrouter"] }],
      badAddresses: 0,
    });
  });

  it("takes a list however old: its writer may have stopped", () => {
    expect(parseBridgeTokens(list({ at: 1 }), "ETH").tokens).toHaveLength(2);
  });

  it.each([
    ["bad JSON", "{", "not JSON"],
    ["JSON that is no object", "null", "version undefined, not 1"],
    ["another version", list({ v: 2 }), "version 2, not 1"],
    ["another chain", list({ chain: "BASE" }), 'a list of "BASE", not ETH'],
    ["tokens that are no list", list({ tokens: { [SEI]: "SEI" } }), "no list of tokens"],
    ["no tokens field", list({ tokens: undefined }), "no list of tokens"],
  ])("refuses %s", (_what, json, message) => {
    expect(() => parseBridgeTokens(json, "ETH")).toThrow(message);
  });

  it("skips and counts a bad address, the native currency's among them, and keeps the rest", () => {
    const tokens = [LISTED[0], { address: "0x12", symbol: "SHORT", sources: [] }, { address: zeroAddress, symbol: "ETH", sources: [] }, { symbol: "NONE" }, null, 7];
    const parsed = parseBridgeTokens(list({ tokens }), "ETH");
    expect(parsed.tokens.map(({ address }) => address)).toEqual([SEI]);
    expect(parsed.badAddresses).toBe(5);
  });

  it("keeps a token whose symbol or bridges are unreadable: both are hints", () => {
    expect(parseBridgeTokens(list({ tokens: [{ address: SEI, symbol: 1, sources: "layerzero" }] }), "ETH").tokens).toEqual([{ address: SEI, bridges: [] }]);
  });

  it("turns tokens into targets that carry their bridges", () => {
    expect(bridgeTokenEntries([{ address: SEI, symbol: "SEI", bridges: ["layerzero"] }], "ETH")).toEqual([
      { chain: "ETH", address: SEI, role: "target", symbol: "SEI", meta: { bridges: ["layerzero"] } },
    ]);
  });
});

describe("bridge token source, over a real client", () => {
  const servers: FakeRedis[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.stop(); });

  function serve(...args: ConstructorParameters<typeof FakeRedis>) {
    const server = new FakeRedis(...args);
    servers.push(server);
    return server;
  }

  function source(server: FakeRedis, lines: string[] = []) {
    return new BridgeTokenSource(server.url, { info: (line: string) => { lines.push(line); } });
  }

  it("is the ten-minute source named bridges", () => {
    expect(new BridgeTokenSource("redis://127.0.0.1:1")).toMatchObject({ id: "bridges", refreshMs: 600_000 });
  });

  it("reads the asked chain's key with one GET and closes its connection", async () => {
    const server = serve([{ key: bridgeTokensKey("ETH"), value: list() }, { key: bridgeTokensKey("BASE"), value: list({ chain: "BASE", tokens: [] }) }]);
    expect((await source(server).fetch("ETH")).map(({ address }) => address)).toEqual([SEI, XDC]);
    expect(server.commands.filter(([name]) => name!.toUpperCase() !== "HELLO")).toEqual([["GET", "bridges:v1:tokens:ETH"]]);
    await Bun.sleep(50);
    expect(server.open).toBe(0);
  });

  it("says how many tokens it read and skipped, and again only when that changes", async () => {
    const lines: string[] = [];
    const bridges = source(serve([{ key: bridgeTokensKey("ETH"), value: list({ tokens: [...LISTED, { address: "0x12" }] }) }]), lines);
    await bridges.fetch("ETH");
    await bridges.fetch("ETH");
    expect(lines).toEqual(["[bridges] ETH: 2 bridge tokens, 1 bad addresses skipped"]);
  });

  it("throws when the key is missing, the list is refused or Redis does not serve it, so the stored set stays", async () => {
    await expect(source(serve([])).fetch("ETH")).rejects.toThrow("no bridge tokens at bridges:v1:tokens:ETH");
    await expect(source(serve([{ key: bridgeTokensKey("ETH"), value: list({ v: 2 }) }])).fetch("ETH")).rejects.toThrow("version 2, not 1");
    const loading = serve([{ key: bridgeTokensKey("ETH"), value: list() }], "refuseReads");
    await expect(source(loading).fetch("ETH")).rejects.toThrow("LOADING");
    await Bun.sleep(50);
    expect(loading.open).toBe(0);
  });
});
