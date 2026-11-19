import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { ETHEREUM } from "@/chains/ethereum";
import { UNISWAP_V2_ETH } from "@/pools/v2/protocols/uniswap/chains/ethereum";
import { UNIV2_PAIR_CREATED_EVENT, UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { createEndpointClient, toRpcError, type RequestInstrument } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { createAdaptiveGetLogs, type LogRangeRequest } from "../get-logs";

const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
type PageLogs = Awaited<ReturnType<ReturnType<typeof createAdaptiveGetLogs>>>["logs"];
type RequestMeasurement = { endpoint: string; method: string; elapsedMs: number; errorKind?: string; errorCode?: number };
type PageMeasurement = { endpoint: string; streamId: string; from: bigint; to: bigint; logs: number; elapsedMs: number };

function comparableLogs(logs: PageLogs): string[] {
  return logs.map((log) => JSON.stringify({
    address: log.address.toLowerCase(),
    blockHash: log.blockHash,
    blockNumber: log.blockNumber.toString(),
    transactionHash: log.transactionHash,
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
    removed: log.removed,
    topics: log.topics,
    data: log.data,
  })).sort();
}

maybe("adaptive getLogs — live", () => {
  it("matches all three filter shapes across endpoints with different page limits", async () => {
    const startedAt = new Date().toISOString();
    const requestLimit = 80;
    let sent = 0;
    const deadline = Date.now() + 150_000;
    const report = {
      chain: ETHEREUM.chain,
      stage: "3b",
      startedAt,
      requestLimit,
      status: "running",
      failure: undefined as string | undefined,
      requests: [] as RequestMeasurement[],
      pages: [] as PageMeasurement[],
      heads: [] as { endpoint: string; block: bigint }[],
      boundaries: [] as { endpoint: string; when: string; fromHash: string; toHash: string }[],
      comparisons: [] as { streamId: string; logs: number; equal: boolean }[],
      failover: undefined as { attemptedEndpoints: string[]; observed: boolean; logs: number; equal: boolean; from: bigint; to: bigint } | undefined,
    };
    const logEndpoints = ETHEREUM.rpcs.filter((rpc) => rpc.roles.includes("logs") && rpc.roles.includes("state"));
    const comparisonIndex = Number(process.env.TRACKER_LIVE_COMPARISON_INDEX ?? "2");
    expect(Number.isSafeInteger(comparisonIndex) && comparisonIndex > 0 && comparisonIndex < logEndpoints.length).toBe(true);
    const endpoints = [logEndpoints[0]!, logEndpoints[comparisonIndex]!];
    const createClient = (url: string, instrument: RequestInstrument) => createEndpointClient(url, {
          instrument: (method, send) => instrument(method, async () => {
            if (sent >= requestLimit || Date.now() >= deadline) {
              throw new RpcError("Live validation budget exhausted", { method, knownKind: "execution" });
            }
            sent += 1;
            const measurement: RequestMeasurement = { endpoint: url, method, elapsedMs: 0 };
            report.requests.push(measurement);
            const began = performance.now();
            try {
              return await send();
            } catch (error) {
              const failure = toRpcError(error, method);
              measurement.errorKind = failure.kind;
              measurement.errorCode = failure.code;
              throw error;
            } finally {
              measurement.elapsedMs = Math.round(performance.now() - began);
            }
          }),
    });
    const runners = endpoints.map((rpc) => {
      const pool = createRpcPool({
        config: { ...ETHEREUM, rpcs: [rpc] },
        createClient,
      });
      return { rpc, pool, read: createAdaptiveGetLogs(pool, ETHEREUM.getLogs) };
    });

    try {
      for (const { rpc, pool } of runners) {
        const block = await pool.use({ role: "state" }, (client) => client.getBlockNumber({ cacheTime: 0 }));
        report.heads.push({ endpoint: rpc.url, block });
      }
      const head = report.heads.reduce((lowest, entry) => entry.block < lowest ? entry.block : lowest, report.heads[0]!.block);
      const to = head - 128n;
      const from = to - 39n;
      expect(from).toBeGreaterThan(UNISWAP_V2_ETH.deployBlock!);

      async function boundaries(when: string) {
        for (const { rpc, pool } of runners) {
          const first = await pool.use({ role: "state" }, (client) => client.getBlock({ blockNumber: from }));
          const last = await pool.use({ role: "state" }, (client) => client.getBlock({ blockNumber: to }));
          expect(first.hash).not.toBeNull();
          expect(last.hash).not.toBeNull();
          report.boundaries.push({ endpoint: rpc.url, when, fromHash: first.hash!, toHash: last.hash! });
        }
      }

      await boundaries("before");
      const requests: LogRangeRequest[] = [
        { streamId: "uniswap-v2-creation", shape: "address", address: UNISWAP_V2_ETH.factory, event: UNIV2_PAIR_CREATED_EVENT, fromBlock: from, toBlock: to },
        { streamId: "all-v2-creation", shape: "sparse-topic", event: UNIV2_PAIR_CREATED_EVENT, fromBlock: from, toBlock: to },
        { streamId: "all-v2-sync", shape: "dense-topic", event: UNIV2_SYNC_EVENT, fromBlock: from, toBlock: to },
      ];

      for (const request of requests) {
        const results: string[][] = [];
        for (const { rpc, read } of runners) {
          const logs: PageLogs = [];
          let next = from;
          while (next <= to) {
            const began = performance.now();
            const page = await read({ ...request, fromBlock: next });
            report.pages.push({ endpoint: rpc.url, streamId: request.streamId, from: page.from, to: page.to, logs: page.logs.length, elapsedMs: Math.round(performance.now() - began) });
            expect(page.from).toBe(next);
            expect(page.to).toBeGreaterThanOrEqual(next);
            expect(page.to).toBeLessThanOrEqual(to);
            for (const log of page.logs) {
              expect(log.blockNumber).toBeGreaterThanOrEqual(page.from);
              expect(log.blockNumber).toBeLessThanOrEqual(page.to);
              expect(log.removed).toBe(false);
            }
            logs.push(...page.logs);
            next = page.to + 1n;
          }
          expect(next).toBe(to + 1n);
          expect(new Set(logs.map((log) => `${log.blockHash}:${log.logIndex}`)).size).toBe(logs.length);
          results.push(comparableLogs(logs));
        }
        const equal = JSON.stringify(results[0]) === JSON.stringify(results[1]);
        report.comparisons.push({ streamId: request.streamId, logs: results[0]!.length, equal });
        expect(equal).toBe(true);
        if (request.shape === "dense-topic") expect(results[0]!.length).toBeGreaterThan(0);
      }

      const fallbackPool = createRpcPool({ config: { ...ETHEREUM, rpcs: logEndpoints.slice(1) }, createClient });
      const readWithFallback = createAdaptiveGetLogs(fallbackPool, ETHEREUM.getLogs);
      const firstRequest = report.requests.length;
      const page = await readWithFallback({ ...requests[2]!, streamId: "routing-failover" });
      const attempts = report.requests.slice(firstRequest).filter((entry) => entry.method === "eth_getLogs");
      const reference = await runners[0]!.read({ ...requests[2]!, streamId: "routing-reference", fromBlock: page.from, toBlock: page.to });
      expect(page.from).toBe(from);
      expect(page.to).toBeLessThanOrEqual(to);
      expect(reference.from).toBe(page.from);
      expect(reference.to).toBe(page.to);
      const equal = JSON.stringify(comparableLogs(page.logs)) === JSON.stringify(comparableLogs(reference.logs));
      report.failover = { attemptedEndpoints: attempts.map((entry) => entry.endpoint), observed: attempts.length > 1, logs: page.logs.length, equal, from: page.from, to: page.to };
      expect(equal).toBe(true);
      expect(attempts[0]!.endpoint).toBe(logEndpoints[1]!.url);
      // A recovered endpoint may succeed immediately; record whether failover was actually exercised.
      for (const attempt of attempts.filter((entry) => entry.errorCode === 12)) expect(attempt.errorKind).toBe("transient");
      expect(new Set(attempts.map((entry) => entry.endpoint)).size).toBe(attempts.length);

      await boundaries("after");
      const expected = report.boundaries[0]!;
      for (const boundary of report.boundaries) {
        expect(boundary.fromHash).toBe(expected.fromHash);
        expect(boundary.toHash).toBe(expected.toHash);
      }
      report.status = "passed";
    } catch (error) {
      report.status = "failed";
      report.failure = error instanceof RpcError ? error.kind : "assertion-or-test-error";
      throw error;
    } finally {
      const path = `data/3b-get-logs.${ETHEREUM.chain}.${startedAt.replace(/[:.]/g, "-")}.json`;
      await mkdir("data", { recursive: true });
      await writeFile(path, JSON.stringify({ ...report, finishedAt: new Date().toISOString(), sent }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[3b] ${report.status}; ${sent}/${requestLimit} RPC requests; report: ${path}`);
    }
  }, 180_000);
});
