import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { NormalizedChain } from "@/types/chains";
import { BINANCE_SOURCE } from "../binance";
import full from "../binance/__fixtures__/coin-list.all.json";
import fixture from "../binance/__fixtures__/coin-list.json";
import { parseBinanceTokens } from "../binance/parse";

// the contracts the recorded answer holds, per coin
const ZBT = "0xfab99fcf605fd8f4593edb70a43ba56542777777";
const U = "0xce24439f2d9c6a2289f741120fe202248b666666";
const BNB_ON_ETH = "0xb8c77482e45f1f44de1745f52c74426c631bdd52";
const MAPS = "0x2b915b505c017abb1547aa5ab355fbe69865cc6d";
const AERO = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";

const listed = (chain: NormalizedChain) => parseBinanceTokens(fixture.response, chain).map(({ symbol, address }) => [symbol, address]);
const answer = (data: unknown) => ({ code: "000000", success: true, data });

describe("Binance coin list", () => {
  it("lists hundreds of tokens from the whole answer, recorded 2026-10-13", () => {
    expect(full.response.data).toHaveLength(975);
    const counts = (["ETH", "BSC", "BASE", "ROBINHOOD"] as const).map((chain) => parseBinanceTokens(full.response, chain).length);
    expect(counts).toEqual([406, 437, 37, 1]);
  });

  it("lists every coin with a contract on the chain's network as a target", () => {
    expect(parseBinanceTokens(fixture.response, "ETH")).toEqual([
      { chain: "ETH", address: ZBT, role: "target", symbol: "ZBT" },
      { chain: "ETH", address: U, role: "target", symbol: "U" },
      { chain: "ETH", address: BNB_ON_ETH, role: "target", symbol: "BNB" },
      { chain: "ETH", address: MAPS, role: "target", symbol: "MAPS" },
    ]);
  });

  it("reads each chain off its own network rows", () => {
    expect(listed("BSC")).toEqual([["ZBT", ZBT], ["U", U]]);
    expect(listed("BASE")).toEqual([["ZBT", ZBT], ["AERO", AERO]]);
    expect(listed("ROBINHOOD")).toEqual([["U", U]]);
  });

  it("skips a network's own coin and keeps a coin Binance no longer trades", () => {
    const coins = new Map(fixture.response.data.map((coin) => [coin.coin, coin]));
    // TVK on ETH, BNB on BSC and ROBINETH on ROBINHOOD have a row for the network and no contract on it (null or "")
    expect(coins.get("TVK")!.networkList.map((row) => [row.network, Boolean(row.contractAddress)])).toEqual([["ETH", false]]);
    expect(listed("ETH").map(([symbol]) => symbol)).not.toContain("TVK");
    expect(listed("BSC").map(([symbol]) => symbol)).not.toContain("BNB");
    expect(listed("ROBINHOOD").map(([symbol]) => symbol)).not.toContain("ROBINETH");
    expect(coins.get("MAPS")!.trading).toBe(false);
    expect(listed("ETH").map(([symbol]) => symbol)).toContain("MAPS");
  });

  it("lowercases a checksummed contract address", () => {
    const payload = answer([{ coin: "WETH", networkList: [{ network: "ETH", contractAddress: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" }] }]);
    expect(parseBinanceTokens(payload, "ETH")).toEqual([
      { chain: "ETH", address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", role: "target", symbol: "WETH" },
    ]);
  });

  it("refuses a chain whose Binance network code is not known", () => {
    expect(() => parseBinanceTokens(fixture.response, "ARBITRUM")).toThrow("no network code known for ARBITRUM");
  });

  it("throws on an answer that is not the coin list", () => {
    for (const payload of [null, "maintenance", {}, { ...answer([]), success: false }, { ...answer([]), code: "100001" }, answer({})]) {
      expect(() => parseBinanceTokens(payload, "ETH")).toThrow("unexpected answer");
    }
  });

  it("throws on a malformed coin or contract address instead of skipping it", () => {
    expect(() => parseBinanceTokens(answer([{ coin: "X", networkList: null }]), "ETH")).toThrow("malformed coin");
    expect(() => parseBinanceTokens(answer([{ networkList: [] }]), "ETH")).toThrow("malformed coin");
    const short = answer([{ coin: "X", networkList: [{ network: "ETH", contractAddress: "0x1234" }] }]);
    expect(() => parseBinanceTokens(short, "ETH")).toThrow("X has a malformed ETH contract address");
    // the same row is not this chain's business on BSC
    expect(parseBinanceTokens(short, "BSC")).toEqual([]);
  });
});

describe("Binance token source", () => {
  afterEach(() => { mock.restore(); });

  function respond(make: () => Response) {
    return spyOn(globalThis, "fetch").mockImplementation((async () => make()) as unknown as typeof fetch);
  }

  it("is the hourly source named binance", () => {
    expect(BINANCE_SOURCE).toMatchObject({ id: "binance", refreshMs: 3_600_000 });
  });

  it("fetches the public coin list once and returns the chain's targets", async () => {
    const fetched = respond(() => Response.json(fixture.response));
    expect((await BINANCE_SOURCE.fetch("BASE")).map((entry) => entry.address)).toEqual([ZBT, AERO]);
    expect(fetched.mock.calls.map(([url]) => url)).toEqual([fixture.url]);
  });

  it("throws on an HTTP error and on a body that is not JSON", async () => {
    respond(() => new Response("busy", { status: 503 }));
    await expect(BINANCE_SOURCE.fetch("ETH")).rejects.toThrow("HTTP 503");
    mock.restore();
    respond(() => new Response("<html>"));
    await expect(BINANCE_SOURCE.fetch("ETH")).rejects.toThrow();
  });
});
