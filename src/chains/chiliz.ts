import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * CHZ (Chiliz Chain). 3 s blocks.
 *
 * A QUIET CHAIN: the whole chain had 38 v2 `Sync` logs in 10,000 blocks (2026-12-25). It is read
 * as ETH is, every block on its own: a head poll, then that block's logs by its hash. NOT RUN ON
 * THE VPS YET.
 *
 * NO `headSockets`, NOT EVEN AN EMPTY LIST. D68's range read takes the last block WITH A LOG as the
 * head, which holds on BASE, where every block has one. Here most blocks have none: in a run of
 * 2026-12-25 with the empty list the cursor stood at one block for 22 cycles (66 s) while the chain
 * made 22 blocks. A reorg window without a log (3.2 minutes) is an error to that read, so each
 * cycle after it fails until a log comes (READ FROM `tip-read.ts`, NOT SEEN: the run was stopped
 * after 3 minutes).
 *
 * `measured` blocks are PROBE OUTPUT (`bun --no-env-file src/tools/rpc-probe.ts CHZ --per-minute=60`,
 * and `--per-minute=30 https://rpc.chiliz.com` for the first entry; 2026-12-25 at head 40,484,173,
 * from a laptop) — re-run it, do not hand-edit. Its multicall ladder stops at 500 on every endpoint
 * because the probe's factory, Kayen v2's, has 515 pairs: 500 is what was asked, not a cap.
 * `roles` are the decision taken from those measurements; array order is preference for every role.
 *
 * Why the roles look the way they do:
 *  - rpc.chiliz.com, the chain's own, and ankr each serve everything, so no role rests on one
 *    operator. Neither publishes a rate limit; a block costs 3 requests (MEASURED 2026-12-25: the
 *    head and that block's logs from the first, the head's confirmation from the second).
 *    Eight `eth_blockNumber` took 69–149 ms on the first and 39–122 ms on the second.
 *  - publicnode gives heads only. It refuses a log filter without an address ("-32701 Please
 *    specify an address") and any state at a past block, 1,000 blocks back included ("-32602
 *    Archive requests require a personal token"), and the state steps read pinned to a block.
 *
 * NOT USED:
 *  - 88888.rpc.thirdweb.com answered "-32005 Rate limit exceeded" during the probe at one request
 *    a second, to every topic filter and every multicall;
 *  - chiliz.drpc.org: HTTP 404.
 */
export const CHILIZ: ChainConfig = {
  chain: "CHZ",
  chainId: 88888,

  rpcs: [
    {
      url: "https://rpc.chiliz.com",
      roles: ["logs", "block-logs", "state", "head"],
      measured: {
        probedAt: "2026-12-25",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10000,
        maxLogsRangeBySparseTopic: 10000,
        maxLogsRangeByDenseTopic: 10000,
        maxMulticallCalls: 500,
      },
    },
    {
      url: "https://rpc.ankr.com/chiliz",
      roles: ["logs", "block-logs", "state", "head"],
      measured: {
        probedAt: "2026-12-25",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 1000,
        maxLogsRangeBySparseTopic: 1000,
        maxLogsRangeByDenseTopic: 1000,
        maxMulticallCalls: 500,
      },
    },
    {
      url: "https://chiliz.publicnode.com",
      roles: ["head"],
      measured: {
        probedAt: "2026-12-25",
        supportsBatch: true,
        archive: false,
        recentState: false,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10000,
        maxLogsRangeBySparseTopic: 1,
        maxLogsRangeByDenseTopic: 1,
        maxMulticallCalls: 500,
      },
    },
  ],

  // MEASURED 2026-12-25: 30,000 s between two blocks 10,000 apart, so the slots are fixed.
  blockTimeMs: 3_000,
  pollIntervalMs: 3_000,
  // A head was 1 s old on all three endpoints when asked (2026-12-25).
  headPollDelayMs: 1_000,

  // A DECISION, NOT A MEASUREMENT: 3.2 minutes and 1.6 minutes, ETH's block counts. No reorg has
  // been measured here.
  reorgDepth: 64,
  discoveryConfirmations: 32,
  // About 8 hours
  discoveryMaxLagBlocks: 10_000,

  getLogs: { initialRange: 500, minUsefulRange: 1, maxRange: 10_000, tipByBlockHash: true },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    // 2026-12-25: `symbol()` and `decimals()` read from it, and Kayen's v2 router answers `WETH()`
    // and its v3 periphery `WETH9()` with this address
    address: "0x677F7e16C7Dd57be1D4C8aD1244883214953DC47",
    symbol: "wCHZ",
    decimals: 18,
  },

  // ~1 day of blocks
  stateRetentionBlocks: 28_800,

  // 5 minutes: a restart within it replays logs instead of reading every pool again.
  stateGapThresholdBlocks: 100,

  // One minute. The three kept span 60 blocks, just inside `reorgDepth`.
  checkpointIntervalBlocks: 20,
};
