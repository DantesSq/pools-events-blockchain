import { describe, expect, it } from "bun:test";
import { toEventSelector, zeroAddress, type Address } from "viem";
import {
  ALGEBRA_FACTORY_POOL_EVENT,
  ALGEBRA_INTEGRAL_FEE_EVENT,
  ALGEBRA_TICK_SPACING_EVENT,
} from "@/pools/algebra/core/events";
import { algebraVenueBySourceId, resolveAlgebraVenue } from "@/pools/algebra/protocols/registry";
import { lookupRegisteredV2Factory } from "@/pools/v2/protocols/factory-index";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { UNISWAP_V2 } from "@/pools/v2/protocols/uniswap/protocol";
import { PANCAKE_V3_SWAP_EVENT } from "@/pools/v3/protocols/pancakeswap/abi";
import { venuePoolKeys } from "@/pools/v3/protocols/protocol";
import { resolveV3Venue, v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import { deriveV4PoolId } from "@/pools/v4/core/pool-id";
import { resolveV4Venue } from "@/pools/v4/protocols/registry";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import { HeadDiscovery } from "@/tracker/discovery/head";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import { TipAnswers } from "@/tracker/logs/tip-answers";
import { TipRead } from "@/tracker/logs/tip-read";
import type { EndpointClient } from "@/tracker/providers/endpoint-client";
import { createRpcPool } from "@/tracker/providers/pool";
import { tipEvents } from "@/tracker/runner/tip-events";
import { CHAINS } from "..";
import { POLYGON } from "../polygon";

const WPOL: Address = "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270";
const USDC_E: Address = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const USDC: Address = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";

describe("POLYGON's contracts", () => {
  it("are discovered from the first blocks proven on chain on 2026-12-20", () => {
    const found = discoveryDeployments("POLYGON").map(({ target, deployBlock }) => [`${target.family}:${target.protocol}`, deployBlock]);
    expect(found).toEqual([
      ["v2:uniswap", 49_948_178n], ["v2:sushiswap", 11_333_218n], ["v2:quickswap", 4_931_780n],
      ["v3:uniswap", 22_757_547n], ["v3:sushiswap", 41_024_971n],
      ["v4:uniswap", 66_980_384n],
      ["algebra:quickswap-v3", 32_610_688n],
    ]);
  });

  it("pages state reads on drpc by the 2,000 calls the VPS saw it serve, not the probe's 8,000", () => {
    const drpc = POLYGON.rpcs.find(({ url }) => new URL(url).host === "polygon.drpc.org")!;
    expect(drpc.roles).toContain("state");
    expect(drpc.measured.maxMulticallCalls).toBe(2_000);
  });

  it("never asks blockmachine, whose pace is shared with ETH and Base", () => {
    expect(POLYGON.rpcs.some((rpc) => rpc.url.includes("blockmachine"))).toBe(false);
  });

  it("has two operators that serve a reorg window in one read", () => {
    const { blockTimeMs, reorgDepth, rpcs } = POLYGON;
    // TipRead's widest read: the window, its two ends, and the blocks of the 5 s and 2 s it allows a head to age
    const window = reorgDepth + 2 + Math.ceil(5_000 / blockTimeMs) + Math.ceil(2_000 / blockTimeMs);
    const wide = rpcs.filter(({ roles, measured }) => roles.includes("block-logs") && measured.maxLogsRangeByDenseTopic >= window);
    expect(wide.map(({ url }) => new URL(url).host)).toEqual(["rpc-mainnet.matic.quiknode.pro", "poly.api.pocket.network"]);
  });

  it("give the tip read what it refuses to start without, and catch-up pages every `logs` endpoint serves", () => {
    const pool = createRpcPool({ config: POLYGON, log: { warn: () => {} }, createClient: () => ({}) as unknown as EndpointClient });
    const feed = { header: () => undefined, newest: () => undefined };
    expect(() => new TipRead({ pool, config: POLYGON, feed, answers: new TipAnswers(), events: tipEvents("POLYGON") })).not.toThrow();
    const logs = POLYGON.rpcs.filter(({ roles }) => roles.includes("logs"));
    expect(logs.filter(({ measured }) => measured.maxLogsRangeByDenseTopic < POLYGON.getLogs.maxRange)).toEqual([]);
  });

  it("derive the WPOL/USDC.e pair each v2 factory's getPair returned at block 99,372,694", () => {
    const pair = (protocol: string) => {
      const venue = resolveV2Venue(protocol, "POLYGON");
      return venue.protocol.pairAddress(venue.deployment, USDC_E, WPOL);
    };
    expect(pair("uniswap")).toBe("0xFC4912B5440d628D2337a16363D16a5e3a9Cba04");
    expect(pair("quickswap")).toBe("0x6e7a5FAFcec6BB1e78bAE2A1F0B612012BF14827");
    expect(pair("sushiswap")).toBe("0xcd353F79d9FADe311fC3119B841e1f456b54e858");
  });

  it("read QuickSwap v2 as Uniswap v2 under its own factory: the same events, hash and 0.30%", () => {
    const { protocol, deployment } = resolveV2Venue("quickswap", "POLYGON");
    expect(protocol.flavor).toBe("univ2");
    expect(protocol.fee).toEqual({ kind: "static", bps: 30 });
    expect(protocol.events).toEqual(UNISWAP_V2.events);
    expect(deployment.initCodeHash).toBe(resolveV2Venue("uniswap", "POLYGON").deployment.initCodeHash);
    expect(lookupRegisteredV2Factory("POLYGON", deployment.factory)?.protocolId).toBe("quickswap");
    expect(lookupRegisteredV2Factory("ETH", deployment.factory)).toBeNull();
  });

  it("derive the WPOL/USDC.e pools each v3 factory's getPool returned, at the four tiers of both", () => {
    const pools = (protocol: string) => {
      const venue = resolveV3Venue(protocol, "POLYGON");
      expect(venuePoolKeys(venue)).toEqual([100, 500, 3000, 10000]);
      expect(v3VenueBySourceId("POLYGON", venue.deployment.factory.toLowerCase())?.protocol).toBe(venue.protocol);
      return venuePoolKeys(venue).map((fee) => venue.protocol.poolAddress(venue.deployment, WPOL, USDC_E, fee));
    };
    expect(pools("uniswap")).toEqual([
      "0x0a6c4588b7D8Bd22cF120283B1FFf953420c45F3", "0xA374094527e1673A86dE625aa59517c5dE346d32",
      "0x88f3C15523544835fF6c738DDb30995339AD57d6", "0x67e708986a809aCefDe16f2417FA5701241E3935",
    ]);
    expect(pools("sushiswap")).toEqual([
      "0x934F3F8749164111f0386eCE4f4965a687E576d5", "0x21988C9CFD08db3b5793c2C6782271dC94749251",
      "0xcCcC583Ad4fBEDA6e999C66ce066d4f2e16b5Cf5", "0x554b3B0eF87d40676E15EaaC86b9c659eDE5156f",
    ]);
  });

  it("name the PoolManager whose first Initialize log, in block 67,012,640, carried this pool id", () => {
    expect(resolveV4Venue("uniswap", "POLYGON").deployment.poolManager).toBe("0x67366782805870060151383F4BbFF9daB53e5cD6");
    expect(deriveV4PoolId({ currency0: WPOL, currency1: USDC, fee: 500, tickSpacing: 10, hooks: zeroAddress }))
      .toBe("0x15484bc239f7554e7ead77c45834c722d3f74a9b20826fdf21bbb1b026444286");
  });

  it("derive the live QuickSwap V3 (Algebra v1.8) pools on Polygon from its poolDeployer", () => {
    const WETH: Address = "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619";
    const qs = resolveAlgebraVenue("quickswap-v3", "POLYGON");
    expect(algebraVenueBySourceId("POLYGON", qs.deployment.factory)?.protocol).toBe(qs.protocol);
    expect(qs.protocol.variant).toBe("v1.8");
    expect(qs.protocol.tickStepMode).toBe("compressed");
    expect(qs.protocol.poolAddress(qs.deployment, WPOL, USDC_E)).toBe("0xAE81FAc689A1b4b1e06e7ef4a2ab4CD8aC0A087D");
    expect(qs.protocol.poolAddress(qs.deployment, WPOL, USDC)).toBe("0x6669B4706cC152F359e947BCa68E263A87c52634");
    expect(qs.protocol.poolAddress(qs.deployment, WETH, USDC)).toBe("0xa6AeDF7c4Ed6e821E67a6BfD56FD1702aD9a9719");
  });

  it("ask the tip for ETH's events less PancakeSwap's own Swap plus QuickSwap V3's Algebra events", () => {
    const selectors = (chain: "POLYGON" | "ETH") => new Set(tipEvents(chain).map((event) => toEventSelector(event)));
    const expected = selectors("ETH");
    expect(expected.delete(toEventSelector(PANCAKE_V3_SWAP_EVENT))).toBe(true);
    expected.add(toEventSelector(ALGEBRA_FACTORY_POOL_EVENT));
    expected.add(toEventSelector(ALGEBRA_INTEGRAL_FEE_EVENT));
    expected.add(toEventSelector(ALGEBRA_TICK_SPACING_EVENT));
    expect(selectors("POLYGON")).toEqual(expected);
  });
});

describe("POLYGON's block settings", () => {
  it("count 1.5 s blocks: a 6.4-minute reorg window, a day of retention, a checkpoint a minute", () => {
    expect(CHAINS.POLYGON).toBe(POLYGON);
    expect(POLYGON.reorgDepth * POLYGON.blockTimeMs).toBe(384_000);
    expect(POLYGON.stateRetentionBlocks * POLYGON.blockTimeMs).toBe(86_400_000);
    expect(POLYGON.stateGapThresholdBlocks * POLYGON.blockTimeMs).toBe(300_000);
    expect(POLYGON.checkpointIntervalBlocks! * POLYGON.blockTimeMs).toBe(60_000);
    expect(POLYGON.checkpointIntervalBlocks!).toBeLessThan(POLYGON.stateGapThresholdBlocks);
    expect(POLYGON.discoveryConfirmations).toBeLessThan(POLYGON.reorgDepth);
    expect(POLYGON.discoveryMaxLagBlocks).toBe(20_000);
  });

  it("give the four limits ETH counts in 12 s blocks the wall-clock time they have on BASE", () => {
    expect(POLYGON.newPoolLagBlocks! * POLYGON.blockTimeMs).toBe(10_500);
    expect(POLYGON.pairCountEveryBlocks! * POLYGON.blockTimeMs).toBe(300_000);
    expect(POLYGON.discoverySlackBlocks! * POLYGON.blockTimeMs).toBe(30_000);
    expect(POLYGON.v4ReplayLimitBlocks! * POLYGON.blockTimeMs).toBe(1_800_000);
    expect(POLYGON.stateGapThresholdBlocks).toBeLessThan(POLYGON.v4ReplayLimitBlocks!);
  });

  it("take heads from three operators' sockets and read logs once every 2 s, so head discovery starts", () => {
    expect(POLYGON.headSockets!.map(({ url }) => new URL(url).host)).toEqual(["polygon-bor-rpc.publicnode.com", "polygon-bor-rpc.blockreq.com", "polygon.drpc.org"]);
    expect(POLYGON.pollIntervalMs).toBe(2_000);
    const logs = { chain: "POLYGON" as const, page: async () => { throw new Error("no log read is expected"); } };
    expect(() => new HeadDiscovery({ db: undefined as never, pool: undefined as never, logs, config: POLYGON })).not.toThrow();
  });
});

describe("POLYGON's token list", () => {
  it("names six hubs, both USDC tokens among them, with the four dollar tokens as stablecoins", async () => {
    const entries = await createManualSource({ filePath: manualTokenFile("POLYGON") }).fetch("POLYGON");
    expect(entries).toEqual([
      { chain: "POLYGON", address: WPOL.toLowerCase() as Address, role: "hub", symbol: "WPOL" },
      { chain: "POLYGON", address: "0xc2132d05d31c914a87c6611c10748aeb04b58e8f", role: "hub", symbol: "USDT0", meta: { stablecoin: true } },
      // the bridged USDC.e: its contract calls itself USDC, and the live list test holds the note to that
      { chain: "POLYGON", address: USDC_E.toLowerCase() as Address, role: "hub", symbol: "USDC", meta: { stablecoin: true } },
      { chain: "POLYGON", address: USDC.toLowerCase() as Address, role: "hub", symbol: "USDC", meta: { stablecoin: true } },
      { chain: "POLYGON", address: "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619", role: "hub", symbol: "WETH" },
      { chain: "POLYGON", address: "0x8f3cf7ad23cd3cadbd9735aff958023239c6a063", role: "hub", symbol: "DAI", meta: { stablecoin: true } },
    ]);
  });
});
