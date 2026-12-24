/**
 * Once the paid socket has pushed a pending hash, where should the sender and fees come from?
 * Three ways, measured on the same hashes with every clock starting at the push:
 *   ankr          one lookup per hash on the paid lookup sockets (what the bot does)
 *   xinfinPool    one txpool_content read on a free XinFin node, re-read while a push stays unanswered
 *   xinfinByHash  one lookup per hash on the free XinFin nodes, batched over HTTP
 * Read-only. Run: WSS_URL=wss://... bun scripts/xdc/probe-info-source.ts [seconds]
 */
import {
  BaseError,
  createPublicClient,
  hexToBigInt,
  http,
  rpcSchema,
  TransactionNotFoundError,
  webSocket,
  type Hash,
  type Hex,
  type PublicClient,
  type RpcTransaction,
  type WebSocketTransport,
} from "viem";
import { PUBLIC_RPCS, VALIDATOR_CONTRACTS, xdc } from "./constants";

const SECONDS = Number(process.argv[2] ?? 300);
const LOOKUP_SOCKETS = Number(process.env.LOOKUP_SOCKETS ?? 6);
const INFO_RPCS: readonly string[] = process.env.INFO_RPCS?.split(",") ?? PUBLIC_RPCS;

/** A transaction mined this soon after the start may have been pushed before the subscription existed. */
const WARM_UP_MS = 10_000;
const BURST_PUSHES_PER_SECOND = 50;
const GIVE_UP_MS = 2_000;
const POOL_REREAD_GAP_MS = 50;
const BY_HASH_RETRY_GAP_MS = 100;
const BY_HASH_BATCH_WAIT_MS = 5;
const BY_HASH_MAX_IN_FLIGHT = 400;
const ENDPOINT_FAILURES_BEFORE_REST = 5;
/** Lookups that fail together rode one timed-out HTTP request and count as one failure. */
const SAME_FAILURE_MS = 500;
const ENDPOINT_REST_MS = 30_000;
const HTTP_TIMEOUT_MS = 2_500;
const PING_ROUNDS = 8;
const TIGHT_SLACK_MS = 300;

const VARIANTS = ["ankr", "xinfinPool", "xinfinByHash"] as const;
type Variant = (typeof VARIANTS)[number];
type SocketClient = PublicClient<WebSocketTransport>;

type TxpoolByNonce = Record<string, RpcTransaction>;
type TxpoolSchema = [{
  Method: "txpool_content";
  Parameters?: undefined;
  ReturnType: { pending: Record<string, TxpoolByNonce>; queued: Record<string, TxpoolByNonce> };
}];

function socketClient(url: string, index: number): SocketClient {
  return createPublicClient({
    chain: xdc,
    cacheTime: 0,
    transport: webSocket(url, { keepAlive: { interval: 30_000 + index }, retryCount: 0, timeout: 3_000 }),
  });
}

function txpoolClient(url: string) {
  return createPublicClient({ chain: xdc, transport: http(url, { retryCount: 0, timeout: HTTP_TIMEOUT_MS }), rpcSchema: rpcSchema<TxpoolSchema>() });
}

/** Never the full message: for the paid endpoint it holds the URL with the key. */
function errorLabel(error: unknown): string {
  return error instanceof BaseError ? `${error.name}: ${error.shortMessage}` : "unknown error";
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))]!);
}

function perDay(count: number, elapsedMs: number): number {
  return Math.round((count / elapsedMs) * 86_400_000);
}

async function medianPingMs(client: PublicClient | SocketClient): Promise<number | null> {
  const trips: number[] = [];
  for (let round = 0; round < PING_ROUNDS; round++) {
    const startedAt = performance.now();
    try {
      await client.getChainId();
      trips.push(performance.now() - startedAt);
    } catch {
      // counted by its absence
    }
  }
  return percentile(trips, 50);
}

class Timeline {
  readonly pushedAt = new Map<Hash, number>();
  readonly includedAt = new Map<Hash, number>();
  readonly isUserTx = new Map<Hash, boolean>();
  readonly bodyAt: Record<Variant, Map<Hash, number>> = { ankr: new Map(), xinfinPool: new Map(), xinfinByHash: new Map() };
  private readonly pushesInSecond = new Map<number, number>();
  private readonly recipient = new Map<Hash, string | null>();

  /** False for a hash pushed before. */
  notePush(hash: Hash): boolean {
    if (this.pushedAt.has(hash)) return false;
    const now = performance.now();
    this.pushedAt.set(hash, now);
    const second = Math.floor(now / 1000);
    this.pushesInSecond.set(second, (this.pushesInSecond.get(second) ?? 0) + 1);
    return true;
  }

  noteBody(variant: Variant, hash: Hash, to: string | null | undefined): void {
    if (this.bodyAt[variant].has(hash)) return;
    this.bodyAt[variant].set(hash, performance.now());
    this.noteKind(hash, to);
  }

  noteIncluded(hash: Hash, headAt: number, to: string | null | undefined): void {
    if (this.includedAt.has(hash)) return;
    this.includedAt.set(hash, headAt);
    this.noteKind(hash, to);
  }

  pushedInBurst(hash: Hash): boolean {
    return (this.pushesInSecond.get(Math.floor(this.pushedAt.get(hash)! / 1000)) ?? 0) >= BURST_PUSHES_PER_SECOND;
  }

  busiestSeconds(): number[] {
    return [...this.pushesInSecond.values()].sort((a, b) => b - a).slice(0, 5);
  }

  /** The earliest moment any of the sources had the sender and fees. */
  knownAt(sources: readonly Variant[], hash: Hash): number | undefined {
    let earliest: number | undefined;
    for (const source of sources) {
      const at = this.bodyAt[source].get(hash);
      if (at !== undefined && (earliest === undefined || at < earliest)) earliest = at;
    }
    return earliest;
  }

  /** Recipients of the given transactions, most frequent first. */
  topRecipients(hashes: Hash[]): Record<string, number> {
    const counts = new Map<string, number>();
    for (const hash of hashes) {
      const to = this.recipient.get(hash) ?? "contract creation";
      counts.set(to, (counts.get(to) ?? 0) + 1);
    }
    return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6));
  }

  private noteKind(hash: Hash, to: string | null | undefined): void {
    this.isUserTx.set(hash, !(to && VALIDATOR_CONTRACTS.has(to.toLowerCase())));
    this.recipient.set(hash, to?.toLowerCase() ?? null);
  }
}

/** Rotates over endpoints and rests one that keeps failing, so a refusing free node is left alone for a while. */
class EndpointRing {
  private readonly consecutiveFailures: number[];
  private readonly lastFailureAt: number[];
  private readonly restingUntil: number[];
  private readonly rests: number[];
  private turn = 0;

  constructor(private readonly size: number) {
    this.consecutiveFailures = new Array<number>(size).fill(0);
    this.lastFailureAt = new Array<number>(size).fill(-Infinity);
    this.restingUntil = new Array<number>(size).fill(0);
    this.rests = new Array<number>(size).fill(0);
  }

  /** Null while every endpoint is resting. */
  next(): number | null {
    const now = performance.now();
    for (let tries = 0; tries < this.size; tries++) {
      const index = this.turn++ % this.size;
      if (this.restingUntil[index]! <= now) return index;
    }
    return null;
  }

  succeeded(index: number): void {
    this.consecutiveFailures[index] = 0;
  }

  failed(index: number): void {
    const now = performance.now();
    if (now - this.lastFailureAt[index]! < SAME_FAILURE_MS) return;
    this.lastFailureAt[index] = now;
    if (++this.consecutiveFailures[index]! < ENDPOINT_FAILURES_BEFORE_REST) return;
    this.consecutiveFailures[index] = 0;
    this.restingUntil[index] = now + ENDPOINT_REST_MS;
    this.rests[index]!++;
  }

  restsTaken(index: number): number {
    return this.rests[index]!;
  }
}

class AnkrLookups {
  private readonly clients: SocketClient[];
  private next = 0;
  requests = 0;
  failures = 0;
  lastError = "";

  constructor(private readonly timeline: Timeline, url: string) {
    this.clients = Array.from({ length: LOOKUP_SOCKETS }, (_, index) => socketClient(url, index + 1));
  }

  async pingMs(): Promise<number | null> {
    await Promise.all(this.clients.map((client) => client.getChainId()));
    return medianPingMs(this.clients[0]!);
  }

  async onPush(hash: Hash): Promise<void> {
    this.requests++;
    try {
      const tx = await this.clients[this.next++ % this.clients.length]!.getTransaction({ hash });
      this.timeline.noteBody("ankr", hash, tx.to);
    } catch (error) {
      this.failures++;
      this.lastError = errorLabel(error);
    }
  }
}

class XinfinPool {
  private readonly clients: ReturnType<typeof txpoolClient>[];
  private readonly ring: EndpointRing;
  private readonly unanswered = new Map<Hash, number>();
  private reading = false;
  readonly tripsMs: number[][];
  readonly failures: number[];
  reads = 0;
  lastError = "";

  constructor(private readonly timeline: Timeline, urls: readonly string[]) {
    this.clients = urls.map(txpoolClient);
    this.ring = new EndpointRing(urls.length);
    this.tripsMs = urls.map(() => []);
    this.failures = urls.map(() => 0);
  }

  onPush(hash: Hash): void {
    if (!this.timeline.bodyAt.xinfinPool.has(hash)) this.unanswered.set(hash, performance.now());
    if (!this.reading) void this.readUntilAnswered();
  }

  restsTaken(index: number): number {
    return this.ring.restsTaken(index);
  }

  /** One read in flight at a time; a push that arrives meanwhile is answered by the next read. */
  private async readUntilAnswered(): Promise<void> {
    this.reading = true;
    while (this.unanswered.size > 0) {
      await this.readOnce();
      this.forgetOld();
      if (this.unanswered.size > 0) await Bun.sleep(POOL_REREAD_GAP_MS);
    }
    this.reading = false;
  }

  private async readOnce(): Promise<void> {
    const index = this.ring.next();
    if (index === null) return;
    const startedAt = performance.now();
    this.reads++;
    try {
      const pool = await this.clients[index]!.request({ method: "txpool_content" });
      this.tripsMs[index]!.push(performance.now() - startedAt);
      this.ring.succeeded(index);
      for (const byNonce of Object.values(pool.pending)) {
        for (const raw of Object.values(byNonce)) {
          this.timeline.noteBody("xinfinPool", raw.hash, raw.to);
          this.unanswered.delete(raw.hash);
        }
      }
    } catch (error) {
      this.failures[index]!++;
      this.ring.failed(index);
      this.lastError = errorLabel(error);
    }
  }

  private forgetOld(): void {
    const now = performance.now();
    for (const [hash, since] of this.unanswered) if (now - since > GIVE_UP_MS) this.unanswered.delete(hash);
  }
}

class XinfinByHash {
  private readonly clients: PublicClient[];
  private readonly ring: EndpointRing;
  private inFlight = 0;
  readonly posts: number[];
  readonly refusedPosts: number[];
  readonly notYet: number[];
  readonly failures: number[];
  pushes = 0;
  answeredOnFirstAsk = 0;
  dropped = 0;
  lastError = "";

  constructor(private readonly timeline: Timeline, urls: readonly string[]) {
    this.ring = new EndpointRing(urls.length);
    this.posts = urls.map(() => 0);
    this.refusedPosts = urls.map(() => 0);
    this.notYet = urls.map(() => 0);
    this.failures = urls.map(() => 0);
    this.clients = urls.map((url, index) => this.client(url, index));
  }

  restsTaken(index: number): number {
    return this.ring.restsTaken(index);
  }

  async onPush(hash: Hash): Promise<void> {
    if (this.inFlight >= BY_HASH_MAX_IN_FLIGHT) {
      this.dropped++;
      return;
    }
    this.inFlight++;
    this.pushes++;
    const pushedAt = performance.now();
    for (let attempt = 0; performance.now() - pushedAt < GIVE_UP_MS; attempt++) {
      const index = this.ring.next();
      if (index === null) break;
      if (await this.ask(index, hash)) {
        if (attempt === 0) this.answeredOnFirstAsk++;
        break;
      }
      await Bun.sleep(BY_HASH_RETRY_GAP_MS);
    }
    this.inFlight--;
  }

  /** Lookups made within a few milliseconds leave as one HTTP request, so a burst is a handful of posts, not hundreds. */
  private client(url: string, index: number): PublicClient {
    return createPublicClient({
      chain: xdc,
      cacheTime: 0,
      transport: http(url, {
        batch: { wait: BY_HASH_BATCH_WAIT_MS },
        retryCount: 0,
        timeout: HTTP_TIMEOUT_MS,
        onFetchRequest: () => {
          this.posts[index]!++;
        },
        onFetchResponse: (response) => {
          if (!response.ok) this.refusedPosts[index]!++;
        },
      }),
    });
  }

  private async ask(index: number, hash: Hash): Promise<boolean> {
    try {
      const tx = await this.clients[index]!.getTransaction({ hash });
      this.ring.succeeded(index);
      this.timeline.noteBody("xinfinByHash", hash, tx.to);
      return true;
    } catch (error) {
      if (error instanceof TransactionNotFoundError) {
        this.notYet[index]!++;
        this.ring.succeeded(index);
        return false;
      }
      this.failures[index]!++;
      this.ring.failed(index);
      this.lastError = errorLabel(error);
      return false;
    }
  }
}

/** Marks every transaction of a block with the moment its head arrived on the paid socket. */
class InclusionReader {
  blocksRead = 0;
  blocksFailed = 0;

  constructor(private readonly timeline: Timeline, private readonly client: PublicClient) {}

  async onHead(number: bigint): Promise<void> {
    const headAt = performance.now();
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const block = await this.client.getBlock({ blockNumber: number, includeTransactions: true });
        for (const tx of block.transactions) this.timeline.noteIncluded(tx.hash, headAt, tx.to);
        this.blocksRead++;
        return;
      } catch {
        await Bun.sleep(300);
      }
    }
    this.blocksFailed++;
  }
}

function delayFromPush(timeline: Timeline, hashes: Hash[], variant: Variant) {
  const delays: number[] = [];
  for (const hash of hashes) {
    const at = timeline.bodyAt[variant].get(hash);
    if (at !== undefined) delays.push(at - timeline.pushedAt.get(hash)!);
  }
  return { answered: `${delays.length}/${hashes.length}`, medianMs: percentile(delays, 50), p90Ms: percentile(delays, 90), maxMs: percentile(delays, 100) };
}

/** Slack: how long before its block's head the sender and fees were in hand. */
function slackBeforeHead(timeline: Timeline, hashes: Hash[], sources: readonly Variant[]) {
  const slacks: number[] = [];
  for (const hash of hashes) {
    const known = timeline.knownAt(sources, hash);
    if (known !== undefined) slacks.push(timeline.includedAt.get(hash)! - known);
  }
  return {
    neverKnown: hashes.length - slacks.length,
    knownAfterHead: slacks.filter((slack) => slack <= 0).length,
    [`under${TIGHT_SLACK_MS}ms`]: slacks.filter((slack) => slack > 0 && slack < TIGHT_SLACK_MS).length,
    [`atLeast${TIGHT_SLACK_MS}ms`]: slacks.filter((slack) => slack >= TIGHT_SLACK_MS).length,
    medianMs: percentile(slacks, 50),
    p10Ms: percentile(slacks, 10),
  };
}

class Probe {
  private readonly timeline = new Timeline();
  private readonly subscriber: SocketClient;
  private readonly ankr: AnkrLookups;
  private readonly pool: XinfinPool;
  private readonly byHash: XinfinByHash;
  private readonly inclusion: InclusionReader;
  private startedAt = 0;

  constructor(wssUrl: string) {
    const httpsUrl = process.env.RPC_URL ?? wssUrl.replace("wss://", "https://").replace("/ws/", "/");
    this.subscriber = socketClient(wssUrl, 0);
    this.ankr = new AnkrLookups(this.timeline, wssUrl);
    this.pool = new XinfinPool(this.timeline, INFO_RPCS);
    this.byHash = new XinfinByHash(this.timeline, INFO_RPCS);
    this.inclusion = new InclusionReader(this.timeline, createPublicClient({ chain: xdc, cacheTime: 0, transport: http(httpsUrl, { retryCount: 0, timeout: HTTP_TIMEOUT_MS }) }));
  }

  async run(): Promise<void> {
    const pingsMs: Record<string, number | null> = { paidSocket: await this.ankr.pingMs() };
    for (const url of INFO_RPCS) pingsMs[url] = await medianPingMs(createPublicClient({ chain: xdc, transport: http(url, { retryCount: 0, timeout: HTTP_TIMEOUT_MS }) }));
    await this.subscriber.transport.subscribe({ params: ["newHeads"], onData: (data) => this.onHead(data.result), onError: () => {} });
    await this.subscriber.transport.subscribe({ params: ["newPendingTransactions"], onData: (data) => this.onHash(data.result), onError: () => {} });
    this.startedAt = performance.now();
    await Bun.sleep(SECONDS * 1000);
    console.log(JSON.stringify(this.report(pingsMs), null, 1));
  }

  private onHead(head: { number?: Hex } | undefined): void {
    if (head?.number) void this.inclusion.onHead(hexToBigInt(head.number));
  }

  private onHash(hash: unknown): void {
    if (typeof hash !== "string" || !this.timeline.notePush(hash as Hash)) return;
    void this.ankr.onPush(hash as Hash);
    this.pool.onPush(hash as Hash);
    void this.byHash.onPush(hash as Hash);
  }

  /**
   * A mined user transaction counts unless it may have been pending before the subscription existed:
   * mined during the warm-up, or never pushed and already in XinFin's pool during the warm-up.
   */
  private inSample(hash: Hash): boolean {
    const warmUpEndsAt = this.startedAt + WARM_UP_MS;
    if (this.timeline.isUserTx.get(hash) !== true || this.timeline.includedAt.get(hash)! <= warmUpEndsAt) return false;
    return this.timeline.pushedAt.has(hash) || (this.timeline.bodyAt.xinfinPool.get(hash) ?? Infinity) > warmUpEndsAt;
  }

  private report(pingsMs: Record<string, number | null>) {
    const timeline = this.timeline;
    const elapsedMs = performance.now() - this.startedAt;
    const minedUserTxs = [...timeline.includedAt.keys()].filter((hash) => this.inSample(hash));
    const pushedUserTxs = minedUserTxs.filter((hash) => timeline.pushedAt.has(hash));
    const neverPushed = minedUserTxs.filter((hash) => !timeline.pushedAt.has(hash));
    const quiet = pushedUserTxs.filter((hash) => !timeline.pushedInBurst(hash));
    const burst = pushedUserTxs.filter((hash) => timeline.pushedInBurst(hash));
    const poolReadsOk = this.pool.tripsMs.reduce((sum, trips) => sum + trips.length, 0);
    return {
      seconds: Math.round(elapsedMs / 1000),
      pingsMs,
      hashesPushed: timeline.pushedAt.size,
      busiestSeconds: timeline.busiestSeconds(),
      blocks: { read: this.inclusion.blocksRead, failed: this.inclusion.blocksFailed },
      userTxsMined: minedUserTxs.length,
      userTxsPushedBeforeTheirHead: pushedUserTxs.filter((hash) => timeline.pushedAt.get(hash)! < timeline.includedAt.get(hash)!).length,
      neverPushed: {
        count: neverPushed.length,
        inXinfinPoolBeforeTheirHead: neverPushed.filter((hash) => (timeline.bodyAt.xinfinPool.get(hash) ?? Infinity) < timeline.includedAt.get(hash)!).length,
        recipients: timeline.topRecipients(neverPushed),
        secondsAfterStart: neverPushed.map((hash) => ({
          mined: Math.round((timeline.includedAt.get(hash)! - this.startedAt) / 1000),
          firstInXinfinPool: timeline.bodyAt.xinfinPool.has(hash) ? Math.round((timeline.bodyAt.xinfinPool.get(hash)! - this.startedAt) / 1000) : null,
        })),
      },
      pushedRecipients: timeline.topRecipients(pushedUserTxs),
      delayFromPushMs: {
        quiet: Object.fromEntries(VARIANTS.map((variant) => [variant, delayFromPush(timeline, quiet, variant)])),
        burst: Object.fromEntries(VARIANTS.map((variant) => [variant, delayFromPush(timeline, burst, variant)])),
      },
      slackBeforeHeadMs: {
        ankr: slackBeforeHead(timeline, minedUserTxs, ["ankr"]),
        xinfinPool: slackBeforeHead(timeline, minedUserTxs, ["xinfinPool"]),
        xinfinByHash: slackBeforeHead(timeline, minedUserTxs, ["xinfinByHash"]),
        ankrOrXinfinPool: slackBeforeHead(timeline, minedUserTxs, ["ankr", "xinfinPool"]),
      },
      xinfinNodes: Object.fromEntries(INFO_RPCS.map((url, index) => [url, {
        poolReads: this.pool.tripsMs[index]!.length,
        poolReadMs: { median: percentile(this.pool.tripsMs[index]!, 50), p90: percentile(this.pool.tripsMs[index]!, 90) },
        poolReadsFailed: this.pool.failures[index],
        poolRests: this.pool.restsTaken(index),
        byHashPosts: this.byHash.posts[index],
        byHashPostsRefused: this.byHash.refusedPosts[index],
        byHashNotYet: this.byHash.notYet[index],
        byHashFailed: this.byHash.failures[index],
        byHashRests: this.byHash.restsTaken(index),
      }])),
      byHash: { pushes: this.byHash.pushes, answeredOnFirstAsk: this.byHash.answeredOnFirstAsk, notStarted: this.byHash.dropped },
      requestsPerDay: {
        ankrLookups: perDay(this.ankr.requests, elapsedMs),
        xinfinPoolReads: perDay(this.pool.reads, elapsedMs),
        xinfinByHashPosts: perDay(this.byHash.posts.reduce((sum, posts) => sum + posts, 0), elapsedMs),
      },
      ankrLookups: { made: this.ankr.requests, failed: this.ankr.failures },
      poolReads: { made: this.pool.reads, ok: poolReadsOk },
      lastErrors: { ankr: this.ankr.lastError, xinfinPool: this.pool.lastError, xinfinByHash: this.byHash.lastError },
    };
  }
}

const wssUrl = process.env.WSS_URL;
if (!wssUrl) throw new Error("WSS_URL is not set");
await new Probe(wssUrl).run();
process.exit(0);
