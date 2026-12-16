import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { keccak256, stringToHex } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { readAll } from "../../logs/__tests__/read-all";
import { JournalLogSource } from "../../logs/journal-source";
import { HeadTracker } from "../../logs/head-tracker";
import type { LogRangeRequest } from "../../logs/get-logs";
import type { BlockHeader, LogPage } from "../../logs/types";
import { createEndpointClient, type EndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { PageValidationError } from "../prepare-page";

const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;

maybe("validated state pages — live", () => {
  it("recovers from an injected bad page and re-polls after an injected journal disagreement", async () => {
    const began = Date.now();
    const maxRequests = 32;
    const maxSeconds = 90;
    let sent = 0;
    let phase = "initialize-head";
    let duplicate = false;
    let mismatch = false;
    let pin: BlockHeader | undefined;
    // each serves the pages and the heads they are checked against, whatever the runner asks it for
    const endpoints = ETHEREUM.rpcs.filter((rpc) => rpc.roles.includes("logs")).slice(0, 2).map((rpc) => ({ ...rpc, roles: ["logs", "head"] as const }));
    expect(endpoints).toHaveLength(2);
    // range pages under test: by hash, a stale journal hash is an unknown block, never a journal mismatch
    const config = { ...ETHEREUM, rpcs: endpoints, reorgDepth: 2, getLogs: { ...ETHEREUM.getLogs, tipByBlockHash: false } };
    const report = {
      chain: config.chain, stage: "3e", startedAt: new Date(began).toISOString(), maxRequests, maxSeconds,
      status: "running", failure: undefined as string | undefined,
      requests: [] as { phase: string; endpoint: string; method: string; elapsedMs: number }[],
      headUpdates: [] as string[], logs: 0, duplicateInjections: 0,
      duplicateRecovered: false, mismatchBlocked: false, resumedAfterHeadPoll: false,
    };
    const pool = createRpcPool({
      config,
      createClient: (url, instrument, measured) => {
        const client = createEndpointClient(url, {
          supportsBatch: measured.supportsBatch === true, timeoutMs: 8_000,
          instrument: (method, send) => instrument(method, async () => {
            if (sent >= maxRequests || Date.now() - began >= maxSeconds * 1_000) {
              throw new RpcError("Live state-page test budget exhausted", { method, knownKind: "invalid-request" });
            }
            sent++;
            const measurement = { phase, endpoint: url, method, elapsedMs: 0 };
            report.requests.push(measurement);
            const started = performance.now();
            try { return await send(); }
            finally { measurement.elapsedMs = Math.round(performance.now() - started); }
          }),
        });
        return {
          ...client,
          getLogs: async (parameters: Parameters<EndpointClient["getLogs"]>[0]) => {
            const logs = await client.getLogs(parameters);
            // Inject only after viem has read and decoded a real response; the RPC endpoint is unchanged.
            if (duplicate && url === endpoints[0]!.url && logs.length > 0) {
              report.duplicateInjections++;
              return [...logs, logs[0]!];
            }
            return logs;
          },
        } as EndpointClient;
      },
    });
    const tracker = new HeadTracker({ pool, config });
    const source = new JournalLogSource({
      pool, config,
      tracker: { headers: () => tracker.headers().map((header) => mismatch && header.number === pin?.number
        ? { ...header, hash: keccak256(stringToHex("injected stale journal witness")) }
        : header) },
    });

    try {
      const initialized = await tracker.poll();
      report.headUpdates.push(initialized.kind);
      expect(initialized.kind).toBe("initialized");
      pin = tracker.headers()[0]!;
      const request: LogRangeRequest = {
        streamId: "live:state-pages", shape: "dense-topic", event: UNIV2_SYNC_EVENT,
        fromBlock: pin.number, toBlock: pin.number,
      };

      phase = "baseline";
      const baseline = await readAll(source, request);
      expect(baseline).toHaveLength(1);
      report.logs = baseline[0]!.logs.length;
      expect(report.logs).toBeGreaterThan(0);
      expect(baseline[0]!.logs.every((log) => log.blockHash === pin!.hash)).toBe(true);

      phase = "injected-duplicate";
      duplicate = true;
      const recovered = await readAll(source, request);
      duplicate = false;
      expect(report.duplicateInjections).toBe(1);
      expect(recovered).toEqual(baseline);
      expect(pool.stats()[0]!.errorsByKind["invalid-response"]).toBe(1);
      expect(report.requests.filter((entry) => entry.phase === phase && entry.method === "eth_getLogs").map((entry) => entry.endpoint))
        .toEqual(endpoints.map((endpoint) => endpoint.url));
      report.duplicateRecovered = true;

      phase = "injected-journal-mismatch";
      mismatch = true;
      const returned: LogPage[] = [];
      let failure: unknown;
      try { returned.push(await source.page(request)); }
      catch (error) { failure = error; }
      expect(returned).toEqual([]);
      expect(failure).toBeInstanceOf(RpcError);
      expect(failure).toMatchObject({ kind: "head-moved" });
      let cause: unknown = failure;
      while (cause instanceof Error && !(cause instanceof PageValidationError)) cause = cause.cause;
      expect(cause).toMatchObject({ reason: "journal-mismatch", coordinates: { blockNumber: pin.number } });
      expect(report.requests.filter((entry) => entry.phase === phase && entry.method === "eth_getLogs").map((entry) => entry.endpoint))
        .toEqual(endpoints.map((endpoint) => endpoint.url));
      expect(pool.stats().map((endpoint) => endpoint.errorsByKind["journal-mismatch"])).toEqual([1, 1]);
      expect(pool.stats().every((endpoint) => endpoint.coolingDownUntil === null)).toBe(true);
      report.mismatchBlocked = true;

      phase = "re-poll-head";
      mismatch = false;
      const update = await tracker.poll();
      report.headUpdates.push(update.kind);
      expect(["unchanged", "advanced"]).toContain(update.kind);
      const canonical = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: pin!.number }));
      expect(canonical.hash).toBe(pin.hash);

      phase = "resume";
      expect(await readAll(source, request)).toEqual(baseline);
      report.resumedAfterHeadPoll = true;
      report.status = "passed";
    } catch (error) {
      report.status = "failed";
      report.failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      const path = `data/3e-state-pages.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`;
      await mkdir("data", { recursive: true });
      await writeFile(path, JSON.stringify({ ...report, pin, sent, elapsedMs: Date.now() - began, endpoints: pool.stats() },
        (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[3e state pages] ${report.status}; ${sent}/${maxRequests} requests; ${path}`);
    }
  }, 110_000);
});
