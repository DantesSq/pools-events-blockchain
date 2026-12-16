import { describe, expect, it } from "bun:test";
import { toEventSelector, type Hash } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { POOL_STATE_EVENTS } from "@/pools/v4/core/events";
import { discoveryDeployments } from "../../discovery/targets";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool, type RpcPool, type RpcPoolOptions } from "../../providers/pool";
import { v3StateEvents } from "../../v3/state/decode-log";
import { BlockLogs } from "../block-logs";
import { createGetLogsByBlockHash, type LogFilter } from "../get-logs";
import { HeadTracker } from "../head-tracker";
import { prepareJournalPage } from "../journal-page";
import type { BlockHeader, LogPage } from "../types";

/**
 * D55 against the chain. Follows the head and reads every new block on each logs endpoint alone and
 * on the runner's pool: once through `BlockLogs` and once per reader by its own request, which must
 * agree. `discoveryConfirmations` blocks later it reads each reader's logs again by hash and compares
 * them with every copy made at the head, which discovery now reuses instead of reading again.
 * Gate: TRACKER_LIVE=1; about 25 requests per block. Prints its summary and writes no file.
 */
const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const durationSeconds = Number(process.env.TRACKER_BLOCK_LOGS_SECONDS ?? "1200");
const confirmations = BigInt(ETHEREUM.discoveryConfirmations);
const pollMs = 2_000;
const requestLimit = 5_000;
const RETRY_KINDS: readonly string[] = ["head-moved", "behind-head", "transient", "timeout", "rate-limited"];

const deployments = discoveryDeployments("ETH");
const READERS: Record<string, LogFilter> = {
  v2: { event: UNIV2_SYNC_EVENT },
  v3: { events: v3StateEvents("ETH").events },
  v4: { address: deployments.find(({ target }) => target.family === "v4")!.target.sourceAddress, events: POOL_STATE_EVENTS },
  creations: { address: deployments.map(({ target }) => target.sourceAddress), strict: false,
    events: [...new Map(deployments.map(({ creationEvent }) => [toEventSelector(creationEvent.event), creationEvent.event])).values()] },
};

type Source = { name: string; pool: RpcPool; shared: BlockLogs; own: ReturnType<typeof createGetLogsByBlockHash>; ownReads: number };
type Sample = { number: bigint; hash: Hash; copies: Map<string, Map<string, string[]>>; verdict?: "confirmed" | "reorged" };
type Mismatch = { block: bigint; source: string; reader: string; expected: number; got: number; missing: string[]; extra: string[] };

const fingerprint = (log: LogPage["logs"][number]) =>
  `${log.transactionIndex}:${log.logIndex}:${log.address.toLowerCase()}:${log.topics.join(",")}:${log.data}`;
const prints = (page: LogPage) => page.logs.map(fingerprint).sort();

function mismatch(block: bigint, source: string, reader: string, expected: string[], got: string[]): Mismatch | undefined {
  const [want, have] = [new Set(expected), new Set(got)];
  if (want.size === have.size && [...want].every((entry) => have.has(entry))) return undefined;
  return { block, source, reader, expected: expected.length, got: got.length,
    missing: expected.filter((entry) => !have.has(entry)).slice(0, 3), extra: got.filter((entry) => !want.has(entry)).slice(0, 3) };
}

function kindOf(error: unknown): string {
  return error instanceof RpcError ? error.kind : error instanceof Error ? error.message : String(error);
}

/** Every source's reads of the sampled blocks, and what disagreed. */
class Comparison {
  readonly samples = new Map<bigint, Sample>();
  readonly sharedVsOwn: Mismatch[] = [];
  readonly headVsConfirmed: Mismatch[] = [];
  readonly errors: Record<string, Record<string, number>> = {};
  readonly logCounts: Record<string, number> = {};
  private readonly sources: readonly Source[];
  private readonly confirm: ReturnType<typeof createGetLogsByBlockHash>;

  constructor(sources: readonly Source[], confirm: ReturnType<typeof createGetLogsByBlockHash>) {
    this.sources = sources;
    this.confirm = confirm;
  }

  async sample(header: BlockHeader): Promise<void> {
    const copies = new Map<string, Map<string, string[]>>();
    await Promise.all(this.sources.map(async (source) => copies.set(source.name, await this.read(source, header))));
    this.samples.set(header.number, { number: header.number, hash: header.hash, copies });
  }

  /** Throws a retryable error to be tried again at the next poll. */
  async check(sample: Sample, header: BlockHeader): Promise<void> {
    for (const [reader, filter] of Object.entries(READERS)) {
      const confirmed = prints(await this.confirm(header, filter));
      this.logCounts[reader] = (this.logCounts[reader] ?? 0) + confirmed.length;
      for (const [source, copy] of sample.copies) {
        const head = copy.get(reader);
        const found = head && mismatch(sample.number, source, reader, confirmed, head);
        if (found) this.headVsConfirmed.push(found);
      }
    }
    sample.verdict = "confirmed";
  }

  private async read(source: Source, header: BlockHeader): Promise<Map<string, string[]>> {
    const copy = new Map<string, string[]>();
    for (const [reader, filter] of Object.entries(READERS)) {
      try {
        copy.set(reader, prints(await source.shared.at(header, filter)));
      } catch (error) {
        this.count(source.name, `shared:${kindOf(error)}`);
        continue;
      }
      try {
        source.ownReads++;
        const found = mismatch(header.number, source.name, reader, prints(await source.own(header, filter)), copy.get(reader)!);
        if (found) this.sharedVsOwn.push(found);
      } catch (error) {
        this.count(source.name, `own:${kindOf(error)}`);
      }
    }
    return copy;
  }

  private count(source: string, kind: string): void {
    const counts = this.errors[source] ??= {};
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
}

maybe("one read per block for every reader (D55) — live", () => {
  it("gives each reader at the head what its own request gives, and what a read 32 blocks later gives", async () => {
    expect(Number.isSafeInteger(durationSeconds) && durationSeconds >= 60 && durationSeconds <= 3_600).toBe(true);
    const began = Date.now();
    let sent = 0;
    const createClient: RpcPoolOptions["createClient"] = (url, instrument, measured) => createEndpointClient(url, {
      supportsBatch: measured.supportsBatch === true,
      instrument: (method, send) => instrument(method, () => {
        if (sent >= requestLimit) throw new RpcError("Live test budget exhausted", { method, knownKind: "execution" });
        sent += 1;
        return send();
      }),
    });
    const config = ETHEREUM;
    const pool = createRpcPool({ config, createClient });
    const tracker = new HeadTracker({ pool, config });
    const prepare = (page: LogPage, expected: { from: bigint; to: bigint }) => prepareJournalPage(page, expected, tracker.headers());
    const endpoints = config.rpcs.filter(({ roles, measured }) => roles.includes("block-logs") && measured.supportsLogsByBlockHash);
    const sources: Source[] = [{ name: "pool", pool, shared: new BlockLogs({ pool, tracker }), own: createGetLogsByBlockHash(pool, prepare), ownReads: 0 },
      ...endpoints.map((rpc) => {
        // alone, so an endpoint's own answers are compared; no second round, so a failing one does not hold the head up
        const alone = createRpcPool({ config: { ...config, rpcs: [rpc] }, createClient, retryWaitMaxMs: 0, log: { warn: () => {} } });
        return { name: new URL(rpc.url).host, pool: alone, shared: new BlockLogs({ pool: alone, tracker }), own: createGetLogsByBlockHash(alone, prepare), ownReads: 0 };
      })];
    const comparison = new Comparison(sources, createGetLogsByBlockHash(pool, prepare));
    const retries: string[] = [];
    let reorgs = 0;
    let lastSampled: bigint | undefined;
    let lastProgressAt = Date.now();
    const stopSamplingAt = began + durationSeconds * 1_000;

    try {
      while (true) {
        const pollStarted = Date.now();
        try {
          const update = await tracker.poll();
          if (update.kind === "recovery-required") throw new Error("Head journal recovery required");
          if (update.kind === "reorg") {
            reorgs++;
            for (const sample of comparison.samples.values()) if (sample.number > update.ancestor.number && !sample.verdict) sample.verdict = "reorged";
            if (lastSampled !== undefined && lastSampled > update.ancestor.number) lastSampled = update.ancestor.number;
          }
          if (update.kind !== "behind" && update.kind !== "pending-confirmation") {
            const journal = new Map(tracker.headers().map((header) => [header.number, header]));
            const head = update.head.number;
            lastSampled ??= head - 1n;
            for (let number = lastSampled + 1n; number <= head && Date.now() < stopSamplingAt; number++) {
              const header = journal.get(number);
              if (!header) throw new Error(`Head journal has no block ${number}`);
              await comparison.sample(header);
              lastSampled = number;
            }
            for (const sample of comparison.samples.values()) {
              if (sample.verdict || sample.number > head - confirmations) continue;
              const header = journal.get(sample.number);
              if (!header || header.hash !== sample.hash) { sample.verdict = "reorged"; continue; }
              await comparison.check(sample, header);
            }
          }
        } catch (error) {
          if (!(error instanceof RpcError) || !RETRY_KINDS.includes(error.kind)) throw error;
          retries.push(error.kind);
        }
        const samples = [...comparison.samples.values()];
        if (Date.now() - lastProgressAt >= 60_000) {
          console.log(`[D55] ${Math.round((Date.now() - began) / 1_000)}s: sampled ${samples.length}, confirmed ` +
            `${samples.filter(({ verdict }) => verdict === "confirmed").length}, shared≠own ${comparison.sharedVsOwn.length}, ` +
            `head≠confirmed ${comparison.headVsConfirmed.length}, requests ${sent}`);
          lastProgressAt = Date.now();
        }
        if (Date.now() >= stopSamplingAt && samples.every(({ verdict }) => verdict)) break;
        if (Date.now() - began > (durationSeconds + 600) * 1_000) throw new Error("Timed out waiting for confirmations");
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, pollMs - (Date.now() - pollStarted))));
      }
      const samples = [...comparison.samples.values()];
      expect(samples.filter(({ verdict }) => verdict === "confirmed").length).toBeGreaterThan(0);
      expect(comparison.sharedVsOwn).toEqual([]);
      expect(comparison.headVsConfirmed).toEqual([]);
    } finally {
      const samples = [...comparison.samples.values()];
      const confirmed = samples.filter(({ verdict }) => verdict === "confirmed").length;
      console.log(`[D55] ${Math.round((Date.now() - began) / 1_000)}s, ${sent}/${requestLimit} requests; blocks sampled ${samples.length}, ` +
        `confirmed ${confirmed}, reorged ${samples.filter(({ verdict }) => verdict === "reorged").length}; reorgs seen ${reorgs}; retries ${JSON.stringify(retries)}`);
      console.log(`[D55] logs per confirmed block: ${JSON.stringify(Object.fromEntries(Object.entries(comparison.logCounts)
        .map(([reader, count]) => [reader, confirmed ? Number((count / confirmed).toFixed(1)) : 0])))}`);
      for (const source of sources) {
        const getLogs = source.pool.stats().reduce((sum, { requestsByMethod }) => sum + (requestsByMethod.eth_getLogs ?? 0), 0);
        console.log(`[D55] ${source.name}: shared reads ${getLogs - source.ownReads} for ${samples.length} blocks, errors ${JSON.stringify(comparison.errors[source.name] ?? {})}`);
      }
      console.log(`[D55] shared≠own ${comparison.sharedVsOwn.length}: ${JSON.stringify(comparison.sharedVsOwn.slice(0, 10), (_key, value) => typeof value === "bigint" ? value.toString() : value)}`);
      console.log(`[D55] head≠confirmed ${comparison.headVsConfirmed.length}: ${JSON.stringify(comparison.headVsConfirmed.slice(0, 10), (_key, value) => typeof value === "bigint" ? value.toString() : value)}`);
    }
  }, (durationSeconds + 900) * 1_000);
});
