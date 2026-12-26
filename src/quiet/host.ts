import type { QuietRunResult } from "./run-chain";

const RESTART_BASE_MS = 30_000;
const RESTART_MAX_MS = 600_000;
/** A run that lasted this long was healthy: the failure that ended it counts as the first again. */
const HEALTHY_RUN_MS = 600_000;

/**
 * Several quiet chains in one process, each its own run with its own files, RPC pool, budgets and
 * report: nothing is shared but the runtime. A chain whose run FAILS is started again after a
 * pause that doubles (30 s to 10 minutes) while the others go on; a restart restores its
 * checkpoint, or takes a new snapshot when it was away longer than the chain's gap threshold.
 *
 * NOT started again:
 *  - a run a signal ended, or `--once`: it is over, and the host ends when all are;
 *  - a run a `BloomMissError` ended: an interval read rests on the endpoint's blooms, and a restart
 *    would read by them again. That chain stays down (its head records expire, so the watcher and
 *    a reader see it) until the process is started again, by a human who has looked or by anything
 *    else. That start is from whole state: no quiet start restores what the run before saved
 *    (`tainted-checkpoints.ts`).
 *
 * A BUDGET that ends one chain's run ENDS THE HOST: every other run is told to stop and the process
 * exits 2, so whatever supervises it starts all the chains again. Each run counts its own budget
 * from its own start, so after one restart they no longer run out together, and a chain left to
 * stop alone would stay down for as long as the others lived.
 */
export class QuietHost {
  private readonly chains: readonly string[];
  private readonly flags: readonly string[];
  private readonly runChain: (args: string[], ending: AbortSignal) => Promise<QuietRunResult>;
  private readonly now: () => number;
  private readonly log: Pick<Console, "error">;
  private readonly restartBaseMs: number;
  private readonly stopping = new AbortController();

  constructor(options: {
    chains: readonly string[];
    flags: readonly string[];
    runChain: (args: string[], ending: AbortSignal) => Promise<QuietRunResult>;
    now?: () => number;
    log?: Pick<Console, "error">;
    restartBaseMs?: number;
  }) {
    this.chains = options.chains;
    this.flags = options.flags;
    this.runChain = options.runChain;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console;
    this.restartBaseMs = options.restartBaseMs ?? RESTART_BASE_MS;
  }

  /** The worst of the chains' exit codes, a signal's first. */
  async run(): Promise<number> {
    const codes = await Promise.all(this.chains.map((chain) => this.keepRunning(chain)));
    return codes.find((code) => code === 130 || code === 143) ?? Math.max(...codes);
  }

  /** Every run ends at its next read, and no chain waiting for its restart is started again. On a signal each run has stopped by its own listener already. */
  stop(): void {
    this.stopping.abort();
  }

  private async keepRunning(chain: string): Promise<number> {
    let failures = 0;
    for (;;) {
      const began = this.now();
      const result = await this.runOnce(chain);
      if (result.stopReason === "time-budget" || result.stopReason === "request-budget") this.stop();
      // said even while the host is ending: the next start reads by the same blooms
      if (result.bloomMiss) {
        this.log.error(`[quiet] ALERT ${chain} stays down: ${result.failure?.message}`);
        return result.code;
      }
      if (result.stopReason || !result.failure || this.flags.includes("--once") || this.stopping.signal.aborted) return result.code;
      failures = this.now() - began >= HEALTHY_RUN_MS ? 1 : failures + 1;
      const waitMs = Math.min(this.restartBaseMs * 2 ** (failures - 1), RESTART_MAX_MS);
      this.log.error(`[quiet] ${chain} stopped on a failure (${failures} in a row): ${result.failure.message}; it starts again in ${waitMs / 1000} s`);
      await this.pause(waitMs);
      if (this.stopping.signal.aborted) return result.code;
    }
  }

  /** A run that throws outside its own handling (its report could not be written) is a failure like any other. */
  private async runOnce(chain: string): Promise<QuietRunResult> {
    try {
      return await this.runChain([chain, ...this.flags], this.stopping.signal);
    } catch (error) {
      return { code: 1, stopReason: undefined, bloomMiss: false, failure: { message: error instanceof Error ? error.message : String(error) } };
    }
  }

  private pause(ms: number): Promise<void> {
    const { signal } = this.stopping;
    return new Promise((resolve) => {
      if (signal.aborted) { resolve(); return; }
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }
}
