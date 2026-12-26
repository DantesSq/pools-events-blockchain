import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { ChainConfig } from "./types";

/**
 * KUB (KUB Chain, formerly Bitkub Chain, chain id 96). 3 s blocks.
 *
 * A QUIET CHAIN: the whole chain had 32 v3 `Swap` logs in 24 of 10,000 blocks (2026-12-25). It is
 * read as ETH is, every block on its own: a head poll, then that block's logs by its hash. NO
 * `headSockets`, for the reason `chiliz.ts` gives. NOT RUN ON THE VPS YET.
 *
 * ONE OPERATOR. Every endpoint found is Bitkub's: the two below, dataseed.bitkubchain.org and
 * dataseed.bitkubchain.io, which answer alike. The head tracker asks the second for each head the
 * first gives, which here is the same operator asked twice, not a check by another: a wrong head
 * from Bitkub would be taken. Nothing refuses to run on that.
 *
 * THE NODES HOLD STATE FOR ABOUT 890 BLOCKS (45 minutes), a window that moves with the head:
 * bisected three times a minute apart on rpc.kubchain.io and once on rpc.bitkubchain.io, the
 * oldest block with state was 893 to 905 behind. They hold no old receipts either. So:
 *  - a state read pinned further back than that fails with "missing trie node". The runner reads
 *    at the head; a tool that reads state at an old block cannot run here (`find-deploy-blocks.ts`,
 *    and v2 discovery, which asks a factory's pair count at the end of each page: the reason no v2
 *    DEX is registered);
 *  - a checkpoint can be compared with the chain only inside that window.
 *
 * `measured` IS PROBE OUTPUT WITH THREE VALUES SET BY HAND, each against what the probe printed.
 * The probe (`probeEndpoint`, called from a scratch script as `rpc-probe.ts` needs a registered v2
 * factory; aimed at Diamon's v2 factory 0x6E906Dc4749642a456907deCB323A0065dC6F26E, 2026-12-25 at
 * head 38,196,838, 60 requests a minute, from a laptop) gave the same on both:
 *  - `archive: false`, PROBE SAID true. It asks for state at block 1, which these nodes answer
 *    (genesis), while they refuse block head − 1,000;
 *  - `recentState: true`, PROBE SAID false. It asks 1,000 blocks back and the window is 890. The
 *    state steps read at the head, and a multicall takes no endpoint without this;
 *  - `maxMulticallCalls: 250`, PROBE SAID 500 (`getReserves`; 1,000 ran out of gas). A page of 500
 *    `ticks()` reads, whose calldata is longer, was answered HTTP 403 by both, and 250 was served.
 * The probe's range ladder ends at 10,000. A topic filter over 100,000 blocks took 0.8 s; from
 * block 0 the operator's proxy cut four of five factories' filters at its 6 s limit.
 *
 * NOT USED:
 *  - 96.rpc.thirdweb.com: "Rate limit exceeded" after about ten requests a second apart, and it
 *    caps a range at 1,000 blocks. Whether it relays Bitkub's nodes was not found out;
 *  - kub.drpc.org, bitkub.drpc.org, bitkub-chain.publicnode.com: 404. rpc.ankr.com/bitkub: 403.
 */
export const KUB: ChainConfig = {
  chain: "KUB",
  chainId: 96,

  rpcs: [
    {
      url: "https://rpc.kubchain.io",
      roles: ["logs", "block-logs", "state", "head"],
      measured: {
        probedAt: "2026-12-25",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10000,
        maxLogsRangeBySparseTopic: 10000,
        maxLogsRangeByDenseTopic: 10000,
        maxMulticallCalls: 250,
      },
    },
    {
      url: "https://rpc.bitkubchain.io",
      roles: ["logs", "block-logs", "state", "head"],
      measured: {
        probedAt: "2026-12-25",
        supportsBatch: true,
        archive: false,
        recentState: true,
        supportsLogsByBlockHash: true,
        maxLogsRangeByAddress: 10000,
        maxLogsRangeBySparseTopic: 10000,
        maxLogsRangeByDenseTopic: 10000,
        maxMulticallCalls: 250,
      },
    },
  ],

  // MEASURED 2026-12-25: 30,000 s between two blocks 10,000 apart, and 300,033 s over 100,000.
  blockTimeMs: 3_000,
  pollIntervalMs: 3_000,
  // A new head was first seen 0.24 to 0.85 s after its timestamp on four hosts asked four times a
  // second for 16 s (2026-12-25).
  headPollDelayMs: 1_000,

  // A DECISION, NOT A MEASUREMENT: 3.2 minutes and 1.6 minutes, ETH's block counts. No reorg has
  // been measured here, and the nodes do not answer the `finalized` tag.
  reorgDepth: 64,
  discoveryConfirmations: 32,
  // About 8 hours
  discoveryMaxLagBlocks: 10_000,

  getLogs: { initialRange: 500, minUsefulRange: 1, maxRange: 10_000, tipByBlockHash: true },

  multicall3: MULTICALL3_ADDRESS,
  wrappedNative: {
    // 2026-12-25: `symbol()` and `decimals()` read from it, and KublerX's router, quoter and
    // position manager answer `WETH9()` with this address
    address: "0x67eBD850304c70d983B2d1b93ea79c7CD6c3F6b5",
    symbol: "KKUB",
    decimals: 18,
  },

  // ~1 day of blocks
  stateRetentionBlocks: 28_800,

  // 5 minutes: a restart within it replays logs instead of reading every pool again.
  stateGapThresholdBlocks: 100,

  // One minute. The three kept span 60 blocks, just inside `reorgDepth`.
  checkpointIntervalBlocks: 20,
};
