import {
  CHANGES_FIELD, HEAD_TTL_MS, changesKey, epochKey, headKey, headMatch, parseChange, parseEpoch, parseHead, parsePool, parseTokenTable,
  parseTokenTableRev, poolKey, poolMatch, tokensKey, tokensRevKey,
  type StreamId, type WireChange, type WireHead, type WireListedToken, type WirePool,
} from "../contract";

/** One Redis command and its reply: Bun's `client.send(name, args)`, or ioredis's `(name, args) => redis.call(name, ...args)`. */
export type RedisSend = (command: string, args: string[]) => Promise<unknown>;

export type ReloadReason = "start" | "reset" | "epoch" | "seq-gap" | "unreadable-entry";

export type ReplicaOptions = { blockMs?: number; now?: () => number };

export type ReplicaUpdate = {
  applied: number;
  /** after it, any pool may have changed */
  reloaded?: ReloadReason;
  /** each stream an applied step moved, with the pools those steps changed or removed; a removed pool is gone from `pools(stream)` */
  changed: ReadonlyMap<StreamId, ReadonlySet<string>>;
};

const SCAN_HINT = 1_000;
const MGET_CHUNK = 500;
const READ_COUNT = 500;

/**
 * The tracker's pools as its Redis holds them (`contract.ts`): read whole once, then kept equal by
 * following the changes stream. It uses one connection, one command at a time; the caller loops on
 * `update()`, which waits at most `blockMs` for new entries.
 */
export class DexV3Replica {
  private readonly send: RedisSend;
  private readonly chain: string;
  private readonly blockMs: number;
  private readonly now: () => number;
  private loaded = false;
  private epochId: number | undefined;
  private lastId = "0-0";
  private lastSeq: number | undefined;
  private readonly records = new Map<StreamId, Map<string, WirePool>>();
  private readonly heads = new Map<StreamId, WireHead>();
  private readonly standing = new Set<StreamId>();
  private readonly stepBlocks = new Map<StreamId, number>();
  private listed = new Map<string, WireListedToken>();
  private tableRev: number | undefined;
  private readonly counts = { loads: 0, entries: 0, unreadableRecords: 0, reloads: {} as Partial<Record<ReloadReason, number>> };

  constructor(send: RedisSend, chain: string, options: ReplicaOptions = {}) {
    this.send = send;
    this.chain = chain;
    this.blockMs = options.blockMs ?? 1_000;
    this.now = options.now ?? Date.now;
  }

  get epoch(): number | undefined {
    return this.epochId;
  }

  get stats() {
    return structuredClone(this.counts);
  }

  streamIds(): StreamId[] {
    return [...new Set([...this.records.keys(), ...this.heads.keys()])].sort();
  }

  pools(stream: StreamId): ReadonlyMap<string, WirePool> {
    return this.records.get(stream) ?? new Map();
  }

  /**
   * The token table by lowercase address, as pool records name tokens; empty while the epoch has none.
   * Another map each time the table is read again: a caller that derives its hubs from it derives them
   * again when this is not the map it saw.
   */
  tokens(): ReadonlyMap<string, WireListedToken> {
    return this.listed;
  }

  /** The stream's head as last read, whether or not it still stands. */
  head(stream: StreamId): WireHead | undefined {
    return this.heads.get(stream);
  }

  /** The block of the stream's last step this replica applied; after a load, its head's. */
  stepBlock(stream: StreamId): number | undefined {
    return this.stepBlocks.get(stream);
  }

  /**
   * Whether the stream's records may be used now: its head stood at the last read, names this epoch
   * and is younger than its expiry. Redis counts the expiry from the write, on the publisher's clock,
   * so a head this replica holds must not outlive it either; both run on one machine.
   */
  usable(stream: StreamId): boolean {
    const head = this.heads.get(stream);
    return head !== undefined && this.standing.has(stream) && head.epoch === this.epochId && this.now() < head.publishedAt + HEAD_TTL_MS;
  }

  /** Everything, in the contract's order: the stream's last id, the epoch, then the records and heads. */
  async load(reason: ReloadReason = "start"): Promise<void> {
    this.counts.loads++;
    if (this.loaded) this.counts.reloads[reason] = (this.counts.reloads[reason] ?? 0) + 1;
    const [last] = await this.send("XREVRANGE", [changesKey(this.chain), "+", "-", "COUNT", "1"]) as [string, string[]][];
    const epoch = parseEpoch(await this.send("GET", [epochKey(this.chain)]) as string | null);
    const lastChange = last ? changeOf(last[1]) : null;
    this.lastId = last?.[0] ?? "0-0";
    this.epochId = epoch?.epoch;
    // an entry of an earlier epoch: the next one is the new epoch's reset
    this.lastSeq = lastChange && lastChange.epoch === this.epochId ? lastChange.seq : undefined;
    this.records.clear();
    this.stepBlocks.clear();
    for (const record of await this.readAll(poolMatch(this.chain), parsePool)) this.store(record);
    this.tableRev = undefined;
    await this.readTable();
    this.heads.clear();
    this.standing.clear();
    for (const head of await this.readAll(headMatch(this.chain), parseHead)) {
      this.heads.set(head.stream, head);
      this.standing.add(head.stream);
      this.stepBlocks.set(head.stream, head.block);
    }
    this.loaded = true;
  }

  /** Applies the entries written since the last call, or reads everything again when one cannot follow; then reads the heads. */
  async update(): Promise<ReplicaUpdate> {
    const changed = new Map<StreamId, Set<string>>();
    if (!this.loaded) {
      await this.load("start");
      return { applied: 0, reloaded: "start", changed };
    }
    const key = changesKey(this.chain);
    const reply = await this.send("XREAD", ["COUNT", String(READ_COUNT), "BLOCK", String(this.blockMs), "STREAMS", key, this.lastId]);
    let applied = 0;
    for (const [id, fields] of streamEntries(reply, key)) {
      const change = changeOf(fields);
      const reason = whyReload(change, this.epochId, this.lastSeq);
      if (reason) {
        await this.load(reason);
        return { applied, reloaded: reason, changed };
      }
      const step = change as Extract<WireChange, { kind: "step" }>;
      await this.applyStep(step, changed);
      this.lastId = id;
      this.lastSeq = step.seq;
      this.counts.entries++;
      applied++;
    }
    await this.readHeads();
    return { applied, changed };
  }

  /** A record named by the entry may since have been replaced or removed: what Redis holds now is the answer. */
  private async applyStep(step: Extract<WireChange, { kind: "step" }>, changed: Map<StreamId, Set<string>>): Promise<void> {
    const touched = changed.get(step.stream) ?? new Set<string>();
    changed.set(step.stream, touched);
    for (const id of [...step.changed, ...step.removed]) touched.add(id);
    const stream = this.recordsOf(step.stream);
    const values = await this.mget(step.changed.map((id) => poolKey(this.chain, step.stream, id)));
    for (const [index, id] of step.changed.entries()) {
      const value = values[index] ?? null;
      const record = parsePool(value);
      if (record) stream.set(id, record);
      else stream.delete(id);
      if (!record && value !== null) this.counts.unreadableRecords++;
    }
    for (const id of step.removed) stream.delete(id);
    this.stepBlocks.set(step.stream, step.block);
  }

  /** Head refreshes and token tables write no entry, so every update reads the heads and the table's marker again. */
  private async readHeads(): Promise<void> {
    const streams = this.streamIds();
    const values = await this.mget([...streams.map((stream) => headKey(this.chain, stream)), tokensRevKey(this.chain)]);
    this.standing.clear();
    for (const [index, stream] of streams.entries()) {
      const head = parseHead(values[index] ?? null);
      if (!head) continue;
      this.heads.set(stream, head);
      this.standing.add(stream);
    }
    const marker = parseTokenTableRev(values[streams.length] ?? null);
    if (marker && marker.epoch === this.epochId && marker.rev !== this.tableRev) {
      // once per rev: a table this reader cannot parse is not fetched again on every update
      this.tableRev = marker.rev;
      await this.readTable();
    }
  }

  /** A table of another epoch, or one that cannot be read, is none: the roles are not known yet. */
  private async readTable(): Promise<void> {
    const value = await this.send("GET", [tokensKey(this.chain)]) as string | null;
    const table = parseTokenTable(value);
    if (!table && value !== null) this.counts.unreadableRecords++;
    const current = table && table.epoch === this.epochId ? table : null;
    this.listed = new Map(current?.tokens.map((token) => [token.address, token]) ?? []);
    if (current) this.tableRev = current.rev;
  }

  private store(record: WirePool): void {
    this.recordsOf(record.stream).set(record.id, record);
  }

  private recordsOf(stream: StreamId): Map<string, WirePool> {
    let records = this.records.get(stream);
    if (!records) {
      records = new Map();
      this.records.set(stream, records);
    }
    return records;
  }

  private async readAll<T>(pattern: string, parse: (json: string | null) => T | null): Promise<T[]> {
    const keys: string[] = [];
    let cursor = "0";
    do {
      const [next, found] = await this.send("SCAN", [cursor, "MATCH", pattern, "COUNT", String(SCAN_HINT)]) as [string, string[]];
      keys.push(...found);
      cursor = next;
    } while (cursor !== "0");
    const parsed: T[] = [];
    for (const value of await this.mget(keys)) {
      const item = parse(value);
      if (item) parsed.push(item);
      else if (value !== null) this.counts.unreadableRecords++;
    }
    return parsed;
  }

  private async mget(keys: readonly string[]): Promise<(string | null)[]> {
    const values: (string | null)[] = [];
    for (let i = 0; i < keys.length; i += MGET_CHUNK) {
      values.push(...await this.send("MGET", keys.slice(i, i + MGET_CHUNK)) as (string | null)[]);
    }
    return values;
  }
}

/**
 * `XREAD`'s entries for one key. Over RESP2 a client answers `[[key, entries]]`; over RESP3 a map,
 * which Bun gives as an object and ioredis 6 as one flat `[key, entries]`. Any other shape, or one
 * without the key, THROWS: taken for "nothing new", it would leave the records frozen behind heads
 * that still stand.
 */
export function streamEntries(reply: unknown, key: string): [string, string[]][] {
  if (reply === null || reply === undefined) return [];
  const entries = entriesOf(reply, key);
  if (!Array.isArray(entries)) throw new Error(`XREAD answered in a shape this client does not read: ${JSON.stringify(reply)?.slice(0, 120)}`);
  return entries as [string, string[]][];
}

function entriesOf(reply: unknown, key: string): unknown {
  if (!Array.isArray(reply)) return reply !== null && typeof reply === "object" && !(reply instanceof Map) ? (reply as Record<string, unknown>)[key] : undefined;
  if (typeof reply[0] !== "string") return (reply.find((pair) => Array.isArray(pair) && pair[0] === key) as unknown[] | undefined)?.[1];
  for (let i = 0; i + 1 < reply.length; i += 2) if (reply[i] === key) return reply[i + 1];
  return undefined;
}

function changeOf(fields: readonly string[]): WireChange | null {
  const index = fields.indexOf(CHANGES_FIELD);
  return parseChange(index >= 0 ? fields[index + 1] ?? null : null);
}

/** Every reason the contract gives to read everything again, or none. */
function whyReload(change: WireChange | null, epoch: number | undefined, lastSeq: number | undefined): ReloadReason | undefined {
  if (!change) return "unreadable-entry";
  if (change.kind === "reset") return "reset";
  if (change.epoch !== epoch) return "epoch";
  // the stream is trimmed: a reader that fell behind finds a later entry than the next
  if (lastSeq === undefined || change.seq !== lastSeq + 1) return "seq-gap";
  return undefined;
}
