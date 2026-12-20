import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * POLYGON (PoS). About 1.5 s blocks.
 *
 * FOR IMPORTS ONLY (D78): this file exists so `discover` can load the pool history. It sets no
 * `discoveryMaxLagBlocks` and no `checkpointIntervalBlocks`, so head discovery and every state
 * workflow refuse to start on it, and no tracker runs here until a 24-hour endpoint soak has
 * decided the live settings: head sockets, the poll pace, the tip's range and the two limits above.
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
        maxMulticallCalls: 8000,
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

  // From two 10-minute runs on the VPS on 2026-12-20: 392 heads over a socket, 399 block reads.
  blockTimeMs: 1_500,
  // PLACEHOLDER: one read a block. The soak decides.
  pollIntervalMs: 1_500,

  // PLACEHOLDERS, NOT MEASURED: 6.4 minutes and 3.2 minutes. Polygon's reorg depth has not been
  // measured here; an import pins a block hours old, which neither value touches.
  reorgDepth: 256,
  discoveryConfirmations: 128,

  getLogs: {
    initialRange: 100,
    minUsefulRange: 1,
    // PLACEHOLDER for the runner's widest filter, which nothing has measured on this chain. An
    // import reads one factory's creation events and lifts it with `--max-range`.
    maxRange: 100,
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

  // 5 minutes, as on the other chains. A placeholder like the rest of the live settings.
  stateGapThresholdBlocks: 200,
};
