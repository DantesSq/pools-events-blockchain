import { describe, expect, it } from "bun:test";
import { decodeEventLog } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_PAIR_CREATED_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { migrate } from "../../db/migrate";
import { CENSUS_V2_MIGRATIONS } from "../../db/migrations/census/003-creation-position";
import { openTrackerDb } from "../../db/open";
import { getCoverage } from "../../db/repositories/coverage";
import { getCursor, setCursor } from "../../db/repositories/cursors";
import { decodePairCreated } from "@/pools/v2/protocols/univ2-events";
import { readAll } from "../../logs/__tests__/read-all";
import { RangeLogSource } from "../../logs/source";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { runV2Discovery } from "../run";

const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;

live("census rejected page — live diagnostic", () => {
  it("skips the invalid unknown event while committing the valid candidates and coverage", async () => {
    const started = Date.now();
    let sent = 0;
    const pool = createRpcPool({ config: ETHEREUM, createClient: (url, instrument, measured) =>
      createEndpointClient(url, { timeoutMs: 10_000, supportsBatch: measured.supportsBatch === true,
        instrument: (method, send) => instrument(method, async () => {
          if (sent >= 20 || Date.now() - started >= 30_000) {
            throw new RpcError("Diagnostic budget exhausted", { method, knownKind: "execution" });
          }
          sent++; return send();
        }) }) });
    const rejected: unknown[] = [];
    let seen = 0;
    // First uncovered page in data/census.ETH.2026-09-21T14-13-44-260Z.json.
    for (const page of await readAll(new RangeLogSource({ pool, config: ETHEREUM }), {
      streamId: "census-test:rejected-page", shape: "sparse-topic", event: UNIV2_PAIR_CREATED_EVENT,
      strict: false, fromBlock: 11_370_905n, toBlock: 11_380_904n,
    })) {
      for (const log of page.logs) {
        seen++;
        try { decodePairCreated(log); }
        catch (error) {
          const { args } = decodeEventLog({ abi: [UNIV2_PAIR_CREATED_EVENT], data: log.data, topics: log.topics, strict: true });
          rejected.push({ block: log.blockNumber, factory: log.address, transactionHash: log.transactionHash,
            logIndex: log.logIndex, args, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    expect(rejected).toHaveLength(1);
    const header = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: 11_380_904n }));
    const db = openTrackerDb(":memory:"); migrate(db, CENSUS_V2_MIGRATIONS);
    try {
      setCursor(db, "census:v2:pair-created:pin", { number: header.number, hash: header.hash });
      const warnings: string[] = [];
      const result = await runV2Discovery({ db, pool, logs: new RangeLogSource({ pool, config: ETHEREUM }),
        config: ETHEREUM, fromBlock: 11_370_905n, log: { warn: (message) => warnings.push(message) } });
      expect(result).toMatchObject({ status: "completed", rejected: 1, seen, inserted: seen - 1 });
      expect(warnings).toHaveLength(1); expect(warnings[0]).toContain("SKIPPED unknown factory");
      expect(getCoverage(db, "census:v2:pair-created")).toEqual([{ from: 11_370_905n, to: 11_380_904n }]);
      expect(getCursor(db, "census:v2:pair-created:pin")).toBeNull();
      expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM census_pools").get()!.count).toBe(seen - 1);
      console.log(JSON.stringify({ sent, rejected, result }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2));
    } finally { db.close(); }
  }, 45_000);
});
