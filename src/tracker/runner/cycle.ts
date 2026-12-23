import type { ChainConfig } from "@/chains/types";
import type { RedisPublisher } from "@/redis/publisher";
import type { HeadTracker } from "@/tracker/logs/head-tracker";
import type { BlockHeader, HeadUpdate } from "@/tracker/logs/types";
import type { createTrackerMetrics, StreamMetrics } from "@/tracker/metrics/collector";
import type { WhitelistManager } from "@/tracker/whitelist/manager";
import type { BackgroundMaintenance } from "./background-tasks";
import { retriesNextCycle } from "./cycle-failure";
import { discoveryReady } from "./discovery-ready";
import type { FamilyRunner, FamilyRunners } from "./families";
import { pollHead } from "./heads";
import { runsCycle, type CycleOutcome } from "./poll-schedule";

export { describeDiscovery } from "./background-tasks";

export type CycleContext = {
  config: ChainConfig;
  tracker: HeadTracker;
  metrics: ReturnType<typeof createTrackerMetrics>;
  headMetrics: StreamMetrics;
  background: BackgroundMaintenance;
  whitelist?: WhitelistManager;
  publisher?: RedisPublisher;
  families?: FamilyRunners;
  /** Returns true when a stop signal or budget limit has been reached, so errors propagate as a stop. */
  isStopping?: () => boolean;
};

export type CycleState = {
  cycles: number;
  lastCycleAt: number;
  /**
   * Steps that failed while another family's step went through, by family. Such a cycle is no
   * failed cycle, and a stream's metrics count its errors by kind only: this says how often each
   * family missed a cycle.
   */
  familyFailures: Record<string, number>;
  lastFamilyError: string | undefined;
};

type TimedStep = { label: string; ms: number };

/**
 * Executes one poll cycle: reads the latest head, steps all state families concurrently via
 * `Promise.allSettled` (each publishing already-synced state to Redis immediately after log replay
 * and emitting a post-update delta only if membership/reband/fee work mutated state), and triggers
 * discovery + tip pool refresh + token metadata updates via `background` (non-blocking in
 * continuous full mode, inline in `--once` / `--discovery-only`).
 *
 * Error isolation across families:
 * - Fatal or stop errors (`isStopping()` or `!retriesNextCycle(error)`) propagate immediately.
 * - If every active family fails with a retryable error, the first error propagates so the runner
 *   applies failed-cycle backoff.
 * - If only a subset of families fail with retryable errors, healthy families still publish and
 *   background maintenance continues; each failed family logs its error, keeps its previous cursor,
 *   and automatically retries on the next cycle.
 */
export async function runOneCycle(ctx: CycleContext, state: CycleState): Promise<CycleOutcome> {
  const { config, tracker, metrics, headMetrics, background, whitelist, publisher, families, isStopping } = ctx;
  background.checkFatal();

  const update = await pollHead(tracker, headMetrics);
  if (!update || !runsCycle(config, update, state.lastCycleAt, Date.now())) return "still";

  state.lastCycleAt = Date.now();
  state.cycles++;
  const outcome: CycleOutcome = headMoved(update) ? "moved" : "still";

  if (update.kind === "advanced" && update.head.timestamp !== undefined) {
    headMetrics.time("head-age", Date.now() - Number(update.head.timestamp) * 1000);
  }
  // owed until it completes: after a failed cycle it runs again even if the head has not moved since
  if (discoveryReady(update, config)) background.markDiscoveryOwed();

  const effective = whitelist?.effective();
  if (publisher && effective) publisher.holdTokenTable(effective);

  if (families && effective && families.list.length > 0) {
    const wallBegan = performance.now();
    const settled = await Promise.allSettled(
      families.list.map(async (runner) => {
        const began = performance.now();
        let earlyPublishedHead: BlockHeader | undefined;
        const onProcessed = publisher
          ? async (head: BlockHeader) => {
              await runner.publish(publisher, head);
              earlyPublishedHead = head;
            }
          : undefined;
        const result = await runner.step(update, effective, onProcessed);
        const timed = timeStep(metrics.stream(runner.metricName), result.step, began);
        console.log(`[tracker] ${config.chain} cycle ${state.cycles}: ${result.logLine}`);
        if (publisher && result.head) {
          const sameHead = earlyPublishedHead?.hash === result.head.hash;
          await runner.publish(publisher, result.head, sameHead ? { skipIfUnchanged: true } : undefined);
        }
        return timed;
      }),
    );
    const wallMs = performance.now() - wallBegan;

    const stateSteps: TimedStep[] = [];
    const retryableFailures: { runner: FamilyRunner; error: unknown }[] = [];
    let fatalError: unknown;

    settled.forEach((entry, index) => {
      const runner = families.list[index]!;
      if (entry.status === "fulfilled") {
        stateSteps.push(entry.value);
        return;
      }
      const error = entry.reason;
      if (isStopping?.() || !retriesNextCycle(error)) {
        fatalError ??= error;
        return;
      }
      retryableFailures.push({ runner, error });
    });

    if (fatalError !== undefined) throw fatalError;

    // If EVERY active family failed transiently, treat the whole cycle as failed so poll backoff engages.
    if (stateSteps.length === 0 && retryableFailures.length > 0) {
      throw retryableFailures[0]!.error;
    }

    for (const { runner, error } of retryableFailures) {
      metrics.stream(runner.metricName).error(error);
      const message = error instanceof Error ? error.message : String(error);
      state.familyFailures[runner.id] = (state.familyFailures[runner.id] ?? 0) + 1;
      state.lastFamilyError = `${runner.id}: ${message}`;
      console.error(`[tracker] ${config.chain} cycle ${state.cycles}: ${runner.id} failed, retries next cycle: ${message}`);
    }

    if (stateSteps.length > 1) timeCycle(metrics.stream("runner"), stateSteps, wallMs);
  }

  // after the state steps, so it delays no pool's update; non-blocking in continuous full mode
  await background.runDiscovery(state.cycles);

  // last, so reading new tokens delays no pool's update; non-blocking in continuous full mode
  if (effective) await background.runTokens(effective.tokens.keys(), update.head, state.cycles);

  return outcome;
}

/** A head the cycle had not seen before. */
function headMoved(update: HeadUpdate): boolean {
  return update.kind === "initialized" || update.kind === "advanced" || update.kind === "reorg";
}

/** A step that read new logs (`polled:processed`) is timed apart from a snapshot, a restore or a poll that found nothing new. */
function timeStep(stream: StreamMetrics, step: { kind: string; poll?: { kind: string } }, began: number): TimedStep {
  const label = step.poll ? `${step.kind}:${step.poll.kind}` : step.kind;
  const ms = performance.now() - began;
  stream.time(label, ms);
  return { label, ms };
}

function timeCycle(runner: StreamMetrics, steps: readonly TimedStep[], wallMs: number) {
  const kind = steps.every(({ label }) => label === "polled:processed") ? "steady" : "other";
  runner.time(`${kind}:sequential`, steps.reduce((sum, { ms }) => sum + ms, 0));
  runner.time(`${kind}:slowest`, Math.max(...steps.map(({ ms }) => ms)));
  runner.time(`${kind}:parallel`, wallMs);
}
