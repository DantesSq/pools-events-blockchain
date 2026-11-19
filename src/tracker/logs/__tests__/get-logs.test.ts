import { describe, expect, it } from "bun:test";
import { ETHEREUM } from "@/chains/ethereum";
import type { RpcCapabilities } from "@/chains/types";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import type { EndpointClient, RequestInstrument } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { createAdaptiveGetLogs, type LogRangeRequest } from "../get-logs";

type PageLogs = Awaited<ReturnType<ReturnType<typeof createAdaptiveGetLogs>>>["logs"];
type Answer = { logs?: PageLogs | Error; head?: bigint | Error; waitForHead?: Promise<void> };
type EndpointScript = { url: string; range: number; answers: Answer[]; measured?: Partial<RpcCapabilities> };

function harness(scripts: EndpointScript[], minUsefulRange = 1) {
  const calls: { url: string; from: bigint; to: bigint }[] = [];
  const heads: { url: string; cacheTime: number }[] = [];
  const rpcs = scripts.map((script) => ({
    url: script.url,
    roles: ["logs"] as const,
    measured: {
      ...ETHEREUM.rpcs[0]!.measured,
      maxLogsRangeByAddress: script.range,
      maxLogsRangeBySparseTopic: script.range,
      maxLogsRangeByDenseTopic: script.range,
      ...script.measured,
    },
  }));
  const pool = createRpcPool({
    config: { ...ETHEREUM, rpcs },
    defaultMaxRequestsPerSecond: Infinity,
    log: { warn: () => {} },
    createClient: (url: string, instrument: RequestInstrument) => {
      const script = scripts.find((entry) => entry.url === url)!;
      let index = 0;
      let current: Answer;
      return {
        getLogs: (parameters: { fromBlock: bigint; toBlock: bigint }) => {
          current = script.answers[index++]!;
          if (!current) throw new Error("Unexpected request");
          const answer = current;
          return instrument("eth_getLogs", async () => {
            calls.push({ url, from: parameters.fromBlock, to: parameters.toBlock });
            if (answer.logs instanceof Error) throw answer.logs;
            return answer.logs ?? [];
          });
        },
        getBlockNumber: (options: { cacheTime: number }) => {
          const answer = current;
          return instrument("eth_blockNumber", async () => {
            heads.push({ url, cacheTime: options.cacheTime });
            await answer.waitForHead;
            if (answer.head instanceof Error) throw answer.head;
            return answer.head ?? 1_000n;
          });
        },
      } as unknown as EndpointClient;
    },
  });
  return { read: createAdaptiveGetLogs(pool, { initialRange: 5, minUsefulRange, maxRange: 100 }), calls, heads, pool };
}

const request: LogRangeRequest = {
  streamId: "sync",
  shape: "dense-topic",
  event: UNIV2_SYNC_EVENT,
  fromBlock: 100n,
  toBlock: 199n,
};
const tooWide = () => new RpcError("block range too wide", { method: "eth_getLogs" });

describe("adaptive getLogs", () => {
  it("does not re-probe an unstated range cap on later pages", async () => {
    const t = harness([{ url: "a", range: 10, answers: [{ logs: tooWide() }, ...Array.from({ length: 9 }, () => ({}))] }]);
    let fromBlock = 100n;
    for (let i = 0; i < 9; i++) {
      const page = await t.read({ ...request, fromBlock });
      fromBlock = page.to + 1n;
    }
    expect(t.calls[0]!.to - t.calls[0]!.from + 1n).toBe(10n);
    expect(t.calls.slice(1).map(({ from, to }) => to - from + 1n)).toEqual(Array(9).fill(5n));
  });

  it("keeps sparse and dense address streams independent on the same endpoint", async () => {
    const error = new RpcError("too many results", { method: "eth_getLogs" });
    const t = harness([{ url: "a", range: 10, answers: [{ logs: error }, {}, {}, {}] }]);
    const addressRequest: LogRangeRequest = { ...request, shape: "address", address: ETHEREUM.wrappedNative.address };
    expect((await t.read({ ...addressRequest, streamId: "dense" })).to).toBe(104n);
    expect((await t.read({ ...addressRequest, streamId: "sparse" })).to).toBe(109n);
    expect((await t.read({ ...addressRequest, streamId: "dense" })).to).toBe(104n);
  });

  it("shrinks a timed-out stream before failover and retains that range on return", async () => {
    const timeout = new RpcError("request timed out", { method: "eth_getLogs" });
    const t = harness([
      { url: "a", range: 10, answers: [{ logs: timeout }, {}] },
      { url: "b", range: 3, answers: [{}] },
    ]);
    expect((await t.read(request)).to).toBe(102n);
    expect((await t.read(request)).to).toBe(104n);
    expect(t.calls).toEqual([
      { url: "a", from: 100n, to: 109n },
      { url: "b", from: 100n, to: 102n },
      { url: "a", from: 100n, to: 104n },
    ]);
    expect(t.pool.stats()[0]!.errorsByKind.timeout).toBe(1);
  });

  it("reaches a one-block page even when minUsefulRange is larger", async () => {
    const error = new RpcError("response too large", { method: "eth_getLogs" });
    const t = harness([
      { url: "too-small", range: 2, answers: [] },
      { url: "a", range: 8, answers: [{ logs: error }, { logs: error }, { logs: error }, {}] },
    ], 4);
    expect(await t.read(request)).toEqual({ from: 100n, to: 100n, logs: [] });
    expect(t.calls.map(({ from, to }) => to - from + 1n)).toEqual([8n, 4n, 2n, 1n]);
    expect(t.calls.every(({ url }) => url === "a")).toBe(true);
  });

  it("surfaces stuck-stream at one block without failing over", async () => {
    const resultLimit = new RpcError("response-too-large", { method: "eth_getLogs" });
    const t = harness([
      { url: "a", range: 2, answers: [{ logs: resultLimit }, { logs: resultLimit }] },
      { url: "b", range: 10, answers: [] },
    ]);
    const error = await t.read(request).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).kind).toBe("stuck-stream");
    expect((error as RpcError).cause).toBe(resultLimit);
    expect(t.calls).toEqual([{ url: "a", from: 100n, to: 101n }, { url: "a", from: 100n, to: 100n }]);
  });

  it("returns the actual inclusive interval even for an empty page", async () => {
    const t = harness([{ url: "a", range: 10, answers: [{}] }]);
    expect(await t.read(request)).toEqual({ from: 100n, to: 109n, logs: [] });
    expect(t.heads).toEqual([{ url: "a", cacheTime: 0 }]);
    expect(t.pool.stats()[0]!.requests).toBe(2);
  });

  it("shrinks on the same endpoint without skipping the failed start", async () => {
    const t = harness([{ url: "a", range: 10, answers: [{ logs: tooWide() }, {}] }]);
    expect(await t.read(request)).toEqual({ from: 100n, to: 104n, logs: [] });
    expect(t.calls).toEqual([{ url: "a", from: 100n, to: 109n }, { url: "a", from: 100n, to: 104n }]);
  });

  it("uses provider result-limit hints", async () => {
    const error = new RpcError("too many results [0x64, 0x66]", { method: "eth_getLogs" });
    const t = harness([{ url: "a", range: 10, answers: [{ logs: error }, {}] }]);
    expect((await t.read(request)).to).toBe(102n);
  });

  it("discards nonempty partial results and retries from the same start with the next endpoint's cap", async () => {
    const partial = [{ blockNumber: 100n }] as PageLogs;
    const t = harness([
      { url: "a", range: 10, answers: [{ logs: partial, head: 108n }] },
      { url: "b", range: 3, answers: [{}] },
    ]);
    expect(await t.read(request)).toEqual({ from: 100n, to: 102n, logs: [] });
    expect(t.calls).toEqual([{ url: "a", from: 100n, to: 109n }, { url: "b", from: 100n, to: 102n }]);
  });

  it("rejects an empty response from a lagging endpoint too", async () => {
    const t = harness([{ url: "a", range: 10, answers: [{ head: 108n }] }]);
    const error = await t.read(request).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).kind).toBe("behind-head");
  });

  it("accepts a head exactly at the page end and clips the requested tail", async () => {
    const logs = [{ blockNumber: 101n }] as PageLogs;
    const t = harness([{ url: "a", range: 10, answers: [{ logs, head: 102n }] }]);
    expect(await t.read({ ...request, toBlock: 102n })).toEqual({ from: 100n, to: 102n, logs });
  });

  it("fails over when the head action fails even if logs succeeded", async () => {
    const t = harness([
      { url: "a", range: 10, answers: [{ head: new Error("fetch failed") }] },
      { url: "b", range: 5, answers: [{}] },
    ]);
    expect((await t.read(request)).to).toBe(104n);
    expect(t.calls.map((call) => call.url)).toEqual(["a", "b"]);
  });

  it("fails over on a transient log error", async () => {
    const t = harness([
      { url: "a", range: 10, answers: [{ logs: new Error("fetch failed") }] },
      { url: "b", range: 5, answers: [{}] },
    ]);
    expect((await t.read(request)).to).toBe(104n);
  });

  it("fails over on routing errors without shrinking the stream or shared ceiling", async () => {
    const routing = new RpcError("Can't route your request to suitable provider", { method: "eth_getLogs", code: 12 });
    const t = harness([
      { url: "a", range: 10, answers: [{ logs: routing }, {}, {}] },
      { url: "b", range: 5, answers: [{}] },
    ]);
    expect((await t.read(request)).to).toBe(104n);
    expect((await t.read(request)).to).toBe(109n);
    expect((await t.read({ ...request, streamId: "other-sync" })).to).toBe(109n);
    expect(t.calls).toEqual([
      { url: "a", from: 100n, to: 109n },
      { url: "b", from: 100n, to: 104n },
      { url: "a", from: 100n, to: 109n },
      { url: "a", from: 100n, to: 109n },
    ]);
  });

  it("surfaces minimum-range exhaustion instead of looping", async () => {
    const t = harness([{ url: "a", range: 1, answers: [{ logs: tooWide() }] }]);
    const error = (await t.read(request).catch((e) => e)) as RpcError;
    expect(error.kind).toBe("unsupported");
    expect(t.calls).toHaveLength(1);
  });

  it("tries another endpoint when one refuses even a single block, without benching it", async () => {
    const t = harness([
      { url: "a", range: 1, answers: [{ logs: tooWide() }] },
      { url: "b", range: 1, answers: [{}] },
    ]);
    expect(await t.read(request)).toMatchObject({ from: 100n, to: 100n });
    expect(t.calls.map((call) => call.url)).toEqual(["a", "b"]);
    expect(t.pool.stats()[0]!.coolingDownUntil).toBeNull();
  });

  it("waits for both batch members before retrying a rejected log request", async () => {
    let releaseHead!: () => void;
    const waitForHead = new Promise<void>((resolve) => { releaseHead = resolve; });
    const t = harness([{ url: "a", range: 10, answers: [{ logs: tooWide(), waitForHead }, {}] }]);
    const pending = t.read(request);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(t.calls).toHaveLength(1);
      expect(t.heads).toHaveLength(1);
    } finally {
      releaseHead();
    }
    expect((await pending).to).toBe(104n);
    expect(t.calls).toHaveLength(2);
  });

  it("retains stream range across pages and regrows after result-limit failures", async () => {
    const error = new RpcError("too many results", { method: "eth_getLogs" });
    const t = harness([{ url: "a", range: 10, answers: [{ logs: error }, {}, {}, {}, {}] }]);
    let fromBlock = 100n;
    for (let i = 0; i < 4; i++) {
      const page = await t.read({ ...request, fromBlock });
      fromBlock = page.to + 1n;
    }
    expect(t.calls.map(({ from, to }) => [from, to])).toEqual([
      [100n, 109n], [100n, 104n], [105n, 109n], [110n, 114n], [115n, 124n],
    ]);
  });

  it("skips endpoints with no usable measurement for the filter shape", async () => {
    const t = harness([
      { url: "a", range: 10, measured: { maxLogsRangeByDenseTopic: 0 }, answers: [] },
      { url: "b", range: 5, answers: [{}] },
    ]);
    expect((await t.read(request)).to).toBe(104n);
    expect(t.calls.map((call) => call.url)).toEqual(["b"]);
  });

  it("uses the address measurement for an address filter", async () => {
    const t = harness([{ url: "a", range: 10, measured: { maxLogsRangeByAddress: 2 }, answers: [{}] }]);
    expect((await t.read({ ...request, shape: "address", address: ETHEREUM.wrappedNative.address })).to).toBe(101n);
  });

  it("rejects invalid intervals and mismatched filter shapes before any requests", async () => {
    const t = harness([{ url: "a", range: 10, answers: [] }]);
    await expect(t.read({ ...request, fromBlock: -1n })).rejects.toThrow("Invalid block interval");
    await expect(t.read({ ...request, toBlock: 99n })).rejects.toThrow("Invalid block interval");
    await expect(t.read({ ...request, shape: "address" })).rejects.toThrow("measured shape");
    await expect(t.read({ ...request, address: ETHEREUM.wrappedNative.address })).rejects.toThrow("measured shape");
    await expect(t.read({ streamId: "creation", shape: "sparse-topic", fromBlock: 1n, toBlock: 2n })).rejects.toThrow("need an event");
    expect(t.calls).toEqual([]);
  });
});
