import { describe, expect, it } from "bun:test";
import { ETHEREUM } from "@/chains/ethereum";
import { allV2Venues } from "@/pools/v2/protocols/registry";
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

live("census duplicate identity — live diagnostic", () => {
  it("commits unique candidates from the historical page with repeated unknown-factory emissions", async () => {
    const started = Date.now(); let sent = 0;
    const pool = createRpcPool({ config: ETHEREUM, createClient: (url, instrument, measured) =>
      createEndpointClient(url, { timeoutMs: 10_000, supportsBatch: measured.supportsBatch === true,
        instrument: (method, send) => instrument(method, async () => {
          if (sent >= 20 || Date.now() - started >= 30_000) {
            throw new RpcError("Diagnostic budget exhausted", { method, knownKind: "execution" });
          }
          sent++; return send();
        }) }) });
    const known = new Set(allV2Venues().filter((venue) => venue.deployment.chain === "ETH")
      .map((venue) => venue.deployment.factory.toLowerCase()));
    type Entry = ReturnType<typeof decodePairCreated> & {
      factory: string; block: bigint; transactionHash: string; logIndex: number;
    };
    const pools = new Map<string, Entry>();
    const positions = new Set<string>();
    const duplicates: { known: boolean; sameTokens: boolean; first: Entry; second: Entry }[] = [];
    let malformed = 0;
    // First uncovered page in data/census.ETH.2026-09-21T14-38-26-651Z.json.
    for (const page of await readAll(new RangeLogSource({ pool, config: ETHEREUM }), {
      streamId: "census-test:duplicate-page", shape: "sparse-topic", event: UNIV2_PAIR_CREATED_EVENT,
      strict: false, fromBlock: 18_071_035n, toBlock: 18_081_034n,
    })) {
      for (const log of page.logs) {
        const position = `${log.blockNumber}:${log.logIndex}`;
        expect(positions.has(position)).toBe(false); positions.add(position);
        let decoded: ReturnType<typeof decodePairCreated>;
        try { decoded = decodePairCreated(log); } catch { malformed++; continue; }
        const current = { ...decoded, factory: log.address.toLowerCase(), block: log.blockNumber,
          transactionHash: log.transactionHash, logIndex: log.logIndex };
        const identity = `${current.factory}:${current.pair}`;
        const first = pools.get(identity);
        if (first) duplicates.push({ known: known.has(current.factory),
          sameTokens: first.token0 === current.token0 && first.token1 === current.token1, first, second: current });
        else pools.set(identity, current);
      }
    }
    expect(duplicates.length).toBeGreaterThan(0);
    expect(duplicates.every((entry) => !entry.known && entry.sameTokens)).toBe(true);
    const header = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: 18_081_034n }));
    const db = openTrackerDb(":memory:"); migrate(db, CENSUS_V2_MIGRATIONS);
    try {
      setCursor(db, "census:v2:pair-created:pin", { number: header.number, hash: header.hash });
      const warnings: string[] = [];
      const result = await runV2Discovery({ db, pool, logs: new RangeLogSource({ pool, config: ETHEREUM }), config: ETHEREUM,
        fromBlock: 18_071_035n, log: { warn: (message) => warnings.push(message) } });
      expect(result).toMatchObject({ status: "completed", seen: positions.size, inserted: pools.size,
        rejected: malformed + duplicates.length });
      expect(getCoverage(db, "census:v2:pair-created")).toEqual([{ from: 18_071_035n, to: 18_081_034n }]);
      expect(getCursor(db, "census:v2:pair-created:pin")).toBeNull();
      const actual = db.query<{ factory: string; pair: string; token0: string; token1: string }, []>("SELECT * FROM census_pools").all();
      const key = (row: { factory: string; pair: string; token0: string; token1: string }) =>
        `${row.factory}:${row.pair}:${row.token0}:${row.token1}`;
      expect(actual.map(key).sort()).toEqual([...pools.values()].map(key).sort());
      expect(warnings.filter((message) => message.includes("repeated candidate"))).toHaveLength(duplicates.length);
      console.log(JSON.stringify({ sent, malformed, duplicateCount: duplicates.length, result },
        (_key, value) => typeof value === "bigint" ? value.toString() : value, 2));
    } finally { db.close(); }
  }, 45_000);
});
