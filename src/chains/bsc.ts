import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * BNB Smart Chain.
 *
 * `measured` blocks are PROBE OUTPUT (`bun --no-env-file src/tools/rpc-probe.ts BSC`) — re-run it,
 * do not hand-edit. `roles` are the decision taken from those measurements; array order is
 * preference.
 *
 * BACKFILL IS NOT A HEAD CAPABILITY, and on BSC that distinction is the whole story. Uniswap v2
 * here deploys at block 5,205,069, and an endpoint's measured range at head says nothing about
 * whether it will serve that block: the first eight endpoints probed all answered SOME window near
 * head and not one answered a window at the deploy block. So the candidates below were gated on a
 * historical, address-filtered `PairCreated` read at 5,205,069 — the literal first page discovery
 * asks for — before their ladders were measured at all.
 *
 * Of 25 chainlist candidates (ethereum-lists + DefiLlama extraRpcs, 2026-09-22), THREE passed:
 * sentio, nodereal and blockmachine. All three independently returned the same 1,143 `Sync` logs
 * in blocks 5,205,069-5,205,118 and the same 1 and 2 `PairCreated` at 1,000 and 10,000 blocks
 * wide — three-way agreement on real historical data, which is the evidence these numbers rest on.
 *
 * DO NOT ADD https://public-bsc-mainnet.fastnode.io. It is the dangerous shape: it ACCEPTS both
 * historical windows and returns ZERO logs where the other three return 1 and 2. A refusal is
 * safe because discovery retries or fails; a silent empty page is a gap that coverage records as
 * scanned.
 *
 * What the probes showed otherwise:
 *  - sentio is archive, answers getLogs by block hash and exhausts the ladder at 10,000 blocks on
 *    both address and sparse-topic filters, with no key. Its dense-topic cap of 100 is a RESULT
 *    count ("too many results"), not a range policy.
 *  - nodereal is wider still — it took a 50,000-block historical window and 1,000 blocks of dense
 *    topic — but the URL carries a key PUBLISHED IN CHAINLIST, which anyone can exhaust or get
 *    revoked. Swap in your own NodeReal key; the URL shape is unchanged.
 *  - blockmachine is archive but meters hard: its ladders stop on "-32029 rate limit exceeded",
 *    and the historical read that passed triage was refused minutes later. State only, paced.
 *  - publicnode is the fastest head source (39ms) but refuses the 10,000 rung with "Archive
 *    requests require a personal token" — its log serving is head-limited — and caps topic-only
 *    filters at 1 block by the same "specify an address" policy it enforces on ETH and BASE.
 *  - blastapi is archive for STATE and rate-limits every `eth_getLogs` rung, twice, even paced to
 *    2 requests/second ("unusually high traffic on the Alchemy public API").
 *  - meowrpc answers "The method eth_getLogs is not supported".
 *  - the bnbchain/defibit/ninicoin dataseeds refuse a ONE-block window with "limit exceeded", and
 *    are interchangeable clones of one client. Head only, kept for redundancy.
 *  - drpc was unusable on both passes (public rate limit).
 *
 * BACKFILL THROUGHPUT, measured 2026-09-22 through the real RpcPool + LogSource: one week of
 * blocks (1,344,000 from the deploy block) in 135 pages, 54 pairs, 23,428 blocks/s, page latency
 * p50 414ms / p95 536ms. Zero errors, zero cooldowns, and the range controller never backed off
 * the 10,000 ceiling — sentio alone served all 270 requests, so the shared-key endpoint is not
 * load-bearing. At that rate the 118M blocks to head is ~84 minutes.
 * ADDRESS-FILTERED ONLY. The census is topic-only, where the dense caps above (100 on sentio,
 * 1,000 on nodereal) apply instead of 10,000 — size that separately before running one.
 */
export const BSC: ChainConfig = {
  chain: "BSC",
  chainId: 56,

  rpcs: [
    {
      url: "https://bsc.rpc.sentio.xyz",
      roles: ["logs", "block-logs", "state", "head"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        // address and sparse EXHAUSTED the ladder; the real caps are >= 10,000
        maxLogsRangeByAddress: 10_000,
        maxLogsRangeBySparseTopic: 10_000,
        maxLogsRangeByDenseTopic: 100,
      },
    },
    {
      // the key below is PUBLISHED IN CHAINLIST and shared with everyone who reads it — replace it
      // with your own NodeReal key before this carries production traffic
      url: "https://bsc-mainnet.nodereal.io/v1/64a9df0874fb4a93b9d0a3849de012d3",
      roles: ["logs", "block-logs", "state"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10_000,
        maxLogsRangeBySparseTopic: 10_000,
        // stopped by response SIZE, not a range policy: 13,067 logs in 1,000 blocks
        maxLogsRangeByDenseTopic: 1_000,
      },
    },
    {
      url: "https://bsc-rpc.publicnode.com",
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
      url: "https://1rpc.io/bnb",
      roles: ["head", "logs"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: false,
        recentState: false,
        supportsLogsByBlockHash: false,
        maxLogsRangeByAddress: 50,
        maxLogsRangeBySparseTopic: 10,
        maxLogsRangeByDenseTopic: 50,
      },
    },
    {
      url: "https://bsc-mainnet.public.blastapi.io",
      roles: ["state"],
      // its getLogs refusal is a rate limit, not a range cap; spacing requests did not lift it
      maxRequestsPerSecond: 2,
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
    {
      // 6.1s round trip — last-resort state only
      url: "https://bsc.meowrpc.com",
      roles: ["state"],
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: false,
        maxLogsRangeByAddress: 0,
        maxLogsRangeBySparseTopic: 0,
        maxLogsRangeByDenseTopic: 0,
      },
    },
    {
      url: "https://rpc-bsc.blockmachine.io",
      roles: ["state"],
      // every ladder stopped on its own rate limit at 2.5 requests/second; hold it below that
      maxRequestsPerSecond: 1,
      measured: {
        probedAt: "2026-09-22",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 1_000,
        maxLogsRangeBySparseTopic: 50,
        maxLogsRangeByDenseTopic: 0,
      },
    },
    {
      url: "https://bsc-dataseed.bnbchain.org",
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
      url: "https://bsc-dataseed1.defibit.io",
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
      url: "https://bsc-dataseed1.ninicoin.io",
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
    // DROPPED 2026-09-22: https://bsc.drpc.org — "You reached Public endpoint rate limit, please
    // upgrade to paid plan" on the very first request, on both passes, paced and unpaced.
    // DROPPED 2026-09-22: https://bsc-dataseed1.bnbchain.org — an identical clone of
    // bsc-dataseed.bnbchain.org (same refusals, same latency); kept out to save a config entry.
    // DROPPED 2026-09-22: https://public-bsc-mainnet.fastnode.io — serves historical windows and
    // returns ZERO logs where three archive endpoints return 1 and 2. See the header.
    // DROPPED 2026-09-22, chainlist candidates that never reached a ladder: xrpc.cl/bsc,
    // binance.nodereal.io (both "Request exceeds defined limit" on a historical read);
    // rpc-bsc.48.club, 0.48.club, bsc.rpc.blxrbdn.com, public-bsc.nownodes.io, bsc.blockrazor.xyz,
    // bsc.api.pocket.network (no archive — "Missing or invalid parameters" at block 5,205,069);
    // api.zan.top, bsc-mainnet.gateway.tatum.io (archive state, getLogs errors); bscrpc.com,
    // go.getblock.io (401); binance-smart-chain-public.nodies.app (403); chainpulse, blockpi,
    // omniatech (521); lb.routeme.sh, rpc.nodeflare.app, onfinality, rpc.swiftnodes.io (429);
    // rpc.polysplit.cloud (non-JSON response).
  ],

  // MEASURED 2026-09-22 over 100,000 blocks, agreeing on two independent endpoints (publicnode,
  // blastapi). Post-Maxwell BSC; a chain that changes its target again needs a re-measure.
  blockTimeMs: 450,

  // NOT the block time. Every endpoint that can serve logs here meters aggressively, and a cycle
  // every 450ms spends the budget on empty polls; ~4 blocks is still far inside the reorg horizon.
  pollIntervalMs: 2_000,

  // A DECISION, not a measurement. BSC's fast finality (BEP-126) settles in ~2-3 blocks, so 64
  // blocks is ~29s of margin over it. Kept at ETH's block COUNT deliberately: reorgDepth is also
  // the undo journal's depth and costs ~1 header fetch per block per page during catch-up, so it
  // is a memory and request budget, not only a safety margin.
  reorgDepth: 64,
  discoveryConfirmations: 32,

  // A ceiling for the adaptive range; the STARTING range comes from each endpoint's `measured`
  // values. Both archive log sources exhausted the ladder at 10,000 without refusing.
  getLogs: { initialRange: 500, minUsefulRange: 1, maxRange: 10_000 },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    // verified 2026-09-22: symbol() == "WBNB", decimals() == 18, and Uniswap's BSC Router02
    // reports it as WETH()
    address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
    symbol: "WBNB",
    decimals: 18,
  },

  // ~1 day of blocks
  stateRetentionBlocks: 192_000,

  // Provisional repair-policy trigger, independent of undo retention.
  stateGapThresholdBlocks: 64,
};
