import { getChainConfig } from "@/chains";
import { dexRedisUrl } from "@/redis/connection";
import { RedisPublisher } from "@/redis/publisher";
import { BanList } from "@/sources/bans";
import { readBanList } from "@/sources/bans/read";
import { ChainFiles } from "@/tracker/db/chain-files";
import { DISCOVERY_BLOCKS_BY_HASH, HeadDiscovery } from "@/tracker/discovery/head";
import { TipPools } from "@/tracker/discovery/tip-pools";
import { BlockLogs } from "@/tracker/logs/block-logs";
import { HeadTracker } from "@/tracker/logs/head-tracker";
import { JournalLogSource } from "@/tracker/logs/journal-source";
import { SocketFeed } from "@/tracker/logs/socket-feed";
import { TipAnswers } from "@/tracker/logs/tip-answers";
import { TipRead } from "@/tracker/logs/tip-read";
import { createTrackerMetrics } from "@/tracker/metrics/collector";
import { startMetricsReporter } from "@/tracker/metrics/report";
import { RpcError } from "@/tracker/providers/errors";
import { parseRunnerArgs, runnerUsage } from "@/tracker/runner/args";
import { BackgroundMaintenance } from "@/tracker/runner/background-tasks";
import { runOneCycle, type CycleState } from "@/tracker/runner/cycle";
import { retriesNextCycle } from "@/tracker/runner/cycle-failure";
import { ActiveFamilyRunners, type FamilyRunners } from "@/tracker/runner/families";
import { nextPollDelayMs, type CycleOutcome } from "@/tracker/runner/poll-schedule";
import { exitCodeOf, writeRunReport } from "@/tracker/runner/report";
import { createRunnerRuntime } from "@/tracker/runner/runtime";
import { tipEvents } from "@/tracker/runner/tip-events";
import { startWhitelist } from "@/tracker/runner/whitelist";
import { TokenCatalog } from "@/tracker/tokens";
import type { WhitelistManager } from "@/tracker/whitelist/manager";

/**
 * One head observation per cycle, handed (unless `--discovery-only`) to every enabled state family
 * (v2, v4 per PoolManager, v3, algebra), then to discovery. With `--bans`, banned tokens and pools
 * from dex Redis are excluded (D65). With `--publish`, each family writes to Redis as soon as its
 * step reaches head. On a chain with `headSockets`, one range read per cycle serves every reader (D68).
 */
export async function main(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { console.log(runnerUsage); return 0; }
  const options = parseRunnerArgs(args);
  const config = getChainConfig(options.chain);
  const runtime = createRunnerRuntime(config, options);
  const metrics = createTrackerMetrics(config.chain);
  const feed = config.headSockets && new SocketFeed({ sockets: config.headSockets, keepBlocks: config.reorgDepth * 2 });
  const answers = feed && new TipAnswers();
  const tipRead = feed && answers && new TipRead({ pool: runtime.pool, config, feed, answers, events: tipEvents(config.chain) });
  const tracker = new HeadTracker({ pool: runtime.pool, config, tipRead });
  const headMetrics = metrics.stream("head");
  const reporter = startMetricsReporter({ metrics, pool: runtime.pool });
  const startedAt = new Date().toISOString();
  const reportPath = `data/tracker.${config.chain}.${startedAt.replaceAll(":", "-")}.json`;

  let files: ChainFiles | undefined;
  let whitelist: WhitelistManager | undefined;
  let tokens: TokenCatalog | undefined;
  let publisher: RedisPublisher | undefined;
  let published: ReturnType<RedisPublisher["status"]> | undefined;
  let sockets: ReturnType<SocketFeed["status"]> | undefined;
  let families: FamilyRunners | undefined;
  let background: BackgroundMaintenance | undefined;
  let failedCycles = 0;
  let lastCycleError: string | undefined;
  let failure: { message: string; kind?: string } | undefined;

  const cycleState: CycleState = {
    cycles: 0,
    lastCycleAt: Number.NEGATIVE_INFINITY,
    familyFailures: {},
    lastFamilyError: undefined,
  };

  try {
    files = new ChainFiles(config, { migrate: options.migrate });
    const { tracker: db, registry } = files;
    // on a chain with `separateRegistry` the pools are read there and those followed copied to `db` (D82)
    const apart = registry === db ? undefined : registry;
    // one read of each block for the state steps, the tip and discovery (D55); pre-seeded so parallel families share 1 fetch
    const blockLogs = new BlockLogs({ pool: runtime.pool, tracker, answers, events: tipEvents(config.chain) });
    const logs = new JournalLogSource({ pool: runtime.pool, config, tracker, maxBlocksByHash: DISCOVERY_BLOCKS_BY_HASH, blockLogs });
    const discovery = new HeadDiscovery({ db: registry, pool: runtime.pool, logs, config, tracker });
    const discoveryMetrics = metrics.stream("discovery");
    const tip = options.discoveryOnly ? undefined : new TipPools({ logs, config, tracker });

    if (!options.discoveryOnly) {
      const bans = options.bans ? new BanList({ db, chain: config.chain, read: (chain) => readBanList(dexRedisUrl(), chain) }) : undefined;
      whitelist = await startWhitelist(db, config, { ...options, banList: bans, registry: apart });
      tokens = new TokenCatalog({ db, pool: runtime.pool, config });
      if (options.publish) {
        publisher = new RedisPublisher({ url: dexRedisUrl(), chain: config.chain, db, tip, tokens, metrics: (stream) => metrics.stream(`redis:${stream}`) });
      }
      families = new ActiveFamilyRunners({
        db, registry: apart, pool: runtime.pool, tracker, config, tip, bans, blockLogs, metrics, options,
      });
    }

    const isStopping = () => Boolean(runtime.snapshot().stopReason);
    background = new BackgroundMaintenance({
      config,
      discovery,
      tip,
      tokens,
      discoveryMetrics,
      runnerMetrics: metrics.stream("runner"),
      sync: options.discoveryOnly || options.once,
      isStopping,
    });

    const cycleCtx = {
      config, tracker, metrics, headMetrics, background, whitelist, publisher, families,
      isStopping,
    };
    feed?.start();

    do {
      runtime.check();
      const cycleStartedAt = Date.now();
      let completed = false;
      let outcome: CycleOutcome = "still";
      try {
        outcome = await runOneCycle(cycleCtx, cycleState);
        completed = true;
      } catch (error) {
        // a budget or a signal surfaces as an error from whatever was running: that is the stop, not a failed cycle
        if (runtime.snapshot().stopReason || !retriesNextCycle(error)) throw error;
        outcome = "failed";
        failedCycles++;
        lastCycleError = error instanceof Error ? error.message : String(error);
        metrics.stream("runner").error(error);
        console.error(`[tracker] ${config.chain} cycle failed, the next one tries again: ${lastCycleError}`);
      }
      if (options.once && completed && background.lastCycle) break;
      await runtime.wait(nextPollDelayMs(config, tracker.headers().at(-1), outcome, Date.now(), cycleStartedAt));
    } while (true);
  } 
  
  catch (error) {
    metrics.stream("runner").error(error);
    failure = { message: error instanceof Error ? error.message : String(error), kind: error instanceof RpcError ? error.kind : undefined };
    console.error(`[tracker] ${failure.message}`);
    if (failure.kind === "stuck-stream") console.error("[tracker] ALERT: one block exceeds the endpoint log limit; intervention required");
  } 
  
  finally {
    // wait for any in-flight background discovery/token reads before closing SQLite handles
    await background?.drain();
    // a signal, a budget or --once is a clean stop: a restart then replays from exactly here
    if (families && (runtime.snapshot().stopReason || !failure)) families.checkpointAll();
    sockets = feed?.status();
    // an open connection would keep the process alive
    feed?.close();
    published = publisher?.status();
    await publisher?.close();
    whitelist?.stop();
    reporter.flush();
    reporter.stop();
    runtime.close();
    files?.close();
  }

  const budget = runtime.snapshot();
  const familyReport = families?.reportFields() ?? {
    lastStep: undefined,
    lastV4Steps: [],
    lastV3Step: undefined,
    lastAlgebraStep: undefined,
    finalCheckpoint: undefined,
    finalV4Checkpoints: [],
    finalV3Checkpoint: undefined,
    finalAlgebraCheckpoint: undefined,
  };

  await writeRunReport(reportPath, {
    stage: "4f",
    startedAt,
    status: budget.stopReason ? "stopped" : failure ? "failed" : "completed",
    ...options,
    ...budget,
    cycles: cycleState.cycles,
    failedCycles,
    lastCycleError,
    familyFailures: cycleState.familyFailures,
    lastFamilyError: cycleState.lastFamilyError,
    lastCycle: background?.lastCycle,
    lastStep: familyReport.lastStep,
    lastV4Steps: familyReport.lastV4Steps,
    lastV3Step: familyReport.lastV3Step,
    lastAlgebraStep: familyReport.lastAlgebraStep,
    tokens: tokens && { known: tokens.size, unreadable: tokens.unreadable },
    published,
    finalCheckpoint: familyReport.finalCheckpoint,
    finalV4Checkpoints: familyReport.finalV4Checkpoints,
    finalV3Checkpoint: familyReport.finalV3Checkpoint,
    finalAlgebraCheckpoint: familyReport.finalAlgebraCheckpoint,
    sockets,
    tipReads: tipRead?.status(),
    failure,
    metrics: metrics.snapshot(),
    endpoints: runtime.pool.stats(),
  });

  return exitCodeOf(budget.stopReason, failure);
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
