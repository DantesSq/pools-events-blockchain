import { describe, expect, it } from "bun:test";
import { toEventSelector, type Address } from "viem";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { PANCAKESWAP_V3 } from "@/pools/v3/protocols/pancakeswap/protocol";
import { venuePoolKeys } from "@/pools/v3/protocols/protocol";
import { resolveV3Venue, v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import { UNISWAP_V3 } from "@/pools/v3/protocols/uniswap/protocol";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import { HeadDiscovery } from "@/tracker/discovery/head";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import { tipEvents } from "@/tracker/runner/tip-events";
import { v3StateEvents } from "@/tracker/v3/state/decode-log";
import { CHAINS } from "..";
import { MANTLE } from "../mantle";

const WMNT: Address = "0x78c1b0C915c4FAA5FffA6CAbf0219DA63d7f4cb8";
const WETH: Address = "0xdEAddEaDdeadDEadDEADDEAddEADDEAddead1111";
const METH: Address = "0xcDA86A272531e8640cD7F1a92c01839911B90bb0";
const USDT0: Address = "0x779Ded0c9e1022225f8E0630b35a9b54bE713736";
const ELSA: Address = "0x29cC30f9D113B356Ce408667aa6433589CeCBDcA";

describe("MANTLE's contracts", () => {
  it("are Agni's and Fluxion's factories, discovered from the first blocks found on chain on 2026-12-25, and no v2", () => {
    const found = discoveryDeployments("MANTLE").map(({ target, deployBlock }) => [`${target.family}:${target.protocol}`, deployBlock]);
    expect(found).toEqual([["v3:agni", 110_692n], ["v3:fluxion", 87_630_777n]]);
    expect(allV2Venues().filter(({ deployment }) => deployment.chain === "MANTLE")).toEqual([]);
  });

  it("derive the pools Agni's getPool returned at block 105,047,829, from its deployer and its own hash", () => {
    const venue = resolveV3Venue("agni", "MANTLE");
    expect(venuePoolKeys(venue)).toEqual([100, 500, 2500, 10000]);
    expect(v3VenueBySourceId("MANTLE", venue.deployment.factory.toLowerCase())?.protocol).toBe(venue.protocol);
    expect(venue.protocol.poolAddress(venue.deployment, WMNT, WETH, 500)).toBe("0x54169896d28dec0FFABE3B16f90f71323774949f");
    expect(venue.protocol.poolAddress(venue.deployment, WETH, METH, 100)).toBe("0x94d692aFff21E045691971A20DF4A9adb482DDF6");
    expect(venue.protocol.poolAddress(venue.deployment, WMNT, WETH, 10000)).toBe("0x9D5D4064a808ba865957b1d04b20a84175dCC16D");
    expect(venue.deployment.deployer).not.toBe(venue.deployment.factory);
    expect(venue.deployment.initCodeHash).not.toBe(resolveV3Venue("pancakeswap", "ETH").deployment.initCodeHash);
  });

  it("read Agni with PancakeSwap v3's events, decoders and slot0, and the original SwapRouter", () => {
    const { protocol } = resolveV3Venue("agni", "MANTLE");
    expect(protocol.id).toBe("agni");
    expect(protocol.events).toBe(PANCAKESWAP_V3.events);
    expect(protocol.poolEventDecoders).toBe(PANCAKESWAP_V3.poolEventDecoders);
    expect(protocol.slot0Abi).toBe(PANCAKESWAP_V3.slot0Abi);
    expect(protocol.decodeProtocolFees).toBe(PANCAKESWAP_V3.decodeProtocolFees);
    expect(protocol.routerKind).toBe("swap-router");
  });

  it("derive Fluxion's pools with Uniswap's own hash, in the three tiers its factory has: no 0.01%", () => {
    const venue = resolveV3Venue("fluxion", "MANTLE");
    expect(venuePoolKeys(venue)).toEqual([500, 3000, 10000]);
    expect(v3VenueBySourceId("MANTLE", venue.deployment.factory.toLowerCase())?.protocol).toBe(venue.protocol);
    expect(venue.protocol.poolAddress(venue.deployment, ELSA, WMNT, 3000)).toBe("0x87eA83f40fCcdb5e4a10FcC66a7a73B3F12bbf35");
    expect(venue.protocol.poolAddress(venue.deployment, WETH, USDT0, 3000)).toBe("0xA7c728C4BE834DdAf5c49ee4cED678d8aff49dE6");
    expect(venue.deployment.initCodeHash).toBe(resolveV3Venue("uniswap", "ETH").deployment.initCodeHash);
  });

  it("read Fluxion with Uniswap v3's events, decoders and slot0, and the original SwapRouter", () => {
    const { protocol } = resolveV3Venue("fluxion", "MANTLE");
    expect(protocol.id).toBe("fluxion");
    expect(protocol.events).toBe(UNISWAP_V3.events);
    expect(protocol.poolEventDecoders).toBe(UNISWAP_V3.poolEventDecoders);
    expect(protocol.slot0Abi).toBe(UNISWAP_V3.slot0Abi);
    expect(protocol.routerKind).toBe("swap-router");
  });

  it("ask a block for both kinds of Swap, Agni's being PancakeSwap's", () => {
    const selectors = new Set(v3StateEvents("MANTLE").events.map((event) => toEventSelector(event)));
    expect(selectors.has(toEventSelector(PANCAKESWAP_V3.events.swap))).toBe(true);
    expect(selectors.has(toEventSelector(UNISWAP_V3.events.swap))).toBe(true);
  });

  // Until 2026-12-25 v2 was the one family every run stepped, and `main.ts MANTLE` stopped before
  // its first cycle with "No v2 protocol is registered for MANTLE".
  it("runs without a v2 protocol: a block's event list is the v3 events alone", () => {
    const selectors = tipEvents("MANTLE").map((event) => toEventSelector(event));
    expect(selectors.length).toBeGreaterThan(0);
    expect(selectors).not.toContain(toEventSelector(UNIV2_SYNC_EVENT));
  });
});

describe("MANTLE's endpoints", () => {
  const hosts = (role: "logs" | "block-logs" | "state" | "head") => MANTLE.rpcs.filter(({ roles }) => roles.includes(role)).map(({ url }) => new URL(url).host);

  it("asks them in the order a new block reached them, the chain's own slow endpoint last", () => {
    expect(hosts("head")).toEqual(["mantle-rpc.publicnode.com", "mantle.gateway.tenderly.co", "rpc.mantle.xyz"]);
    expect(hosts("block-logs")).toEqual(["mantle-rpc.publicnode.com", "mantle.gateway.tenderly.co", "rpc.mantle.xyz"]);
    expect(hosts("logs")).toEqual(["mantle.gateway.tenderly.co", "rpc.mantle.xyz"]);
    expect(hosts("state")).toEqual(["mantle.gateway.tenderly.co", "rpc.mantle.xyz"]);
  });

  it("reads a block's logs where its head was seen, so the hash is known there", () => {
    expect(hosts("block-logs")[0]).toBe(hosts("head")[0]!);
  });

  it("gives no state role to an endpoint without recent state, and no range of logs to one that refuses a filter without an address", () => {
    for (const { roles, measured } of MANTLE.rpcs) {
      if (roles.includes("state")) expect(measured.recentState).toBe(true);
      if (roles.includes("logs")) expect(measured.maxLogsRangeByDenseTopic).toBeGreaterThan(1);
      if (roles.includes("block-logs")) expect(measured.supportsLogsByBlockHash).toBe(true);
    }
    expect(MANTLE.getLogs.tipByBlockHash).toBe(true);
  });

  it("keeps one endpoint with state from block 1, as Agni was created before the move to the OP Stack", () => {
    expect(MANTLE.rpcs.filter(({ roles, measured }) => roles.includes("state") && measured.archive).map(({ url }) => new URL(url).host)).toEqual(["rpc.mantle.xyz"]);
  });
});

describe("MANTLE's block settings", () => {
  it("count 2 s blocks: a 3.2-minute reorg window, a day of retention, a checkpoint a minute", () => {
    expect(CHAINS.MANTLE).toBe(MANTLE);
    expect(MANTLE.reorgDepth * MANTLE.blockTimeMs).toBe(192_000);
    expect(MANTLE.stateRetentionBlocks * MANTLE.blockTimeMs).toBe(86_400_000);
    expect(MANTLE.stateGapThresholdBlocks * MANTLE.blockTimeMs).toBe(300_000);
    expect(MANTLE.checkpointIntervalBlocks! * MANTLE.blockTimeMs).toBe(60_000);
    expect(MANTLE.checkpointIntervalBlocks! * 3).toBeLessThan(MANTLE.reorgDepth);
    expect(MANTLE.discoveryConfirmations).toBeLessThan(MANTLE.reorgDepth);
  });

  it("has no socket list, not an empty one: 125 of 3,000 blocks held a v3 pool log, and D68's range read takes the last block with one as the head", () => {
    expect("headSockets" in MANTLE).toBe(false);
  });

  it("polls the head a second into each 2 s slot, and head discovery starts", () => {
    expect(MANTLE.pollIntervalMs).toBe(MANTLE.blockTimeMs);
    expect(MANTLE.headPollDelayMs).toBe(1_000);
    const logs = { chain: "MANTLE" as const, page: async () => { throw new Error("no log read is expected"); } };
    expect(() => new HeadDiscovery({ db: undefined as never, pool: undefined as never, logs, config: MANTLE })).not.toThrow();
  });
});

describe("MANTLE's token list", () => {
  it("names six hubs, four of them stablecoins, and fourteen targets, none twice", async () => {
    const entries = await createManualSource({ filePath: manualTokenFile("MANTLE") }).fetch("MANTLE");
    const hubs = entries.filter(({ role }) => role === "hub");
    expect(hubs.map(({ symbol }) => symbol)).toEqual(["WMNT", "WETH", "USDT0", "USDT", "USDC", "USDe"]);
    expect(hubs[0]!.address).toBe(MANTLE.wrappedNative.address.toLowerCase() as Address);
    expect(hubs.filter(({ meta }) => (meta as { stablecoin?: boolean } | undefined)?.stablecoin === true).map(({ symbol }) => symbol)).toEqual(["USDT0", "USDT", "USDC", "USDe"]);
    expect(entries.filter(({ role }) => role === "target")).toHaveLength(14);
    expect(new Set(entries.map(({ address }) => address)).size).toBe(entries.length);
  });

  it("lists the wrapped xStocks, which the pools hold, and not the raw ones an exchange lists", async () => {
    const entries = await createManualSource({ filePath: manualTokenFile("MANTLE") }).fetch("MANTLE");
    const wrapped = entries.filter(({ symbol }) => /^w.+x$/.test(symbol ?? ""));
    expect(wrapped.map(({ symbol }) => symbol)).toEqual(["wHOODx", "wCRCLx", "wMSTRx", "wNVDAx", "wTSLAx", "wAAPLx", "wMETAx"]);
    // HOODx itself, which wHOODx's `asset()` answered on 2026-12-25
    expect(entries.map(({ address }) => address)).not.toContain("0xe1385fdd5ffb10081cd52c56584f25efa9084015");
  });
});
