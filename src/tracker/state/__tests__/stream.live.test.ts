import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { decodeEventLog, parseAbi } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { POOL_MANAGER_EVENTS } from "@/pools/v4/core/abi";
import { UNISWAP_V4_ETH } from "@/pools/v4/protocols/uniswap/chains/ethereum";
import type { BlockHeader, LogPage } from "../../logs/types";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { readAll } from "../../logs/__tests__/read-all";
import { JournalLogSource } from "../../logs/journal-source";
import { StateStream } from "../stream";

const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const abi = parseAbi(POOL_MANAGER_EVENTS);
const event = abi.find((entry) => entry.name === "Swap")!;

maybe("atomic state stream — live", () => {
  it("produces equal event histories across page sizes and retries a failed application atomically", async () => {
    const began = Date.now();
    const maxRequests = 24;
    const maxSeconds = 60;
    let sent = 0;
    const report = {
      chain: ETHEREUM.chain, stage: "3e", startedAt: new Date(began).toISOString(), maxRequests, maxSeconds,
      status: "running", failure: undefined as string | undefined,
      from: undefined as bigint | undefined, to: undefined as bigint | undefined,
      logs: 0, pools: 0, fullPages: 0, singleBlockPages: 0,
      pageSizesAgree: false, duplicateIgnored: false, failedPageUnchanged: false, retryMatches: false, checkpointReplayMatches: false,
      rollbackMatchesCheckpoint: false, rollbackReplayMatches: false, fullRollbackMatchesInitial: false,
    };
    const pool = createRpcPool({
      // headers and logs of blocks 128 below the head, from endpoints that keep them
      config: { ...ETHEREUM, rpcs: ETHEREUM.rpcs.filter((rpc) => rpc.roles.includes("logs")).map((rpc) => ({ ...rpc, roles: ["logs", "head"] as const })) },
      createClient: (url, instrument, measured) => createEndpointClient(url, {
        supportsBatch: measured.supportsBatch === true, timeoutMs: 8_000,
        instrument: (method, send) => instrument(method, () => {
          if (sent >= maxRequests || Date.now() - began >= maxSeconds * 1_000) {
            throw new RpcError("Live stream test budget exhausted", { method, knownKind: "invalid-request" });
          }
          sent++;
          return send();
        }),
      }),
    });

    try {
      const head = await pool.use({ role: "head" }, (client) => client.getBlockNumber({ cacheTime: 0 }));
      const to = head - 128n;
      const from = to - 2n;
      report.from = from;
      report.to = to;
      const headers = new Map<bigint, BlockHeader>();
      for (let number = from - 1n; number <= to; number++) {
        const block = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: number }));
        expect(block.number).toBe(number);
        expect(block.hash).not.toBeNull();
        headers.set(number, { number, hash: block.hash!, parentHash: block.parentHash });
        if (number >= from) expect(block.parentHash).toBe(headers.get(number - 1n)!.hash);
      }

      async function read(maxRange: number): Promise<LogPage[]> {
        const source = new JournalLogSource({
          // page sizes under test: by hash every journaled block would be its own page
          pool, config: { ...ETHEREUM, getLogs: { ...ETHEREUM.getLogs, maxRange, tipByBlockHash: false } },
          tracker: { headers: () => [...headers.values()] },
        });
        return readAll(source, {
          streamId: `live:state-stream:${maxRange}`, shape: "address", address: UNISWAP_V4_ETH.poolManager,
          event, fromBlock: from, toBlock: to,
        });
      }

      const full = await read(3);
      const split = await read(1);
      report.fullPages = full.length;
      report.singleBlockPages = split.length;
      expect(full).toHaveLength(1);
      expect(split).toHaveLength(3);
      expect(split.flatMap((page) => page.logs)).toEqual(full[0]!.logs);
      report.logs = full[0]!.logs.length;
      expect(report.logs).toBeGreaterThan(1);

      function decodeLog(log: Readonly<LogPage["logs"][number]>) {
        const decoded = decodeEventLog({ abi, eventName: "Swap", topics: log.topics, data: log.data, strict: true });
        return { poolId: decoded.args.id, event: `${log.blockHash}:${log.logIndex}` };
      }
      // This reducer records event order to test the generic engine; it is not a v4 pool-state snapshot.
      const initial = {
        cursor: headers.get(from - 1n)!,
        states: new Map(full[0]!.logs.map((log) => [decodeLog(log).poolId, { events: [] as string[] }])),
      };
      report.pools = initial.states.size;
      const scope = { chain: ETHEREUM.chain, family: "v4" as const, stream: UNISWAP_V4_ETH.poolManager };
      let failAtSecondEvent = false;
      let applied = 0;
      function create(initialState = initial) {
        return new StateStream({ scope, reorgDepth: 3, initial: initialState, decodeLog, applyEvent(draft, event) {
          draft.events.push(event);
          applied++;
          if (failAtSecondEvent && applied === 2) throw new Error("Injected reducer failure");
          return draft;
        } });
      }
      const whole = create();
      const segmented = create();
      const witnesses = [...headers.values()];
      for (const page of full) whole.applyPage(page, headers.get(page.to)!, witnesses);
      segmented.applyPage(split[0]!, headers.get(split[0]!.to)!);
      const checkpoint = segmented.snapshot();
      for (const page of split.slice(1)) segmented.applyPage(page, headers.get(page.to)!);
      expect(segmented.snapshot()).toEqual(whole.snapshot());
      report.pageSizesAgree = true;

      const callsBeforeDuplicate = applied;
      expect(whole.applyPage(full[0]!, headers.get(to)!).kind).toBe("duplicate");
      expect(applied).toBe(callsBeforeDuplicate);
      report.duplicateIgnored = true;

      const retried = create();
      const before = retried.snapshot();
      applied = 0;
      failAtSecondEvent = true;
      expect(() => retried.applyPage(full[0]!, headers.get(to)!)).toThrow("Injected reducer failure");
      expect(retried.snapshot()).toEqual(before);
      report.failedPageUnchanged = true;
      failAtSecondEvent = false;
      retried.applyPage(full[0]!, headers.get(to)!, witnesses);
      expect(retried.snapshot()).toEqual(whole.snapshot());
      report.retryMatches = true;

      const restored = new StateStream({ scope, reorgDepth: 3, initial: checkpoint, decodeLog,
        applyEvent(draft, event) { draft.events.push(event); return draft; },
      });
      for (const page of split.slice(1)) restored.applyPage(page, headers.get(page.to)!);
      expect(restored.snapshot()).toEqual(whole.snapshot());
      report.checkpointReplayMatches = true;
      const final = whole.snapshot();
      expect(whole.rollback(checkpoint.cursor)).toMatchObject({ kind: "rolled-back", removedBlocks: 2n });
      expect(whole.snapshot()).toEqual(checkpoint);
      expect(segmented.rollback(checkpoint.cursor).kind).toBe("rolled-back");
      expect(segmented.snapshot()).toEqual(checkpoint);
      report.rollbackMatchesCheckpoint = true;
      for (const page of split.slice(1)) whole.applyPage(page, headers.get(page.to)!, witnesses);
      expect(whole.snapshot()).toEqual(final);
      report.rollbackReplayMatches = true;
      expect(whole.rollback(initial.cursor).kind).toBe("rolled-back");
      expect(whole.snapshot()).toEqual(create().snapshot());
      report.fullRollbackMatchesInitial = true;
      const canonical = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: to }));
      expect(canonical.hash).toBe(headers.get(to)!.hash);
      report.status = "passed";
    } catch (error) {
      report.status = "failed";
      report.failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      const path = `data/3e-state-stream.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`;
      await mkdir("data", { recursive: true });
      await writeFile(path, JSON.stringify({ ...report, sent, elapsedMs: Date.now() - began, endpoints: pool.stats() },
        (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[3e state stream] ${report.status}; ${sent}/${maxRequests} requests; ${path}`);
    }
  }, 80_000);
});
