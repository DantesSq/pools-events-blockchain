import { RedisClient } from "bun";
import {
  CHANGES_FIELD, CONTRACT_VERSION, HEAD_TTL_MS, changesKey, epochKey, headKey, headMatch, parseEpoch, poolKey, poolMatch, tokensKey, tokensRevKey,
  type StreamId, type WireChange, type WireEpoch, type WireHead, type WireListedToken, type WirePool, type WireTokenTable, type WireTokenTableRev,
} from "./contract";
import { withinTime } from "./within-time";

/** the CEX project's Redis is 6379 and the old `dex` plane's 6380: this one is the tracker's own */
const DEFAULT_DEX_REDIS_URL = "redis://127.0.0.1:6381";

/** Not `DEX_REDIS_URL`: the old plane and its reader in `dex-cex-arb` use that name for theirs. */
export function dexRedisUrl(): string {
  return process.env.DEX_V3_REDIS_URL || DEFAULT_DEX_REDIS_URL;
}

const CONNECT_TIMEOUT_MS = 2_000;
const COMMAND_TIMEOUT_MS = 5_000;
/** records and removals in one transaction: a first publish is several, each of them short */
const CHUNK = 500;
const SCAN_HINT = 1_000;
/** entries kept, trimmed roughly: hours of steps on ETH, and a reader needs minutes */
const CHANGES_KEPT = 2_000;

/** Another publisher has started an epoch for this chain since: two of them would undo each other. */
export class SupersededError extends Error {}

/**
 * One connection is one epoch. Whatever goes wrong on it, a refusal, a timeout or a closed socket,
 * ends both: what Redis holds is unknown then, so the next connection starts by clearing it.
 */
export class PublishConnection {
  private readonly client: RedisClient;
  private readonly chain: string;
  private readonly commandTimeoutMs: number;
  private epochId = 0;
  private seq = 0;

  constructor(url: string, chain: string, commandTimeoutMs = COMMAND_TIMEOUT_MS) {
    this.client = new RedisClient(url, { connectionTimeout: CONNECT_TIMEOUT_MS, autoReconnect: false, maxRetries: 0, enableOfflineQueue: false });
    this.chain = chain;
    this.commandTimeoutMs = commandTimeoutMs;
  }

  get epoch(): number {
    return this.epochId;
  }

  /**
   * The heads go first, so no reader uses a stream while its records go, and `reset` comes last, so
   * a reader that was in the middle of them starts over.
   */
  async start(now: number): Promise<void> {
    await withinTime(this.client.connect(), CONNECT_TIMEOUT_MS, "dex Redis");
    const previous = parseEpoch(await this.command("GET", epochKey(this.chain)) as string | null);
    // a restarted publisher must never repeat an epoch, whatever its clock says
    this.epochId = Math.max(now, (previous?.epoch ?? 0) + 1);
    await this.deleteMatching(headMatch(this.chain));
    await this.command("UNLINK", tokensKey(this.chain), tokensRevKey(this.chain));
    const epoch: WireEpoch = { v: CONTRACT_VERSION, epoch: this.epochId, startedAt: now };
    await this.command("SET", epochKey(this.chain), JSON.stringify(epoch));
    await this.deleteMatching(poolMatch(this.chain));
    const reset: WireChange = { v: CONTRACT_VERSION, epoch: this.epochId, seq: this.seq, kind: "reset" };
    await this.command(...this.changesEntry(reset));
  }

  /** The records, then the entry that names them, then the head: each chunk as a whole or not at all, the head with the last. */
  async writeStep(step: { stream: StreamId; records: readonly WirePool[]; removed: readonly string[]; head: WireHead }): Promise<void> {
    const { stream, records, removed, head } = step;
    const chunks = Math.max(1, Math.ceil(records.length / CHUNK), Math.ceil(removed.length / CHUNK));
    for (let i = 0; i < chunks; i++) {
      const set = records.slice(i * CHUNK, (i + 1) * CHUNK);
      const gone = removed.slice(i * CHUNK, (i + 1) * CHUNK);
      const change: WireChange = {
        v: CONTRACT_VERSION, epoch: this.epochId, seq: ++this.seq, kind: "step", stream, block: head.block,
        changed: set.map(({ id }) => id), removed: [...gone],
      };
      const commands: string[][] = [];
      // between chunks the records stand at two blocks: no head vouches for them meanwhile
      if (chunks > 1 && i === 0) commands.push(["UNLINK", headKey(this.chain, stream)]);
      if (set.length > 0) commands.push(["MSET", ...set.flatMap((record) => [poolKey(this.chain, stream, record.id), JSON.stringify(record)])]);
      if (gone.length > 0) commands.push(["UNLINK", ...gone.map((id) => poolKey(this.chain, stream, id))]);
      commands.push(this.changesEntry(change));
      if (i === chunks - 1) commands.push(this.headCommand(head));
      await this.transaction(commands);
    }
  }

  /** The table and its marker together: a reader that sees the marker finds the table it names. */
  async writeTokenTable(rev: number, tokens: readonly WireListedToken[]): Promise<void> {
    const table: WireTokenTable = { v: CONTRACT_VERSION, epoch: this.epochId, rev, tokens: [...tokens] };
    const marker: WireTokenTableRev = { v: CONTRACT_VERSION, epoch: this.epochId, rev };
    await this.transaction([["SET", tokensKey(this.chain), JSON.stringify(table)], ["SET", tokensRevKey(this.chain), JSON.stringify(marker)]]);
  }

  /** The stream stands where it stood: only its head record is written again, so that it does not expire. */
  async refreshHead(head: WireHead): Promise<void> {
    await this.transaction([this.headCommand(head)]);
  }

  /** A clean stop: a reader need not wait for the heads to expire. A publisher that took over keeps its own. */
  async retire(): Promise<void> {
    await this.requireOwnEpoch();
    await this.deleteMatching(headMatch(this.chain));
  }

  close(): void {
    this.client.close();
  }

  private headCommand(head: WireHead): string[] {
    return ["SET", headKey(this.chain, head.stream), JSON.stringify(head), "PX", String(HEAD_TTL_MS)];
  }

  private changesEntry(change: WireChange): [string, ...string[]] {
    return ["XADD", changesKey(this.chain), "MAXLEN", "~", String(CHANGES_KEPT), "*", CHANGES_FIELD, JSON.stringify(change)];
  }

  /** Runs only while this epoch is the chain's: `WATCH` covers the moment between the check and the write. */
  private async transaction(commands: readonly string[][]): Promise<void> {
    await this.requireOwnEpoch();
    // sent together on one socket, answered in order; nothing else uses this connection
    const replies = await this.inTime(Promise.all(
      [["MULTI"], ...commands, ["EXEC"]].map(([name, ...args]) => this.client.send(name!, args)),
    ));
    if (!Array.isArray(replies.at(-1))) throw new SupersededError(`Another publisher took ${this.chain} over during a write`);
  }

  private async requireOwnEpoch(): Promise<void> {
    const key = epochKey(this.chain);
    const [, current] = await this.inTime(Promise.all([this.client.send("WATCH", [key]), this.client.send("GET", [key])]));
    const epoch = parseEpoch(current as string | null)?.epoch;
    // a Redis that lost its data answers none: a new epoch, not another publisher
    if (epoch === undefined) throw new Error("dex Redis: the epoch is gone, its data was lost");
    if (epoch !== this.epochId) throw new SupersededError(`Another publisher has started epoch ${epoch} for ${this.chain}`);
  }

  private async deleteMatching(pattern: string): Promise<void> {
    let cursor = "0";
    do {
      const [next, keys] = await this.command("SCAN", cursor, "MATCH", pattern, "COUNT", String(SCAN_HINT)) as [string, string[]];
      if (keys.length > 0) await this.command("UNLINK", ...keys);
      cursor = next;
    } while (cursor !== "0");
  }

  private command(name: string, ...args: string[]): Promise<unknown> {
    return this.inTime(this.client.send(name, args));
  }

  private inTime<T>(work: Promise<T>): Promise<T> {
    return withinTime(work, this.commandTimeoutMs, "dex Redis");
  }
}
