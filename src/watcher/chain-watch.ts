import type { StreamId, WireHead } from "@/redis/contract";
import type { NormalizedChain } from "@/types/chains";
import type { Coverage } from "./coverage";
import type { WatchedStream } from "./expected";
import { discoveryFindings, streamFinding, type Finding } from "./findings";
import type { HeadReader } from "./heads";
import { Incidents } from "./incidents";

export type WatchSources = {
  heads: Pick<HeadReader, "read">;
  coverage: (chain: NormalizedChain) => Coverage[];
};

export type ChainWatchOptions = {
  chain: NormalizedChain;
  streams: readonly WatchedStream[];
  /** blocks discovery may stand behind the newest head before it counts as stopped */
  allowedLag: number;
  holdMs: number;
  remindEveryMs: number;
  startedAt: number;
  log?: Pick<Console, "warn">;
};

/**
 * One chain's last readings and open problems. A source that cannot be read keeps its last reading,
 * so a problem it showed is not taken as gone: its records only age.
 */
export class ChainWatch {
  readonly chain: NormalizedChain;
  private readonly options: ChainWatchOptions;
  private readonly log: Pick<Console, "warn">;
  private readonly incidents: Incidents;
  /** the last record seen of each stream; one that expired stays, with its time */
  private readonly heads = new Map<StreamId, WireHead>();
  private coverage: Coverage[] | undefined;
  private judged: Finding[] = [];

  constructor(options: ChainWatchOptions) {
    this.chain = options.chain;
    this.options = options;
    this.log = options.log ?? console;
    this.incidents = new Incidents(options);
  }

  /** Reads Redis and the database once; answers the lines this check has news for. */
  async check(sources: WatchSources, now: number): Promise<string[]> {
    const findings: Finding[] = [];
    try {
      const ids = this.options.streams.map(({ id }) => id);
      for (const [stream, head] of await sources.heads.read(this.chain, ids)) if (head) this.heads.set(stream, head);
    } catch (error) {
      this.log.warn(`[watcher] ${this.chain}: Redis not read: ${error instanceof Error ? error.message : String(error)}`);
      findings.push({ subject: "Redis", detail: "not answering" });
    }
    try {
      this.coverage = sources.coverage(this.chain);
    } catch (error) {
      this.log.warn(`[watcher] ${this.chain}: database not read: ${error instanceof Error ? error.message : String(error)}`);
      findings.push({ subject: "database", detail: "cannot be read" });
    }
    try {
      this.judged = this.judge(now);
      findings.push(...this.judged);
    } catch (error) {
      this.log.warn(`[watcher] ${this.chain}: check failed: ${error instanceof Error ? error.message : String(error)}`);
      findings.push(...this.judged, { subject: "watcher", detail: "a check failed" });
    }
    return this.incidents.update(findings, now);
  }

  reminder(now: number): string[] {
    return this.incidents.reminder(now);
  }

  /** `ETH: v2 21000000, v3 21000000, v4:uniswap 21000000; discovery at most 33 blocks behind`, then any problem told */
  summary(): string {
    const streams = this.options.streams.map(({ id, label }) => `${label} ${this.heads.get(id)?.block ?? "none"}`).join(", ");
    const head = this.newestBlock();
    const lag = head === undefined || !this.coverage?.length ? "not known" : `${Math.max(...this.coverage.map(({ coveredTo }) => head - coveredTo))} blocks`;
    return [`${this.chain}: ${streams}; discovery at most ${lag} behind`, ...this.incidents.told().map((line) => `STILL ${line}`)].join("\n");
  }

  private judge(now: number): Finding[] {
    const { streams, holdMs, startedAt, allowedLag } = this.options;
    const findings = streams.map(({ id, label }) => streamFinding(label, this.heads.get(id), now, holdMs, startedAt))
      .filter((finding) => finding !== undefined);
    const head = this.newestBlock();
    // without a head the streams' own findings tell it
    if (head !== undefined && this.coverage) findings.push(...discoveryFindings(this.coverage, head, allowedLag));
    return findings;
  }

  private newestBlock(): number | undefined {
    const blocks = [...this.heads.values()].map(({ block }) => block);
    return blocks.length === 0 ? undefined : Math.max(...blocks);
  }
}
