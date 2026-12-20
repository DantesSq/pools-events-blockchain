import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * ARBITRUM (One). About 0.3 s blocks, 288,000 a day.
 *
 * Read as D68 describes, like BASE: `headSockets` push the headers, and every `pollIntervalMs` one
 * range read from the first `block-logs` endpoint gives every reader the new blocks' logs. NEVER A
 * READ A BLOCK: that is 3.3 requests a second. NOT RUN LIVE YET (D83): the live settings below are
 * the user's go of 2026-12-20, wall-clock values taken from BASE, to be proven by a short run and
 * then a soak. Started as an import-only file (D79).
 *
 * `measured` blocks are PROBE OUTPUT (`bun --no-env-file src/tools/rpc-probe.ts ARBITRUM --per-minute=40`,
 * 2026-12-20 at head 535,112,618, nodies at 535,121,926, sentio at 535,132,158, from a laptop) — re-run it, do not hand-edit. Its address ladder
 * found no log to count: the probe's factory, Uniswap v2's, created no pair in those 10,000 blocks.
 * `roles` are the decision taken from those measurements and from the VPS's runs of the same day;
 * array order is preference for every role.
 *
 * `archive` HERE MEANS STATE FROM NITRO'S FIRST BLOCK (`stateHistoryFromBlock`, D80), not from block
 * 1, which no node serves. nodies and sentio were probed with that test. arb1, fastnode and drpc were probed
 * before it existed, with the test at block 1; direct reads of the same day show all three refuse
 * state at block 534,951,823, some 160,000 blocks back, so their `archive: false` stands.
 *
 * NOT USED: blockmachine, whose 60 requests a minute per IP are shared by every chain and already
 * carry ETH and Base. A read a block here would be 200 a minute.
 */
export const ARBITRUM: ChainConfig = {
  chain: "ARBITRUM",
  chainId: 42161,

  rpcs: [
    {
      // Carried the VPS's whole pool scan on 2026-12-20: 8,634 requests in 65 minutes, 2 errors,
      // ranges of 31,250 blocks where the probe's ladder stops at 10,000. 2 a second is about
      // that scan's pace, not a measured limit.
      url: "https://arb1.arbitrum.io/rpc",
      roles: ["logs", "block-logs", "state", "head"],
      maxRequestsPerSecond: 2,
      measured: {
        probedAt: "2026-12-20",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10000,
        maxLogsRangeBySparseTopic: 10000,
        maxLogsRangeByDenseTopic: 10000,
        maxMulticallCalls: 8000,
      },
    },
    {
      // Second for ranges: 3,569 of 3,579 answered in the VPS's recount. `block-logs` so that a
      // reorg window does not rest on arb1 alone, as drpc's 100 blocks cannot hold one: 1,310
      // blocks of every family's events came in one read on 2026-12-20 (978 logs, 0.87 MB). It
      // takes no batch, refused a 100-call multicall as too large and had no state 1,000 blocks back.
      url: "https://public-arb-mainnet.fastnode.io",
      roles: ["logs", "block-logs"],
      maxRequestsPerSecond: 1,
      measured: {
        probedAt: "2026-12-20",
        supportsBatch: false,
        archive: false,
        recentState: false,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10000,
        maxLogsRangeBySparseTopic: 10000,
        maxLogsRangeByDenseTopic: 10000,
        maxMulticallCalls: 0,
      },
    },
    {
      // First of the two with old state, which every pair count at a past block is read from,
      // head discovery's included. No `logs`: its plan serves 50 blocks a range. 1 a second is a
      // guess, not a measured limit; an import asks it for about a dozen reads.
      url: "https://arbitrum-one-public.nodies.app",
      roles: ["state"],
      maxRequestsPerSecond: 1,
      measured: {
        probedAt: "2026-12-20",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 50,
        maxLogsRangeBySparseTopic: 50,
        maxLogsRangeByDenseTopic: 50,
        maxMulticallCalls: 8000,
      },
    },
    {
      // Second with old state, so that those counts do not rest on nodies alone. No `logs`: the
      // probe's 500-block ranges got HTTP 429. 1 a second is a guess. UNKNOWN: Base asks this
      // operator from the same VPS, and whether its limit is counted per IP across chains.
      url: "https://arbitrum-one.rpc.sentio.xyz",
      roles: ["state"],
      maxRequestsPerSecond: 1,
      measured: {
        probedAt: "2026-12-20",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 100,
        maxLogsRangeBySparseTopic: 100,
        maxLogsRangeByDenseTopic: 100,
        maxMulticallCalls: 8000,
      },
    },
    {
      // No `logs`: its free plan serves 100 blocks a range. No `state`: it had none 1,000 blocks
      // back. On the VPS it read every block's logs in 1,952 of 1,959 requests.
      url: "https://arbitrum.drpc.org",
      roles: ["head", "block-logs"],
      measured: {
        probedAt: "2026-12-20",
        supportsBatch: true,
        archive: false,
        recentState: false,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 100,
        maxLogsRangeBySparseTopic: 100,
        maxLogsRangeByDenseTopic: 100,
        maxMulticallCalls: 8000,
      },
    },
  ],

  // In the VPS's 10-minute run of 2026-12-20 blockreq pushed 1,243 of 1,983 heads first and drpc
  // 922. In a minute from a laptop through `HeadSocket` the same day neither socket was lost: they
  // pushed 198 and 200 of 200 heads. NOT USED: publicnode's socket, which stalled for 29 s in the
  // VPS's run.
  headSockets: [
    { url: "wss://arbitrum-one-rpc.blockreq.com/v1/rpc/public", probedAt: "2026-12-20" },
    { url: "wss://arbitrum.drpc.org", probedAt: "2026-12-20" },
  ],

  // From a 10-minute run on the VPS on 2026-12-20: 1,983 heads over a socket.
  blockTimeMs: 300,
  // The user's rule: never one read a block, which no free endpoint here carries for a month. One
  // range read every 2 s, some 7 blocks each.
  pollIntervalMs: 2_000,

  // A DECISION, NOT A MEASUREMENT: 90 s and 45 s, by BASE's reasoning for one sequencer. No
  // reorg has been measured here. Not a size limit: 1,310 blocks of every family's events were
  // 775 logs and 0.67 MB in one read (2026-12-20).
  reorgDepth: 300,
  discoveryConfirmations: 150,
  // About 8 hours
  discoveryMaxLagBlocks: 100_000,
  // The four limits ETH leaves at their defaults, which count its 12 s blocks: about 10 s,
  // 5 minutes, 30 s and 30 minutes here, as on BASE.
  newPoolLagBlocks: 35,
  pairCountEveryBlocks: 1_000,
  discoverySlackBlocks: 100,
  v4ReplayLimitBlocks: 6_000,

  getLogs: {
    initialRange: 2_000,
    minUsefulRange: 1,
    // 1,310 blocks of every family's events were 775 and 978 logs, 0.67 and 0.87 MB, in one read
    // on a Sunday evening (2026-12-20), so 2,000 leaves room under viem's 10 MB answer limit on a
    // busy day. An import reads one factory's creation events and lifts it with `--max-range`.
    maxRange: 2_000,
    tipByBlockHash: true,
  },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    // 2026-12-20: every registered v2 router here answers `WETH()` with this address
    address: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    symbol: "WETH",
    decimals: 18,
  },

  // Nitro's first block. The 22,207,817 blocks before it are the earlier system's: nodes serve
  // their logs and no state. sentio's refusal of an older read names this block.
  stateHistoryFromBlock: 22_207_817n,

  // ~1 day of blocks
  stateRetentionBlocks: 288_000,

  // 5 minutes: a restart within it replays logs instead of reading every pool again.
  stateGapThresholdBlocks: 1_000,

  // One minute, well inside the gap threshold.
  checkpointIntervalBlocks: 200,
};
