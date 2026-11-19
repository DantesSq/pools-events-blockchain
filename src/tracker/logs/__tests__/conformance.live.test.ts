import { describe, expect, it } from "bun:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { HeadTracker } from "../head-tracker";
import { RangeLogSource } from "../source";
import type { BlockHeader, HeadUpdate, LogPage } from "../types";

const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;
const durationSeconds = Number(process.env.TRACKER_CONFORMANCE_SECONDS ?? "1800");
const rereadLag = 6n;
type Sample = { number: bigint; hash: string; logs: string[]; verified: boolean };

function fingerprint(log: LogPage["logs"][number]): string {
  return JSON.stringify({ address: log.address.toLowerCase(), blockHash: log.blockHash, blockNumber: log.blockNumber.toString(), transactionHash: log.transactionHash, transactionIndex: log.transactionIndex, logIndex: log.logIndex, topics: log.topics, data: log.data, removed: log.removed });
}

maybe("range polling conformance — live", () => {
  it("matches near-head pages against later range rereads", async () => {
    expect(Number.isSafeInteger(durationSeconds) && durationSeconds >= 24 && durationSeconds <= 3_600).toBe(true);
    const startedAt = new Date().toISOString();
    const began = Date.now();
    const requestLimit = 2_000;
    let sent = 0;
    const report = {
      chain: ETHEREUM.chain, stage: "3c", startedAt, durationSeconds, requestLimit,
      status: "running", failure: undefined as string | undefined,
      batchEvidence: undefined as string | undefined,
      updates: [] as { kind: HeadUpdate["kind"]; head: bigint; observed?: bigint; depth?: number }[],
      retries: [] as { at: string; kind: string }[],
      rejectedPages: [] as { from: bigint; to: bigint }[],
      reorgs: [] as { previous: bigint; head: bigint; ancestor: bigint; depth: number }[],
      rereads: [] as { from: bigint; to: bigint; logs: number }[],
      boundaryChanges: [] as { block: bigint; previousHash: string; currentHash: string }[],
    };
    const config = { ...ETHEREUM, rpcs: ETHEREUM.rpcs.map((rpc) => ({ ...rpc, measured: { ...rpc.measured } })) };
    const evidenceFiles = (await readdir("data")).filter((name) => /^rpc-probe\.ETH\.[\dTZ-]+\.json$/.test(name)).sort();
    const evidenceName = evidenceFiles.at(-1);
    if (evidenceName) {
      const evidence = JSON.parse(await readFile(`data/${evidenceName}`, "utf8")) as {
        chain: string; status?: string; measuredAt: string; reports: { url: string; supportsBatch?: boolean }[];
      };
      if (evidence.chain === config.chain && evidence.status === "passed" && Date.now() - Date.parse(evidence.measuredAt) < 86_400_000) {
        report.batchEvidence = `data/${evidenceName}`;
        for (const rpc of config.rpcs) rpc.measured.supportsBatch = evidence.reports.find((entry) => entry.url === rpc.url)?.supportsBatch;
      }
    }
    const pool = createRpcPool({
      config,
      createClient: (url, instrument, measured) => createEndpointClient(url, {
        supportsBatch: measured.supportsBatch === true,
        instrument: (method, send) => instrument(method, () => {
          if (sent >= requestLimit || Date.now() - began > (durationSeconds + 180) * 1_000) {
            throw new RpcError("Conformance budget exhausted", { method, knownKind: "execution" });
          }
          sent += 1;
          return send();
        }),
      }),
    });
    const tracker = new HeadTracker({ pool, config });
    const source = new RangeLogSource({ pool, config });
    const samples = new Map<bigint, Sample>();
    let anchor: BlockHeader | undefined;
    let lastProcessed: bigint | undefined;
    let lastVerified: bigint | undefined;
    let finalBlock: bigint | undefined;
    let lastProgressAt = 0;
    const finishObservingAt = began + durationSeconds * 1_000;

    async function canonical(number: bigint): Promise<string> {
      return pool.use({ role: "head" }, async (client) => {
        const block = await client.getBlock({ blockNumber: number });
        expect(block.number).toBe(number);
        return block.hash;
      });
    }

    try {
      while (true) {
        const pollStarted = Date.now();
        try {
          const update = await tracker.poll();
          report.updates.push({ kind: update.kind, head: update.head.number, observed: "observed" in update ? update.observed.number : undefined, depth: update.kind === "reorg" ? update.removed.length : undefined });
          if (update.kind === "initialized") {
            anchor = update.head;
            lastProcessed = anchor.number;
            lastVerified = anchor.number;
          } else if (update.kind === "recovery-required") {
            throw new Error("Journal recovery required during conformance");
          } else if (update.kind === "reorg") {
            report.reorgs.push({ previous: update.previous.number, head: update.head.number, ancestor: update.ancestor.number, depth: update.removed.length });
            if (update.ancestor.number < anchor!.number) throw new Error("Reorg crossed the observation anchor");
            // Process rollback before considering whether the new head is higher or lower.
            for (const number of samples.keys()) if (number > update.ancestor.number) samples.delete(number);
            lastProcessed = lastProcessed! < update.ancestor.number ? lastProcessed! : update.ancestor.number;
            lastVerified = lastVerified! < update.ancestor.number ? lastVerified! : update.ancestor.number;
          }

          if (update.kind !== "pending-confirmation" && update.kind !== "behind") {
            const head = update.head.number;
            if (Date.now() >= finishObservingAt && finalBlock === undefined) finalBlock = lastProcessed;
            const through = finalBlock !== undefined && finalBlock < head ? finalBlock : head;
            const journal = new Map(tracker.headers().map((header) => [header.number, header.hash]));
            if (lastProcessed! < through) {
              let next = lastProcessed! + 1n;
              while (next <= through) {
                const page = await source.page({ streamId: "conformance:tip", shape: "dense-topic", event: UNIV2_SYNC_EVENT, fromBlock: next, toBlock: through });
                next = page.to + 1n;
                if (page.logs.some((log) => journal.has(log.blockNumber) && journal.get(log.blockNumber) !== log.blockHash)) {
                  report.rejectedPages.push({ from: page.from, to: page.to });
                  break;
                }
                for (let number = page.from; number <= page.to; number++) {
                  const hash = journal.get(number);
                  if (!hash) throw new Error("Near-head page fell outside the verification journal");
                  const logs = page.logs.filter((log) => log.blockNumber === number);
                  expect(logs.every((log) => !log.removed)).toBe(true);
                  expect(new Set(logs.map((log) => log.logIndex)).size).toBe(logs.length);
                  samples.set(number, { number, hash, logs: logs.map(fingerprint).sort(), verified: false });
                }
                lastProcessed = page.to;
              }
            }

            const stableThrough = head - rereadLag < lastProcessed! ? head - rereadLag : lastProcessed!;
            if (lastVerified! < stableThrough) {
              let next = lastVerified! + 1n;
              while (next <= stableThrough) {
                const page = await source.page({ streamId: "conformance:reread", shape: "dense-topic", event: UNIV2_SYNC_EVENT, fromBlock: next, toBlock: stableThrough });
                next = page.to + 1n;
                const firstHash = await canonical(page.from);
                const lastHash = page.to === page.from ? firstHash : await canonical(page.to);
                const first = samples.get(page.from)!;
                const last = samples.get(page.to)!;
                if (firstHash !== first.hash || lastHash !== last.hash) {
                  report.boundaryChanges.push({ block: firstHash !== first.hash ? page.from : page.to, previousHash: firstHash !== first.hash ? first.hash : last.hash, currentHash: firstHash !== first.hash ? firstHash : lastHash });
                  break;
                }
                for (let number = page.from; number <= page.to; number++) {
                  const sample = samples.get(number)!;
                  const later = page.logs.filter((log) => log.blockNumber === number);
                  expect(later.every((log) => log.blockHash === sample.hash)).toBe(true);
                  expect(later.map(fingerprint).sort()).toEqual(sample.logs);
                }
                if (await canonical(page.to) !== lastHash) {
                  report.boundaryChanges.push({ block: page.to, previousHash: lastHash, currentHash: await canonical(page.to) });
                  break;
                }
                for (let number = page.from; number <= page.to; number++) samples.get(number)!.verified = true;
                report.rereads.push({ from: page.from, to: page.to, logs: page.logs.length });
                lastVerified = page.to;
              }
            }
          }
        } catch (error) {
          if (!(error instanceof RpcError) || !["head-moved", "behind-head", "transient", "timeout", "rate-limited"].includes(error.kind)) throw error;
          report.retries.push({ at: new Date().toISOString(), kind: error.kind });
        }

        if (Date.now() - lastProgressAt >= 60_000) {
          console.log(`[3c] elapsed=${Math.round((Date.now() - began) / 1_000)}s blocks=${samples.size} verified=${[...samples.values()].filter((sample) => sample.verified).length} reorgs=${report.reorgs.length} retries=${report.retries.length} requests=${sent}`);
          lastProgressAt = Date.now();
        }
        if (finalBlock !== undefined && lastVerified === finalBlock) break;
        if (Date.now() - began > (durationSeconds + 150) * 1_000) throw new Error("Timed out waiting for later rereads");
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, config.pollIntervalMs - (Date.now() - pollStarted))));
      }
      expect(samples.size).toBeGreaterThan(0);
      expect([...samples.values()].every((sample) => sample.verified)).toBe(true);
      expect([...samples.values()].some((sample) => sample.logs.length > 0)).toBe(true);
      report.status = "passed";
    } catch (error) {
      report.status = "failed";
      report.failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      const path = `data/3c-conformance.${config.chain}.${startedAt.replace(/[:.]/g, "-")}.json`;
      const ordered = [...samples.values()].sort((a, b) => a.number < b.number ? -1 : 1);
      await mkdir("data", { recursive: true });
      await writeFile(path, JSON.stringify({ ...report, finishedAt: new Date().toISOString(), elapsedMs: Date.now() - began, sent, anchor, finalBlock, lastProcessed, lastVerified, stats: pool.stats(), blocks: ordered.length, verifiedBlocks: ordered.filter((sample) => sample.verified).length, samples: ordered }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[3c] ${report.status}; ${sent}/${requestLimit} requests; report: ${path}`);
    }
  }, (durationSeconds + 240) * 1_000);
});
