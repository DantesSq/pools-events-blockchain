import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { HeadTracker } from "../head-tracker";
import type { LogPage } from "../types";

/**
 * Measures the two ways of reading logs at the tip, block by block, against a later reference:
 *   range   — `getLogs(n..n)` paired with `getBlockNumber` (today's path)
 *   by hash — `getLogs({ blockHash })`, which can only error, never answer for another fork
 * A block is verified `rereadLag` blocks later by a range re-read whose canonical hash still
 * matches. The report decides F7: any `range-short` / `range-fork` verdict means range mode
 * silently lost logs at the tip. Gate: TRACKER_LIVE=1; ~6 requests per block.
 */
const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const durationSeconds = Number(process.env.TRACKER_TIP_SECONDS ?? "1800");
const rereadLag = 6n;

type Read = { logs?: string[]; endpoint?: string; headSeen?: bigint; error?: string; foreignHash?: boolean };
type Verdict = "match" | "range-short" | "range-fork" | "range-error" | "hash-error" | "hash-mismatch" | "reorged";
type Sample = { number: bigint; hash: string; range: Read; byHash: Read; reference?: string[]; verdict?: Verdict };

const fingerprint = (log: LogPage["logs"][number]) =>
  JSON.stringify({ a: log.address.toLowerCase(), t: log.transactionHash, i: log.logIndex, d: log.data, h: log.blockHash });

maybe("tip mode: range vs blockHash — live", () => {
  it("compares both reads of every new block against a later re-read", async () => {
    expect(Number.isSafeInteger(durationSeconds) && durationSeconds >= 60 && durationSeconds <= 3_600).toBe(true);
    const startedAt = new Date().toISOString();
    const began = Date.now();
    const requestLimit = 2_500;
    let sent = 0;
    const config = ETHEREUM;
    const pool = createRpcPool({
      config,
      createClient: (url, instrument, measured) => createEndpointClient(url, {
        supportsBatch: measured.supportsBatch === true,
        instrument: (method, send) => instrument(method, () => {
          if (sent >= requestLimit) throw new RpcError("Tip-mode budget exhausted", { method, knownKind: "execution" });
          sent += 1;
          return send();
        }),
      }),
    });
    const tracker = new HeadTracker({ pool, config });
    const samples = new Map<bigint, Sample>();
    const reorgs: { ancestor: bigint; depth: number }[] = [];
    const retries: string[] = [];
    let status = "running";
    let failure: string | undefined;
    let lastSampled: bigint | undefined;
    let lastProgressAt = 0;
    const stopSamplingAt = began + durationSeconds * 1_000;

    const readRange = (number: bigint): Promise<Read> => pool.use({ role: "logs" }, async (client, endpoint) => {
      const [logs, head] = await endpoint.together(2, () => Promise.allSettled([
        client.getLogs({ event: UNIV2_SYNC_EVENT, fromBlock: number, toBlock: number }),
        client.getBlockNumber({ cacheTime: 0 }),
      ]));
      const read: Read = { endpoint: endpoint.url, headSeen: head.status === "fulfilled" ? head.value : undefined };
      if (logs.status === "rejected") return { ...read, error: (logs.reason as RpcError).kind ?? String(logs.reason) };
      return { ...read, logs: logs.value.map(fingerprint).sort() };
    }).catch((error: RpcError) => ({ error: error.kind }));

    const readByHash = (hash: string): Promise<Read> => pool.use(
      { role: "logs", accepts: (measured) => measured.supportsLogsByBlockHash },
      async (client, endpoint) => ({
        endpoint: endpoint.url,
        logs: (await client.getLogs({ event: UNIV2_SYNC_EVENT, blockHash: hash as `0x${string}` })).map(fingerprint).sort(),
      })
    ).catch((error: RpcError) => ({ error: error.kind }));

    const canonical = (number: bigint) => pool.use({ role: "head" }, async (client) => (await client.getBlock({ blockNumber: number })).hash);

    function judge(sample: Sample): Verdict {
      const reference = sample.reference!;
      if (sample.range.error) return "range-error";
      if (sample.range.foreignHash) return "range-fork";
      if (sample.range.logs!.length < reference.length) return "range-short";
      if (sample.byHash.error) return "hash-error";
      if (JSON.stringify(sample.byHash.logs) !== JSON.stringify(reference)) return "hash-mismatch";
      return "match";
    }

    try {
      while (true) {
        const pollStarted = Date.now();
        try {
          const update = await tracker.poll();
          if (update.kind === "recovery-required") throw new Error("Head journal recovery required");
          if (update.kind === "reorg") {
            reorgs.push({ ancestor: update.ancestor.number, depth: update.removed.length });
            for (const [number, sample] of samples) {
              if (number > update.ancestor.number && !sample.verdict) sample.verdict = "reorged";
            }
            lastSampled = lastSampled !== undefined && lastSampled < update.ancestor.number ? lastSampled : update.ancestor.number;
          }
          if (update.kind !== "behind" && update.kind !== "pending-confirmation") {
            const journal = new Map(tracker.headers().map((header) => [header.number, header.hash]));
            const head = update.head.number;
            lastSampled ??= head - 1n;
            if (Date.now() < stopSamplingAt) {
              for (let number = lastSampled + 1n; number <= head; number++) {
                const hash = journal.get(number);
                if (!hash) throw new Error("New block missing from the head journal");
                const [range, byHash] = await Promise.all([readRange(number), readByHash(hash)]);
                if (range.logs?.some((entry) => !entry.includes(`"h":"${hash}"`))) range.foreignHash = true;
                samples.set(number, { number, hash, range, byHash });
                lastSampled = number;
              }
            }
            for (const sample of samples.values()) {
              if (sample.verdict || sample.reference || sample.number > head - rereadLag) continue;
              if (await canonical(sample.number) !== sample.hash) { sample.verdict = "reorged"; continue; }
              const reference = await readRange(sample.number);
              if (reference.error || reference.foreignHash) continue; // try again next poll
              sample.reference = reference.logs;
              sample.verdict = judge(sample);
            }
          }
        } catch (error) {
          if (!(error instanceof RpcError) || !["head-moved", "behind-head", "transient", "timeout", "rate-limited"].includes(error.kind)) throw error;
          retries.push(error.kind);
        }
        if (Date.now() - lastProgressAt >= 60_000) {
          const done = [...samples.values()].filter((sample) => sample.verdict);
          console.log(`[F7] elapsed=${Math.round((Date.now() - began) / 1_000)}s sampled=${samples.size} judged=${done.length} ` +
            `nonmatch=${done.filter((sample) => sample.verdict !== "match").length} reorgs=${reorgs.length} requests=${sent}`);
          lastProgressAt = Date.now();
        }
        const pending = [...samples.values()].some((sample) => !sample.verdict);
        if (Date.now() >= stopSamplingAt && !pending) break;
        if (Date.now() - began > (durationSeconds + 240) * 1_000) throw new Error("Timed out waiting for references");
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, config.pollIntervalMs - (Date.now() - pollStarted))));
      }
      expect(samples.size).toBeGreaterThan(0);
      expect([...samples.values()].every((sample) => sample.verdict)).toBe(true);
      status = "passed";
    } catch (error) {
      status = "failed";
      failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      const ordered = [...samples.values()].sort((a, b) => a.number < b.number ? -1 : 1);
      const verdicts: Partial<Record<Verdict, number>> = {};
      for (const sample of ordered) if (sample.verdict) verdicts[sample.verdict] = (verdicts[sample.verdict] ?? 0) + 1;
      const shortHeads = ordered.filter((sample) => sample.range.headSeen !== undefined && sample.range.headSeen < sample.number).length;
      const path = `data/f7-tip-mode.${config.chain}.${startedAt.replace(/[:.]/g, "-")}.json`;
      await mkdir("data", { recursive: true });
      await writeFile(path, JSON.stringify({
        stage: "F7", chain: config.chain, status, failure, startedAt, finishedAt: new Date().toISOString(),
        elapsedMs: Date.now() - began, durationSeconds, sent, requestLimit,
        blocks: ordered.length, verdicts, rangeHeadBelowBlock: shortHeads, reorgs, retries, stats: pool.stats(), samples: ordered,
      }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[F7] ${status}; ${sent}/${requestLimit} requests; verdicts=${JSON.stringify(verdicts)}; report: ${path}`);
    }
  }, (durationSeconds + 300) * 1_000);
});
