import { describe, expect, it } from "bun:test";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import type { EndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import type { LogRangeRequest } from "../get-logs";
import { RangeLogSource } from "../source";
import type { LogPage } from "../types";
import { readAll } from "./read-all";

const request: LogRangeRequest = { streamId: "sync", shape: "dense-topic", event: UNIV2_SYNC_EVENT, fromBlock: 1n, toBlock: 5n };

function harness(failAt?: number) {
  const ranges: { fromBlock: bigint; toBlock: bigint }[] = [];
  const pool = createRpcPool({
    config: { ...ETHEREUM, rpcs: [{ url: "fake", roles: ["logs"], measured: { ...ETHEREUM.rpcs.find(({ roles }) => roles.includes("logs"))!.measured, maxLogsRangeByDenseTopic: 2 } }] },
    defaultMaxRequestsPerSecond: Infinity,
    createClient: (_url, instrument) => ({
      getLogs: (parameters: { fromBlock: bigint; toBlock: bigint }) => instrument("eth_getLogs", async () => {
        ranges.push({ fromBlock: parameters.fromBlock, toBlock: parameters.toBlock });
        if (ranges.length === failAt) throw new RpcError("stream stopped", { method: "eth_getLogs", knownKind: "stuck-stream" });
        return [];
      }),
      getBlockNumber: () => instrument("eth_blockNumber", async () => 100n),
    } as unknown as EndpointClient),
  });
  return { source: new RangeLogSource({ pool, config: ETHEREUM }), ranges };
}

describe("LogSource", () => {
  it("returns contiguous inclusive pages even when every page is empty", async () => {
    const t = harness();
    const pages = await readAll(t.source, request);
    expect(t.source.chain).toBe("ETH");
    expect(pages).toEqual([{ from: 1n, to: 2n, logs: [] }, { from: 3n, to: 4n, logs: [] }, { from: 5n, to: 5n, logs: [] }]);
  });

  it("reads one page per call", async () => {
    const t = harness();
    expect((await t.source.page(request)).to).toBe(2n);
    expect(t.ranges).toHaveLength(1);
  });

  it("accepts an explicit restart position without maintaining a durable cursor", async () => {
    const t = harness();
    await t.source.page(request);
    const resumed = await readAll(t.source, { ...request, fromBlock: 3n });
    expect(resumed.map(({ from, to }) => [from, to])).toEqual([[3n, 4n], [5n, 5n]]);
  });

  it("propagates a failed page without returning coverage for it", async () => {
    const t = harness(2);
    const pages: LogPage[] = [];
    await expect(readAll(t.source, request, pages)).rejects.toMatchObject({ kind: "stuck-stream" });
    expect(pages).toEqual([{ from: 1n, to: 2n, logs: [] }]);
    expect(t.ranges).toHaveLength(2);
  });

  it("rejects invalid ranges before making requests", async () => {
    const t = harness();
    for (const invalid of [{ fromBlock: -1n, toBlock: 5n }, { fromBlock: 6n, toBlock: 5n }]) {
      await expect(t.source.page({ ...request, ...invalid })).rejects.toThrow("Invalid block interval");
    }
    expect(t.ranges).toEqual([]);
  });
});
