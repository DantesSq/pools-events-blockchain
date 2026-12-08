import { formatDuration } from "./duration";
import type { Finding } from "./findings";

type Incident = { detail: string; began: number; told: boolean };

/**
 * One chain's open problems. A problem is told once it has lasted `holdMs`, from when the data says
 * it began or else from the first check that saw it, and told again when a check no longer finds
 * it. A shorter one is never told.
 */
export class Incidents {
  private readonly holdMs: number;
  private readonly remindEveryMs: number;
  private readonly open = new Map<string, Incident>();
  private toldAt = 0;

  constructor(options: { holdMs: number; remindEveryMs: number }) {
    this.holdMs = options.holdMs;
    this.remindEveryMs = options.remindEveryMs;
  }

  /** The lines this check has news for: problems that have lasted `holdMs`, and told ones that are gone. */
  update(findings: readonly Finding[], now: number): string[] {
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const { subject, detail, since } of findings) {
      seen.add(subject);
      const known = this.open.get(subject);
      const incident: Incident = { detail, began: since ?? known?.began ?? now, told: known?.told ?? false };
      this.open.set(subject, incident);
      if (incident.told || now - incident.began < this.holdMs) continue;
      incident.told = true;
      this.toldAt = now;
      lines.push(`ALERT ${subject}: ${detail}`);
    }
    for (const [subject, { began, told }] of this.open) {
      if (seen.has(subject)) continue;
      this.open.delete(subject);
      if (told) lines.push(`OK ${subject}, after ${formatDuration(now - began)}`);
    }
    return lines;
  }

  /** The told problems again, once `remindEveryMs` has passed since the last alert or reminder. */
  reminder(now: number): string[] {
    const told = this.told();
    if (told.length === 0 || now - this.toldAt < this.remindEveryMs) return [];
    this.toldAt = now;
    return told.map((line) => `STILL ${line}`);
  }

  told(): string[] {
    return [...this.open].filter(([, { told }]) => told).map(([subject, { detail }]) => `${subject}: ${detail}`);
  }
}
