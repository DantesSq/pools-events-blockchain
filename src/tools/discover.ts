import { mkdir, writeFile } from "node:fs/promises";
import { isAddress } from "viem";
import { getChainConfig } from "@/chains";
import { migrateWithConsent } from "@/tracker/db/migrate";
import { closeTrackerDb, openTrackerDb, type TrackerDb } from "@/tracker/db/open";
import { registryDbPath } from "@/tracker/db/paths";
import { WriterLock } from "@/tracker/db/writer-lock";
import { getCoverage } from "@/tracker/db/repositories/coverage";
import { getCursor } from "@/tracker/db/repositories/cursors";
import { countDiscoveryDiscrepancies, countPools } from "@/tracker/db/repositories/pools";
import type { ScanFile } from "@/tracker/db/repositories/scan-file";
import { factoryCountCall } from "@/tracker/discovery/factory-count-call";
import { getFlavour } from "@/tracker/discovery/flavours";
import { createGraphqlClient, GraphqlFatalError, subgraphUrl } from "@/tracker/discovery/graphql";
import { LogDiscoverySource } from "@/tracker/discovery/log-source";
import { discoveryLogStreamId, discoveryPinStreamId, discoveryStreamId, runDiscovery,
  type DiscoveryRunOptions, type DiscoveryRunResult } from "@/tracker/discovery/run";
import { ScanFileDiscoverySource } from "@/tracker/discovery/scan-file-source";
import { createdPoolIdsReader, firstSampledBlock, sampleWindows, spotCheck, type WindowResult } from "@/tracker/discovery/spot-check";
import { SubgraphDiscoverySource } from "@/tracker/discovery/subgraph-source";
import { findDiscoveryDeployment } from "@/tracker/discovery/targets";
import { HyperSyncLogSource } from "@/tracker/logs/hypersync-source";
import { RangeLogSource } from "@/tracker/logs/source";
import { createEndpointClient } from "@/tracker/providers/endpoint-client";
import { RpcError } from "@/tracker/providers/errors";
import { createRpcPool } from "@/tracker/providers/pool";
import type { NormalizedChain } from "@/types/chains";

/**
 * Discovery uses the declared subgraph by default, or logs when none is declared.
 * `--source=logs --rescan` verifies existing coverage against the chain and resumes using
 * log-scan coverage, so a completed subgraph import cannot suppress the rescan.
 * `--source=hypersync` runs the same log scan with its pages read from HyperSync (token in
 * `ENVIO_TOKEN`): a long history in thousands of answers where the chain's endpoints need
 * hundreds of thousands of pages. Counts, pins and sampled windows are still read from the chain.
 * `--scan-file=<path>` is a source of its own: the pools another tool's scan already holds for the
 * deployment, each held to the checks a creation log gets, up to the block that scan reached. A
 * logs run afterwards reads only the blocks since.
 *
 *  - v2 only: the factory's pool count (`factoryCountCall`) AT THE PINNED BLOCK must equal the registry count.
 *             Log pages also check factory count changes before committing each range.
 *  - subgraph, HyperSync and scan file runs: sampled block windows against creation logs read from the chain's endpoints.
 *  - v3/v4 log scans: missing pools are inserted; extra/misdated rows are retained and flagged.
 *    v3 checks each log's tier, tick spacing and CREATE2 address; no on-chain count exists, so
 *    its coverage rests on the log pages alone.
 *  - algebra log scans: as v3's, with the CREATE2 address as the only check, since a `Pool` log
 *    carries neither fee nor tick spacing.
 *
 * `--factory=<address>` names the deployment where a protocol has several on one chain (Aerodrome's
 * Slipstream on Base has three); without it such a run stops and lists them.
 *
 * Both budgets are required. Requests count individual RPC actions (including batch members and
 * failed attempts) and subgraph or HyperSync HTTP attempts. Time and signal stops prevent new requests;
 * in-flight requests may finish within their client timeout, preserving committed progress.
 *
 *   bun --no-env-file src/tools/discover.ts ETH v4 uniswap --source=logs --rescan --max-requests=2000 --max-seconds=1200
 *
 * LIVE: subgraph pagination, or sequential ranges over RPC or HyperSync, with writes to the chain registry.
 * Saves a JSON report on completion, failure or a controlled stop. SIGKILL cannot save a report.
 * Exit codes: 0 = complete, 1 = invalid invocation/setup, 2 = incomplete/failed/budget exhausted,
 * 130 = SIGINT, 143 = SIGTERM.
 */
const FAMILIES = ["v2", "v3", "v4", "algebra"];
const usage = `usage: bun --no-env-file src/tools/discover.ts <CHAIN> <${FAMILIES.join("|")}> <protocol> ` +
  "[--factory=<address>] [--source=logs|subgraph|hypersync | --scan-file=<path>] [--rescan] [--migrate] [--max-range=<blocks>] --max-requests=<N> --max-seconds=<N>";
const SCAN_FILE_FLAG = "--scan-file=";
const FACTORY_FLAG = "--factory=";
const SOURCES = ["logs", "subgraph", "hypersync"] as const;
const HYPERSYNC_URLS: Partial<Record<NormalizedChain, string>> = {
  BASE: "https://base.hypersync.xyz",
  // from Envio's list of networks (2026-12-23); neither has answered a request of this tool yet
  ARBITRUM: "https://arbitrum.hypersync.xyz",
  POLYGON: "https://polygon.hypersync.xyz",
  // answered `/height` with the chain's head on 2026-12-25, as 88888.hypersync.xyz did
  CHZ: "https://chiliz.hypersync.xyz",
  // the same on 2026-12-25, as 5000.hypersync.xyz did
  MANTLE: "https://mantle.hypersync.xyz",
};
/** how far behind the head a subgraph may be: an hour, which is 300 of ETH's blocks and 18,000 of Base's */
const MAX_SUBGRAPH_LAG_MS = 3_600_000;
const SPOT_WINDOWS = 6;

function parseArgs(args: string[]) {
  const [chain, family, protocol, ...flags] = args;
  if (!chain || !FAMILIES.includes(family ?? "") || !protocol) throw new Error(usage);
  const limits = new Map<string, number>();
  let source: (typeof SOURCES)[number] | undefined;
  let scanFile: string | undefined;
  let factory: string | undefined;
  let rescan = false;
  let allowMigrations = false;
  for (const flag of flags) {
    const named = SOURCES.find((name) => flag === `--source=${name}`);
    if (named) {
      if (source) throw new Error(usage);
      source = named;
    } else if (flag.startsWith(FACTORY_FLAG)) {
      if (factory !== undefined || !isAddress(flag.slice(FACTORY_FLAG.length), { strict: false })) throw new Error(usage);
      factory = flag.slice(FACTORY_FLAG.length).toLowerCase();
    } else if (flag.startsWith(SCAN_FILE_FLAG)) {
      if (scanFile !== undefined || flag === SCAN_FILE_FLAG) throw new Error(usage);
      scanFile = flag.slice(SCAN_FILE_FLAG.length);
    } else if (flag === "--rescan") {
      if (rescan) throw new Error(usage);
      rescan = true;
    } else if (flag === "--migrate") {
      if (allowMigrations) throw new Error(usage);
      allowMigrations = true;
    } else {
      const match = /^--(max-requests|max-seconds|max-range)=([1-9]\d*)$/.exec(flag);
      if (!match || limits.has(match[1]!)) throw new Error(usage);
      const value = Number(match[2]);
      if (!Number.isSafeInteger(value)) throw new Error("Budgets must be positive safe integers");
      limits.set(match[1]!, value);
    }
  }
  const maxRequests = limits.get("max-requests");
  const maxSeconds = limits.get("max-seconds");
  if (maxRequests === undefined || maxSeconds === undefined) throw new Error(usage);
  if (!Number.isSafeInteger(maxSeconds * 1000)) throw new Error("Time budget is too large");
  if (scanFile !== undefined && (source || rescan)) throw new Error("A scan file is a source of its own and cannot be used for a log rescan");
  return { chain, family: family!, protocol, factory, source, scanFile, rescan, allowMigrations, maxRequests, maxSeconds, maxRange: limits.get("max-range") };
}

async function main(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return 0; }
  const { chain, family, protocol, factory, source: requestedSource, scanFile, rescan, allowMigrations, maxRequests, maxSeconds, maxRange } = parseArgs(args);
  const config = getChainConfig(chain);
  // The chain's `maxRange` is sized for the runner's widest filter, every family's events at once
  // (Base: 500 blocks). This tool reads one factory's creation events, which an endpoint may serve
  // twenty times as far; each endpoint's measured range for an address filter still caps a page.
  const getLogs = maxRange === undefined ? config.getLogs : { ...config.getLogs, maxRange };
  const deployment = findDiscoveryDeployment(config.chain, family, protocol, factory);
  const { target, subgraph } = deployment;
  const mode = scanFile !== undefined ? "scan-file" : requestedSource ?? (rescan || !subgraph ? "logs" : "subgraph");
  if (mode === "subgraph" && (!subgraph || rescan)) {
    throw new Error("Subgraph mode requires a declared subgraph and cannot be used for a log rescan");
  }
  const hyperSyncUrl = HYPERSYNC_URLS[config.chain];
  const hyperSyncToken = process.env.ENVIO_TOKEN;
  if (mode === "hypersync" && (!hyperSyncUrl || !hyperSyncToken || rescan)) {
    throw new Error("HyperSync mode requires a HyperSync address for the chain and ENVIO_TOKEN, and cannot be used for a log rescan");
  }

  const dbPath = registryDbPath(config);
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const reportPath = `data/discovery.${config.chain}.${family}.${protocol}${factory ? `.${factory.slice(0, 10)}` : ""}.${startedAt.replace(/[:.]/g, "-")}.json`;
  let sent = 0;
  let subgraphRequests = 0;
  let hyperSyncRequests = 0;
  let stopReason: "request-budget" | "time-budget" | "SIGINT" | "SIGTERM" | undefined;
  let lastPrinted = started;
  let progress: Parameters<NonNullable<DiscoveryRunOptions["onPage"]>>[0] | undefined;
  let result: DiscoveryRunResult | undefined;
  let exactCount: { blockNumber: bigint; onChain: bigint; inRegistry: number } | undefined;
  let sampledWindows: WindowResult[] = [];
  let failure: { message: string; kind?: string } | undefined;
  let status = "failed";
  let exitCode = 2;
  let writerLock: WriterLock | undefined;
  let db: TrackerDb | undefined;
  let scan: ScanFile | undefined;
  let schemaReady = false;

  function checkBudget(method: string) {
    if (!stopReason && Date.now() - started >= maxSeconds * 1000) stopReason = "time-budget";
    if (!stopReason && sent >= maxRequests) stopReason = "request-budget";
    if (stopReason) throw new RpcError(`Discovery stopped: ${stopReason}`, { method, knownKind: "execution" });
  }

  function stop(signal: "SIGINT" | "SIGTERM") {
    stopReason ??= signal;
    console.error(`[discovery] ${signal}: stopping new requests; waiting for in-flight work`);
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
  // The chain's own endpoints: the source of a logs run, and what every other source's pages are sampled against.
  const logSource = new LogDiscoverySource({
    pool, logs: new RangeLogSource({ pool, config: { chain: config.chain, getLogs } }), deployment, confirmations: config.discoveryConfirmations,
  });
  if (scanFile !== undefined) scan = openTrackerDb(scanFile, { readonly: true });
  const source = mode === "logs" ? logSource : mode === "scan-file" ? new ScanFileDiscoverySource({
    file: scan!, pool, deployment, confirmations: config.discoveryConfirmations,
  }) : mode === "hypersync" ? new LogDiscoverySource({
    pool, deployment, confirmations: config.discoveryConfirmations,
    logs: new HyperSyncLogSource({ chain: config.chain, url: hyperSyncUrl!, token: hyperSyncToken!,
      fetch: (async (input, init) => {
        checkBudget("hypersync_query");
        sent++;
        hyperSyncRequests++;
        return fetch(input, init);
      }) as typeof fetch }),
  }) : new SubgraphDiscoverySource({
    client: createGraphqlClient({ url: subgraphUrl(subgraph!), label: `${protocol} ${family} subgraph`,
      fetch: (async (input, init) => {
        // A deliberate stop must bypass the GraphQL client's transient-error retries.
        try { checkBudget("graphql"); }
        catch { throw new GraphqlFatalError(`Discovery stopped: ${stopReason}`); }
        sent++;
        subgraphRequests++;
        return fetch(input, init);
      }) as typeof fetch }),
    flavour: getFlavour(subgraph!.schemaFlavour), target,
    confirmations: config.discoveryConfirmations, maxLagBlocks: Math.round(MAX_SUBGRAPH_LAG_MS / config.blockTimeMs),
    getHead: () => pool.use({ role: "head" }, (client) => client.getBlockNumber({ cacheTime: 0 })),
    getBlockHash: (blockNumber) => pool.use({ role: "head" }, async (client) => (await client.getBlock({ blockNumber })).hash),
  });

  async function verifyExactCount(blockNumber: bigint): Promise<boolean> {
    const onChain = await pool.use({ role: "state", needsArchive: true }, (client) =>
      client.readContract({ ...factoryCountCall(target), blockNumber }));
    exactCount = { blockNumber, onChain, inRegistry: countPools(db!, target, blockNumber) };
    return onChain === BigInt(exactCount.inRegistry);
  }

  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    writerLock = new WriterLock(dbPath);
    db = openTrackerDb(dbPath);
    migrateWithConsent(db, { allowed: allowMigrations });
    schemaReady = true;
    console.log(`[discovery] ${config.chain} ${family} ${protocol}; source: ${mode}; database: ${dbPath}`);
    console.log(`[discovery] budget: ${maxRequests} requests, ${maxSeconds}s; report: ${reportPath}`);
    result = await runDiscovery({ db, source, target, deployBlock: deployment.deployBlock, rescan, fromIndexer: mode === "hypersync" || mode === "scan-file",
      verify: target.family === "v2" ? (pin) => verifyExactCount(pin.number) : undefined,
      onPage(page) {
        progress = page;
        if (page.pages % 25 === 0 || Date.now() - lastPrinted >= 60_000) {
          console.log(`[discovery] cursor ${page.cursor}: ${page.pages} pages, ${page.seen} seen; ` +
            `${sent}/${maxRequests} requests, ${Math.round((Date.now() - started) / 1000)}s`);
          lastPrinted = Date.now();
        }
      },
    });
    status = result.status;
    let ok = status === "completed" || status === "up-to-date";
    // An already-covered subgraph run skips the runner's verifier.
    if (target.family === "v2" && exactCount === undefined) {
      const complete = await verifyExactCount(result.pin.number);
      ok &&= complete;
      if (!complete && status !== "incomplete") status = "unverified";
    }
    console.log(
      `[discovery] ${status}${result.resumed ? " (resumed)" : ""}: ${result.from}..${result.pin.number}, ` +
      `${result.pages} pages, ${result.seen} seen, ${result.inserted} new, ${result.rejected} rejected, ${result.flagged} flagged`
    );
    if (exactCount) {
      console.log(`[discovery] exact count at ${exactCount.blockNumber}: on-chain ${exactCount.onChain}, registry ${exactCount.inRegistry}`);
    }
    if (status === "incomplete" || status === "unverified") {
      console.error(`[discovery] ${status}: inspect the report's coverage and parked pin before continuing`);
    }

    // Pages that did not come from the chain's endpoints: v3 and v4 have no on-chain count to hold them to.
    if (mode !== "logs" && ok) {
      const widestLogsRange = Math.max(0, ...config.rpcs.filter((rpc) => rpc.roles.includes("logs"))
        .map((rpc) => rpc.measured.maxLogsRangeByAddress));
      const windowSize = BigInt(Math.min(widestLogsRange, 10_000));
      const sampledFrom = firstSampledBlock(deployment, config.stateHistoryFromBlock);
      if (sampledFrom > deployment.deployBlock) {
        console.log(`[discovery] no window sampled in ${deployment.deployBlock}..${sampledFrom - 1n}: ` +
          `no node holds the state there that a v2 window is counted against`);
      }
      const windows = sampleWindows(sampledFrom, result.pin.number, windowSize, SPOT_WINDOWS);
      sampledWindows = await spotCheck({ db, deployment, windows, readCreatedPoolIds: createdPoolIdsReader(pool, logSource) });
      for (const window of sampledWindows) {
        const clean = window.missing.length === 0 && window.extra.length === 0;
        ok &&= clean;
        console.log(`[discovery] sample ${window.from}..${window.to}: on-chain ${window.onChain}, registry ${window.inRegistry}; ` +
          (clean ? "MATCH" : `missing ${window.missing.length}, extra ${window.extra.length}`));
      }
      if (!ok) status = "unverified";
    }
    exitCode = ok ? 0 : 2;
  } catch (error) {
    failure = { message: error instanceof Error ? error.message : String(error),
      kind: error instanceof RpcError ? error.kind : undefined };
    status = "failed";
    console.error(`[discovery] ${stopReason ? "stopped" : status}: ${failure.message}`);
    if (failure.kind === "stuck-stream") {
      console.error("[discovery] ALERT: one block exceeds the endpoint's log limit; the stream requires intervention");
    }
  } finally {
    try {
      if (stopReason) {
        status = "stopped";
        exitCode = stopReason === "SIGINT" ? 130 : stopReason === "SIGTERM" ? 143 : 2;
      }
      const coverage = schemaReady ? getCoverage(db!, discoveryStreamId(target)) : [];
      const logCoverage = schemaReady ? getCoverage(db!, discoveryLogStreamId(target)) : [];
      const parkedPin = schemaReady ? getCursor(db!, discoveryPinStreamId(target, source.id)) : null;
      const registryCount = schemaReady ? countPools(db!, target) : null;
      const flagged = schemaReady ? countDiscoveryDiscrepancies(db!, target) : null;
      const finishedAt = new Date().toISOString();
      await mkdir("data", { recursive: true });
      await writeFile(reportPath, JSON.stringify({ chain: config.chain, family, protocol, stage: "3d", mode, scanFile, rescan, status,
        startedAt, finishedAt, elapsedMs: Date.now() - started, dbPath, target, deployBlock: deployment.deployBlock,
        maxRequests, maxSeconds, maxRange: getLogs.maxRange, sent, rpcRequests: sent - subgraphRequests - hyperSyncRequests, subgraphRequests, hyperSyncRequests,
        stopReason, progress, result, failure, exactCount, sampledWindows, coverage, logCoverage, parkedPin,
        registryCount, flagged, endpoints: pool.stats(),
      }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[discovery] ${sent} requests; report: ${reportPath}`);
    } finally {
      if (db) closeTrackerDb(db);
      scan?.close();
      writerLock?.release();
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
