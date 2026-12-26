import { describe, expect, it } from "bun:test";
import { toEventSelector, type Address } from "viem";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { venuePoolKeys } from "@/pools/v3/protocols/protocol";
import { resolveV3Venue, v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import { UNISWAP_V3 } from "@/pools/v3/protocols/uniswap/protocol";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import { HeadDiscovery } from "@/tracker/discovery/head";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import { stateStreamScopes } from "@/tracker/runner/state-families";
import { tipEvents } from "@/tracker/runner/tip-events";
import { CHAINS } from "..";
import { KUB } from "../kub";

const KKUB: Address = "0x67eBD850304c70d983B2d1b93ea79c7CD6c3F6b5";
const USDT: Address = "0x21CdC3706B8C7B1836Df0E533Dd884069521350B";
const USDC_E: Address = "0x31929a0fd776F971C5dd14bF03e1F9fF69D9c91c";

describe("KUB's contracts", () => {
  it("are KublerX's v3 factory alone, discovered from the block the explorer gives for its creation, and no v2", () => {
    const found = discoveryDeployments("KUB").map(({ target, deployBlock }) => [`${target.family}:${target.protocol}`, deployBlock]);
    expect(found).toEqual([["v3:kublerx", 31_936_260n]]);
    expect(allV2Venues().filter(({ deployment }) => deployment.chain === "KUB")).toEqual([]);
  });

  it("derive the pools KublerX's getPool returned at block 38,196,786, from the factory and its own hash", () => {
    const venue = resolveV3Venue("kublerx", "KUB");
    expect(venuePoolKeys(venue)).toEqual([100, 500, 3000, 10000]);
    expect(v3VenueBySourceId("KUB", venue.deployment.factory.toLowerCase())?.protocol).toBe(venue.protocol);
    expect(venue.protocol.poolAddress(venue.deployment, USDT, KKUB, 500)).toBe("0x7b7c3eF4dD11B2C994E5d93468F1E9586713bF0B");
    expect(venue.protocol.poolAddress(venue.deployment, KKUB, USDC_E, 500)).toBe("0x8D56D2FbA2B43CE8DDc0863bD4eB3959b5799924");
    expect(venue.deployment.deployer).toBeUndefined();
    expect(venue.deployment.initCodeHash).not.toBe(resolveV3Venue("uniswap", "ETH").deployment.initCodeHash);
  });

  it("read KublerX with Uniswap v3's events, decoders and slot0, and the original SwapRouter", () => {
    const { protocol } = resolveV3Venue("kublerx", "KUB");
    expect(protocol.id).toBe("kublerx");
    expect(protocol.events).toBe(UNISWAP_V3.events);
    expect(protocol.poolEventDecoders).toBe(UNISWAP_V3.poolEventDecoders);
    expect(protocol.slot0Abi).toBe(UNISWAP_V3.slot0Abi);
    expect(protocol.routerKind).toBe("swap-router");
  });

  it("run as a v3-only chain: one state stream, and a block's event list without Sync", () => {
    expect(stateStreamScopes("KUB").map(({ family }) => family)).toEqual(["v3"]);
    const selectors = tipEvents("KUB").map((event) => toEventSelector(event));
    expect(selectors).toContain(toEventSelector(UNISWAP_V3.events.swap));
    expect(selectors).not.toContain(toEventSelector(UNIV2_SYNC_EVENT));
  });
});

describe("KUB's endpoints", () => {
  it("are two hosts of one operator, each serving every role, so the head is never checked by another", () => {
    expect(KUB.rpcs.map(({ url }) => new URL(url).host)).toEqual(["rpc.kubchain.io", "rpc.bitkubchain.io"]);
    for (const { roles } of KUB.rpcs) expect(roles).toEqual(["logs", "block-logs", "state", "head"]);
  });

  it("claim state at the head and none at old blocks, against the probe: the nodes hold about 890 blocks", () => {
    for (const { measured } of KUB.rpcs) {
      expect(measured.recentState).toBe(true);
      expect(measured.archive).toBe(false);
      expect(measured.supportsLogsByBlockHash).toBe(true);
    }
    expect(KUB.getLogs.tipByBlockHash).toBe(true);
  });

  it("page state reads by 250: a page of 500 tick reads was answered HTTP 403", () => {
    for (const { measured } of KUB.rpcs) expect(measured.maxMulticallCalls).toBe(250);
  });

  it("ask for no range of logs wider than the probe saw served", () => {
    for (const { measured } of KUB.rpcs) expect(KUB.getLogs.maxRange).toBeLessThanOrEqual(measured.maxLogsRangeByDenseTopic);
  });
});

describe("KUB's block settings", () => {
  it("count 3 s blocks: a 3.2-minute reorg window, a day of retention, a checkpoint a minute", () => {
    expect(CHAINS.KUB).toBe(KUB);
    expect(KUB.reorgDepth * KUB.blockTimeMs).toBe(192_000);
    expect(KUB.stateRetentionBlocks * KUB.blockTimeMs).toBe(86_400_000);
    expect(KUB.stateGapThresholdBlocks * KUB.blockTimeMs).toBe(300_000);
    expect(KUB.checkpointIntervalBlocks! * KUB.blockTimeMs).toBe(60_000);
    expect(KUB.checkpointIntervalBlocks! * 3).toBeLessThan(KUB.reorgDepth);
    expect(KUB.discoveryConfirmations).toBeLessThan(KUB.reorgDepth);
  });

  it("keep every block a restart replays or a reorg unwinds inside the 890 blocks the nodes hold state for", () => {
    expect(KUB.stateGapThresholdBlocks + KUB.reorgDepth).toBeLessThan(890);
  });

  it("has no socket list, not an empty one: 24 of 10,000 blocks held a v3 Swap, and D68's range read takes the last block with a log as the head", () => {
    expect("headSockets" in KUB).toBe(false);
  });

  it("polls the head a second into each 3 s slot, and head discovery starts", () => {
    expect(KUB.pollIntervalMs).toBe(KUB.blockTimeMs);
    expect(KUB.headPollDelayMs).toBe(1_000);
    const logs = { chain: "KUB" as const, page: async () => { throw new Error("no log read is expected"); } };
    expect(() => new HeadDiscovery({ db: undefined as never, pool: undefined as never, logs, config: KUB })).not.toThrow();
  });
});

describe("KUB's token list", () => {
  it("names KKUB and the two bridged stablecoins KublerX pairs it with as hubs, none twice", async () => {
    const entries = await createManualSource({ filePath: manualTokenFile("KUB") }).fetch("KUB");
    const hubs = entries.filter(({ role }) => role === "hub");
    expect(hubs.map(({ symbol }) => symbol)).toEqual(["KKUB", "USDT", "USDC.e"]);
    expect(hubs.map(({ address }) => address)).toEqual([KKUB, USDT, USDC_E].map((address) => address.toLowerCase() as Address));
    expect(hubs[0]!.address).toBe(KUB.wrappedNative.address.toLowerCase() as Address);
    expect(hubs.filter(({ meta }) => (meta as { stablecoin?: boolean } | undefined)?.stablecoin === true).map(({ symbol }) => symbol)).toEqual(["USDT", "USDC.e"]);
    expect(new Set(entries.map(({ address }) => address)).size).toBe(entries.length);
  });
});
