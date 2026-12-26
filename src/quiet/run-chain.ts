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
import { TipAnswers } from "@/tracker/logs/tip-answers";
import { createTrackerMetrics } from "@/tracker/metrics/collector";
import { startMetricsReporter } from "@/tracker/metrics/report";
import { RpcError } from "@/tracker/providers/errors";
import { parseRunnerArgs } from "@/tracker/runner/args";
import { BackgroundMaintenance } from "@/tracker/runner/background-tasks";
import { runOneCycle, type CycleState } from "@/tracker/runner/cycle";
import { retriesNextCycle } from "@/tracker/runner/cycle-failure";
import { ActiveFamilyRunners, type FamilyRunners } from "@/tracker/runner/families";
import type { CycleOutcome } from "@/tracker/runner/poll-schedule";
import { exitCodeOf, writeRunReport } from "@/tracker/runner/report";
import { createRunnerRuntime } from "@/tracker/runner/runtime";
import { tipEvents } from "@/tracker/runner/tip-events";
import { startWhitelist } from "@/tracker/runner/whitelist";
import { TokenCatalog } from "@/tracker/tokens";
import type { WhitelistManager } from "@/tracker/whitelist/manager";
import { QUIET_RETRY_MS, quietChain, unauditedBlocksAtMost, type QuietChain } from "./chains";
import { BloomMissError, IntervalRead } from "./interval-read";
import { dropCheckpoints } from "./tainted-checkpoints";
import { cutCoverageBelow, cutCoverageTail } from "./tainted-coverage";

export type QuietRunResult = Readonly<{
  code: number;
  /** a budget, a signal or the host (`"host"`) ended the run: it is over, not broken */
  stopReason: string | undefined;
  failure: { message: string; kind?: string } | undefined;
  /** state read in this run may lack a log; no quiet start restores saved state, so the next one is whole */
  bloomMiss: boolean;
}>;

/**
 * One quiet chain's run: `src/main.ts`'s wiring with `IntervalRead` where that has `SocketFeed`
 * and `TipRead`, and a read every `pollIntervalMs` where that follows each block. Everything else
 * is the same objects built the same way (the head tracker, the block copies, the state families,
 * discovery, the token catalog, the publisher), so a quiet chain writes the same `data/<CHAIN>.db`
 * and the same Redis records as the per-block runner would, only later. `args` are that runner's.
 *
 * `ending` is the host's: once aborted, the run ends before its next read as a clean stop. The
 * wait between two reads is not cut short, so that takes up to one interval.
 */
export async function runQuietChain(args: string[], ending: AbortSignal): Promise<QuietRunResult> {
  const options = parseRunnerArgs(args);
  const { config, quiet } = quietChain(options.chain);
  const runtime = createRunnerRuntime(config, options);
  const metrics = createTrackerMetrics(config.chain);
  const answers = new TipAnswers();
  const reader = new IntervalRead({ pool: runtime.pool, config, answers, events: tipEvents(config.chain), auditEvery: quiet.auditEvery });
  const tracker = new HeadTracker({ pool: runtime.pool, config, tipRead: reader });
  const headMetrics = metrics.stream("head");
  const reporter = startMetricsReporter({ metrics, pool: runtime.pool });
  const startedAt = new Date().toISOString();
  const reportPath = `data/tracker.${config.chain}.${startedAt.replaceAll(":", "-")}.json`;

  let files: ChainFiles | undefined;
  let whitelist: WhitelistManager | undefined;
  let tokens: TokenCatalog | undefined;
  let publisher: RedisPublisher | undefined;
  let published: ReturnType<RedisPublisher["status"]> | undefined;
  let families: FamilyRunners | undefined;
  let background: BackgroundMaintenance | undefined;
  let failedCycles = 0;
  let failedInARow = 0;
  let auditsSaid = 0;
  let lastCycleError: string | undefined;
  let failure: { message: string; kind?: string } | undefined;
  let bloomMiss = false;
  let hiddenFrom: bigint | undefined;

  const cycleState: CycleState = {
    cycles: 0,
    lastCycleAt: Number.NEGATIVE_INFINITY,
    familyFailures: {},
    lastFamilyError: undefined,
  };

  try {
    files = new ChainFiles(config, { migrate: options.migrate });
    const { tracker: db, registry } = files;
    const apart = registry === db ? undefined : registry;
    // What the run before saved last may rest on blooms no audit confirmed (`tainted-*.ts`): this
    // run takes a new snapshot, and discovery reads the end of its coverage again.
    const reread = unauditedBlocksAtMost(config, quiet);
    const dropped = dropCheckpoints(db);
    const cut = cutCoverageTail(registry, reread);
    console.log(`[quiet] ${config.chain} starts from a new snapshot (${dropped} saved checkpoints removed), and discovery reads its last ${reread} blocks again (${cut} coverage ranges cut)`);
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

    const isStopping = () => Boolean(runtime.snapshot().stopReason) || ending.aborted;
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

    const cycleCtx = { config, tracker, metrics, headMetrics, background, whitelist, publisher, families, isStopping };

    do {
      // a signal reaches the runtime and the host together: the runtime's stop is thrown here first and names it
      runtime.check();
      if (ending.aborted) break;
      const cycleStartedAt = Date.now();
      let completed = false;
      let outcome: CycleOutcome = "still";
      try {
        outcome = await runOneCycle(cycleCtx, cycleState);
        completed = true;
        failedInARow = 0;
      } catch (error) {
        // a budget or a signal surfaces as an error from whatever was running: that is the stop, not a failed cycle
        if (runtime.snapshot().stopReason || !retriesNextCycle(error)) throw error;
        outcome = "failed";
        failedCycles++;
        failedInARow++;
        lastCycleError = error instanceof Error ? error.message : String(error);
        metrics.stream("runner").error(error);
        console.error(`[quiet] ${config.chain} read failed, tried again soon: ${lastCycleError}`);
      }
      // the report holds these counts only at the end: a line an audit lets a soak see them pass
      const reads = reader.status();
      if (reads.audits + reads.auditsFailed > auditsSaid) {
        auditsSaid = reads.audits + reads.auditsFailed;
        console.log(`[quiet] ${config.chain} audits: ${reads.audits} passed, ${reads.auditsFailed} could not be read, ${reads.blocksNotAudited} blocks let go unaudited; ${reads.reads} reads, ${reads.headers} headers, ${reads.flagged} blocks flagged`);
      }
      if (options.once && completed && background.lastCycle) break;
      await runtime.wait(quietWaitMs(quiet, failedInARow, cycleStartedAt, Date.now()));
    } while (true);
  } catch (error) {
    metrics.stream("runner").error(error);
    bloomMiss = error instanceof BloomMissError;
    failure = { message: error instanceof Error ? error.message : String(error), kind: error instanceof RpcError ? error.kind : undefined };
    console.error(`[quiet] ${config.chain}: ${failure.message}`);
    if (error instanceof BloomMissError) {
      hiddenFrom = error.blockNumber;
      console.error(`[quiet] ALERT ${config.chain}: a block's bloom hid a log; this chain's blooms need a human before it is read by interval again`);
    }
    if (failure.kind === "stuck-stream") console.error(`[quiet] ALERT ${config.chain}: one block exceeds the endpoint log limit; intervention required`);
  } finally {
    // wait for any in-flight background discovery/token reads before closing SQLite handles
    await background?.drain();
    if (hiddenFrom !== undefined && files) {
      // The next start cuts the end of the coverage by a count of blocks; here the block is known.
      // Only after the drain, or a discovery pass in flight would record the block as read again.
      try {
        const cut = cutCoverageBelow(files.registry, hiddenFrom);
        console.error(`[quiet] ${config.chain}: ${cut} ranges of discovery's coverage were cut below block ${hiddenFrom}, to be read again`);
      } catch (cutError) {
        console.error(`[quiet] ALERT ${config.chain}: discovery's coverage could NOT be cut below block ${hiddenFrom} (${cutError instanceof Error ? cutError.message : String(cutError)})`);
      }
    }
    // A signal, a budget or --once is a clean stop. The next quiet start does not restore this
    // (see above); it is what the checks that compare a checkpoint with the chain read.
    if (families && (runtime.snapshot().stopReason || !failure)) families.checkpointAll();
    published = publisher?.status();
    await publisher?.close();
    whitelist?.stop();
    reporter.flush();
    reporter.stop();
    runtime.close();
    files?.close();
  }

  const budget = runtime.snapshot();
  const stopReason = budget.stopReason ?? (ending.aborted && !failure ? "host" : undefined);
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
    stage: "quiet",
    startedAt,
    status: stopReason ? "stopped" : failure ? "failed" : "completed",
    ...options,
    ...budget,
    stopReason,
    quiet,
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
    intervalReads: reader.status(),
    failure,
    metrics: metrics.snapshot(),
    endpoints: runtime.pool.stats(),
  });

  return { code: exitCodeOf(stopReason, failure), stopReason, failure, bloomMiss };
}

/**
 * How long until the next read. After a good one, what is left of the interval counted from its
 * start: counted from its end, each read would add its own length to the age of the next blocks.
 * After a failed one soon, and twice as long after each further failure up to the interval, so an
 * outage is not asked every two seconds.
 */
export function quietWaitMs(quiet: Pick<QuietChain, "pollIntervalMs">, failedInARow: number, startedAt: number, now: number): number {
  if (failedInARow === 0) return Math.max(startedAt + quiet.pollIntervalMs - now, 0);
  return Math.min(QUIET_RETRY_MS * 2 ** (failedInARow - 1), quiet.pollIntervalMs);
}
