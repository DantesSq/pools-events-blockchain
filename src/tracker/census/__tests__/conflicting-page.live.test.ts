import { describe, expect, it } from "bun:test";
import { ETHEREUM } from "@/chains/ethereum";
import { V2_PAIR_ABI } from "@/pools/v2/core/abi";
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

live("census conflicting tokens — live diagnostic", () => {
  it("keeps the first unknown claim and completes the previously blocked page", async () => {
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
    type Entry = ReturnType<typeof decodePairCreated> & { factory: string; block: bigint; transactionHash: string; logIndex: number };
    const seen = new Map<string, Entry>();
    const conflicts: { known: boolean; first: Entry; second: Entry }[] = [];
    // Uncovered page and pin from data/census.ETH.2026-09-21T14-52-20-611Z.json.
    const blockNumber = 26_026_376n;
    const before = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber }));
    for (const page of await readAll(new RangeLogSource({ pool, config: ETHEREUM }), {
      streamId: "census-test:conflicting-page", shape: "sparse-topic", event: UNIV2_PAIR_CREATED_EVENT,
      strict: false, fromBlock: 18_461_045n, toBlock: 18_471_044n,
    })) {
      for (const log of page.logs) {
        let decoded: ReturnType<typeof decodePairCreated>;
        try { decoded = decodePairCreated(log); } catch { continue; }
        const current = { ...decoded, factory: log.address.toLowerCase(), block: log.blockNumber,
          transactionHash: log.transactionHash, logIndex: log.logIndex };
        const identity = `${current.factory}:${current.pair}`;
        const first = seen.get(identity);
        if (first && (first.token0 !== current.token0 || first.token1 !== current.token1)) {
          conflicts.push({ known: known.has(current.factory), first, second: current });
        } else if (!first) seen.set(identity, current);
      }
    }
    expect(conflicts.length).toBeGreaterThan(0);
    const addresses = [...new Set(conflicts.map((entry) => entry.first.pair))].slice(0, 2);
    const state = [];
    for (const address of addresses) {
      const values = await pool.use({ role: "state", needsArchive: true }, (client) => client.multicall({
        blockNumber, multicallAddress: ETHEREUM.multicall3, allowFailure: true,
        contracts: ["token0", "token1", "factory"].map((functionName) => ({ address, abi: V2_PAIR_ABI, functionName })),
      }));
      state.push({ address, values: values.map((value, i) => ({ field: ["token0", "token1", "factory"][i],
        ...(value.status === "success" ? { value: value.result } : { error: value.error.message }) })) });
    }
    const after = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber }));
    expect(after.hash).toBe(before.hash);
    const header = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: 18_471_044n }));
    const db = openTrackerDb(":memory:"); migrate(db, CENSUS_V2_MIGRATIONS);
    try {
      setCursor(db, "census:v2:pair-created:pin", { number: header.number, hash: header.hash });
      const warnings: string[] = [];
      const result = await runV2Discovery({ db, pool, logs: new RangeLogSource({ pool, config: ETHEREUM }), config: ETHEREUM,
        fromBlock: 18_461_045n, log: { warn: (message) => warnings.push(message) } });
      expect(result).toMatchObject({ status: "completed", inserted: seen.size });
      const rows = db.query<{ factory: string; pair: string; token0: string; token1: string }, []>("SELECT * FROM census_pools").all();
      const key = (row: { factory: string; pair: string; token0: string; token1: string }) =>
        `${row.factory}:${row.pair}:${row.token0}:${row.token1}`;
      expect(rows.map(key).sort()).toEqual([...seen.values()].map(key).sort());
      expect(warnings.some((message) => message.includes("SKIPPED conflicting candidate"))).toBe(true);
      expect(getCoverage(db, "census:v2:pair-created")).toEqual([{ from: 18_461_045n, to: 18_471_044n }]);
      expect(getCursor(db, "census:v2:pair-created:pin")).toBeNull();
      console.log(JSON.stringify({ sent, blockNumber, conflictCount: conflicts.length, state, result },
        (_key, value) => typeof value === "bigint" ? value.toString() : value, 2));
    } finally { db.close(); }
  }, 45_000);
});
