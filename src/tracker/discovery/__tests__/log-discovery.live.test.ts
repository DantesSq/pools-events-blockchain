import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_FACTORY_ABI } from "@/pools/v2/protocols/univ2-abi";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { getCoverage, recordCoverage } from "../../db/repositories/coverage";
import { countPools, listPoolIds, upsertPools } from "../../db/repositories/pools";
import { RangeLogSource } from "../../logs/source";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool, type RpcPool } from "../../providers/pool";
import fixture from "../__fixtures__/uniswap-v2.ETH.json";
import { decodeCreationLog } from "../creation-logs";
import { LogDiscoverySource } from "../log-source";
import { findDeficitSteps } from "../reconcile";
import { discoveryLogStreamId, discoveryStreamId, runDiscovery } from "../run";
import { discoveryDeployments } from "../targets";
import { FixedPinSource, readPages, recordedV4, v4 } from "./creation-fixtures";

const live = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;

live("Phase 3d bounded log discovery — live", () => {
  // 162 when nothing fails (42 per v2 case, 9 per v4 case). Failed attempts count too, and a failed
  // log page costs two requests: public endpoints added 21 on 2026-10-02.
  const requestLimit = 220;
  const durationLimitMs = 240_000;
  let started: number;
  let sent = 0;
  let pool: RpcPool;
  const cases: { name: string; status: "running" | "passed"; block?: bigint; logs?: number; requests?: number }[] = [];

  beforeAll(() => {
    started = Date.now();
    pool = createRpcPool({ config: ETHEREUM, createClient: (url, instrument, measured) =>
      createEndpointClient(url, { timeoutMs: 10_000, supportsBatch: measured.supportsBatch === true,
        instrument: (method, send) => instrument(method, async () => {
          if (sent >= requestLimit || Date.now() - started >= durationLimitMs) {
            throw new RpcError("Discovery test budget exhausted", { knownKind: "execution", method });
          }
          sent++;
          return send();
        }) }) });
  });

  afterAll(async () => {
    const path = `data/3d-discovery.ETH.${new Date(started).toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`;
    await mkdir("data", { recursive: true });
    const report = { chain: ETHEREUM.chain, startedAt: new Date(started).toISOString(),
      finishedAt: new Date().toISOString(), elapsedMs: Date.now() - started, requestLimit, sent,
      status: cases.length === 7 && cases.every((entry) => entry.status === "passed") ? "passed" : "failed",
      scope: "Three v2 first-creation blocks and four recorded v4 fixture blocks; temporary registries only",
      cases, endpoints: pool.stats() };
    await writeFile(path, JSON.stringify(report, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
    console.log(`[3d] ${report.status}; ${sent}/${requestLimit} RPC requests; report: ${path}`);
  });

  for (const deployment of discoveryDeployments("ETH").filter((d) => d.target.family === "v2")) {
    it(`${deployment.target.protocol}: discovers its first creation block and matches the pinned factory count`, async () => {
      const measurement: typeof cases[number] = { name: `v2:${deployment.target.protocol}`, status: "running" };
      cases.push(measurement); const before = sent;
      const { target } = deployment;
      const countAt = (blockNumber: bigint) => pool.use({ role: "state", needsArchive: true }, (client) =>
        client.readContract({ address: target.sourceAddress, abi: UNIV2_FACTORY_ABI, functionName: "allPairsLength", blockNumber }));
      // Clip the staircase to one step so the shared bisection locates only the first creation block.
      const steps = await findDeficitSteps(async (block) => await countAt(block) > 0n ? 1n : 0n,
        deployment.deployBlock, BigInt(fixture.pin.number));
      expect(steps).toHaveLength(1);
      const blockNumber = steps[0]!.block;
      if (blockNumber > deployment.deployBlock) expect(await countAt(blockNumber - 1n)).toBe(0n);
      const header = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber }));
      const pin = { number: blockNumber, hash: header.hash };
      const source = new LogDiscoverySource({ pool, logs: new RangeLogSource({ pool, config: ETHEREUM }), deployment,
        confirmations: ETHEREUM.discoveryConfirmations });
      const db = openTrackerDb(":memory:"); migrate(db);
      try {
        // The runner is scoped to this test window, not a full deployment backfill.
        const result = await runDiscovery({ db, source: new FixedPinSource(source, pin), target, deployBlock: blockNumber,
          verify: async (at) => BigInt(countPools(db, target, at.number)) === await countAt(at.number) });
        expect(result).toMatchObject({ status: "completed", rejected: 0, flagged: 0 });
        expect(result.inserted).toBeGreaterThan(0);
        const first = await pool.use({ role: "state", needsArchive: true }, (client) =>
          client.readContract({ address: target.sourceAddress, abi: UNIV2_FACTORY_ABI, functionName: "allPairs", args: [0n], blockNumber }));
        const ids = listPoolIds(db, target, blockNumber, blockNumber);
        expect(ids).toContain(first.toLowerCase());
        const reread = await readPages(source, { from: blockNumber, to: blockNumber, pin });
        expect(reread.every((page) => page.rejected === 0)).toBe(true);
        expect(reread.flatMap((page) => page.records.map<string>((record) => record.poolId)).sort()).toEqual(ids);
        expect(getCoverage(db, discoveryLogStreamId(target))).toEqual([{ from: blockNumber, to: blockNumber }]);
        Object.assign(measurement, { block: blockNumber, logs: ids.length, status: "passed", requests: sent - before });
      } finally { db.close(); }
      console.log(`[3d] ${measurement.name}: block=${measurement.block} logs=${measurement.logs} requests=${measurement.requests}`);
    }, 100_000);
  }

  for (const { kind, log } of recordedV4) {
    it(`v4 ${kind}: rescans its recorded block through the range pipeline`, async () => {
      const measurement: typeof cases[number] = { name: `v4:${kind}`, status: "running" };
      cases.push(measurement); const before = sent;
      const blockNumber = log.blockNumber;
      const header = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber }));
      expect(header.hash).toBe(log.blockHash);
      const pin = { number: blockNumber, hash: header.hash };
      const source = new LogDiscoverySource({ pool, logs: new RangeLogSource({ pool, config: ETHEREUM }), deployment: v4,
        confirmations: ETHEREUM.discoveryConfirmations });
      const expected = decodeCreationLog(v4, log).record;
      const db = openTrackerDb(":memory:"); migrate(db);
      try {
        upsertPools(db, [{ ...expected, source: "subgraph" }]);
        recordCoverage(db, discoveryStreamId(v4.target), { from: blockNumber, to: blockNumber });
        const result = await runDiscovery({ db, source: new FixedPinSource(source, pin), target: v4.target,
          deployBlock: blockNumber, rescan: true });
        expect(result).toMatchObject({ status: "completed", rejected: 0, flagged: 0 });
        expect(result.seen).toBeGreaterThan(0);
        expect(getCoverage(db, discoveryLogStreamId(v4.target))).toEqual([{ from: blockNumber, to: blockNumber }]);
        const reread = await readPages(source, { from: blockNumber, to: blockNumber, pin });
        expect(reread.every((page) => page.rejected === 0)).toBe(true);
        const records = reread.flatMap((page) => page.records);
        expect(records.find((record) => record.poolId === expected.poolId)).toEqual(expected);
        expect(records.map<string>((record) => record.poolId).sort()).toEqual(listPoolIds(db, v4.target, blockNumber, blockNumber));
        Object.assign(measurement, { block: blockNumber, logs: records.length, status: "passed", requests: sent - before });
      } finally { db.close(); }
      console.log(`[3d] ${measurement.name}: block=${measurement.block} logs=${measurement.logs} requests=${measurement.requests}`);
    }, 50_000);
  }
});
