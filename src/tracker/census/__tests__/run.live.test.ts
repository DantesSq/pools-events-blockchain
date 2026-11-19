import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_FACTORY_ABI, UNIV2_PAIR_CREATED_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { migrate } from "../../db/migrate";
import { CENSUS_V2_MIGRATIONS } from "../../db/migrations/census/003-creation-position";
import { openTrackerDb } from "../../db/open";
import { listCensusPools, type CensusPool } from "../../db/repositories/census";
import { getCoverage } from "../../db/repositories/coverage";
import { getCursor, setCursor } from "../../db/repositories/cursors";
import { checkMinedCreationLog } from "../../discovery/creation-logs/envelope";
import { normalizeAddress } from "../../discovery/creation-logs/shared";
import { decodePairCreated } from "@/pools/v2/protocols/univ2-events";
import { discoveryDeployments, findDiscoveryDeployment } from "../../discovery/targets";
import { readAll } from "../../logs/__tests__/read-all";
import { RangeLogSource } from "../../logs/source";
import type { LogSource } from "../../logs/types";
import { createEndpointClient, type RequestInstrument } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { runV2Discovery, type V2DiscoveryResult } from "../run";

const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const stream = "census:v2:pair-created";
const pinStream = `${stream}:pin`;

live("Phase 3d v2 census — live", () => {
  it("matches historical and recent topic-only scans against another endpoint and pinned factory counts", async () => {
    const started = Date.now();
    const requestLimit = 120;
    const durationLimitMs = 180_000;
    let sent = 0;
    const requests: { endpoint: string; method: string; elapsedMs: number; succeeded: boolean }[] = [];
    const cases: { name: string; from: bigint; result?: V2DiscoveryResult; compared?: number;
      unknownFactories?: number; counts: { protocol: string; expected: bigint; collected: number }[] }[] = [];
    const createClient = (url: string, instrument: RequestInstrument, measured: typeof ETHEREUM.rpcs[number]["measured"]) =>
      createEndpointClient(url, { timeoutMs: 10_000, supportsBatch: measured.supportsBatch === true,
        instrument: (method, send) => instrument(method, async () => {
          if (sent >= requestLimit || Date.now() - started >= durationLimitMs) {
            throw new RpcError("Census test budget exhausted", { method, knownKind: "execution" });
          }
          sent++;
          const request = { endpoint: url, method, elapsedMs: 0, succeeded: false };
          requests.push(request); const began = performance.now();
          try { const result = await send(); request.succeeded = true; return result; }
          finally { request.elapsedMs = Math.round(performance.now() - began); }
        }) });
    const primary = ETHEREUM.rpcs.find((rpc) => rpc.roles.includes("logs"))!;
    const comparisonEndpoints = ETHEREUM.rpcs.filter((rpc) => rpc.url !== primary.url &&
      rpc.roles.includes("logs") && rpc.measured.maxLogsRangeBySparseTopic >= 10);
    const pool = createRpcPool({ config: { ...ETHEREUM, rpcs: [primary] }, createClient });
    const comparison = createRpcPool({ config: { ...ETHEREUM, rpcs: comparisonEndpoints }, createClient });
    const source = new RangeLogSource({ pool, config: ETHEREUM });
    const bounded: LogSource = { chain: source.chain, async page(request) {
      if (request.toBlock - request.fromBlock + 1n > 80n) throw new Error("Census test window exceeds 80 blocks");
      return source.page(request);
    } };
    let status = "failed";
    let failure: string | undefined;

    try {
      expect(comparisonEndpoints.length).toBeGreaterThan(0);
      const uniswap = findDiscoveryDeployment("ETH", "v2", "uniswap");
      const deployments = discoveryDeployments("ETH").filter((deployment) => deployment.target.family === "v2");
      const known = new Set(deployments.map((deployment) => deployment.target.sourceAddress));
      const head = await pool.use({ role: "head" }, (client) => client.getBlockNumber({ cacheTime: 0 }));
      // Located by pinned allPairsLength bisection in data/3d-discovery.ETH.2026-09-21T13-11-45-196Z.json.
      const firstCreationBlock = 10_008_355n;
      expect(firstCreationBlock).toBeGreaterThanOrEqual(uniswap.deployBlock);
      const windows = [
        { name: "first-uniswap-creations", from: firstCreationBlock - 19n, to: firstCreationBlock + 20n },
        { name: "recent-all-factories", from: head - BigInt(ETHEREUM.discoveryConfirmations) - 39n },
      ];

      for (const window of windows) {
        const db = openTrackerDb(":memory:"); migrate(db, CENSUS_V2_MIGRATIONS);
        const measurement: typeof cases[number] = { name: window.name, from: window.from, counts: [] };
        cases.push(measurement);
        try {
          if (window.to !== undefined) {
            const header = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: window.to }));
            setCursor(db, pinStream, { number: window.to, hash: header.hash });
          }
          const result = await runV2Discovery({ db, pool, logs: bounded, config: ETHEREUM, fromBlock: window.from });
          measurement.result = result;
          expect(result).toMatchObject({ status: "completed", rejected: 0, resumed: window.to !== undefined });
          expect(getCoverage(db, stream)).toEqual([{ from: window.from, to: result.pin.number }]);
          expect(getCursor(db, pinStream)).toBeNull();
          const stored = db.query<CensusPool, []>("SELECT * FROM census_pools ORDER BY factory, pair").all();
          expect(stored.length).toBe(result.inserted);
          measurement.unknownFactories = new Set(stored.filter((row) => !known.has(row.factory)).map((row) => row.factory)).size;

          const checkComparisonPin = async () => {
            const block = await comparison.use({ role: "state", needsArchive: true }, (client) =>
              client.getBlock({ blockNumber: result.pin.number }));
            expect(block.hash).toBe(result.pin.hash);
          };
          await checkComparisonPin();
          const reread: CensusPool[] = [];
          for (const page of await readAll(new RangeLogSource({ pool: comparison, config: ETHEREUM }), {
            streamId: "census-test:comparison", shape: "sparse-topic", event: UNIV2_PAIR_CREATED_EVENT,
            strict: false, fromBlock: window.from, toBlock: result.pin.number,
          })) {
            for (const log of page.logs) {
              checkMinedCreationLog(log);
              expect(log.blockNumber >= page.from && log.blockNumber <= page.to).toBe(true);
              const { pair, token0, token1 } = decodePairCreated(log);
              reread.push({ factory: normalizeAddress(log.address), pair, token0, token1, blockNumber: log.blockNumber, logIndex: log.logIndex });
            }
          }
          const key = (row: CensusPool) => `${row.factory}:${row.pair}:${row.token0}:${row.token1}`;
          expect(reread.map(key).sort()).toEqual(stored.map(key).sort());
          await checkComparisonPin();
          measurement.compared = reread.length;

          for (const deployment of deployments.filter((entry) => entry.deployBlock <= result.pin.number)) {
            const countAt = (blockNumber: bigint) => blockNumber < deployment.deployBlock ? Promise.resolve(0n) :
              pool.use({ role: "state", needsArchive: true }, (client) => client.readContract({
                address: deployment.target.sourceAddress, abi: UNIV2_FACTORY_ABI, functionName: "allPairsLength", blockNumber,
              }));
            const before = await countAt(window.from - 1n);
            const after = await countAt(result.pin.number);
            const rows = listCensusPools(db, deployment.target.sourceAddress);
            measurement.counts.push({ protocol: deployment.target.protocol, expected: after - before, collected: rows.length });
            expect(BigInt(rows.length)).toBe(after - before);
            for (const row of rows.slice(0, 3)) {
              const pair = await pool.use({ role: "state", needsArchive: true }, (client) => client.readContract({
                address: row.factory, abi: UNIV2_FACTORY_ABI, functionName: "getPair",
                args: [row.token0, row.token1], blockNumber: result.pin.number,
              }));
              expect(pair.toLowerCase()).toBe(row.pair);
            }
          }
          if (window.to !== undefined) expect(stored.length).toBeGreaterThan(0);
          console.log(`[census-test] ${window.name}: ${window.from}..${result.pin.number}, ${stored.length} pools, ${measurement.unknownFactories} unknown factories`);
        } finally { db.close(); }
      }
      status = "passed";
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      const path = `data/3d-census.ETH.${new Date(started).toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`;
      await mkdir("data", { recursive: true });
      await writeFile(path, JSON.stringify({ chain: ETHEREUM.chain, stage: "3d", status, failure,
        startedAt: new Date(started).toISOString(), elapsedMs: Date.now() - started,
        requestLimit, durationLimitMs, sent, cases, requests,
        scope: "Two bounded windows; in-memory census databases; cross-endpoint comparison and pinned registered-factory counts",
      }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[census-test] ${status}; ${sent}/${requestLimit} requests; report: ${path}`);
    }
  }, 210_000);
});
