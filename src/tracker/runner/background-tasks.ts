import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { HeadDiscovery, HeadDiscoveryResult } from "@/tracker/discovery/head";
import type { TipPools } from "@/tracker/discovery/tip-pools";
import type { BlockHeader } from "@/tracker/logs/types";
import type { StreamMetrics } from "@/tracker/metrics/collector";
import type { TokenCatalog } from "@/tracker/tokens";
import { retriesNextCycle } from "./cycle-failure";

export type BackgroundMaintenanceOptions = {
  config: Pick<ChainConfig, "chain">;
  discovery: HeadDiscovery;
  tip?: TipPools;
  tokens?: TokenCatalog;
  discoveryMetrics: StreamMetrics;
  runnerMetrics: StreamMetrics;
  /** When true (`--once` or `--discovery-only`), discovery and token reads run inline instead of in the background. */
  sync?: boolean;
  isStopping?: () => boolean;
};

type PendingTokens = {
  addresses: readonly Address[];
  head: BlockHeader;
  cycleLabel: number;
};

/**
 * Decouples slow non-hot-path maintenance (`discovery.run`, `tip.update`, `tokens.update`) from
 * the block-to-Redis state loop.
 *
 * - In continuous full mode (`sync: false`), triggers return immediately without blocking the next
 *   state cycle; overlapping triggers coalesce into at most one follow-up run once the active one
 *   completes.
 * - In `--once` or `--discovery-only` (`sync: true`), runs execute inline so single-shot runs and
 *   discovery-only cycles retain exact synchronous semantics.
 * - Retryable background errors are logged, recorded on metrics, and retried on the next cycle.
 * - Fatal (non-retryable) background errors are captured and re-thrown via `checkFatal()`.
 * - `drain()` stops follow-up scheduling and awaits any in-flight tasks so the database can close
 *   cleanly on shutdown.
 */
export class BackgroundMaintenance {
  private readonly options: BackgroundMaintenanceOptions;
  private readonly sync: boolean;
  private _discoveryOwed = false;
  private _lastCycle: HeadDiscoveryResult | undefined;
  private latestDiscoveryCycle = 0;
  private discoveryInFlight: Promise<void> | undefined;
  private tokensInFlight: Promise<void> | undefined;
  private pendingTokens: PendingTokens | undefined;
  private fatalError: unknown;
  private draining = false;

  constructor(options: BackgroundMaintenanceOptions) {
    this.options = options;
    this.sync = options.sync === true;
  }

  get lastCycle(): HeadDiscoveryResult | undefined {
    return this._lastCycle;
  }

  get discoveryOwed(): boolean {
    return this._discoveryOwed;
  }

  markDiscoveryOwed(): void {
    this._discoveryOwed = true;
  }

  /** Re-throws any fatal (non-retryable) background error so the runner exits cleanly. */
  checkFatal(): void {
    if (this.fatalError !== undefined && !this.isStopping()) {
      const error = this.fatalError;
      this.fatalError = undefined;
      throw error;
    }
  }

  /** Runs discovery + tip refresh inline (`sync: true`) or launches/coalesces it in the background. */
  async runDiscovery(cycleLabel: number): Promise<void> {
    if (!this._discoveryOwed) return;
    if (this.sync) {
      await this.executeDiscovery(cycleLabel, () => { this._discoveryOwed = false; });
      return;
    }
    if (this.draining || this.isStopping()) return;
    this.latestDiscoveryCycle = cycleLabel;
    if (this.discoveryInFlight) return;
    this.launchDiscovery(cycleLabel);
  }

  /** Runs token metadata reads inline (`sync: true`) or launches/coalesces them in the background. */
  async runTokens(addresses: Iterable<Address>, head: BlockHeader, cycleLabel: number): Promise<void> {
    if (!this.options.tokens) return;
    if (this.sync) {
      await this.executeTokens(addresses, head, cycleLabel);
      return;
    }
    if (this.draining || this.isStopping()) return;
    const snapshot = [...addresses];
    if (this.tokensInFlight) {
      this.pendingTokens = { addresses: snapshot, head, cycleLabel };
      return;
    }
    this.launchTokens(snapshot, head, cycleLabel);
  }

  /** Prevents new follow-ups and awaits any currently running background work before closing DB handles. */
  async drain(): Promise<void> {
    this.draining = true;
    this.pendingTokens = undefined;
    while (this.discoveryInFlight || this.tokensInFlight) {
      const pending: Promise<void>[] = [];
      if (this.discoveryInFlight) pending.push(this.discoveryInFlight);
      if (this.tokensInFlight) pending.push(this.tokensInFlight);
      await Promise.allSettled(pending);
    }
  }

  private isStopping(): boolean {
    return this.options.isStopping?.() === true;
  }

  private launchDiscovery(cycleLabel: number): void {
    this._discoveryOwed = false;
    let succeeded = false;
    const task = (async () => {
      try {
        await this.executeDiscovery(cycleLabel);
        succeeded = true;
      } catch (error) {
        if (this.draining || this.isStopping()) return;
        if (!retriesNextCycle(error)) {
          this.fatalError ??= error;
          return;
        }
        this._discoveryOwed = true;
        this.options.discoveryMetrics.error(error);
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[tracker] ${this.options.config.chain} cycle ${cycleLabel}: discovery failed, retries next cycle: ${message}`);
      } finally {
        this.discoveryInFlight = undefined;
        if (succeeded && this._discoveryOwed && !this.draining && !this.isStopping() && this.fatalError === undefined) {
          this.launchDiscovery(this.latestDiscoveryCycle);
        }
      }
    })();
    this.discoveryInFlight = task;
  }

  private launchTokens(addresses: readonly Address[], head: BlockHeader, cycleLabel: number): void {
    let succeeded = false;
    const task = (async () => {
      try {
        await this.executeTokens(addresses, head, cycleLabel);
        succeeded = true;
      } catch (error) {
        if (this.draining || this.isStopping()) return;
        if (!retriesNextCycle(error)) {
          this.fatalError ??= error;
          return;
        }
        this.pendingTokens = undefined;
        this.options.runnerMetrics.error(error);
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[tracker] ${this.options.config.chain} cycle ${cycleLabel}: tokens update failed, retries next cycle: ${message}`);
      } finally {
        this.tokensInFlight = undefined;
        if (succeeded && this.pendingTokens && !this.draining && !this.isStopping() && this.fatalError === undefined) {
          const next = this.pendingTokens;
          this.pendingTokens = undefined;
          this.launchTokens(next.addresses, next.head, next.cycleLabel);
        }
      }
    })();
    this.tokensInFlight = task;
  }

  private async executeDiscovery(cycleLabel: number, onDiscovered?: () => void): Promise<void> {
    const { config, discovery, tip, discoveryMetrics } = this.options;
    const began = performance.now();
    const result = await discovery.run();
    discoveryMetrics.time("run", performance.now() - began);
    this._lastCycle = result;
    onDiscovered?.();
    discoveryMetrics.page(result.deployments.reduce((sum, entry) => sum + entry.inserted + entry.rejected, 0));
    console.log(`[tracker] ${config.chain} cycle ${cycleLabel}: ${describeDiscovery(result)}`);
    if (tip) {
      const tipBegan = performance.now();
      const held = await tip.update(result);
      discoveryMetrics.time("tip", performance.now() - tipBegan);
      if (held > 0) console.log(`[tracker] ${config.chain} cycle ${cycleLabel}: ${held} new pools held at the tip`);
    }
  }

  private async executeTokens(addresses: Iterable<Address>, head: BlockHeader, cycleLabel: number): Promise<void> {
    const { config, tokens, runnerMetrics } = this.options;
    if (!tokens) return;
    const began = performance.now();
    const { found, unreadable } = await tokens.update(addresses, head);
    if (found + unreadable > 0) {
      runnerMetrics.time("tokens", performance.now() - began);
      console.log(`[tracker] ${config.chain} cycle ${cycleLabel}: tokens ${found} read, ${unreadable} unreadable`);
    }
  }
}

/** `discovery 3 new; incomplete v2:uniswap; waiting v3:uniswap`; a withheld or waiting deployment does not stop the runner. */
export function describeDiscovery(result: HeadDiscoveryResult): string {
  const inserted = result.deployments.reduce((sum, entry) => sum + entry.inserted, 0);
  const parts = [`discovery ${inserted} new`];
  for (const status of ["incomplete", "waiting"] as const) {
    const names = result.deployments.filter((entry) => entry.status === status).map((entry) => `${entry.family}:${entry.protocol}`);
    if (names.length > 0) parts.push(`${status} ${names.join(", ")}`);
  }
  return parts.join("; ");
}
