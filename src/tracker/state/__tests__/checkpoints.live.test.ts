import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeEventLog, keccak256, parseAbi, stringToHex } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { POOL_MANAGER_EVENTS } from "@/pools/v4/core/abi";
import { UNISWAP_V4_ETH } from "@/pools/v4/protocols/uniswap/chains/ethereum";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { listCheckpoints, writeCheckpoint } from "../../db/repositories/checkpoints";
import type { BlockHeader, LogPage } from "../../logs/types";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { restoreCheckpoint } from "../checkpoints/restore";
import { saveCheckpoint } from "../checkpoints/save";
import { readAll } from "../../logs/__tests__/read-all";
import { JournalLogSource } from "../../logs/journal-source";
import { StateStream } from "../stream";

const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const abi = parseAbi(POOL_MANAGER_EVENTS);
const event = abi.find((entry) => entry.name === "Swap")!;
type State = { events: string[] };

maybe("durable checkpoints — live", () => {
  it("reopens temporary storage, skips an injected orphan hash, and replays from the selected checkpoint", async () => {
    const began = Date.now();
    const maxRequests = 32;
    const maxSeconds = 60;
    let sent = 0;
    const report = {
      chain: ETHEREUM.chain, stage: "3e", startedAt: new Date(began).toISOString(), maxRequests, maxSeconds,
      status: "running", failure: undefined as string | undefined, logs: 0, pools: 0,
      from: undefined as bigint | undefined, to: undefined as bigint | undefined,
      selectedCheckpoint: undefined as bigint | undefined, injectedOrphanSkipped: false, replayMatches: false,
    };
    const config = { ...ETHEREUM, getLogs: { ...ETHEREUM.getLogs, initialRange: 1, maxRange: 1 } };
    const pool = createRpcPool({ config, createClient: (url, instrument, measured) => createEndpointClient(url, {
      supportsBatch: measured.supportsBatch === true, timeoutMs: 8_000,
      instrument: (method, send) => instrument(method, () => {
        if (sent >= maxRequests || Date.now() - began >= maxSeconds * 1_000) throw new RpcError("Checkpoint live budget exhausted", { method, knownKind: "invalid-request" });
        sent++;
        return send();
      }),
    }) });
    const dir = await mkdtemp(join(tmpdir(), "checkpoint-live-"));
    const path = join(dir, "ETH.db");
    let db = openTrackerDb(path);
    try {
      migrate(db);
      const to = await pool.use({ role: "head" }, (client) => client.getBlockNumber({ cacheTime: 0 })) - 128n;
      const from = to - 2n;
      report.from = from; report.to = to;
      const headers = new Map<bigint, BlockHeader>();
      for (let number = from - 1n; number <= to; number++) {
        const block = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: number }));
        if (block.number !== number || !block.hash) throw new Error("Missing pinned header");
        headers.set(number, { number, hash: block.hash, parentHash: block.parentHash });
      }
      const source = new JournalLogSource({ pool, config, tracker: { headers: () => [...headers.values()] } });
      const request = { streamId: "live:checkpoints", shape: "address" as const, address: UNISWAP_V4_ETH.poolManager, event };
      const pages = await readAll(source, { ...request, fromBlock: from, toBlock: to });
      const decodeLog = (log: Readonly<LogPage["logs"][number]>) => ({
        poolId: decodeEventLog({ abi, eventName: "Swap", topics: log.topics, data: log.data, strict: true }).args.id,
        event: `${log.blockHash}:${log.logIndex}`,
      });
      const initial = { cursor: headers.get(from - 1n)!, states: new Map(pages.flatMap((page) => page.logs).map((log) => [decodeLog(log).poolId, { events: [] as string[] }])) };
      report.logs = pages.reduce((sum, page) => sum + page.logs.length, 0);
      report.pools = initial.states.size;
      expect(report.logs).toBeGreaterThan(0);
      const scope = { chain: config.chain, family: "v4" as const, stream: UNISWAP_V4_ETH.poolManager };
      const applyEvent = (draft: State, event: string) => { draft.events.push(event); return draft; };
      const stream = new StateStream({ scope, reorgDepth: 3, initial, decodeLog, applyEvent });
      saveCheckpoint({ db, stream, encodeState: JSON.stringify });
      for (const page of pages) {
        stream.applyPage(page, headers.get(page.to)!, [...headers.values()]);
        if (page.to < to) saveCheckpoint({ db, stream, encodeState: JSON.stringify });
      }
      const final = stream.snapshot();
      // Inject only the saved hash; canonical checks and the replay logs still come from real RPCs.
      writeCheckpoint(db, { scope, cursor: { number: to, hash: keccak256(stringToHex(`orphan:${final.cursor.hash}`)) },
        states: new Map([...final.states].map(([id, state]) => [id, JSON.stringify(state)])), statuses: final.statuses,
      });
      expect(listCheckpoints(db, scope)).toHaveLength(3);
      db.close();
      db = openTrackerDb(path);
      const restored = await restoreCheckpoint({ db, pool, scope, decodeState: (json): State => JSON.parse(json) });
      expect(restored.kind).toBe("restored");
      if (restored.kind !== "restored") throw new Error("No canonical checkpoint");
      expect(restored.snapshot.cursor.number).toBe(to - 1n);
      expect(restored.replayFrom).toBe(to);
      report.selectedCheckpoint = restored.snapshot.cursor.number;
      report.injectedOrphanSkipped = true;
      const resumed = new StateStream({ scope, reorgDepth: 3, initial: restored.snapshot, decodeLog, applyEvent });
      for (const page of await readAll(source, { ...request, streamId: "live:checkpoint-replay", fromBlock: restored.replayFrom, toBlock: to })) {
        resumed.applyPage(page, headers.get(page.to)!, [...headers.values()]);
      }
      expect(resumed.snapshot()).toEqual(final);
      const canonical = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: to }));
      expect(canonical.hash).toBe(final.cursor.hash);
      report.replayMatches = true;
      report.status = "passed";
    } catch (error) {
      report.status = "failed"; report.failure = error instanceof Error ? error.message : String(error); throw error;
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
      const reportPath = `data/3e-checkpoints.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`;
      await mkdir("data", { recursive: true });
      await writeFile(reportPath, JSON.stringify({ ...report, sent, elapsedMs: Date.now() - began, endpoints: pool.stats() },
        (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[3e checkpoints] ${report.status}; ${sent}/${maxRequests} requests; ${reportPath}`);
    }
  }, 80_000);
});
