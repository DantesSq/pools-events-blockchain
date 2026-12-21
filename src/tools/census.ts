import { mkdir, writeFile } from "node:fs/promises";
import { getChainConfig } from "@/chains";
import { earliestV2Deployment, earliestV4Deployment } from "@/tracker/census/targets";
import { runV4Discovery } from "@/tracker/census/v4";
import { runV2Discovery, type V2DiscoveryResult } from "@/tracker/census/run";
import { migrateWithConsent } from "@/tracker/db/migrate";
import { CENSUS_INIT } from "@/tracker/db/migrations/census/001-init";
import { CENSUS_V4 } from "@/tracker/db/migrations/census/002-v4-pools";
import { CENSUS_V2_MIGRATIONS } from "@/tracker/db/migrations/census/003-creation-position";
import { closeTrackerDb, openTrackerDb, type TrackerDb } from "@/tracker/db/open";
import { countUndatedCensusPools } from "@/tracker/db/repositories/census";
import { getCoverage, resetCoverage } from "@/tracker/db/repositories/coverage";
import { getCursor } from "@/tracker/db/repositories/cursors";
import { RangeLogSource } from "@/tracker/logs/source";
import { createEndpointClient } from "@/tracker/providers/endpoint-client";
import { RpcError } from "@/tracker/providers/errors";
import { createRpcPool } from "@/tracker/providers/pool";

/**
 * Scans PairCreated or Initialize from all emitters into data/<CHAIN>.census.db, starting at the
 * earliest registered deployment of that family. Unknown emitters may predate that lower bound.
 * The scanner resumes committed coverage at its parked pin; collected pools remain candidates.
 *
 * Both budgets are required. Requests count individual RPC actions, including members of HTTP
 * batches and failed attempts. Time and signal stops prevent new requests; requests already in
 * flight may finish within the client's timeout. Committed pages remain available for resumption.
 *
 * LIVE: initializes the census database and performs sequential range polling. Saves a JSON
 * report on completion, failure or a controlled stop. SIGKILL cannot save a report.
 * Exit codes: 0 = collected, 1 = invalid invocation/setup, 2 = incomplete/failed/budget exhausted,
 * 130 = SIGINT, 143 = SIGTERM.
 */
const usage = "usage: bun --no-env-file src/tools/census.ts <CHAIN> <v2|v4> [--migrate] [--redate] --max-requests=<N> --max-seconds=<N>";

function parseArgs(args: string[]) {
  const [chain, family, ...allFlags] = args;
  const switches = ["--migrate", "--redate"];
  const flags = allFlags.filter((flag) => !switches.includes(flag));
  const allowMigrations = allFlags.includes("--migrate");
  const redate = allFlags.includes("--redate");
  if (!chain || (family !== "v2" && family !== "v4") || flags.length !== 2 ||
    new Set(allFlags).size !== allFlags.length || (redate && family !== "v2")) throw new Error(usage);
  const limits = new Map<string, number>();
  for (const flag of flags) {
    const match = /^--(max-requests|max-seconds)=([1-9]\d*)$/.exec(flag);
    if (!match || limits.has(match[1]!)) throw new Error(usage);
    const value = Number(match[2]);
    if (!Number.isSafeInteger(value)) throw new Error("Budgets must be positive safe integers");
    limits.set(match[1]!, value);
  }
  const maxRequests = limits.get("max-requests")!;
  const maxSeconds = limits.get("max-seconds")!;
  if (!Number.isSafeInteger(maxSeconds * 1000)) throw new Error("Time budget is too large");
  return { chain, family, allowMigrations, redate, maxRequests, maxSeconds };
}

async function main(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return 0; }
  const { chain, family, allowMigrations, redate, maxRequests, maxSeconds } = parseArgs(args);
  const config = getChainConfig(chain);
  const earliest = family === "v2" ? earliestV2Deployment(config.chain) : earliestV4Deployment(config.chain);
  const streamId = family === "v2" ? "census:v2:pair-created" : "census:v4:initialize";
  const run = family === "v2" ? runV2Discovery : runV4Discovery;

  const fromBlock = earliest.deployment.deployBlock;
  const dbPath = `data/${config.chain}.census.db`;
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const reportPath = `data/census.${config.chain}.${startedAt.replace(/[:.]/g, "-")}.json`;
  let sent = 0;
  let stopReason: "request-budget" | "time-budget" | "SIGINT" | "SIGTERM" | undefined;
  let lastPrinted = started;
  let progress: { pages: number; seen: number; inserted: number; to: bigint } | undefined;
  let result: V2DiscoveryResult | undefined;
  let failure: { message: string; kind?: string } | undefined;
  let status = "failed";
  let exitCode = 2;
  let db: TrackerDb | undefined;
  let schemaReady = false;

  function checkBudget(method: string) {
    if (!stopReason && Date.now() - started >= maxSeconds * 1000) stopReason = "time-budget";
    if (!stopReason && sent >= maxRequests) stopReason = "request-budget";
    if (stopReason) throw new RpcError(`Census stopped: ${stopReason}`, { method, knownKind: "execution" });
  }

  function stop(signal: "SIGINT" | "SIGTERM") {
    stopReason ??= signal;
    console.error(`[census] ${signal}: stopping new RPC requests; waiting for in-flight work`);
  }
  const onInterrupt = () => stop("SIGINT");
  const onTerminate = () => stop("SIGTERM");
  const pool = createRpcPool({ config, createClient: (url, instrument, measured) =>
    createEndpointClient(url, { supportsBatch: measured.supportsBatch === true,
      instrument: (method, send) => instrument(method, async () => {
        // Check after the rate-limit wait so queued work cannot outlive the request/time budget.
        checkBudget(method);
        sent++;
        return send();
      }) }) });

  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    db = openTrackerDb(dbPath);
    migrateWithConsent(db, { allowed: allowMigrations, migrations: family === "v2" ? CENSUS_V2_MIGRATIONS : [CENSUS_INIT, CENSUS_V4] });
    schemaReady = true;
    if (redate) {
      const undated = countUndatedCensusPools(db);
      if (undated === 0) console.log("[census] every stored pool already has its creation position; scanning normally");
      else if (getCursor(db, `${streamId}:pin`)) console.log(`[census] ${undated} undated pools; resuming the parked scan`);
      else {
        // The scan reads only uncovered blocks, and only a re-read can recover a position.
        resetCoverage(db, streamId);
        console.log(`[census] ${undated} undated pools; coverage reset, every creation log will be re-read`);
      }
    }
    console.log(`[census] ${config.chain} ${family} from ${fromBlock} (${earliest.protocol.id}); database: ${dbPath}`);
    console.log(`[census] budget: ${maxRequests} RPC requests, ${maxSeconds}s; report: ${reportPath}`);
    result = await run({ db, pool, logs: new RangeLogSource({ pool, config }), config, fromBlock,
      onPage(page) {
        progress = page;
        if (page.pages % 25 === 0 || Date.now() - lastPrinted >= 60_000) {
          console.log(`[census] through ${page.to}: ${page.pages} pages, ${page.seen} seen, ${page.inserted} new; ` +
            `${sent}/${maxRequests} requests, ${Math.round((Date.now() - started) / 1000)}s`);
          lastPrinted = Date.now();
        }
      },
    });
    status = result.status;
    exitCode = result.status === "incomplete" ? 2 : 0;
    console.log(`[census] ${status}${result.resumed ? " (resumed)" : ""}: ${result.from}..${result.pin.number}, ` +
      `${result.pages} pages, ${result.inserted} new pools, ${result.rejected} rejected`);
    if (result.status === "incomplete") console.error("[census] rejected page left uncovered; pin retained");
  } catch (error) {
    failure = { message: error instanceof Error ? error.message : String(error),
      kind: error instanceof RpcError ? error.kind : undefined };
    status = stopReason ? "stopped" : "failed";
    exitCode = stopReason === "SIGINT" ? 130 : stopReason === "SIGTERM" ? 143 : 2;
    console.error(`[census] ${status}: ${failure.message}`);
    if (failure.kind === "stuck-stream") {
      console.error("[census] ALERT: one block exceeds the endpoint's log limit; the stream requires intervention");
    }
  } finally {
    try {
      const coverage = schemaReady ? getCoverage(db!, streamId) : [];
      const parkedPin = schemaReady ? getCursor(db!, `${streamId}:pin`) : null;
      const undatedPools = schemaReady && family === "v2" ? countUndatedCensusPools(db!) : undefined;
      const finishedAt = new Date().toISOString();
      await mkdir("data", { recursive: true });
      await writeFile(reportPath, JSON.stringify({ chain: config.chain, family, stage: family === "v2" ? "3d" : "3h", status,
        startedAt, finishedAt, elapsedMs: Date.now() - started, dbPath,
        fromBlock, earliestRegisteredProtocol: earliest.protocol.id,
        maxRequests, maxSeconds, sent, stopReason, progress, result, failure, coverage, parkedPin, undatedPools,
        endpoints: pool.stats(),
        scope: `${family} creation census from the earliest registered deployment; candidates collected, emitters not verified`,
      }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[census] ${sent} RPC requests; report: ${reportPath}`);
    } finally {
      if (db) closeTrackerDb(db);
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
    }
  }
  return exitCode;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
