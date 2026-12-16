import { describe, expect, it } from "bun:test";
import { createGetLogsByBlockHash } from "@/tracker/logs/get-logs";
import type { EndpointClient } from "@/tracker/providers/endpoint-client";
import { createRpcPool } from "@/tracker/providers/pool";
import { RpcError } from "@/tracker/providers/errors";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { BASE } from "../base";
import { BSC } from "../bsc";
import { ETHEREUM } from "../ethereum";
import { ROBINHOOD } from "../robinhood";
import type { ChainConfig, RpcRole } from "../types";

const CHAINS = [ETHEREUM, BSC, BASE, ROBINHOOD];
const hosts = (config: ChainConfig, role: RpcRole) => config.rpcs.filter(({ roles }) => roles.includes(role)).map(({ url }) => new URL(url).host);

describe("endpoint roles", () => {
  it("asks ETH's endpoints in the order their latency was measured (D48, D50, D66)", () => {
    expect(hosts(ETHEREUM, "head")).toEqual(["ethereum-rpc.publicnode.com", "rpc-eth.blockmachine.io", "ethereum-rpc.blockreq.com", "rpc.mevblocker.io", "eth.drpc.org"]);
    expect(hosts(ETHEREUM, "block-logs")).toEqual(["rpc-eth.blockmachine.io", "ethereum-rpc.blockreq.com", "eth-mainnet.public.blastapi.io", "eth.drpc.org"]);
    expect(hosts(ETHEREUM, "logs")).toEqual(["rpc.mevblocker.io", "eth-mainnet.public.blastapi.io", "eth.drpc.org"]);
    expect(hosts(ETHEREUM, "state")).toEqual(["rpc.mevblocker.io", "eth-mainnet.public.blastapi.io", "eth.drpc.org"]);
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
