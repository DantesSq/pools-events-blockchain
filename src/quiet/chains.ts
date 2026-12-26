import { getChainConfig } from "@/chains";
import type { ChainConfig } from "@/chains/types";
import { HEAD_TTL_MS } from "@/redis/contract";
import type { NormalizedChain } from "@/types/chains";
import { MAX_BLOCKS_AWAITING_AUDIT } from "./interval-read";

/**
 * How a quiet chain is read by `src/quiet/main.ts`; the chain itself (endpoints, contracts, block
 * settings) stays in `src/chains/<chain>.ts`, which the per-block runner reads too.
 *
 * `pollIntervalMs`: one read this often, covering every block since the last. A log is never
 * skipped, only seen up to this much later. Requests do not fall in proportion: a read costs one
 * header per block it covers, plus the head's confirmation and the logs of the few blocks whose
 * bloom shows an event.
 *
 * `auditEvery`: every this many reads, one range read checks that no block judged empty by its
 * bloom held a log (`IntervalRead`).
 *
 * A CHAIN IS LISTED ONLY AFTER ITS BLOOMS WERE CHECKED on every head endpoint: each log of the
 * tracker's events over a long window must be in its block's bloom. Checked 2026-12-26 for the
 * three below (PLAN.md D99).
 */
export type QuietChain = Readonly<{ pollIntervalMs: number; auditEvery: number }>;

export const QUIET_CHAINS: Partial<Record<NormalizedChain, QuietChain>> = {
  // 5 blocks a read on each
  CHZ: { pollIntervalMs: 15_000, auditEvery: 40 },
  MANTLE: { pollIntervalMs: 10_000, auditEvery: 60 },
  KUB: { pollIntervalMs: 15_000, auditEvery: 40 },
};

/** A failed read is tried again this soon, not an interval later. */
export const QUIET_RETRY_MS = 2_000;

/**
 * A head record in Redis lives `HEAD_TTL_MS`; a reader must see a new one before the old expires
 * even when one read fails and is tried again.
 */
export const MAX_QUIET_INTERVAL_MS = HEAD_TTL_MS / 3;

/**
 * The most blocks a run can have judged by bloom with no audit yet to confirm them: the list an
 * audit that keeps failing may hold, and the reads of one more wait for the next.
 */
export function unauditedBlocksAtMost(config: Pick<ChainConfig, "blockTimeMs">, quiet: QuietChain): number {
  return MAX_BLOCKS_AWAITING_AUDIT + quiet.auditEvery * Math.ceil(quiet.pollIntervalMs / config.blockTimeMs);
}

export function quietChain(chain: string): { config: ChainConfig; quiet: QuietChain } {
  const config = getChainConfig(chain);
  const quiet = QUIET_CHAINS[config.chain];
  if (!quiet) throw new Error(`${chain} is not a quiet chain — listed: ${Object.keys(QUIET_CHAINS).join(", ")}`);
  checkQuietChain(config, quiet);
  return { config, quiet };
}

export function checkQuietChain(config: ChainConfig, quiet: QuietChain): void {
  const { chain, blockTimeMs, reorgDepth } = config;
  if (config.headSockets) throw new Error(`${chain} has head sockets: it is read by src/main.ts`);
  if (!Number.isSafeInteger(quiet.pollIntervalMs) || quiet.pollIntervalMs < blockTimeMs || quiet.pollIntervalMs > MAX_QUIET_INTERVAL_MS) {
    throw new Error(`${chain}: a quiet chain is read every ${blockTimeMs} to ${MAX_QUIET_INTERVAL_MS} ms, not every ${quiet.pollIntervalMs}`);
  }
  // a read covers the blocks of one interval, and of two when one read failed: both must stay inside the head journal
  if (2 * quiet.pollIntervalMs / blockTimeMs >= reorgDepth) {
    throw new Error(`${chain}: two intervals of ${quiet.pollIntervalMs} ms are more blocks than the reorg window of ${reorgDepth}`);
  }
  if (!config.rpcs.some(({ roles, measured }) => roles.includes("block-logs") && measured.supportsLogsByBlockHash)) {
    throw new Error(`${chain}: no endpoint serves a block's logs by its hash`);
  }
}
