import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * POLYGON (PoS). About 1.5 s blocks.
 *
 * Read as D68 describes, like BASE: `headSockets` push the headers, and every `pollIntervalMs` one
 * range read from the first `block-logs` endpoint gives every reader the new blocks' logs. NOT RUN
 * LIVE YET (D83): the live settings below are the user's go of 2026-12-20, wall-clock values taken
 * from BASE, to be proven by a short run and then a soak. Started as an import-only file (D78).
 *
 * `measured` blocks are PROBE OUTPUT (`bun --no-env-file src/tools/rpc-probe.ts POLYGON --per-minute=40`,
 * 2026-12-20 at head 99,377,944, from a laptop) — re-run it, do not hand-edit. Its address ladder
 * found no log to count: the probe's factory, Uniswap v2's, created no pair in those 10,000 blocks.
 * `roles` are the decision taken from those measurements and from the VPS's runs of the same day;
 * array order is preference for every role. What the VPS measured for the live settings is in D78.
 *
 * NOT USED: blockmachine, whose 60 requests a minute per IP are shared by every chain and already
 * carry ETH and Base.
 */
export const POLYGON: ChainConfig = {
  chain: "POLYGON",
  chainId: 137,

  rpcs: [
    {
      // Carried the VPS's whole pool scan on 2026-12-20: 9,417 requests of 10,000-block ranges,
      // none refused for pace. 4 a second is about that scan's pace, not a measured limit.
      url: "https://rpc-mainnet.matic.quiknode.pro",
      roles: ["logs", "block-logs", "state", "head"],
      maxRequestsPerSecond: 4,
      measured: {
        probedAt: "2026-12-20",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10000,
        maxLogsRangeBySparseTopic: 10000,
        maxLogsRangeByDenseTopic: 5000,
        maxMulticallCalls: 8000,
      },
    },
    {
      // No `logs`: its free plan serves 100 blocks a range, so a history page would be a hundred.
      url: "https://polygon.drpc.org",
      roles: ["state", "head", "block-logs"],
      measured: {
        probedAt: "2026-12-20",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 100,
        maxLogsRangeBySparseTopic: 100,
        maxLogsRangeByDenseTopic: 100,
        // HAND-SET, NOT PROBE OUTPUT (D83): the probe said 8,000, but it counts a refused call as
        // served. On the VPS (2026-12-20) 2,000 `getReserves` of the registry's pairs answered in
        // 0.9 s, while 4,000 and 7,508 were refused whole with "out of gas".
        maxMulticallCalls: 1000,
      },
    },
    {
      // Second for ranges. Each request lands on another backend: the VPS's recount of the same
      // day logged 131 refusals from backends that cap at 500 blocks, where the probe's got
      // 10,000. `block-logs` so that a reorg window does not rest on quiknode alone, as drpc's
      // 100 blocks cannot hold one: 264 blocks of every family's events, under that cap, came in
      // one read on 2026-12-20 (684 logs, 0.54 MB; one backend). No old state, so no `state`.
      url: "https://poly.api.pocket.network",
      roles: ["logs", "block-logs"],
      maxRequestsPerSecond: 1,
      measured: {
        probedAt: "2026-12-20",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10000,
        maxLogsRangeBySparseTopic: 10000,
        maxLogsRangeByDenseTopic: 5000,
        maxMulticallCalls: 8000,
      },
    },
  ],

  // In the VPS's 10-minute run of 2026-12-20 publicnode pushed every one of 392 heads first, with
  // blockreq 0.1 s and drpc 0.14 s behind at the median. In a minute from a laptop through
  // `HeadSocket` the same day no socket was lost: they pushed 41, 40 and 40 of 41 heads.
  headSockets: [
    { url: "wss://polygon-bor-rpc.publicnode.com", probedAt: "2026-12-20" },
    { url: "wss://polygon-bor-rpc.blockreq.com/v1/rpc/public", probedAt: "2026-12-20" },
    { url: "wss://polygon.drpc.org", probedAt: "2026-12-20" },
  ],

  // From two 10-minute runs on the VPS on 2026-12-20: 392 heads over a socket, 399 block reads.
  blockTimeMs: 1_500,
  // One range read every 2 s, as on BASE and ARBITRUM: 43,200 a day, a block or two each.
  pollIntervalMs: 2_000,

  // A DECISION, NOT A MEASUREMENT: 6.4 minutes and 3.2 minutes. No reorg has been measured here.
  reorgDepth: 256,
  discoveryConfirmations: 128,
  // About 8 hours
  discoveryMaxLagBlocks: 20_000,
  // The four limits ETH leaves at their defaults, which count its 12 s blocks: about 10 s,
  // 5 minutes, 30 s and 30 minutes here, as on BASE.
  newPoolLagBlocks: 7,
  pairCountEveryBlocks: 200,
  discoverySlackBlocks: 20,
  v4ReplayLimitBlocks: 1_200,

  getLogs: {
    initialRange: 500,
    minUsefulRange: 1,
    // 264 blocks of every family's events were 875 and 684 logs, 0.70 and 0.54 MB, in one read on
    // a Sunday evening (2026-12-20), so 500 leaves room under viem's 10 MB answer limit on a busy
    // day. An import reads one factory's creation events and lifts it with `--max-range`.
    maxRange: 500,
    tipByBlockHash: true,
  },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    // 2026-12-20: every registered v2 router here answers `WETH()` with this address
    address: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
    symbol: "WPOL",
    decimals: 18,
  },

  // ~1 day of blocks
  stateRetentionBlocks: 57_600,

  // 5 minutes: a restart within it replays logs instead of reading every pool again.
  stateGapThresholdBlocks: 200,

  // One minute, well inside the gap threshold. The three kept span 120 blocks, less than
  // `reorgDepth`: a restart after a deeper reorg finds none canonical and reads every pool again.
  checkpointIntervalBlocks: 40,
};
