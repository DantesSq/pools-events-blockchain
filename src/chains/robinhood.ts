import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * Robinhood Chain (Arbitrum Orbit, chain id 4663).
 *
 * `measured` blocks are PROBE OUTPUT (`bun --no-env-file src/tools/rpc-probe.ts ROBINHOOD`) —
 * re-run it, do not hand-edit. `roles` are the decision taken from those measurements; array
 * order is preference.
 *
 * What the probes (2026-09-22) showed, and why the roles look the way they do:
 *  - the official endpoint is the best log source by a wide margin: 10,000 blocks on ALL THREE
 *    filter shapes with the ladder EXHAUSTED — it never refused, so the real cap is unknown and
 *    at least 10,000. It is NOT archive, though: state below ~head-1000 is gone. So it serves
 *    logs and head, and snapshots have to come from somewhere else.
 *  - blockmachine is the only archive endpoint, and therefore the only way to read pinned state
 *    for a pool older than the pruning window, or to backfill from the v2 factory's block 8,928.
 *    Its log ranges below (1,000 / 100 / 2,000) are FLOOR values: every ladder stopped on
 *    "-32029 rate limit exceeded" rather than a range policy, even spaced to 2 requests/second.
 *    Re-probe it more slowly before trusting those numbers as caps.
 *  - blxrbdn answers head but returns HTTP 403 on every `eth_getLogs` ("Request forbidden by
 *    administrative rules"), and has no archive or head-1000 state.
 *  - publicnode demands a personal token for everything except head.
 *
 * BACKFILL THROUGHPUT, measured 2026-09-22 through the real RpcPool + LogSource: one week of
 * blocks (5,988,119 from the v2 factory's block 8,928) in 599 pages, 3,454 pairs, 24,826 blocks/s,
 * page latency p50 400ms / p95 421ms — the steadiest of the three chains configured here. Zero
 * errors, zero cooldowns, no range backoff: the official endpoint held 10,000-block pages across
 * all 1,198 requests on its own. At that rate the 69M blocks to head is ~46 minutes.
 *
 * TODO wss: `wss://robinhood-rpc.publicnode.com` exists and is deliberately NOT listed. The probe
 * only speaks HTTP, `createEndpointClient` only builds an `http` transport, and an unmeasured
 * endpoint must never reach a config. Supporting websockets means a webSocket transport plus a
 * probe that can measure one — then this entry joins with real `measured` values.
 */
export const ROBINHOOD: ChainConfig = {
  chain: "ROBINHOOD",
  chainId: 4663,

  rpcs: [
    {
      url: "https://rpc.mainnet.chain.robinhood.com",
      roles: ["logs", "block-logs", "head", "state"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        // the ladder ran out at its top rung without a refusal; the true cap is >= 10,000
        maxLogsRangeByAddress: 10_000,
        maxLogsRangeBySparseTopic: 10_000,
        maxLogsRangeByDenseTopic: 10_000,
      },
    },
    {
      url: "https://rpc-robinhood.blockmachine.io",
      roles: ["state", "logs", "block-logs"],
      // every ladder stopped on its rate limit at 2 requests/second, so hold it below that
      maxRequestsPerSecond: 1,
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 1_000,
        maxLogsRangeBySparseTopic: 100,
        maxLogsRangeByDenseTopic: 2_000,
      },
    },
    {
      url: "https://robinhood.rpc.blxrbdn.com",
      roles: ["head"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: false,
        recentState: false,
        supportsLogsByBlockHash: false,
        maxLogsRangeByAddress: 0,
        maxLogsRangeBySparseTopic: 0,
        maxLogsRangeByDenseTopic: 0,
      },
    },
    {
      url: "https://robinhood-rpc.publicnode.com",
      roles: ["head"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: false,
        recentState: false,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 0,
        maxLogsRangeBySparseTopic: 0,
        maxLogsRangeByDenseTopic: 0,
      },
    },
  ],

  // MEASURED 2026-09-22 over 100,000 blocks at head 69,249,316. Orbit chains produce a block per
  // transaction batch, so this is an average and not a slot — re-measure rather than assume.
  blockTimeMs: 101,

  // NOT the block time. A cycle every 101ms would spend the whole budget on empty polls; ~10
  // blocks is still a fraction of a second behind head.
  pollIntervalMs: 1_000,

  // A DECISION, not a measurement, and the shortest of the three chains in TIME: 64 blocks is
  // ~6.5s here. Orbit's sequencer does not reorg its own soft confirmations in practice, and
  // reorgDepth is also the undo journal's depth and costs ~1 header fetch per block per page
  // during catch-up — at 101ms blocks a time-equivalent horizon would be thousands of requests.
  reorgDepth: 64,
  discoveryConfirmations: 32,

  // A ceiling for the adaptive range; the STARTING range comes from each endpoint's `measured`
  // values. The official endpoint never refused 10,000, which is also this repo's ETH ceiling.
  getLogs: { initialRange: 500, minUsefulRange: 1, maxRange: 10_000 },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    // verified 2026-09-22: symbol() == "WETH", decimals() == 18, and Uniswap's ROBINHOOD Router02
    // reports it as WETH() (see pools/v2/protocols/uniswap/chains/robinhood.ts)
    address: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
    symbol: "WETH",
    decimals: 18,
  },

  // ~1 day of blocks — large only because blocks are 101ms apart
  stateRetentionBlocks: 855_000,

  // Provisional repair-policy trigger, independent of undo retention.
  stateGapThresholdBlocks: 64,
};
