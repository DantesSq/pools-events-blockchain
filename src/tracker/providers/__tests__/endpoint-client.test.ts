import { describe, expect, it } from "bun:test";
import { numberToHex } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { createEndpointClient } from "../endpoint-client";
import { createRpcPool } from "../pool";

type RpcRequest = { id: number; method: string };

async function capture<T>(work: (requests: (RpcRequest | RpcRequest[])[]) => Promise<T>) {
  const original = globalThis.fetch;
  const requests: (RpcRequest | RpcRequest[])[] = [];
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const request = JSON.parse(String(args[1]?.body)) as RpcRequest | RpcRequest[];
    requests.push(request);
    const answer = (item: RpcRequest) => ({
      jsonrpc: "2.0", id: item.id,
      result: numberToHex(item.method === "eth_chainId" ? ETHEREUM.chainId : 100),
    });
    return new Response(JSON.stringify(Array.isArray(request) ? request.map(answer) : answer(request)), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    return await work(requests);
  } finally {
    globalThis.fetch = original;
  }
}

describe("endpoint batching", () => {
  for (const supportsBatch of [undefined, false]) {
    it(`sends separate requests when batch support is ${String(supportsBatch)}`, async () => {
      await capture(async (requests) => {
        const client = createEndpointClient("https://rpc.invalid", { supportsBatch });
        await Promise.all([client.getBlockNumber(), client.getChainId()]);
        expect(requests).toHaveLength(2);
        expect(requests.every((request) => !Array.isArray(request))).toBe(true);
      });
    });
  }

  it("batches supported endpoints and explicitly limits batches to two requests", async () => {
    await capture(async (requests) => {
      const client = createEndpointClient("https://rpc.invalid", { supportsBatch: true });
      const [head, chain, gas] = await Promise.all([client.getBlockNumber(), client.getChainId(), client.getGasPrice()]);
      expect([head, chain, gas]).toEqual([100n, ETHEREUM.chainId, 100n]);
      expect(requests).toHaveLength(2);
      expect(requests.map((request) => Array.isArray(request) ? request.length : 1).sort()).toEqual([1, 2]);
    });
  });

  for (const supportsBatch of [false, true]) {
    it(`pool client creation respects measured supportsBatch=${supportsBatch}`, async () => {
      await capture(async (requests) => {
        const pool = createRpcPool({
          config: { ...ETHEREUM, rpcs: [{ url: "https://rpc.invalid", roles: ["head"], measured: { ...ETHEREUM.rpcs.find(({ roles }) => roles.includes("head"))!.measured, supportsBatch } }] },
          defaultMaxRequestsPerSecond: Infinity,
        });
        await pool.use({ role: "head" }, (client, endpoint) => endpoint.together(2, () => Promise.all([client.getBlockNumber(), client.getChainId()])));
        expect(requests).toHaveLength(supportsBatch ? 1 : 2);
        expect(Array.isArray(requests[0])).toBe(supportsBatch);
      });
    });
  }
});
