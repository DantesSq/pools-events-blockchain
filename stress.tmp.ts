import { writeFile } from "node:fs/promises";
import { getChainConfig } from "@/chains";
import { UNISWAP_V2 } from "@/pools/v2/protocols/uniswap/protocol";
import { createLogSource } from "@/tracker/logs/source";
import { RpcError } from "@/tracker/providers/errors";
import { createRpcPool } from "@/tracker/providers/pool";

/**
 * STRESS TEST: one week of blocks of address-filtered PairCreated, per chain, from each v2
 * factory's own deploy block — the first week of work a real backfill would do.
 *
 * Driven through createRpcPool + createLogSource on purpose, so what is under test is the
 * PRODUCTION path: the adaptive range controller, role-based endpoint selection, the rate
 * limiter, cooldowns and failover. A hand-rolled getLogs loop would measure none of that.
 *
 *   bun --no-env-file ./stress.tmp.ts [CHAIN...]
 */

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const BUDGET_MS = 8 * 60 * 1000;

const chains = (process.argv.slice(2).length ? process.argv.slice(2) : ["BSC", "BASE", "ROBINHOOD"]);
const summaries = [];

for (const chain of chains) {
  const config = getChainConfig(chain);
  const deployment = UNISWAP_V2.chains[config.chain];
  if (!deployment) { console.log(`${chain}: no registered univ2 deployment`); continue; }

  const span = BigInt(Math.round(WEEK_MS / config.blockTimeMs));
  const fromBlock = deployment.deployBlock;
  const toBlock = fromBlock + span - 1n;

  console.log(`\n===== ${chain}: ${span} blocks (1 week at ${config.blockTimeMs}ms) from ${fromBlock}`);
  console.log(`  factory ${deployment.factory}, ceiling ${config.getLogs.maxRange}`);

  const pool = createRpcPool({ config });
  const logs = createLogSource({ pool, config });

  const widths: number[] = [];
  const latencies: number[] = [];
  const errors: Record<string, number> = {};
  let pages = 0;
  let logCount = 0;
  let covered = 0n;
  let stopped: string | undefined;
  const startedAt = Date.now();
  let lastReport = startedAt;

  try {
    let pageStart = Date.now();
    for await (const page of logs.pages({
      address: deployment.factory,
      event: UNISWAP_V2.events.pairCreated,
      fromBlock, toBlock,
      // the range controller keys its learned width on these two
      streamId: `stress:v2:${deployment.factory.toLowerCase()}`,
      shape: "address",
    })) {
      const now = Date.now();
      latencies.push(now - pageStart);
      pageStart = now;
      pages++;
      logCount += page.logs.length;
      const width = page.to - page.from + 1n;
      covered += width;
      widths.push(Number(width));

      if (now - lastReport > 15_000) {
        const pct = Number((covered * 100n) / span);
        const blocksPerSec = Math.round(Number(covered) / ((now - startedAt) / 1000));
        console.log(`  ${pct}%  ${pages} pages  ${logCount} logs  ${blocksPerSec} blocks/s  width now ${width}`);
        lastReport = now;
      }
      if (now - startedAt > BUDGET_MS) { stopped = "time budget"; break; }
    }
  } catch (error) {
    stopped = error instanceof RpcError ? `${error.kind}: ${error.message}` : String(error).slice(0, 200);
    errors[error instanceof RpcError ? error.kind : "unknown"] = (errors[error instanceof RpcError ? error.kind : "unknown"] ?? 0) + 1;
  }

  const elapsedMs = Date.now() - startedAt;
  const sorted = [...latencies].sort((a, b) => a - b);
  const pct = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;
  const summary = {
    chain, fromBlock: fromBlock.toString(), requestedBlocks: span.toString(),
    coveredBlocks: covered.toString(),
    completed: covered >= span,
    stopped,
    pages, logs: logCount, elapsedMs,
    blocksPerSecond: Math.round(Number(covered) / (elapsedMs / 1000)),
    pageWidth: { min: Math.min(...widths), max: Math.max(...widths), last: widths.at(-1) ?? null },
    pageLatencyMs: { p50: pct(0.5), p95: pct(0.95), max: sorted.at(-1) ?? null },
    errors,
    endpoints: pool.stats(),
  };
  summaries.push(summary);

  console.log(`  DONE: ${summary.completed ? "complete" : `INCOMPLETE (${stopped})`} — ${pages} pages, ${logCount} logs, ${summary.blocksPerSecond} blocks/s`);
  console.log(`  page width min ${summary.pageWidth.min} max ${summary.pageWidth.max}; latency p50 ${summary.pageLatencyMs.p50}ms p95 ${summary.pageLatencyMs.p95}ms max ${summary.pageLatencyMs.max}ms`);
  for (const stat of pool.stats()) {
    const errs = Object.entries((stat as { errorsByKind?: Record<string, number> }).errorsByKind ?? {});
    console.log(`    ${JSON.stringify(stat).slice(0, 260)}`);
    if (errs.length) console.log(`      errors: ${errs.map(([k, v]) => `${k}=${v}`).join(" ")}`);
  }
}

const measuredAt = new Date().toISOString();
const path = `data/rpc-stress.${measuredAt.replace(/[:.]/g, "-")}.json`;
await writeFile(path, JSON.stringify({ measuredAt, weekMs: WEEK_MS, budgetMs: BUDGET_MS, summaries },
  (_k, v) => typeof v === "bigint" ? v.toString() : v, 2) + "\n");
console.log(`\nmeasurements: ${path}`);
