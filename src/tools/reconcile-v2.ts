import { getChainConfig } from "@/chains";
import { migrateWithConsent } from "@/tracker/db/migrate";
import { closeTrackerDb, openTrackerDb } from "@/tracker/db/open";
import { registryDbPath } from "@/tracker/db/paths";
import { WriterLock } from "@/tracker/db/writer-lock";
import { getCoverage } from "@/tracker/db/repositories/coverage";
import { getCursor } from "@/tracker/db/repositories/cursors";
import { countPools, listPoolIds, upsertPools } from "@/tracker/db/repositories/pools";
import { factoryCountCall } from "@/tracker/discovery/factory-count-call";
import { findDeficitSteps } from "@/tracker/discovery/reconcile";
import { LogDiscoverySource } from "@/tracker/discovery/log-source";
import { discoveryPinStreamId, discoveryStreamId } from "@/tracker/discovery/run";
import { findDiscoveryDeployment } from "@/tracker/discovery/targets";
import type { RegistryRecord } from "@/tracker/discovery/types";
import { RangeLogSource } from "@/tracker/logs/source";
import { createRpcPool } from "@/tracker/providers/pool";

/**
 * Repairs a v2 registry whose count is short of the factory's (`factoryCountCall`): bisects to the exact blocks
 * where pairs are missing (see `reconcile.ts`), reads those blocks' `PairCreated` logs, inserts
 * the pairs with `source = 'logs'`, and recounts.
 *
 *   bun --no-env-file src/tools/reconcile-v2.ts ETH uniswap
 *
 * LIVE: archive count reads and validated log pages, followed by registry inserts.
 */

const [chainName, protocolId] = process.argv.slice(2);
if (!chainName || !protocolId) {
  console.error("usage: bun --no-env-file src/tools/reconcile-v2.ts <CHAIN> <v2-protocol>");
  process.exit(1);
}

const config = getChainConfig(chainName);
const deployment = findDiscoveryDeployment(config.chain, "v2", protocolId);
const { target } = deployment;
const pool = createRpcPool({ config });

const dbPath = registryDbPath(config);
const writerLock = new WriterLock(dbPath);
const db = openTrackerDb(dbPath);
migrateWithConsent(db, { allowed: false });

// An unverified discovery run leaves its pinned block PARKED — that is the block to reconcile at,
// so the re-run of `discover` verifies against the very same state. Otherwise: recorded coverage.
const parked = getCursor(db, discoveryPinStreamId(target, "logs")) ?? getCursor(db, discoveryPinStreamId(target, "subgraph"));
const covered = getCoverage(db, discoveryStreamId(target)).find((c) => c.from <= deployment.deployBlock);
const upTo = parked?.number ?? covered?.to;
if (upTo === undefined) {
  console.error(`nothing to reconcile for v2 ${protocolId} on ${config.chain} — run discover first`);
  process.exit(1);
}

const factoryCountAt = (blockNumber: bigint) =>
  pool.use({ role: "state", needsArchive: true }, (client) =>
    client.readContract({ ...factoryCountCall(target), blockNumber })
  );
const deficitAt = async (block: bigint) => (await factoryCountAt(block)) - BigInt(countPools(db, target, block));

console.log(`v2 ${protocolId} on ${config.chain}, blocks ${deployment.deployBlock}..${upTo}`);
console.log(`deficit before: ${await deficitAt(upTo)}\n`);

const steps = await findDeficitSteps(deficitAt, deployment.deployBlock, upTo);
const source = new LogDiscoverySource({
  pool, logs: new RangeLogSource({ pool, config }), deployment, confirmations: config.discoveryConfirmations,
});
const pin = parked ?? await pool.use({ role: "head" }, async (client) => {
  const block = await client.getBlock({ blockNumber: upTo });
  if (block.number !== upTo || !block.hash) throw new Error("Invalid reconciliation pin");
  return { number: upTo, hash: block.hash };
});

for (const step of steps) {
  const known = new Set(listPoolIds(db, target, step.block, step.block));
  const missing: RegistryRecord[] = [];
  await source.checkPin(pin);
  const page = await source.page({ from: step.block, to: step.block, pin });
  if (page.rejected > 0) throw new Error(`Rejected creation logs at block ${step.block}; no repair applied`);
  missing.push(...page.records.filter((record) => !known.has(record.poolId)));

  if (BigInt(missing.length) !== step.count) {
    console.error(`block ${step.block}: expected ${step.count} missing pair(s), logs show ${missing.length} — not inserting`);
    process.exit(2);
  }
  for (const record of missing) console.log(`block ${step.block}: pair ${record.poolId} (${record.token0} / ${record.token1})`);
  upsertPools(db, missing);
}

const after = await deficitAt(upTo);
console.log(`\ndeficit after: ${after} → ${after === 0n ? "COMPLETE" : "STILL SHORT"}`);
console.log(`factory count = ${await factoryCountAt(upTo)}, registry = ${countPools(db, target, upTo)}`);
closeTrackerDb(db);
writerLock.release();
process.exit(after === 0n ? 0 : 2);
