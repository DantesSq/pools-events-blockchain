import { describe, expect, it } from "bun:test";
import { createGetLogsByBlockHash } from "@/tracker/logs/get-logs";
import { TipAnswers } from "@/tracker/logs/tip-answers";
import { TipRead } from "@/tracker/logs/tip-read";
import { tipEvents } from "@/tracker/runner/tip-events";
import type { EndpointClient } from "@/tracker/providers/endpoint-client";
import { createRpcPool } from "@/tracker/providers/pool";
import { RpcError } from "@/tracker/providers/errors";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { ARBITRUM } from "../arbitrum";
import { BASE } from "../base";
import { BSC } from "../bsc";
import { CHILIZ } from "../chiliz";
import { KUB } from "../kub";
import { MANTLE } from "../mantle";
import { ETHEREUM } from "../ethereum";
import { POLYGON } from "../polygon";
import { ROBINHOOD } from "../robinhood";
import type { ChainConfig, RpcRole } from "../types";

const CHAINS = [ETHEREUM, BSC, BASE, ROBINHOOD, POLYGON, ARBITRUM, CHILIZ, MANTLE, KUB];
const hosts = (config: ChainConfig, role: RpcRole) => config.rpcs.filter(({ roles }) => roles.includes(role)).map(({ url }) => new URL(url).host);

describe("endpoint roles", () => {
  it("asks ETH's endpoints in the order their latency was measured (D48, D50, D66)", () => {
    expect(hosts(ETHEREUM, "head")).toEqual(["ethereum-rpc.publicnode.com", "rpc-eth.blockmachine.io", "ethereum-rpc.blockreq.com", "rpc.mevblocker.io", "eth.drpc.org"]);
    expect(hosts(ETHEREUM, "block-logs")).toEqual(["rpc-eth.blockmachine.io", "ethereum-rpc.blockreq.com", "eth-mainnet.public.blastapi.io", "eth.drpc.org"]);
    expect(hosts(ETHEREUM, "logs")).toEqual(["rpc.mevblocker.io", "eth-mainnet.public.blastapi.io", "eth.drpc.org"]);
    expect(hosts(ETHEREUM, "state")).toEqual(["rpc.mevblocker.io", "eth-mainnet.public.blastapi.io", "eth.drpc.org"]);
  });

  it("asks BASE's endpoints as its probe, two-hour runs (D69), the VPS runs of 2026-12-21 and the new VPS's tenderly run of 2026-12-24 decided", () => {
    expect(hosts(BASE, "block-logs")).toEqual(["base.rpc.sentio.xyz", "rpc-base.blockmachine.io", "base.api.pocket.network"]);
    expect(hosts(BASE, "logs")).toEqual(["gateway.tenderly.co", "base.api.pocket.network"]);
    expect(hosts(BASE, "head")).toEqual(["mainnet.base.org", "base.api.pocket.network"]);
    expect(hosts(BASE, "state")).toEqual(["base.rpc.sentio.xyz", "mainnet.base.org"]);
  });

  it("keeps BASE inside the 60 requests a minute blockmachine and Pocket allow an IP, ETH's 10 at blockmachine counted", () => {
    const perMinute = (host: string) => BASE.rpcs.find(({ url }) => new URL(url).host === host)!.maxRequestsPerSecond! * 60;
    expect(perMinute("rpc-base.blockmachine.io") + 10).toBeLessThanOrEqual(60);
    expect(perMinute("base.api.pocket.network")).toBeLessThanOrEqual(60);
    // the tip read alone, should it land there
    expect(perMinute("rpc-base.blockmachine.io")).toBeGreaterThanOrEqual(60_000 / BASE.pollIntervalMs);
  });

  it("gives BASE's tip read an endpoint for a whole reorg window, and every head another operator to check it", () => {
    const pool = createRpcPool({ config: BASE, log: { warn: () => {} }, createClient: () => ({}) as unknown as EndpointClient });
    const feed = { header: () => undefined, newest: () => undefined };
    expect(() => new TipRead({ pool, config: BASE, feed, answers: new TipAnswers(), events: tipEvents("BASE") })).not.toThrow();
    const pushing = BASE.headSockets!.map(({ url }) => new URL(url).host);
    expect(pushing).toEqual(["rpc-base.blockmachine.io", "base.rpc.sentio.xyz"]);
    expect(hosts(BASE, "block-logs").slice(0, 2).sort()).toEqual([...pushing].sort());
  });

  it("reads BASE's catch-up in pages every `logs` endpoint was seen to serve with the full filter", () => {
    expect(BASE.getLogs.maxRange).toBe(500);
    const logs = BASE.rpcs.filter(({ roles }) => roles.includes("logs"));
    expect(logs.filter(({ measured }) => measured.maxLogsRangeByDenseTopic < BASE.getLogs.maxRange || !measured.archive)).toEqual([]);
  });

  it.each(CHAINS.map((config) => [config.chain, config] as const))("has a second endpoint on %s for a block's logs, each measured to serve them by hash", (_chain, config) => {
    const endpoints = config.rpcs.filter(({ roles }) => roles.includes("block-logs"));
    expect(endpoints.length).toBeGreaterThan(1);
    expect(endpoints.filter(({ measured }) => !measured.supportsLogsByBlockHash)).toEqual([]);
  });

  it("reads one block's logs from the next block-logs endpoint when one fails, never from a range-only one", async () => {
    const asked: string[] = [];
    const block = { number: 7n, hash: `0x${"07".repeat(32)}`, parentHash: `0x${"06".repeat(32)}` } as const;
    const down = hosts(ETHEREUM, "block-logs").slice(0, 3);
    const pool = createRpcPool({
      config: ETHEREUM, defaultMaxRequestsPerSecond: Infinity, retryWaitMaxMs: 0, log: { warn: () => {} },
      createClient: (url, instrument) => ({
        getLogs: () => instrument("eth_getLogs", async () => {
          asked.push(new URL(url).host);
          if (down.includes(new URL(url).host)) throw new RpcError("fetch failed", { method: "eth_getLogs" });
          return [];
        }),
      }) as unknown as EndpointClient,
    });
    expect(await createGetLogsByBlockHash(pool)(block, { event: UNIV2_SYNC_EVENT })).toEqual({ from: 7n, to: 7n, logs: [] });
    expect(asked).toEqual([...down, "eth.drpc.org"]);
  });
});
