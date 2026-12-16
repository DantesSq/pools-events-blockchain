import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";

/**
 * CHAINS ARE CONFIG, NOT CLASSES. Every EVM chain runs the same tracker implementation; what
 * differs is this object. There is no per-chain adapter and no `chains/<chain>/pools/…` — the
 * deployment matrix already lives in `pools/<family>/protocols/<fork>/chains/<chain>.ts`, and
 * deployment addresses must never be duplicated here.
 *
 * `chain` is the identity used everywhere (types, DB, Redis keys). `chainId` exists for the RPC
 * layer only — to verify that an endpoint really serves this chain.
 */
export interface ChainConfig {
  chain: NormalizedChain;
  chainId: number;


  rpcs: readonly RpcEndpoint[];

  blockTimeMs: number;

  pollIntervalMs: number;

  /**
   * For chains with fixed slots: the next head poll is due this long after the next block's slot
   * starts (the head's timestamp + `blockTimeMs`), not `pollIntervalMs` after the cycle, and a
   * block not out yet is asked for again every second (`runner/poll-schedule.ts`). Unset: every
   * `pollIntervalMs`.
   */
  headPollDelayMs?: number;

  reorgDepth: number;

  discoveryConfirmations: number;

  /** Further behind the pin than this, a deployment is the `discover` tool's to catch up, not the runner's. Head discovery refuses a chain without it. */
  discoveryMaxLagBlocks?: number;


  getLogs: {
    initialRange: number;
    minUsefulRange: number;
    maxRange: number;
    /**
     * Inside the reorg window read each block's logs by its hash instead of by range: a range
     * query can be answered by a lagging or forked backend with an empty page and no error, a
     * hash query can only fail loudly. Default on; off only where no endpoint serves it.
     */
    tipByBlockHash?: boolean;
  };

  multicall3: Address;

  wrappedNative: { address: Address; symbol: string; decimals: number };


  stateRetentionBlocks: number;

  stateGapThresholdBlocks: number;

  /** optional so chains that run no state workflow yet need not set it; a workflow refuses to start without it */
  checkpointIntervalBlocks?: number;
}

/**
 *  - `state` block-pinned `eth_call`/multicall: snapshots, repair, token metadata
 *  - `logs`  `eth_getLogs` over a block range, including topic-only filters
 *  - `block-logs`  `eth_getLogs` for one block by its hash, what the runner reads for every new
 *    block. Apart from `logs` because the best endpoint differs (D66): the fastest at the tip may
 *    serve short ranges only, and the widest ranges may come from a slow one.
 *  - `head`  `eth_blockNumber` / `eth_getBlockByNumber`: head tracking, parent-hash checks
 */
export type RpcRole = "state" | "logs" | "block-logs" | "head";

export interface RpcEndpoint {
  url: string;
  roles: readonly RpcRole[];
  maxRequestsPerSecond?: number;
  measured: RpcCapabilities;
}

export interface RpcCapabilities {
  probedAt: string;
  supportsBatch?: boolean;
  archive: boolean;
  /** serves state ~1000 blocks behind head — the minimum for block-pinned snapshots and repair */
  recentState: boolean;
  supportsLogsByBlockHash: boolean;

  maxLogsRangeByAddress: number;
  maxLogsRangeBySparseTopic: number;
  maxLogsRangeByDenseTopic: number;
  /** `getReserves`-sized calls one multicall may carry; unmeasured chains page conservatively */
  maxMulticallCalls?: number;
}
