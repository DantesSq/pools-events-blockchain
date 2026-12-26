import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * BASE (OP Stack L2). 200 ms blocks since the Denim upgrade of 5 November 2026.
 *
 * Read as D68 describes: `headSockets` push the headers, and every `pollIntervalMs` one range read
 * from the first `block-logs` endpoint gives every reader the new blocks' logs. No free endpoint
 * carries a request per block at 5 blocks a second.
 *
 * `measured` blocks are PROBE OUTPUT (`bun --no-env-file src/tools/rpc-probe.ts BASE --per-minute=40`,
 * 2026-12-18 at head 72,024,974) — re-run it, do not hand-edit. `roles` are the decision taken from
 * those measurements and from the two-hour runs of 2026-12-17; array order is preference for
 * every role.
 *
 * Why the roles look the way they do, with the VPS's two-hour soak of 2026-12-21 (0 failed cycles):
 *  - sentio is first for the tip: 3,525 reads in two hours, one every 2 s, none refused; the first
 *    hour's were compared with a settled re-read, and no log of 236,657 was missing. It serves 100
 *    blocks a read and answers a longer one with HTTP 429,
 *    which the pool would take for a rate limit: so it has no `logs`, and the tip read asks no
 *    endpoint for more than it measured. It publishes no limits; a whole day is not tested. In the
 *    soak it took 3,747 requests with 2 timeouts.
 *  - blockmachine is second for the tip and the first that serves a whole reorg window in one read.
 *    It allows 60 requests a minute per IP for all chains together, of which ETH takes about 10:
 *    hence its pace, and no other role. It serves the last 10,000 blocks only, so never `logs`:
 *    every page of an older catch-up would ask it first and be refused.
 *  - mainnet.base.org is first for headers: in the soak it served 368 of them and 535 multicalls
 *    with one timeout and no refusal. It refuses every log read ("-32011 request limit reached")
 *    and serves state, old blocks included. State reads take turns between it and sentio.
 *  - Pocket is second for headers and for catch-up ranges. Its headers show 60
 *    requests a minute; 75 of 162 range reads failed, 68 of them because some of its servers want an
 *    address in the filter; it lacked the newest block in 38 of 452 header requests; one multicall
 *    came back with every call failed, so no `state`. In the soak 98 of its 232 answers were empty.
 *    While it was alone in `logs`, an empty answer to a catch-up or a gap's replay failed that cycle
 *    and the next tried again (once in the 30-minute proof of 2026-12-21, at the start's replay).
 *  - tenderly is first in `logs` since 2026-12-24. From the new VPS's IP it answered 450 of 450
 *    500-block reads in 30 minutes, at 15 a minute; 150 of them were read from Pocket too and matched
 *    log for log. The old VPS's IP got HTTP 429 to every request (32 of 32 in the soak, 6 of 6 in
 *    the proof, as ETH's on 2026-12-16). Not tried for the tip, headers or state.
 *  - NOT USED: publicnode (ETH's first head source, on the same IP, and one
 *    block a read without an address), blastapi (deprecated), 1rpc (200 requests a day), drpc and
 *    meowrpc (September's list).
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
      url: "https://base.rpc.sentio.xyz",
      roles: ["block-logs", "state"],
      measured: {
        probedAt: "2026-12-18",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 100,
        maxLogsRangeBySparseTopic: 100,
        maxLogsRangeByDenseTopic: 100,
        // HAND-SET, NOT PROBE OUTPUT: it caps a call at 10M gas, so on the VPS (2026-12-21) 8,000,
        // 4,000 and 2,000 `getReserves` were refused with "out of gas"; it serves about 1,190 of
        // those, 750 v4 `getTickInfo` or 600 v3 `ticks` at once.
        maxMulticallCalls: 500,
      },
    },
    {
      url: "https://rpc-base.blockmachine.io",
      roles: ["block-logs"],
      maxRequestsPerSecond: 0.75,
      measured: {
        probedAt: "2026-12-18",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 5_000,
        maxLogsRangeBySparseTopic: 5_000,
        maxLogsRangeByDenseTopic: 5_000,
        maxMulticallCalls: 8_000,
      },
    },
    {
      url: "https://mainnet.base.org",
      roles: ["state", "head"],
      measured: {
        probedAt: "2026-12-18",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: false,
        maxLogsRangeByAddress: 0,
        maxLogsRangeBySparseTopic: 0,
        maxLogsRangeByDenseTopic: 0,
        // HAND-SET, NOT PROBE OUTPUT: on the VPS (2026-12-21) it served 8,000 calls of each read,
        // but 8,000 v3 `ticks` took 6.4 s, past the pool's 5 s request deadline, and v4
        // `getTickInfo` 4.8 s, just under it; a timeout benches it for headers too. 4,000
        // `getReserves` took 1.8 s.
        maxMulticallCalls: 4_000,
      },
    },
    {
      url: "https://gateway.tenderly.co/public/base",
      roles: ["logs"],
      // UNTESTED at this pace: the new VPS's 30-minute run held 0.25 a second without a refusal. The
      // old VPS's IP was refused everything, for a reason never found, so a catch-up does not burst at 3
      maxRequestsPerSecond: 1,
      measured: {
        probedAt: "2026-12-24",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10_000,
        maxLogsRangeBySparseTopic: 10_000,
        maxLogsRangeByDenseTopic: 10_000,
        maxMulticallCalls: 8_000,
      },
    },
    {
      url: "https://base.api.pocket.network",
      roles: ["head", "logs", "block-logs"],
      maxRequestsPerSecond: 0.8,
      measured: {
        probedAt: "2026-12-18",
        supportsBatch: true,
        archive: true,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10_000,
        maxLogsRangeBySparseTopic: 10_000,
        maxLogsRangeByDenseTopic: 10_000,
        maxMulticallCalls: 8_000,
      },
    },
  ],

  // Two hours on 2026-12-17: blockmachine lost no head; sentio was quiet for 12 s and for 26 s and
  // closed once. A tip read from one is checked against the other's push, else against an HTTP
  // header. tenderly's socket pushed every head for 30 minutes and is left out: its heads are about
  // 0.75 GB a day, and whether they count toward its 1 GB is not known.
  headSockets: [
    { url: "wss://rpc-base.blockmachine.io", probedAt: "2026-12-17" },
    { url: "wss://base.rpc.sentio.xyz", probedAt: "2026-12-17" },
  ],

  // MEASURED 2026-12-10: 1,500 consecutive heads in 300 s; again on 2026-12-17 over two hours.
  blockTimeMs: 200,
  // 10 blocks a cycle: one log read every 2 s is 30 requests a minute, half of what blockmachine
  // and Pocket allow an IP
  pollIntervalMs: 2_000,

  // A DECISION, not a measurement — and see the reorg-model note above: on an L2 this covers
  // sequencer reorgs, not the L1 finality window. One minute; no reorg was seen in the probes.
  reorgDepth: 300,
  // 30 s, and inside the head journal, which holds `reorgDepth` blocks
  discoveryConfirmations: 150,
  // 5.5 hours, and 200 range pages a deployment at 500 blocks a page
  discoveryMaxLagBlocks: 100_000,
  // The four limits ETH leaves at their defaults, which count its 12 s blocks: 10 s, 5 minutes,
  // 30 s and 30 minutes here. blockmachine, tenderly and Pocket each served 500 blocks of every
  // family's logs in one read on 2026-12-17, so a 30-minute replay is 18 reads.
  newPoolLagBlocks: 50,
  pairCountEveryBlocks: 1_500,
  discoverySlackBlocks: 150,
  v4ReplayLimitBlocks: 9_000,

  getLogs: {
    initialRange: 500,
    minUsefulRange: 1,
    // 500 blocks of every family's events (6,198 logs) came in one read on 2026-12-17; 1,500 passed
    // viem's 10 MB answer limit. `measured` says 5,000 and 10,000 because the probe's dense filter
    // is v2 `Sync` alone, under 1% of Base's logs. THE CAP HOLDS FOR ADDRESS FILTERS TOO: tenderly
    // and Pocket give a factory's creation events 10,000 blocks at a time, so loading the pool
    // history through this config costs 20 times the requests.
    maxRange: 500,
    // A journaled block the tip's copy lacks costs a request of its own: at most a reorg window of
    // them, a minute at an endpoint's pace, after which the copy serves the rest in one page. A
    // range page ending at the head has no rule for an empty newest block (Pocket, 2% of reads).
    tipByBlockHash: true,
  },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    // verified 2026-09-22: symbol() == "WETH", decimals() == 18, and Uniswap's BASE Router02
    // reports it as WETH()
    address: "0x4200000000000000000000000000000000000006",
    symbol: "WETH",
    decimals: 18,
  },

  // ~1 day of blocks
  stateRetentionBlocks: 432_000,

  // 10 minutes: a restart within it replays logs instead of reading every pool again. At 5 minutes
  // the VPS's first start (2026-12-21) left a 2,104-block gap after its 7-minute first cycle, and v2
  // and v3 read every pool a second time.
  stateGapThresholdBlocks: 3_000,

  // One minute, well inside the gap threshold.
  checkpointIntervalBlocks: 300,

  // The user's number to begin with (2026-12-20). In the registry of that day it leaves out five
  // tokens: WETH (7,977,192 pools), USDC (4,362,900), 0x1111111111166b7fe7bd91427724b487980afc69
  // (1,384,989), the native coin (326,194) and 0x000000000d564d5be76f7f0d28fe52605afc7cf8
  // (157,935); the next has 48,145.
  connectorMaxPoolsPerToken: 100_000,

  // 20.7M pools in a 13.2 GB file (2026-12-20), which a start would otherwise walk for 31 s (D82).
  separateRegistry: true,
};
