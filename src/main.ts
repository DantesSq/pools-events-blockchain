import { writeFile } from "node:fs/promises";
import { getChainConfig } from "@/chains";
import { BanList } from "@/sources/bans";
import { readBanList } from "@/sources/bans/read";
import { ChainFiles } from "@/tracker/db/chain-files";
import { DISCOVERY_BLOCKS_BY_HASH, HeadDiscovery, type HeadDiscoveryResult } from "@/tracker/discovery/head";
import { TipPools } from "@/tracker/discovery/tip-pools";
import type { BlockRef } from "@/tracker/discovery/types";
import { HeadTracker } from "@/tracker/logs/head-tracker";
import { BlockLogs } from "@/tracker/logs/block-logs";
import { JournalLogSource } from "@/tracker/logs/journal-source";
import { SocketFeed } from "@/tracker/logs/socket-feed";
import { TipAnswers } from "@/tracker/logs/tip-answers";
import { TipRead } from "@/tracker/logs/tip-read";
import type { HeadUpdate } from "@/tracker/logs/types";
import { createTrackerMetrics, type StreamMetrics } from "@/tracker/metrics/collector";
import { startMetricsReporter } from "@/tracker/metrics/report";
import { RpcError } from "@/tracker/providers/errors";
import { parseRunnerArgs, runnerUsage } from "@/tracker/runner/args";
import { retriesNextCycle } from "@/tracker/runner/cycle-failure";
import { discoveryReady } from "@/tracker/runner/discovery-ready";
import { headReached } from "@/tracker/runner/head-reached";
import { pollHead } from "@/tracker/runner/heads";
import { nextPollDelayMs, runsCycle, type CycleOutcome } from "@/tracker/runner/poll-schedule";
import { createRunnerRuntime } from "@/tracker/runner/runtime";
import { stateFamilies } from "@/tracker/runner/state-families";
import { tipEvents } from "@/tracker/runner/tip-events";
import { startWhitelist } from "@/tracker/runner/whitelist";
import type { MembershipUpdate } from "@/tracker/state/plan-membership";
import { dexRedisUrl } from "@/redis/connection";
import { RedisPublisher } from "@/redis/publisher";
import { TokenCatalog } from "@/tracker/tokens";
import { AlgebraWorkflow, type AlgebraStepResult } from "@/tracker/algebra/workflow";
import { V2Workflow, type V2StepResult } from "@/tracker/v2/workflow";
import { V3Workflow, type V3StepResult } from "@/tracker/v3/workflow";
import { V4Workflow, type V4StepResult } from "@/tracker/v4/workflow";
import type { WhitelistManager } from "@/tracker/whitelist/manager";

/**
 * One head observation per cycle, handed, unless `--discovery-only`, to the v2 state workflow, to
 * one v4 workflow per PoolManager of the chain unless `--no-v4`, and to the chain's one v3 workflow
 * unless `--no-v3`, then to discovery. With `--bans` the tokens and pools of the ban list in the dex
 * Redis are not tracked (D65). With `--publish` each family is written to Redis as soon as
 * its own step has read up to the head. The next poll is due as `nextPollDelayMs` says. On a chain
 * with `headSockets` one range read a cycle gives the head and every reader's logs (D68).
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
  let v2: V2Workflow | undefined;
  let v4: { poolManager: string; workflow: V4Workflow }[] = [];
  let v3: V3Workflow | undefined;
  let algebra: AlgebraWorkflow | undefined;
  let cycles = 0;
  let failedCycles = 0;
  let lastCycleError: string | undefined;
  let discoveryOwed = false;
  let lastCycle: HeadDiscoveryResult | undefined;
  let lastStep: V2StepResult | undefined;
  let lastV4Steps: { poolManager: string; step: V4StepResult; pools: number }[] = [];
  let lastV3Step: { step: V3StepResult; pools: number } | undefined;
  let lastAlgebraStep: { step: AlgebraStepResult; pools: number } | undefined;
  let finalCheckpoint: Readonly<BlockRef> | undefined;
  const finalV4Checkpoints: { poolManager: string; cursor: Readonly<BlockRef> }[] = [];
  let finalV3Checkpoint: Readonly<BlockRef> | undefined;
  let finalAlgebraCheckpoint: Readonly<BlockRef> | undefined;
  let failure: { message: string; kind?: string } | undefined;
  try {
    files = new ChainFiles(config, { migrate: options.migrate });
    const { tracker: db, registry } = files;
    // on a chain with `separateRegistry` the pools are read there and those followed copied to `db` (D82)
    const apart = registry === db ? undefined : registry;
    // one read of each block for the state steps, the tip and discovery (D55)
    const blockLogs = new BlockLogs({ pool: runtime.pool, tracker, answers });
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
      v2 = new V2Workflow({ db, registry: apart, pool: runtime.pool, tracker, config, tip, bans, blockLogs, metrics: metrics.stream("state:v2") });
      const families = stateFamilies(config.chain, options);
      if (families.missing.length > 0) console.log(`[tracker] ${config.chain}: no ${families.missing.join(" or ")} deployment is registered, not tracked`);
      const { pool } = runtime;
      v4 = families.v4.map((deployment) => {
        const poolManager = deployment.poolManager.toLowerCase();
        return { poolManager, workflow: new V4Workflow({ db, registry: apart, pool, tracker, config, deployment, tip, bans, blockLogs, metrics: metrics.stream(`state:v4:${poolManager}`) }) };
      });
      if (families.v3) v3 = new V3Workflow({ db, registry: apart, pool, tracker, config, tip, bans, blockLogs, metrics: metrics.stream("state:v3") });
      if (families.algebra) algebra = new AlgebraWorkflow({ db, registry: apart, pool, tracker, config, tip, bans, blockLogs, metrics: metrics.stream("state:algebra") });
    }
    feed?.start();
    let lastCycleAt = Number.NEGATIVE_INFINITY;
    do {
      runtime.check();
      const cycleStartedAt = Date.now();
      let completed = false;
      let outcome: CycleOutcome = "still";
      try {
        const update = await pollHead(tracker, headMetrics);
        if (update && runsCycle(config, update, lastCycleAt, Date.now())) {
          lastCycleAt = Date.now();
          cycles++;
          if (headMoved(update)) outcome = "moved";
          if (update.kind === "advanced" && update.head.timestamp !== undefined) {
            headMetrics.time("head-age", Date.now() - Number(update.head.timestamp) * 1000);
          }
          // owed until it completes: after a failed cycle it runs again even if the head has not moved since
          if (discoveryReady(update, config)) discoveryOwed = true;
          if (publisher && whitelist) publisher.holdTokenTable(whitelist.effective());
          const stateSteps: TimedStep[] = [];
          if (v2 && whitelist) {
            const began = performance.now();
            lastStep = await v2.step(update, whitelist.effective());
            stateSteps.push(timeStep(metrics.stream("state:v2"), lastStep, began));
            console.log(`[tracker] ${config.chain} cycle ${cycles}: v2 ${lastStep.kind}, cursor ${v2.stream?.cursor().number ?? "none"}${describeWaiting("pairs" in lastStep ? lastStep.pairs : undefined)}`);
            const head = headReached(lastStep);
            if (publisher && v2.stream && head) await publisher.publishV2(v2.stream, head, v2.fees);
          }
          if (whitelist && v4.length > 0) {
            const steps: typeof lastV4Steps = [];
            for (const { poolManager, workflow } of v4) {
              const began = performance.now();
              const step = await workflow.step(update, whitelist.effective());
              stateSteps.push(timeStep(metrics.stream(`state:v4:${poolManager}`), step, began));
              const pools = workflow.stream?.statuses().size ?? 0;
              steps.push({ poolManager, step, pools });
              console.log(`[tracker] ${config.chain} cycle ${cycles}: v4 ${step.kind}, cursor ${workflow.stream?.cursor().number ?? "none"}, ${pools} pools${describeWaiting("pools" in step ? step.pools : undefined)}`);
              const head = headReached(step);
              if (publisher && workflow.stream && head) await publisher.publishV4(workflow.stream, head);
            }
            lastV4Steps = steps;
          }
          if (whitelist && v3) {
            const began = performance.now();
            const step = await v3.step(update, whitelist.effective());
            stateSteps.push(timeStep(metrics.stream("state:v3"), step, began));
            const pools = v3.stream?.statuses().size ?? 0;
            lastV3Step = { step, pools };
            console.log(`[tracker] ${config.chain} cycle ${cycles}: v3 ${step.kind}, cursor ${v3.stream?.cursor().number ?? "none"}, ${pools} pools${describeWaiting("pools" in step ? step.pools : undefined)}`);
            const head = headReached(step);
            if (publisher && v3.stream && head) await publisher.publishV3(v3.stream, head, v3.fees);
          }
          if (whitelist && algebra) {
            const began = performance.now();
            const step = await algebra.step(update, whitelist.effective());
            stateSteps.push(timeStep(metrics.stream("state:algebra"), step, began));
            const pools = algebra.stream?.statuses().size ?? 0;
            lastAlgebraStep = { step, pools };
            console.log(`[tracker] ${config.chain} cycle ${cycles}: algebra ${step.kind}, cursor ${algebra.stream?.cursor().number ?? "none"}, ${pools} pools${describeWaiting("pools" in step ? step.pools : undefined)}`);
            const head = headReached(step);
            if (publisher && algebra.stream && head) await publisher.publishAlgebra(algebra.stream, head);
          }
          if (stateSteps.length > 1) timeCycle(metrics.stream("runner"), stateSteps);
          // after the state steps, so it delays no pool's update; a pair it finds joins its stream on the next step
          if (discoveryOwed) {
            const began = performance.now();
            lastCycle = await discovery.run();
            discoveryMetrics.time("run", performance.now() - began);
            discoveryOwed = false;
            discoveryMetrics.page(lastCycle.deployments.reduce((sum, entry) => sum + entry.inserted + entry.rejected, 0));
            console.log(`[tracker] ${config.chain} cycle ${cycles}: ${describeDiscovery(lastCycle)}`);
            if (tip) {
              const tipBegan = performance.now();
              const held = await tip.update(lastCycle);
              discoveryMetrics.time("tip", performance.now() - tipBegan);
              if (held > 0) console.log(`[tracker] ${config.chain} cycle ${cycles}: ${held} new pools held at the tip`);
            }
          }
          // last, so reading new tokens delays no pool's update
          if (whitelist && tokens) {
            const began = performance.now();
            const { found, unreadable } = await tokens.update(whitelist.effective().tokens.keys(), update.head);
            if (found + unreadable > 0) {
              metrics.stream("runner").time("tokens", performance.now() - began);
              console.log(`[tracker] ${config.chain} cycle ${cycles}: tokens ${found} read, ${unreadable} unreadable`);
            }
          }
        }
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
      if (options.once && completed && lastCycle) break;
      await runtime.wait(nextPollDelayMs(config, tracker.headers().at(-1), outcome, Date.now(), cycleStartedAt));
    } while (true);
  } catch (error) {
    metrics.stream("runner").error(error);
    failure = { message: error instanceof Error ? error.message : String(error), kind: error instanceof RpcError ? error.kind : undefined };
    console.error(`[tracker] ${failure.message}`);
    if (failure.kind === "stuck-stream") console.error("[tracker] ALERT: one block exceeds the endpoint log limit; intervention required");
  } finally {
    // a signal, a budget or --once is a clean stop: a restart then replays from exactly here
    if (v2 && (runtime.snapshot().stopReason || !failure)) {
      try { finalCheckpoint = v2.checkpointNow(); }
      catch (error) { console.error(`[tracker] final checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (runtime.snapshot().stopReason || !failure) {
      for (const { poolManager, workflow } of v4) {
        try {
          const cursor = workflow.checkpointNow();
          if (cursor) finalV4Checkpoints.push({ poolManager, cursor });
        } catch (error) { console.error(`[tracker] final v4 checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
      }
      if (v3) {
        try { finalV3Checkpoint = v3.checkpointNow(); }
        catch (error) { console.error(`[tracker] final v3 checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
      }
      if (algebra) {
        try { finalAlgebraCheckpoint = algebra.checkpointNow(); }
        catch (error) { console.error(`[tracker] final algebra checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    sockets = feed?.status();
    // an open connection would keep the process alive
    feed?.close();
    published = publisher?.status();
    await publisher?.close();
    whitelist?.stop();
    reporter.flush(); reporter.stop(); runtime.close();
    files?.close();
  }
  const budget = runtime.snapshot();
  await writeFile(reportPath, JSON.stringify({ stage: "4f", startedAt,
    status: budget.stopReason ? "stopped" : failure ? "failed" : "completed", ...options, ...budget,
    cycles, failedCycles, lastCycleError, lastCycle, lastStep, lastV4Steps, lastV3Step, lastAlgebraStep, tokens: tokens && { known: tokens.size, unreadable: tokens.unreadable }, published, finalCheckpoint, finalV4Checkpoints, finalV3Checkpoint, finalAlgebraCheckpoint, sockets, tipReads: tipRead?.status(), failure, metrics: metrics.snapshot(), endpoints: runtime.pool.stats(),
  }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
  console.log(`[tracker] report: ${reportPath}`);
  if (budget.stopReason === "SIGINT") return 130;
  if (budget.stopReason === "SIGTERM") return 143;
  return failure || budget.stopReason ? 2 : 0;
}

/** A head the cycle had not seen before. */
function headMoved(update: HeadUpdate): boolean {
  return update.kind === "initialized" || update.kind === "advanced" || update.kind === "reorg";
}

/** `, 1200 waiting`: the new pools a limited step left for the next ones. */
function describeWaiting(update: MembershipUpdate | undefined): string {
  return update?.waiting ? `, ${update.waiting} waiting` : "";
}

type TimedStep = { label: string; ms: number };

/** A step that read new logs (`polled:processed`) is timed apart from a snapshot, a restore or a poll that found nothing new. */
function timeStep(stream: StreamMetrics, step: { kind: string; poll?: { kind: string } }, began: number): TimedStep {
  const label = step.poll ? `${step.kind}:${step.poll.kind}` : step.kind;
  const ms = performance.now() - began;
  stream.time(label, ms);
  return { label, ms };
}

/**
 * What stepping the families side by side would save: one after another a cycle's state steps take
 * their sum, side by side about the slowest of them. `steady` cycles are those where every family
 * read new logs; the rest hold a snapshot, a restore or an idle poll.
 */
function timeCycle(runner: StreamMetrics, steps: readonly TimedStep[]) {
  const kind = steps.every(({ label }) => label === "polled:processed") ? "steady" : "other";
  runner.time(`${kind}:sequential`, steps.reduce((sum, { ms }) => sum + ms, 0));
  runner.time(`${kind}:slowest`, Math.max(...steps.map(({ ms }) => ms)));
}

/** `discovery 3 new; incomplete v2:uniswap; waiting v3:uniswap`; a withheld or waiting deployment does not stop the runner. */
function describeDiscovery(result: HeadDiscoveryResult): string {
  const inserted = result.deployments.reduce((sum, entry) => sum + entry.inserted, 0);
  const parts = [`discovery ${inserted} new`];
  for (const status of ["incomplete", "waiting"] as const) {
    const names = result.deployments.filter((entry) => entry.status === status).map((entry) => `${entry.family}:${entry.protocol}`);
    if (names.length > 0) parts.push(`${status} ${names.join(", ")}`);
  }
  return parts.join("; ");
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
