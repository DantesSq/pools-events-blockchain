import { describe, expect, it } from "bun:test";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { RpcError } from "../errors";
import { createRpcPool } from "../pool";

/**
 * What the provider layer ASSUMES about viem and about real endpoints, checked on the network.
 * Gate: TRACKER_LIVE=1. A dozen read-only requests.
 */

const LIVE = process.env.TRACKER_LIVE === "1";
const maybe = LIVE ? describe : describe.skip;
const batchConfig = {
  ...ETHEREUM,
  rpcs: ETHEREUM.rpcs.map((rpc) => ({ ...rpc, measured: { ...rpc.measured, supportsBatch: true } })),
};

maybe("rpc pool — live", () => {
  it("`together` groups two actions when batching is enabled, without proving backend consistency", async () => {
    const realFetch = globalThis.fetch;
    const bodies: unknown[] = [];
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const body = args[1]?.body;
      if (typeof body === "string") bodies.push(JSON.parse(body));
      return realFetch(...args);
    }) as typeof fetch;

    try {
      const pool = createRpcPool({ config: batchConfig });
      const [head, chainId] = await pool.use({ role: "logs" }, (client, endpoint) =>
        endpoint.together(2, () => Promise.all([client.getBlockNumber(), client.getChainId()]))
      );

      expect(head).toBeGreaterThan(26_000_000n);
      expect(chainId).toBe(ETHEREUM.chainId);
      expect(bodies).toHaveLength(1);
      expect((bodies[0] as { method: string }[]).map((r) => r.method)).toEqual(["eth_blockNumber", "eth_chainId"]);
      expect(pool.stats().reduce((sum, endpoint) => sum + endpoint.requests, 0)).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 30_000);

  it("WITHOUT `together`, the rate limiter splits them into separate requests", async () => {
    const realFetch = globalThis.fetch;
    let posts = 0;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => (posts++, realFetch(...args))) as typeof fetch;
    try {
      const pool = createRpcPool({ config: batchConfig });
      await pool.use({ role: "logs" }, (client) => Promise.all([client.getBlockNumber(), client.getChainId()]));
      expect(posts).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 30_000);

  it("`getBlockNumber` is never served from viem's cache", async () => {
    const pool = createRpcPool({ config: ETHEREUM });
    await pool.use({ role: "head" }, (client) => client.getBlockNumber());
    await pool.use({ role: "head" }, (client) => client.getBlockNumber());
    expect(pool.stats().reduce((sum, endpoint) => sum + endpoint.requests, 0)).toBe(2);
  }, 30_000);

  it("a real over-wide getLogs comes back classified, with the provider's own numbers", async () => {
    const blastOnly = { ...ETHEREUM, rpcs: ETHEREUM.rpcs.filter((rpc) => rpc.url.includes("blastapi")) };
    const pool = createRpcPool({ config: blastOnly });
    const head = await pool.use({ role: "state" }, (client) => client.getBlockNumber());
    const error = await pool
      .use({ role: "logs" }, (client) =>
        client.getLogs({ event: UNIV2_SYNC_EVENT, fromBlock: head - 600n, toBlock: head - 100n })
      )
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).kind).toBe("range-too-wide");
    expect((error as RpcError).providerStatedMaxRange).toBe(10);
  }, 30_000);

  it("historical reads go to an archive endpoint and succeed", async () => {
    const pool = createRpcPool({ config: ETHEREUM });
    const balance = await pool.use({ role: "state", needsArchive: true }, (client) =>
      client.getBalance({ address: "0x0000000000000000000000000000000000000000", blockNumber: 1n })
    );
    expect(typeof balance).toBe("bigint");
  }, 30_000);
});
