import { describe, expect, it } from "bun:test";
import { toEventSelector, type Address } from "viem";
import { AERODROME_POOL_CREATED_EVENT, AERODROME_SYNC_EVENT } from "@/pools/v2/protocols/aerodrome/abi";
import { solidlyCloneInitCodeHash } from "@/pools/v2/protocols/create2";
import { lookupRegisteredV2Factory } from "@/pools/v2/protocols/factory-index";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { SLIPSTREAM_POOL_CREATED_EVENT } from "@/pools/v3/protocols/aerodrome/abi";
import { venuePoolKeys, venueTickSpacingFor } from "@/pools/v3/protocols/protocol";
import { resolveV3Venue, v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import { PANCAKESWAP_V3_ETH } from "@/pools/v3/protocols/pancakeswap/chains/ethereum";
import { resolveV4Venue } from "@/pools/v4/protocols/registry";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import { registryDbPath, trackerDbPath } from "@/tracker/db/paths";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import { stateStreamScopes } from "@/tracker/runner/state-families";
import { tipEvents } from "@/tracker/runner/tip-events";
import { v3StateEvents } from "@/tracker/v3/state/decode-log";
import { CHAINS } from "..";
import { BASE } from "../base";

const WETH: Address = "0x4200000000000000000000000000000000000006";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CBBTC: Address = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";

describe("BASE's block settings", () => {
  it("count 200 ms blocks: ten a cycle, a one-minute reorg window, a day of retention", () => {
    expect(BASE.pollIntervalMs / BASE.blockTimeMs).toBe(10);
    expect(BASE.reorgDepth * BASE.blockTimeMs).toBe(60_000);
    expect(BASE.stateRetentionBlocks * BASE.blockTimeMs).toBe(86_400_000);
    expect(BASE.checkpointIntervalBlocks! * BASE.blockTimeMs).toBe(60_000);
    expect(BASE.checkpointIntervalBlocks!).toBeLessThan(BASE.stateGapThresholdBlocks);
    expect(BASE.discoveryMaxLagBlocks).toBe(100_000);
  });

  it("let v2 and v3 replay a gap longer than the VPS's 7-minute first cycle (2,104 blocks), not read every pool again", () => {
    expect(BASE.stateGapThresholdBlocks * BASE.blockTimeMs).toBe(600_000);
    expect(BASE.stateGapThresholdBlocks).toBeGreaterThan(2_104);
  });

  it("page state reads by what fits the pool's 5 s request deadline: sentio's 10M gas cap, mainnet.base.org's 6.4 s for 8,000 v3 `ticks`", () => {
    const calls = (host: string) => BASE.rpcs.find(({ url }) => new URL(url).host === host)!.measured.maxMulticallCalls;
    expect(calls("base.rpc.sentio.xyz")).toBe(500);
    expect(calls("mainnet.base.org")).toBe(4_000);
  });

  it.each(Object.values(CHAINS).map((config) => [config.chain, config] as const))("keep discovery's pin on %s inside the head journal", (_chain, config) => {
    expect(config.discoveryConfirmations).toBeLessThan(config.reorgDepth);
  });

  it("replay v4 only as far back as blockmachine serves logs without a key", () => {
    expect(BASE.v4ReplayLimitBlocks).toBeLessThan(10_000);
    expect(BASE.stateGapThresholdBlocks).toBeLessThan(BASE.v4ReplayLimitBlocks!);
  });

  it("keep the registry in a file of its own beside the tracker's, alone among the chains (D82)", () => {
    expect(trackerDbPath(BASE.chain)).toBe("data/BASE.db");
    expect(registryDbPath(BASE)).toBe("data/BASE.registry.db");
    expect(Object.values(CHAINS).filter((config) => config.separateRegistry).map(({ chain }) => chain)).toEqual(["BASE"]);
  });
});

describe("BASE's contracts", () => {
  it("are discovered from the first blocks found on chain on 2026-12-17, Aerodrome's a day later, Slipstream's four factories on 2026-12-27", () => {
    const found = discoveryDeployments("BASE").map(({ target, deployBlock }) => [`${target.family}:${target.protocol}`, deployBlock]);
    expect(found).toEqual([
      ["v2:uniswap", 6_601_915n], ["v2:sushiswap", 2_631_214n], ["v2:aerodrome", 3_200_559n],
      ["v3:uniswap", 1_371_680n], ["v3:sushiswap", 1_759_510n], ["v3:pancakeswap", 2_912_007n],
      ["v3:aerodrome", 13_843_704n], ["v3:aerodrome", 36_953_918n], ["v3:aerodrome", 44_394_724n], ["v3:aerodrome", 52_881_649n],
      ["v4:uniswap", 25_350_988n],
    ]);
    expect(stateStreamScopes("BASE").map(({ family }) => family)).toEqual(["v2", "v3", "v4"]);
  });

  it("ask the tip for ETH's events and Aerodrome's three: its own Sync and the PoolCreated of its v2 and Slipstream factories", () => {
    const selectors = (chain: "BASE" | "ETH") => tipEvents(chain).map((event) => toEventSelector(event));
    const aerodrome = [AERODROME_SYNC_EVENT, AERODROME_POOL_CREATED_EVENT, SLIPSTREAM_POOL_CREATED_EVENT].map((event) => toEventSelector(event));
    expect(selectors("ETH").filter((selector) => aerodrome.includes(selector))).toEqual([]);
    expect(new Set(selectors("BASE"))).toEqual(new Set([...selectors("ETH"), ...aerodrome]));
    expect(v3StateEvents("BASE").events.map((event) => toEventSelector(event))).toEqual(v3StateEvents("ETH").events.map((event) => toEventSelector(event)));
  });

  it("derive Aerodrome's two WETH/USDC pools, one for each curve, from the clone of its implementation", () => {
    const { protocol, deployment } = resolveV2Venue("aerodrome", "BASE");
    expect(protocol.pairAddress(deployment, USDC, WETH, false)).toBe("0xcDAC0d6c6C59727a65F871236188350531885C43");
    expect(protocol.pairAddress(deployment, WETH, USDC, true)).toBe("0x3548029694fbB241D45FB24Ba0cd9c9d4E745f16");
    expect(() => protocol.pairAddress(deployment, USDC, WETH)).toThrow("needs its stable flag");
    expect(solidlyCloneInitCodeHash(deployment.poolImplementation!)).toBe(deployment.initCodeHash);
    expect(lookupRegisteredV2Factory("BASE", deployment.factory)?.protocolId).toBe("aerodrome");
  });

  it("leave Aerodrome's fee to its factory, per pool: the v2 workflow reads it, and a pool has no record before", () => {
    expect(resolveV2Venue("aerodrome", "BASE").protocol.fee).toEqual({ kind: "factory-getFee" });
  });

  it("derive the v2 pairs the factories' getPair returned, each with its own init code hash", () => {
    const uniswap = resolveV2Venue("uniswap", "BASE");
    const sushiswap = resolveV2Venue("sushiswap", "BASE");
    expect(uniswap.protocol.pairAddress(uniswap.deployment, USDC, WETH)).toBe("0x88A43bbDF9D098eEC7bCEda4e2494615dfD9bB9C");
    expect(sushiswap.protocol.pairAddress(sushiswap.deployment, USDC, WETH)).toBe("0x2F8818D1B0f3e3E295440c1C0cDDf40aAA21fA87");
    expect(uniswap.deployment.initCodeHash).not.toBe(sushiswap.deployment.initCodeHash);
  });

  it("name SushiSwap as the owner of the factory once listed as Uniswap's", () => {
    expect(lookupRegisteredV2Factory("BASE", "0x71524B4f93c58fcbF659783284E38825f0622859")?.protocolId).toBe("sushiswap");
    expect(lookupRegisteredV2Factory("BASE", "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6")?.protocolId).toBe("uniswap");
  });

  it("derive the Uniswap v3 pool the factory's getPool returned", () => {
    const { protocol, deployment } = resolveV3Venue("uniswap", "BASE");
    expect(protocol.poolAddress(deployment, USDC, WETH, 500)).toBe("0xd0b53D9277642d899DF5C87A3966A349A798F224");
  });

  it("give Uniswap v3 the three tiers only BASE enables, and ETH none of them", () => {
    const base = resolveV3Venue("uniswap", "BASE");
    expect(venuePoolKeys(base)).toEqual([100, 200, 300, 400, 500, 3000, 10000]);
    expect(venuePoolKeys(base).map((tier) => venueTickSpacingFor(base, tier))).toEqual([1, 4, 6, 8, 10, 60, 200]);
    expect(() => venueTickSpacingFor(base, 2500)).toThrow("no 2500 pool key");
    expect(() => venueTickSpacingFor(resolveV3Venue("uniswap", "ETH"), 200)).toThrow("no 200 tier");
  });

  it("tell PancakeSwap v3 on BASE from ETH's by the chain: the factory's address is the same", () => {
    const base = v3VenueBySourceId("BASE", PANCAKESWAP_V3_ETH.factory.toLowerCase());
    expect(base?.deployment).toMatchObject({ chain: "BASE", deployer: PANCAKESWAP_V3_ETH.deployer, router: "0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86" });
    expect(base?.deployment.router).not.toBe(PANCAKESWAP_V3_ETH.router);
    expect(resolveV3Venue("sushiswap", "BASE").protocol.routerKind).toBe("swap-router");
  });

  it("have one v4 PoolManager", () => {
    expect(resolveV4Venue("uniswap", "BASE").deployment.poolManager).toBe("0x498581fF718922c3f8e6A244956aF099B2652b2b");
  });
});

describe("BASE's token list", () => {
  it("names WETH, USDC and cbBTC as hubs, USDC alone as a stablecoin, and keeps its two targets", async () => {
    const entries = await createManualSource({ filePath: manualTokenFile("BASE") }).fetch("BASE");
    expect(entries.filter(({ role }) => role === "hub")).toEqual([
      { chain: "BASE", address: WETH.toLowerCase() as Address, role: "hub", symbol: "WETH" },
      { chain: "BASE", address: USDC.toLowerCase() as Address, role: "hub", symbol: "USDC", meta: { stablecoin: true } },
      { chain: "BASE", address: CBBTC.toLowerCase() as Address, role: "hub", symbol: "cbBTC" },
    ]);
    expect(entries.filter(({ role }) => role === "target").map(({ address }) => address)).toEqual([
      "0x2c271ddf484ac0386d216eb7eb9ff02d4dc0f6aa", "0xd993935e13851dd7517af10687ec7e5022127228",
    ]);
    expect(entries.find(({ address }) => address === BASE.wrappedNative.address.toLowerCase())?.role).toBe("hub");
  });
});
