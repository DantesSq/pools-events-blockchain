import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * BASE (OP Stack L2).
 *
 * `measured` blocks are PROBE OUTPUT (`bun --no-env-file src/tools/rpc-probe.ts BASE`) — re-run
 * it, do not hand-edit. `roles` are the decision taken from those measurements; array order is
 * preference.
 *
 * What the probes (2026-09-22) showed, and why the roles look the way they do:
 *  - mainnet.base.org is the one endpoint that is archive, serves state at head-1000, answers
 *    getLogs by block hash AND accepts 2,000-block windows on all three filter shapes. Its cap is
 *    a stated policy ("eth_getLogs is limited to a 2,000 range"), not a rate limit, so it is the
 *    backfill source and the reason BASE is workable on free infrastructure where BSC is not.
 *  - publicnode is the fastest head source (41ms) and gives a 5,000-block ADDRESS window, but
 *    caps topic-only filters at 1 block ("Please specify an address in your request") — the same
 *    policy it enforces on ETH and BSC, so it can never serve the chain-wide `Sync` stream.
 *  - blastapi is archive and reliable for state, capping every log shape at 10 blocks.
 *  - drpc is archive with a usable 100-block SPARSE window, but its address-filtered ladder failed
 *    at one block with "Temporary internal error", retried three times. That is an outage, not a
 *    cap; it holds `state` only until a re-probe shows otherwise.
 *  - meowrpc is archive for state and answers "The method eth_getLogs is not supported".
 *  - 1rpc serves recent state but not archive, and caps at 10-50 blocks.
 *
 * BACKFILL THROUGHPUT, measured 2026-09-22 through the real RpcPool + LogSource: one week of
 * blocks (302,400 from the deploy block) in 152 pages, 31 pairs, 4,925 blocks/s, page latency
 * p50 402ms / p95 467ms. Zero errors, zero cooldowns, no range backoff — mainnet.base.org served
 * all 304 requests. At that rate the 49M blocks to head is ~2h 45m, the SLOWEST of the three
 * chains configured here: the limiter is its 2,000-block page policy, not latency (its p50 is the
 * fastest of the three). A keyed endpoint with a wider window is what would move that number.
 *
 * REORG MODEL, stated because an L2 does not match `reorgDepth`'s assumption: BASE's unsafe head
 * is a sequencer output and can be replaced until its batch is final on Ethereum, which is ~15
 * minutes — far beyond any block depth worth journaling. `reorgDepth` here covers ordinary
 * sequencer reorgs only. Following the L1-safe head is the real fix and this tracker does not
 * model it yet.
 */
export const BASE: ChainConfig = {
  chain: "BASE",
  chainId: 8453,

  rpcs: [
    {
      url: "https://mainnet.base.org",
      roles: ["logs", "block-logs", "state", "head"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 2_000,
        maxLogsRangeBySparseTopic: 2_000,
        maxLogsRangeByDenseTopic: 2_000,
      },
    },
    {
      url: "https://base-rpc.publicnode.com",
      roles: ["head", "logs", "block-logs"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: false,
        recentState: false,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 5_000,
        maxLogsRangeBySparseTopic: 1,
        maxLogsRangeByDenseTopic: 1,
      },
    },
    {
      url: "https://base-mainnet.public.blastapi.io",
      roles: ["state", "logs"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: false,
        maxLogsRangeByAddress: 10,
        maxLogsRangeBySparseTopic: 10,
        maxLogsRangeByDenseTopic: 10,
      },
    },
    {
      url: "https://base.drpc.org",
      roles: ["state"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 0,
        maxLogsRangeBySparseTopic: 100,
        maxLogsRangeByDenseTopic: 10,
      },
    },
    {
      url: "https://1rpc.io/base",
      roles: ["head", "state"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10,
        maxLogsRangeBySparseTopic: 10,
        maxLogsRangeByDenseTopic: 50,
      },
    },
    {
      url: "https://base.meowrpc.com",
      roles: ["state"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: false,
        maxLogsRangeByAddress: 0,
        maxLogsRangeBySparseTopic: 0,
        maxLogsRangeByDenseTopic: 0,
      },
    },
  ],

  // MEASURED 2026-09-22 over 100,000 blocks: exactly 2,000ms, as the OP Stack's fixed slot implies.
  blockTimeMs: 2_000,
  pollIntervalMs: 2_000,

  // A DECISION, not a measurement — and see the reorg-model note above: on an L2 this covers
  // sequencer reorgs, not the L1 finality window. 64 blocks is ~2 minutes here.
  reorgDepth: 64,
  discoveryConfirmations: 32,

  // A ceiling for the adaptive range; the STARTING range comes from each endpoint's `measured`
  // values. 5,000 is the widest window any endpoint accepted (publicnode, address-filtered).
  getLogs: { initialRange: 500, minUsefulRange: 1, maxRange: 5_000 },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    // verified 2026-09-22: symbol() == "WETH", decimals() == 18, and Uniswap's BASE Router02
    // reports it as WETH()
    address: "0x4200000000000000000000000000000000000006",
    symbol: "WETH",
    decimals: 18,
  },

  // ~1 day of blocks
  stateRetentionBlocks: 43_200,

  // Provisional repair-policy trigger, independent of undo retention.
  stateGapThresholdBlocks: 64,
};
