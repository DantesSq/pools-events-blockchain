import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { decodeEventLog, parseAbi } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { POOL_MANAGER_EVENTS } from "@/pools/v4/core/abi";
import { UNISWAP_V4_ETH } from "@/pools/v4/protocols/uniswap/chains/ethereum";
import type { LogPage } from "../../logs/types";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { createTrackerMetrics } from "../../metrics/collector";
import { readAll } from "../../logs/__tests__/read-all";
import { JournalLogSource } from "../../logs/journal-source";
import { HeadTracker } from "../../logs/head-tracker";
import { StatePoller } from "../poll";
import { StateStream } from "../stream";

const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const abi = parseAbi(POOL_MANAGER_EVENTS);
const event = abi.find((entry) => entry.name === "Swap")!;

maybe("state poller — live", () => {
  it("replays a live gap to fresh state and blocks a snapshot request without advancing", async () => {
    const began = Date.now();
    const maxRequests = 64;
    const maxSeconds = 90;
    let sent = 0;
    let logRequests = 0;
    const report = {
      chain: ETHEREUM.chain, stage: "3e", startedAt: new Date(began).toISOString(), maxRequests, maxSeconds,
      status: "running", failure: undefined as string | undefined,
      from: undefined as bigint | undefined, to: undefined as bigint | undefined,
      trackedPools: 0, appliedLogs: 0, pages: 0, initializationFetchedNoLogs: false,
      concurrentPollsShared: false, independentReplayMatches: false,
      replayGapCalls: 0, replayBecameFresh: false, snapshotGapCalls: 0,
      snapshotFetchedNoLogs: false, snapshotStayedBlocked: false,
    };
    // A low test threshold exercises policy with a bounded window; production stays at 64.
    const config = { ...ETHEREUM, reorgDepth: 3, stateGapThresholdBlocks: 1,
      getLogs: { ...ETHEREUM.getLogs, initialRange: 2, maxRange: 2 },
    };
    const pool = createRpcPool({ config,
      createClient: (url, instrument, measured) => createEndpointClient(url, {
        supportsBatch: measured.supportsBatch === true, timeoutMs: 8_000,
        instrument: (method, send) => instrument(method, () => {
          if (sent >= maxRequests || Date.now() - began >= maxSeconds * 1_000) {
            throw new RpcError("Live poll test budget exhausted", { method, knownKind: "invalid-request" });
          }
          sent++;
          if (method === "eth_getLogs") logRequests++;
          return send();
        }),
      }),
    });
    const request = { streamId: "live:state-poll", shape: "address" as const, address: UNISWAP_V4_ETH.poolManager, event };
    const metrics = createTrackerMetrics(config.chain);
    function decodeLog(log: Readonly<LogPage["logs"][number]>) {
      const decoded = decodeEventLog({ abi, eventName: "Swap", topics: log.topics, data: log.data, strict: true });
      return { poolId: decoded.args.id, event: `${log.blockHash}:${log.logIndex}` };
    }
    try {
      const head = await pool.use({ role: "head" }, (client) => client.getBlockNumber({ cacheTime: 0 }));
      const initialBlock = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: head - 3n }));
      expect(initialBlock.hash).not.toBeNull();
      const initial = { cursor: { number: head - 3n, hash: initialBlock.hash! }, states: new Map<`0x${string}`, { events: string[] }>() };
      const independent = new JournalLogSource({ pool, config, tracker: { headers: () => [] } });
      for (const page of await readAll(independent, { ...request, streamId: "live:poll-seed", fromBlock: head - 2n, toBlock: head })) {
        for (const log of page.logs) initial.states.set(decodeLog(log).poolId, { events: [] });
      }
      report.trackedPools = initial.states.size;
      expect(report.trackedPools).toBeGreaterThan(0);
      // Event histories exercise the generic engine; actual v4 state snapshots belong to Phase 6.
      const createStream = () => new StateStream({
        scope: { chain: config.chain, family: "v4", stream: UNISWAP_V4_ETH.poolManager },
        reorgDepth: config.reorgDepth, initial, decodeLog,
        applyEvent(draft, event) { draft.events.push(event); return draft; },
      });
      const stream = createStream();
      const poller = new StatePoller({ pool, tracker: new HeadTracker({ pool, config }), config, stream, request, metrics: metrics.stream(request.streamId), onGap(gap) {
        report.replayGapCalls++;
        expect(gap.cursor).toEqual(initial.cursor);
        expect(gap.range).toEqual({ from: initial.cursor.number + 1n, to: gap.head.number });
        return "replay";
      } });
      expect(poller.status()).toEqual({ stale: true, reason: "initializing" });
      const before = stream.snapshot();
      const beforeLogs = logRequests;
      const first = poller.poll();
      expect(poller.poll()).toBe(first);
      report.concurrentPollsShared = true;
      expect(await first).toMatchObject({ kind: "initialized" });
      expect(logRequests).toBe(beforeLogs);
      expect(stream.snapshot()).toEqual(before);
      expect(poller.status()).toEqual({ stale: true, reason: "initializing" });
      report.initializationFetchedNoLogs = true;
      const result = await poller.poll();
      expect(result.kind).toBe("processed");
      if (result.kind !== "processed") throw new Error(`Unexpected live poll result: ${result.kind}`);
      expect(report.replayGapCalls).toBe(1);
      expect(poller.status()).toEqual({ stale: false, head: result.cursor });
      report.replayBecameFresh = true;
      report.from = initial.cursor.number + 1n;
      report.to = result.cursor.number;
      report.pages = result.pages;
      report.appliedLogs = result.appliedLogs;
      expect(metrics.snapshot().streams[0]).toMatchObject({ polls: 2, pages: result.pages,
        appliedLogs: result.appliedLogs, reorgs: 0, lagBlocks: 0n, status: { stale: false } });
      expect(report.appliedLogs).toBeGreaterThan(0);
      const expected = structuredClone(initial.states);
      for (const page of await readAll(independent, { ...request, streamId: "live:poll-verify", fromBlock: report.from, toBlock: report.to })) {
        for (const log of page.logs) {
          const decoded = decodeLog(log);
          expected.get(decoded.poolId)?.events.push(decoded.event);
        }
      }
      expect(stream.snapshot().states).toEqual(expected);
      expect([...expected.values()].reduce((sum, state) => sum + state.events.length, 0)).toBe(report.appliedLogs);
      const canonical = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: result.cursor.number }));
      expect(canonical.hash).toBe(result.cursor.hash);
      report.independentReplayMatches = true;

      const snapshotStream = createStream();
      const snapshotPoller = new StatePoller({ pool, tracker: new HeadTracker({ pool, config }), config, stream: snapshotStream,
        request: { ...request, streamId: "live:gap-snapshot" },
        onGap(gap) {
          report.snapshotGapCalls++;
          expect(gap.cursor).toEqual(initial.cursor);
          return "resnapshot";
        },
      });
      const snapshotBefore = snapshotStream.snapshot();
      const logsBeforeSnapshot = logRequests;
      expect(await snapshotPoller.poll()).toMatchObject({ kind: "initialized" });
      const snapshotResult = await snapshotPoller.poll();
      expect(snapshotResult).toMatchObject({ kind: "snapshot-required", cursor: initial.cursor });
      expect(snapshotPoller.status()).toEqual({ stale: true, reason: "snapshot-required" });
      expect(snapshotStream.snapshot()).toEqual(snapshotBefore);
      expect(logRequests).toBe(logsBeforeSnapshot);
      report.snapshotFetchedNoLogs = true;
      const sentBeforeBlockedPoll = sent;
      expect(await snapshotPoller.poll()).toBe(snapshotResult);
      expect(sent).toBe(sentBeforeBlockedPoll);
      expect(report.snapshotGapCalls).toBe(1);
      report.snapshotStayedBlocked = true;
      report.status = "passed";
    } catch (error) {
      report.status = "failed";
      report.failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      const path = `data/3e-state-gap.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`;
      await mkdir("data", { recursive: true });
      await writeFile(path, JSON.stringify({ ...report, metrics: metrics.snapshot(), sent, logRequests, elapsedMs: Date.now() - began, endpoints: pool.stats() },
        (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[3e state poll] ${report.status}; ${sent}/${maxRequests} requests; ${path}`);
    }
  }, 110_000);
});
