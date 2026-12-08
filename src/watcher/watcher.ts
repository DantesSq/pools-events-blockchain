import type { ChainWatch, WatchSources } from "./chain-watch";
import { formatDuration } from "./duration";
import type { SendOutcome } from "./telegram";

/** messages kept while Telegram cannot be reached; the oldest go first */
const OUTBOX_LIMIT = 50;

export type WatcherOptions = {
  chains: readonly ChainWatch[];
  sources: WatchSources;
  send: (text: string) => Promise<SendOutcome>;
  holdMs: number;
  /** the hour, UTC, of the daily "still watching" message */
  dailyHourUtc: number;
  now?: () => number;
  log?: Pick<Console, "info" | "warn">;
};

/**
 * Checks every chain, then sends what there is to tell: a start message after the first check, one
 * message per chain with news, and a daily one, so a watcher that has stopped is missed. A message
 * leaves the outbox only once Telegram has taken it.
 */
export class Watcher {
  private readonly options: WatcherOptions;
  private readonly now: () => number;
  private readonly log: Pick<Console, "info" | "warn">;
  private readonly outbox: string[] = [];
  private started = false;
  /** the UTC day of the last daily message */
  private dailyOn: string | undefined;

  constructor(options: WatcherOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console;
  }

  async tick(): Promise<void> {
    const now = this.now();
    const news: string[] = [];
    for (const chain of this.options.chains) {
      const lines = [...await chain.check(this.options.sources, now), ...chain.reminder(now)];
      if (lines.length > 0) news.push([`[dex-v3 ${chain.chain}]`, ...lines].join("\n"));
    }
    if (!this.started) {
      this.started = true;
      // a start after the daily hour has its daily message in the start message
      if (new Date(now).getUTCHours() >= this.options.dailyHourUtc) this.dailyOn = utcDay(now);
      this.queue(`[dex-v3 watcher] started, alerts after ${formatDuration(this.options.holdMs)}\n${this.summaries()}`);
    } else if (this.dailyDue(now)) {
      this.queue(`[dex-v3 watcher] still watching\n${this.summaries()}`);
    }
    for (const message of news) this.queue(message);
    await this.flush();
  }

  private summaries(): string {
    return this.options.chains.map((chain) => chain.summary()).join("\n");
  }

  private dailyDue(now: number): boolean {
    if (new Date(now).getUTCHours() < this.options.dailyHourUtc || this.dailyOn === utcDay(now)) return false;
    this.dailyOn = utcDay(now);
    return true;
  }

  private queue(message: string): void {
    this.log.info(`[watcher] ${message.replaceAll("\n", " | ")}`);
    this.outbox.push(message);
    const dropped = this.outbox.splice(0, Math.max(0, this.outbox.length - OUTBOX_LIMIT));
    if (dropped.length > 0) this.log.warn(`[watcher] ${dropped.length} unsent messages dropped`);
  }

  private async flush(): Promise<void> {
    while (this.outbox.length > 0) {
      const outcome = await this.options.send(this.outbox[0]!);
      if (!outcome.ok) {
        this.log.warn(`[watcher] Telegram did not take a message, ${this.outbox.length} waiting for the next check: ${outcome.reason}`);
        return;
      }
      this.outbox.shift();
    }
  }
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}
