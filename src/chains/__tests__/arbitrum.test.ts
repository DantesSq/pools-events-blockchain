import { describe, expect, it } from "bun:test";
import { toEventSelector, zeroAddress, type Address } from "viem";
import { lookupRegisteredV2Factory } from "@/pools/v2/protocols/factory-index";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { venuePoolKeys, venueTickSpacingFor } from "@/pools/v3/protocols/protocol";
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
import { ARBITRUM } from "../arbitrum";

const WETH: Address = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";
const USDC: Address = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";

describe("ARBITRUM's contracts", () => {
  it("are discovered from the first blocks proven on chain on 2026-12-20, two of them before Nitro", () => {
    const found = discoveryDeployments("ARBITRUM").map(({ target, deployBlock }) => [`${target.family}:${target.protocol}`, deployBlock]);
    expect(found).toEqual([
      ["v2:uniswap", 150_442_611n], ["v2:pancakeswap", 101_022_992n], ["v2:sushiswap", 70n],
      ["v3:uniswap", 165n], ["v3:sushiswap", 75_998_697n], ["v3:pancakeswap", 101_028_949n],
      ["v4:uniswap", 297_842_872n],
    ]);
  });

  it("never asks blockmachine, whose pace is shared with ETH and Base, and never reads once a block", () => {
    expect(ARBITRUM.rpcs.some((rpc) => rpc.url.includes("blockmachine"))).toBe(false);
    expect(ARBITRUM.pollIntervalMs).toBeGreaterThanOrEqual(2_000);
    // without sockets the runner reads every block by its hash
    expect(ARBITRUM.headSockets!.length).toBeGreaterThanOrEqual(2);
  });

  it("has two operators for what one alone held: a reorg window in one read, and state from Nitro's first block", () => {
    const { blockTimeMs, reorgDepth, rpcs } = ARBITRUM;
    // TipRead's widest read: the window, its two ends, and the blocks of the 5 s and 2 s it allows a head to age
    const window = reorgDepth + 2 + Math.ceil(5_000 / blockTimeMs) + Math.ceil(2_000 / blockTimeMs);
    const wide = rpcs.filter(({ roles, measured }) => roles.includes("block-logs") && measured.maxLogsRangeByDenseTopic >= window);
    expect(wide.map(({ url }) => new URL(url).host)).toEqual(["arb1.arbitrum.io", "public-arb-mainnet.fastnode.io"]);
    const oldState = rpcs.filter(({ roles, measured }) => roles.includes("state") && measured.archive);
    expect(oldState.map(({ url }) => new URL(url).host)).toEqual(["arbitrum-one-public.nodies.app", "arbitrum-one.rpc.sentio.xyz"]);
  });

  it("give the tip read what it refuses to start without, and catch-up pages every `logs` endpoint serves", () => {
    const pool = createRpcPool({ config: ARBITRUM, log: { warn: () => {} }, createClient: () => ({}) as unknown as EndpointClient });
    const feed = { header: () => undefined, newest: () => undefined };
    expect(() => new TipRead({ pool, config: ARBITRUM, feed, answers: new TipAnswers(), events: tipEvents("ARBITRUM") })).not.toThrow();
    const logs = ARBITRUM.rpcs.filter(({ roles }) => roles.includes("logs"));
    expect(logs.filter(({ measured }) => measured.maxLogsRangeByDenseTopic < ARBITRUM.getLogs.maxRange)).toEqual([]);
  });

  it("derive the WETH/USDC pair each v2 factory's getPair returned at block 535,046,335", () => {
    const pair = (protocol: string) => {
      const venue = resolveV2Venue(protocol, "ARBITRUM");
      return venue.protocol.pairAddress(venue.deployment, USDC, WETH);
    };
    expect(pair("uniswap")).toBe("0xF64Dfe17C8b87F012FCf50FbDA1D62bfA148366a");
    expect(pair("sushiswap")).toBe("0x57b85FEf094e10b5eeCDF350Af688299E9553378");
    expect(pair("pancakeswap")).toBe("0xA59bd260F9707EA44551c510F714cCD482Ec75D8");
  });

  it("tell SushiSwap's factory here from the same address on POLYGON, and PancakeSwap's 0.25% from the others' 0.30%", () => {
    const sushi = resolveV2Venue("sushiswap", "ARBITRUM").deployment;
    expect(sushi.factory).toBe(resolveV2Venue("sushiswap", "POLYGON").deployment.factory);
    expect(lookupRegisteredV2Factory("ARBITRUM", sushi.factory)?.protocolId).toBe("sushiswap");
    expect(resolveV2Venue("pancakeswap", "ARBITRUM").protocol.fee).toEqual({ kind: "static", bps: 25 });
    expect(resolveV2Venue("uniswap", "ARBITRUM").protocol.fee).toEqual({ kind: "static", bps: 30 });
    expect(() => resolveV2Venue("quickswap", "ARBITRUM")).toThrow("not deployed on ARBITRUM");
  });

  it("derive the WETH/USDC pools each v3 factory's getPool returned, PancakeSwap's from its deployer and with its 2500 tier", () => {
    const pools = (protocol: string) => {
      const venue = resolveV3Venue(protocol, "ARBITRUM");
      expect(v3VenueBySourceId("ARBITRUM", venue.deployment.factory.toLowerCase())?.protocol).toBe(venue.protocol);
      return venuePoolKeys(venue).map((fee) => venue.protocol.poolAddress(venue.deployment, WETH, USDC, fee));
    };
    expect(pools("uniswap")).toEqual([
      "0x6f38e884725a116C9C7fBF208e79FE8828a2595F", "0xC6962004f452bE9203591991D15f6b388e09E8D0",
      "0xc473e2aEE3441BF9240Be85eb122aBB059A3B57c", "0x42FC852A750BA93D5bf772ecdc857e87a86403a9",
    ]);
    expect(pools("sushiswap")).toEqual([
      "0xB658eE5c63922d2852f24458efFA2Bfa2cBA3574", "0xf3Eb87C1F6020982173C908E7eB31aA66c1f0296",
      "0xC96525298419f7E00dA8826B733Ee52e271662b5", "0x0ed17087175A677C05328a37B9795728E9Cd8821",
    ]);
    const pancake = resolveV3Venue("pancakeswap", "ARBITRUM");
    expect(venuePoolKeys(pancake)).toEqual([100, 500, 2500, 10000]);
    expect(venueTickSpacingFor(pancake, 2500)).toBe(50);
    expect(pools("pancakeswap")).toEqual([
      "0x7fCDC35463E3770c2fB992716Cd070B63540b947", "0xd9e2a1a61B6E61b275cEc326465d417e52C1b95c",
      "0xb3d494d53aAC707c469318f15cFd5d7857a61388", "0xbeDB464EF776FE208e3F2B5C0BAFBe7983eF49dB",
    ]);
  });

  it("name the PoolManager whose first Initialize log, in block 298,076,243, carried this pool id", () => {
    expect(resolveV4Venue("uniswap", "ARBITRUM").deployment.poolManager).toBe("0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32");
    expect(deriveV4PoolId({ currency0: WETH, currency1: USDC, fee: 3000, tickSpacing: 60, hooks: zeroAddress }))
      .toBe("0xc9bc8043294146424a4e4607d8ad837d6a659142822bbaaabc83bb57e7447461");
  });

  it("ask the tip for ETH's events and no other: no protocol here brings a topic of its own", () => {
    const selectors = (chain: "ARBITRUM" | "ETH") => new Set(tipEvents(chain).map((event) => toEventSelector(event)));
    expect(selectors("ARBITRUM")).toEqual(selectors("ETH"));
  });
});

describe("ARBITRUM's block settings", () => {
  it("count 0.3 s blocks: a 90 s reorg window, a day of retention, a checkpoint a minute", () => {
    expect(CHAINS.ARBITRUM).toBe(ARBITRUM);
    expect(ARBITRUM.reorgDepth * ARBITRUM.blockTimeMs).toBe(90_000);
    expect(ARBITRUM.stateRetentionBlocks * ARBITRUM.blockTimeMs).toBe(86_400_000);
    expect(ARBITRUM.stateGapThresholdBlocks * ARBITRUM.blockTimeMs).toBe(300_000);
    expect(ARBITRUM.checkpointIntervalBlocks! * ARBITRUM.blockTimeMs).toBe(60_000);
    expect(ARBITRUM.checkpointIntervalBlocks!).toBeLessThan(ARBITRUM.stateGapThresholdBlocks);
    expect(ARBITRUM.discoveryConfirmations).toBeLessThan(ARBITRUM.reorgDepth);
    expect(ARBITRUM.discoveryMaxLagBlocks).toBe(100_000);
  });

  it("give the four limits ETH counts in 12 s blocks the wall-clock time they have on BASE", () => {
    expect(ARBITRUM.newPoolLagBlocks! * ARBITRUM.blockTimeMs).toBe(10_500);
    expect(ARBITRUM.pairCountEveryBlocks! * ARBITRUM.blockTimeMs).toBe(300_000);
    expect(ARBITRUM.discoverySlackBlocks! * ARBITRUM.blockTimeMs).toBe(30_000);
    expect(ARBITRUM.v4ReplayLimitBlocks! * ARBITRUM.blockTimeMs).toBe(1_800_000);
    expect(ARBITRUM.stateGapThresholdBlocks).toBeLessThan(ARBITRUM.v4ReplayLimitBlocks!);
  });

  it("take heads from two operators' sockets, not publicnode's that stalled, so head discovery starts", () => {
    expect(ARBITRUM.headSockets!.map(({ url }) => new URL(url).host)).toEqual(["arbitrum-one-rpc.blockreq.com", "arbitrum.drpc.org"]);
    const logs = { chain: "ARBITRUM" as const, page: async () => { throw new Error("no log read is expected"); } };
    expect(() => new HeadDiscovery({ db: undefined as never, pool: undefined as never, logs, config: ARBITRUM })).not.toThrow();
  });
});

describe("ARBITRUM's token list", () => {
  it("names six hubs, both USDC tokens among them, with the four dollar tokens as stablecoins, and denies three tokens the user called fake USDT", async () => {
    const entries = await createManualSource({ filePath: manualTokenFile("ARBITRUM") }).fetch("ARBITRUM");
    expect(entries.filter(({ role }) => role === "deny")).toEqual([
      { chain: "ARBITRUM", address: "0xad88b13ad32c099c75fa18b8f0700cde8bcd3aad", role: "deny" },
      { chain: "ARBITRUM", address: "0x4a765ed3f58df05ed13a06adbef1408f5f1ca888", role: "deny" },
      { chain: "ARBITRUM", address: "0x8660937b811cd410789c4ef62e6a34637265ab8b", role: "deny" },
    ]);
    expect(entries.filter(({ role }) => role !== "deny")).toEqual([
      { chain: "ARBITRUM", address: WETH.toLowerCase() as Address, role: "hub", symbol: "WETH" },
      // notes are the contracts' own symbols, which the live list test holds them to: USDT is USD₮0 here
      { chain: "ARBITRUM", address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", role: "hub", symbol: "USD₮0", meta: { stablecoin: true } },
      { chain: "ARBITRUM", address: USDC.toLowerCase() as Address, role: "hub", symbol: "USDC", meta: { stablecoin: true } },
      // the bridged USDC.e, which calls itself USDC
      { chain: "ARBITRUM", address: "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8", role: "hub", symbol: "USDC", meta: { stablecoin: true } },
      { chain: "ARBITRUM", address: "0x912ce59144191c1204e64559fe8253a0e49e6548", role: "hub", symbol: "ARB" },
      { chain: "ARBITRUM", address: "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1", role: "hub", symbol: "DAI", meta: { stablecoin: true } },
    ]);
  });
});
