import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * Ethereum mainnet.
 *
 * `measured` blocks are PROBE OUTPUT (`bun src/tools/rpc-probe.ts ETH`) — re-run it, do not
 * hand-edit. `roles` are the decision taken from those measurements; array order is preference
 * for every role (state reads take turns from it, `providers/pool.ts`).
 *
 * The order comes from latency measured on the VPS (`providers/__tests__/*-latency.live.test.ts`):
 *  - head, 2026-12-04: publicnode answered all 60 reads, the slowest in 471 ms; mevblocker timed
 *    out once and answered twice after 15 and 33 s; drpc answered 70–80% with a 429.
 *  - logs, 2026-12-04: mevblocker stays first for its long ranges, though about 10% of its reads by
 *    hash never answered; blastapi answered 116 of 120, all but one within 300 ms; drpc 40–60% 429s.
 *  - state, 2026-12-03: see D48 in PLAN.md.
 *  - confirming a block and its logs by hash, 2026-12-16 (D66), 145 blocks asked the moment they
 *    were pushed: blockmachine had every block and its logs at the first try, in about 50 ms each;
 *    blockreq 140 blocks and 144 logs, in about 350 ms. mevblocker, which did both until then, timed
 *    out 20 times in 155 blocks, so it keeps its long ranges and state, and `head` only behind those
 *    two: they promise recent blocks only, and drpc alone often refuses.
 *  - blockmachine and blockreq are free and keyless, with no stated daily limit, and serve only the
 *    last 10,000 and 1,024 blocks: never `logs` or archive reads.
 *
 * What the probes (2026-09-19, 2026-09-20) showed, and why the roles look the way they do:
 *  - mevblocker is the ONLY free endpoint with a usable log range: 10k blocks, address-filtered
 *    or topic-only. Its 500 for `Sync` is the 10k-RESULT cap, not a range cap. It is therefore a
 *    single point of failure for backfills — a keyed endpoint should join it before production.
 *  - drpc and blastapi are archive and reliable for state, but cap `eth_getLogs` at 10 blocks on
 *    the free tier. Those short ranges remain usable for following head with explicit range polling.
 *  - publicnode demands a token for anything older than a few blocks — state at head-1000 and
 *    log windows reaching back 100+ blocks are refused (-32602). Head tracking only.
 *  - DROPPED: rpc.flashbots.net (504 on historical state; its log backend lags head and rejects
 *    head-100 as "beyond current head") and eth.meowrpc.com (HTTP 429 on the first request).
 *  - DROPPED 2026-12-04: 1rpc.io/eth (no archive, no logs by block hash; its 256-call state pages
 *    took 7 s at the median with 45% failing; its head reads took 3.7–7 s at the median, and 19
 *    of 60 failed).
 *  - NOT ADDED 2026-12-16, of chainlist's 43 other keyless endpoints: tenderly and thirdweb (429 on
 *    the VPS within two blocks), thyme (5 units a second, a log read costs 4), nodeflare (served
 *    10,000 blocks by topic, then refused every `eth_getLogs` within the hour).
 */
export const ETHEREUM: ChainConfig = {
  chain: "ETH",
  chainId: 1,

  rpcs: [
    {
      url: "https://ethereum-rpc.publicnode.com",
      roles: ["head"],
      measured: {
        probedAt: "2026-09-20",
        supportsBatch: true,
        archive: false,
        recentState: false,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10,
        maxLogsRangeBySparseTopic: 1,
        maxLogsRangeByDenseTopic: 1,
      },
    },
    {
      url: "https://rpc-eth.blockmachine.io",
      roles: ["head", "block-logs"],
      measured: {
        probedAt: "2026-12-16",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 5_000,
        maxLogsRangeBySparseTopic: 5_000,
        maxLogsRangeByDenseTopic: 1_000,
        maxMulticallCalls: 1_000,
      },
    },
    {
      url: "https://ethereum-rpc.blockreq.com/v1/rpc/public",
      roles: ["head", "block-logs"],
      measured: {
        probedAt: "2026-12-16",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 500,
        maxLogsRangeBySparseTopic: 500,
        maxLogsRangeByDenseTopic: 500,
        maxMulticallCalls: 4_000,
      },
    },
    {
      url: "https://rpc.mevblocker.io",
      roles: ["logs", "state", "head"],
      measured: {
        probedAt: "2026-09-20",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10_000,
        maxLogsRangeBySparseTopic: 10_000,
        maxLogsRangeByDenseTopic: 500,
      },
    },
    {
      url: "https://eth-mainnet.public.blastapi.io",
      roles: ["state", "logs", "block-logs"],
      measured: {
        probedAt: "2026-09-20",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10,
        maxLogsRangeBySparseTopic: 10,
        maxLogsRangeByDenseTopic: 10,
      },
    },
    {
      url: "https://eth.drpc.org",
      roles: ["state", "head", "logs", "block-logs"],
      measured: {
        probedAt: "2026-09-20",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10,
        maxLogsRangeBySparseTopic: 10,
        maxLogsRangeByDenseTopic: 10,
      },
    },
  ],

  blockTimeMs: 12_000,
  pollIntervalMs: 12_000,
  // PROVISIONAL (D51): when a block reaches the endpoints after its slot starts is not measured;
  // the runner's `head-age` timing shows how often 4 s was too early.
  headPollDelayMs: 4_000,

  // Two epochs — the finality horizon, past which a rollback cannot happen at all.
  reorgDepth: 64,
  discoveryConfirmations: 32,
  // About 1.4 days of blocks: a catch-up the runner finishes in a few range pages.
  discoveryMaxLagBlocks: 10_000,

  // A ceiling for the adaptive range; the STARTING range comes from each endpoint's `measured` values.
  getLogs: { initialRange: 500, minUsefulRange: 1, maxRange: 10_000, tipByBlockHash: true },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    symbol: "WETH",
    decimals: 18,
  },

  // ~1 day of blocks
  stateRetentionBlocks: 7_200,

  // Provisional repair-policy trigger, independent of undo retention.
  stateGapThresholdBlocks: 64,

  // Well inside the gap threshold, so a quick restart replays from its checkpoint instead of re-reading.
  checkpointIntervalBlocks: 25,
};
