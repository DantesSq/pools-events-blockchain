import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * MANTLE. 2 s blocks.
 *
 * A QUIET CHAIN, read as ETH and CHZ are, every block on its own: a head poll, then that block's
 * logs by its hash. NO `headSockets`, NOT EVEN AN EMPTY LIST (see `chiliz.ts`): on 2026-12-25 only
 * 125 of 3,000 blocks held a v3 pool log of ANY factory, and the longest run without one was 314
 * blocks, 10 minutes, where D68's range read needs a log in every window. NOT RUN ON THE VPS YET.
 *
 * `measured` blocks are PROBE OUTPUT, but not `rpc-probe.ts`'s own run: that tool aims at a
 * registered v2 deployment and Mantle has none. The same `probeEndpoint` was aimed at FusionX's v2
 * factory 0xE5020961fA51ffd3662CDf307dEf18F9a87Cce7c (355 pairs) by a scratch script, at 60
 * requests a minute, 2026-12-25 at head 105,048,158, from a laptop. Re-measure, do not hand-edit.
 * The multicall ladder (`getReserves`) stopped at 500 with "out of gas" on all three, hence 250.
 * A page of 500 `ticks()` reads was served by tenderly and rpc.mantle.xyz, so the cap is that
 * page's and may be lower than the endpoints allow; why it ran out of gas was not found.
 * `roles` are the decision taken from those measurements; array order is preference for every role.
 *
 * Why the roles and the order look the way they do (`latest` asked 4 times a second for 16 s):
 *  - publicnode first: a new block was there 0.79–0.90 s after its timestamp and a request took
 *    61 ms. It gives the head and one block's logs by hash, which it serves with topics and no
 *    address. It refuses a RANGE without an address ("-32701 Please specify an address") and state
 *    10,000 blocks back ("-32602 Archive requests require a personal token").
 *  - tenderly's keyless gateway second: a new block 0.02–0.13 s after its timestamp, 46 ms a
 *    request, so the head's confirmation is there when asked. Log ranges to 5,000 blocks. It has
 *    no state from before Mantle's move to the OP Stack, which nothing here reads.
 *  - rpc.mantle.xyz, the chain's own, last: it serves everything, state from block 1 included,
 *    but a new block took 1.2–1.7 s to appear and a request 241 ms.
 * A block costs 3 requests on this order: 2 to publicnode, 1 to tenderly.
 *
 * NOT USED:
 *  - mantle.drpc.org: every `getLogs` of the probe ended in "Request timeout on the free plan".
 *    ETH, Polygon and Arbitrum already lean on drpc from the same VPS (D91);
 *  - rpc.ankr.com/mantle, mantle-public.nodies.app: HTTP errors; mantle-mainnet.public.blastapi.io:
 *    "Missing or invalid parameters"; 1rpc.io/mantle and mantle.api.onfinality.io/public answered
 *    the chain id and failed the next request.
 */
export const MANTLE: ChainConfig = {
  chain: "MANTLE",
  chainId: 5000,

  rpcs: [
    {
      url: "https://mantle-rpc.publicnode.com",
      roles: ["block-logs", "head"],
      measured: {
        probedAt: "2026-12-25",
        supportsBatch: true,
        archive: false,
        recentState: false,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10000,
        maxLogsRangeBySparseTopic: 1,
        maxLogsRangeByDenseTopic: 1,
        maxMulticallCalls: 250,
      },
    },
    {
      url: "https://mantle.gateway.tenderly.co",
      roles: ["logs", "block-logs", "state", "head"],
      measured: {
        probedAt: "2026-12-25",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 5000,
        maxLogsRangeBySparseTopic: 5000,
        maxLogsRangeByDenseTopic: 5000,
        maxMulticallCalls: 250,
      },
    },
    {
      url: "https://rpc.mantle.xyz",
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
        maxMulticallCalls: 250,
      },
    },
  ],

  // MEASURED 2026-12-25: 200,000 s between two blocks 100,000 apart, so the slots are fixed.
  blockTimeMs: 2_000,
  pollIntervalMs: 2_000,
  // The first endpoint had a new block 0.9 s after its timestamp at the latest (2026-12-25).
  headPollDelayMs: 1_000,

  // A DECISION, NOT A MEASUREMENT: 3.2 minutes and 1.6 minutes, as on ETH and CHZ. No reorg has
  // been measured here.
  reorgDepth: 96,
  discoveryConfirmations: 48,
  // About 8 hours
  discoveryMaxLagBlocks: 15_000,

  getLogs: { initialRange: 500, minUsefulRange: 1, maxRange: 10_000, tipByBlockHash: true },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    // 2026-12-25: `symbol()` and `decimals()` read from it; Agni's periphery answers `WMNT()` and
    // Fluxion's `WETH9()` with this address
    address: "0x78c1b0C915c4FAA5FffA6CAbf0219DA63d7f4cb8",
    symbol: "WMNT",
    decimals: 18,
  },

  // 1 day of blocks
  stateRetentionBlocks: 43_200,

  // 5 minutes: a restart within it replays logs instead of reading every pool again.
  stateGapThresholdBlocks: 150,

  // One minute. The three kept span 90 blocks, just inside `reorgDepth`.
  checkpointIntervalBlocks: 30,
};
