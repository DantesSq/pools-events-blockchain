import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { ETHEREUM } from "@/chains/ethereum";
import { migrate } from "../../db/migrate";
import { CENSUS_INIT } from "../../db/migrations/census/001-init";
import { CENSUS_V4 } from "../../db/migrations/census/002-v4-pools";
import { openTrackerDb } from "../../db/open";
import { listV4CensusPools } from "../../db/repositories/census-v4";
import { getCoverage } from "../../db/repositories/coverage";
import { getCursor, setCursor } from "../../db/repositories/cursors";
import { recordedV4 } from "../../discovery/__tests__/creation-fixtures";
import { INITIALIZE_EVENT } from "@/pools/v4/core/events";
import { decodeInitialize } from "../../discovery/creation-logs/v4/initialize";
import { normalizeAddress } from "../../discovery/creation-logs/shared";
import { readAll } from "../../logs/__tests__/read-all";
import { RangeLogSource } from "../../logs/source";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { runV4Discovery } from "../v4";

const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
live("v4 census — live", () => {
  it("matches topic-only pages from a different endpoint and resumes a committed prefix", async () => {
    const started = Date.now();
    let sent = 0;
    const maxRequests = 96;
    const maxSeconds = 120;
    const config = { ...ETHEREUM, getLogs: { ...ETHEREUM.getLogs, initialRange: 10, maxRange: 10 } };
    const primaryEndpoint = config.rpcs.find((rpc) => rpc.roles.includes("logs"))!;
    function poolFor(rpcs: typeof config.rpcs) {
      return createRpcPool({ config: { ...config, rpcs }, createClient: (url, instrument, measured) =>
        createEndpointClient(url, { timeoutMs: 8_000, supportsBatch: measured.supportsBatch === true,
          instrument: (method, send) => instrument(method, () => {
            if (sent >= maxRequests || Date.now() - started >= maxSeconds * 1000) {
              throw new RpcError("V4 census test budget exhausted", { method, knownKind: "invalid-request" });
            }
            sent++; return send();
          }) }) });
    }
    const primary = poolFor([primaryEndpoint]);
    const comparison = poolFor(config.rpcs.filter((rpc) => rpc.url !== primaryEndpoint.url &&
      rpc.roles.includes("logs") && rpc.measured.maxLogsRangeBySparseTopic >= 10));
    const cases: unknown[] = [];
    let status = "failed";
    let failure: string | undefined;
    try {
      const head = await primary.use({ role: "head" }, (client) => client.getBlockNumber({ cacheTime: 0 }));
      const windows = [recordedV4[0]!.log.blockNumber, head - 128n];
      for (const fromBlock of windows) {
        const to = fromBlock + 19n;
        const block = await primary.use({ role: "head" }, (client) => client.getBlock({ blockNumber: to }));
        const db = openTrackerDb(":memory:"); migrate(db, [CENSUS_INIT, CENSUS_V4]);
        try {
          setCursor(db, "census:v4:initialize:pin", { number: to, hash: block.hash });
          const options = { db, pool: primary, config, logs: new RangeLogSource({ pool: primary, config }), fromBlock };
          await expect(runV4Discovery({ ...options, onPage() { throw new Error("planned interruption"); } }))
            .rejects.toThrow("planned interruption");
          expect(getCoverage(db, "census:v4:initialize")).toEqual([{ from: fromBlock, to: fromBlock + 9n }]);
          const result = await runV4Discovery(options);
          expect(result).toMatchObject({ status: "completed", resumed: true, pages: 1 });
          const expected = new Map<string, ReturnType<typeof decodeInitialize> & { manager: `0x${string}` }>();
          const otherLogs = new RangeLogSource({ pool: comparison, config });
          for (const page of await readAll(otherLogs, { streamId: "test:v4-census-compare", shape: "sparse-topic",
            event: INITIALIZE_EVENT, strict: false, fromBlock, toBlock: to })) {
            for (const entry of page.logs) {
              const value = { manager: normalizeAddress(entry.address), ...decodeInitialize(entry) };
              expected.set(`${value.manager}:${value.poolId}`, value);
            }
          }
          const managers = new Set([...expected.values()].map((value) => value.manager));
          const actual = [...managers].flatMap((manager) => listV4CensusPools(db, manager));
          const sort = (a: { manager: string; poolId: string }, b: { manager: string; poolId: string }) =>
            `${a.manager}:${a.poolId}`.localeCompare(`${b.manager}:${b.poolId}`);
          expect(actual.sort(sort)).toEqual([...expected.values()].sort(sort));
          expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM census_v4_pools").get()!.n).toBe(expected.size);
          expect(getCursor(db, "census:v4:initialize:pin")).toBeNull();
          cases.push({ from: fromBlock, to, result, compared: expected.size, managers: managers.size });
        } finally { db.close(); }
      }
      status = "passed";
    } catch (error) { failure = error instanceof Error ? error.message : String(error); throw error; }
    finally {
      const path = `data/3h-v4-census.ETH.${new Date().toISOString().replaceAll(":", "-")}.json`;
      await mkdir("data", { recursive: true });
      await writeFile(path, JSON.stringify({ status, failure, sent, maxRequests, maxSeconds,
        elapsedMs: Date.now() - started, cases, endpoints: [...primary.stats(), ...comparison.stats()] },
        (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[3h live] ${status}; ${sent} RPC requests; ${path}`);
    }
  }, 140_000);
});
