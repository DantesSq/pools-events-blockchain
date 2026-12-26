import { describe, expect, it } from "bun:test";
import { toEventSelector, type Address } from "viem";
import { lookupRegisteredV2Factory } from "@/pools/v2/protocols/factory-index";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { UNISWAP_V2 } from "@/pools/v2/protocols/uniswap/protocol";
import { PANCAKE_V3_SWAP_EVENT } from "@/pools/v3/protocols/pancakeswap/abi";
import { venuePoolKeys } from "@/pools/v3/protocols/protocol";
import { resolveV3Venue, v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import { UNISWAP_V3 } from "@/pools/v3/protocols/uniswap/protocol";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import { HeadDiscovery } from "@/tracker/discovery/head";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import { tipEvents } from "@/tracker/runner/tip-events";
import { CHAINS } from "..";
import { CHILIZ } from "../chiliz";

const WCHZ: Address = "0x677F7e16C7Dd57be1D4C8aD1244883214953DC47";
const PEPPER: Address = "0x60F397acBCfB8f4e3234C659A3E10867e6fA6b67";
const PSG: Address = "0xFe1d4A935df7A4A52F835f6104C97AF9D72217f2";
const BAR: Address = "0x1589248b4B61ed472cc21CA1F2114d93ab6910D5";

describe("CHZ's contracts", () => {
  it("are Kayen's two factories, discovered from the first blocks found on chain on 2026-12-25", () => {
    const found = discoveryDeployments("CHZ").map(({ target, deployBlock }) => [`${target.family}:${target.protocol}`, deployBlock]);
    expect(found).toEqual([["v2:kayen", 12_098_248n], ["v3:kayen", 32_422_506n]]);
  });

  it("derive the pairs Kayen v2's getPair returned at block 40,484,075", () => {
    const { protocol, deployment } = resolveV2Venue("kayen", "CHZ");
    expect(protocol.pairAddress(deployment, WCHZ, PEPPER)).toBe("0x5F3efAB95224dBb5490E8DDc8D2C1dAAd4c0db37");
    expect(protocol.pairAddress(deployment, PSG, WCHZ)).toBe("0x4C2FAe616d27aA5D260B32Cf23696bcBaBDa028e");
  });

  it("read Kayen v2 as Uniswap v2 under its own factory and hash: the same events and 0.30%", () => {
    const { protocol, deployment } = resolveV2Venue("kayen", "CHZ");
    expect(protocol.flavor).toBe("univ2");
    expect(protocol.fee).toEqual({ kind: "static", bps: 30 });
    expect(protocol.events).toEqual(UNISWAP_V2.events);
    expect(lookupRegisteredV2Factory("CHZ", deployment.factory)?.protocolId).toBe("kayen");
    expect(lookupRegisteredV2Factory("ETH", deployment.factory)).toBeNull();
  });

  it("derive the pools Kayen v3's getPool returned, which Uniswap's init code hash does not", () => {
    const venue = resolveV3Venue("kayen", "CHZ");
    expect(venuePoolKeys(venue)).toEqual([100, 500, 3000, 10000]);
    expect(v3VenueBySourceId("CHZ", venue.deployment.factory.toLowerCase())?.protocol).toBe(venue.protocol);
    expect(venue.protocol.poolAddress(venue.deployment, PSG, WCHZ, 3000)).toBe("0xeCC0E03054429fF0B06aFE2137109cEaC3b0D525");
    expect(venue.protocol.poolAddress(venue.deployment, WCHZ, BAR, 3000)).toBe("0xf342316319E8Ed50a1840C0Ab194763704488Dec");
    expect(venue.protocol.poolAddress(venue.deployment, PSG, WCHZ, 10000)).toBe("0xCba78a54680E99b0DD0F72C6f9E42826C0a61b08");
    expect(venue.deployment.initCodeHash).not.toBe(resolveV3Venue("uniswap", "ETH").deployment.initCodeHash);
  });

  it("read Kayen v3 with Uniswap v3's events, decoders, slot0 and SwapRouter02", () => {
    const { protocol } = resolveV3Venue("kayen", "CHZ");
    expect(protocol.id).toBe("kayen");
    expect(protocol.events).toBe(UNISWAP_V3.events);
    expect(protocol.poolEventDecoders).toBe(UNISWAP_V3.poolEventDecoders);
    expect(protocol.slot0Abi).toBe(UNISWAP_V3.slot0Abi);
    expect(protocol.feeMutability).toBe("immutable");
    expect(protocol.routerKind).toBe("swap-router-02");
  });

  it("ask the tip for no event of PancakeSwap's", () => {
    const selectors = new Set(tipEvents("CHZ").map((event) => toEventSelector(event)));
    expect(selectors.has(toEventSelector(PANCAKE_V3_SWAP_EVENT))).toBe(false);
    expect(selectors.has(toEventSelector(UNISWAP_V3.events.swap))).toBe(true);
    expect(selectors.has(toEventSelector(UNISWAP_V2.events.sync))).toBe(true);
  });
});

describe("CHZ's endpoints", () => {
  it("has two operators that serve everything, and publicnode for heads alone", () => {
    const hosts = (role: "logs" | "block-logs" | "state" | "head") => CHILIZ.rpcs.filter(({ roles }) => roles.includes(role)).map(({ url }) => new URL(url).host);
    expect(hosts("logs")).toEqual(["rpc.chiliz.com", "rpc.ankr.com"]);
    expect(hosts("block-logs")).toEqual(["rpc.chiliz.com", "rpc.ankr.com"]);
    expect(hosts("state")).toEqual(["rpc.chiliz.com", "rpc.ankr.com"]);
    expect(hosts("head")).toEqual(["rpc.chiliz.com", "rpc.ankr.com", "chiliz.publicnode.com"]);
  });

  it("gives no state or log role to an endpoint that refuses past blocks or topic filters", () => {
    for (const { roles, measured } of CHILIZ.rpcs) {
      if (roles.includes("state")) expect(measured.recentState).toBe(true);
      if (roles.includes("logs") || roles.includes("block-logs")) expect(measured.maxLogsRangeByDenseTopic).toBeGreaterThan(1);
    }
  });

  it("reads each block's logs by its hash from two operators", () => {
    expect(CHILIZ.getLogs.tipByBlockHash).toBe(true);
    const byHash = CHILIZ.rpcs.filter(({ roles, measured }) => roles.includes("block-logs") && measured.supportsLogsByBlockHash);
    expect(byHash.map(({ url }) => new URL(url).host)).toEqual(["rpc.chiliz.com", "rpc.ankr.com"]);
  });
});

describe("CHZ's block settings", () => {
  it("count 3 s blocks: a 3.2-minute reorg window, a day of retention, a checkpoint a minute", () => {
    expect(CHAINS.CHZ).toBe(CHILIZ);
    expect(CHILIZ.reorgDepth * CHILIZ.blockTimeMs).toBe(192_000);
    expect(CHILIZ.stateRetentionBlocks * CHILIZ.blockTimeMs).toBe(86_400_000);
    expect(CHILIZ.stateGapThresholdBlocks * CHILIZ.blockTimeMs).toBe(300_000);
    expect(CHILIZ.checkpointIntervalBlocks! * CHILIZ.blockTimeMs).toBe(60_000);
    expect(CHILIZ.checkpointIntervalBlocks!).toBeLessThan(CHILIZ.stateGapThresholdBlocks);
    expect(CHILIZ.discoveryConfirmations).toBeLessThan(CHILIZ.reorgDepth);
  });

  it("has no socket list, not an empty one: the range read of D68 takes the last block with a log as the head, and most blocks here have none", () => {
    expect("headSockets" in CHILIZ).toBe(false);
  });

  it("polls the head a second into each 3 s slot, and head discovery starts", () => {
    expect(CHILIZ.pollIntervalMs).toBe(CHILIZ.blockTimeMs);
    expect(CHILIZ.headPollDelayMs).toBe(1_000);
    const logs = { chain: "CHZ" as const, page: async () => { throw new Error("no log read is expected"); } };
    expect(() => new HeadDiscovery({ db: undefined as never, pool: undefined as never, logs, config: CHILIZ })).not.toThrow();
  });
});

describe("CHZ's token list", () => {
  it("names wCHZ as the one hub and eighteen targets, none twice", async () => {
    const entries = await createManualSource({ filePath: manualTokenFile("CHZ") }).fetch("CHZ");
    expect(entries.filter(({ role }) => role === "hub")).toEqual([{ chain: "CHZ", address: WCHZ.toLowerCase() as Address, role: "hub", symbol: "wCHZ" }]);
    const targets = entries.filter(({ role }) => role === "target");
    expect(targets).toHaveLength(18);
    expect(new Set(entries.map(({ address }) => address)).size).toBe(entries.length);
    expect(targets.map(({ symbol }) => symbol)).toContain("PSG");
  });
});
