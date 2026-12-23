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

  /**
   * Set on a chain whose blocks come too fast for a header and a log read each (D68): these sockets
   * push the headers, one range read gives every reader the new blocks' logs, and `pollIntervalMs`
   * counts from the start of a cycle, not its end. An empty list does the same without sockets,
   * asking over HTTP for the headers nobody pushed. Unset: every block is read on its own.
   */
  headSockets?: readonly HeadSocketEndpoint[];

  reorgDepth: number;

  discoveryConfirmations: number;

  /** Further behind the pin than this, a deployment is the `discover` tool's to catch up, not the runner's. Head discovery refuses a chain without it. */
  discoveryMaxLagBlocks?: number;

  /** Behind the pin by no more than this, a deployment's newest pools are read at the head. Default `TIP_LAG_BLOCKS`. */
  newPoolLagBlocks?: number;

  /** A v2 factory's pair count is read again after this many blocks. Default `PAIR_COUNT_EVERY_BLOCKS`. */
  pairCountEveryBlocks?: number;

  /** Past `discoveryConfirmations` by more than this, the watcher calls discovery stopped. Default `DISCOVERY_SLACK_BLOCKS`. */
  discoverySlackBlocks?: number;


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

  /**
   * The first block any node holds state at, on a chain whose earlier blocks come from a system its
   * nodes no longer run (ARBITRUM before Nitro). Their logs are served, their state is not. The
   * probe tests `archive` here, and v2 discovery samples no window before it. Unset: block 1.
   */
  stateHistoryFromBlock?: bigint;

  /** optional so chains that run no state workflow yet need not set it; a workflow refuses to start without it */
  checkpointIntervalBlocks?: number;

  /** A longer gap makes v4 read its pools again instead of replaying their logs. Default `V4_REPLAY_LIMIT_BLOCKS`. */
  v4ReplayLimitBlocks?: number;

  /**
   * A token on more of the chain's pools than this is not searched for connectors (D81): the search
   * reads every pool of a token, and BASE has tokens on over a million. Such a token is still
   * tracked through its pools with listed tokens, and never becomes a connector. Unset: no cap.
   */
  connectorMaxPoolsPerToken?: number;

  /**
   * The registry, every pool with discovery's coverage, lives in `data/<CHAIN>.registry.db` and the
   * tracker works in `data/<CHAIN>.db` with a copy of the pools it follows (D82): a registry of
   * millions of pools is then read for new tokens and new pools alone, never walked at a start.
   */
  separateRegistry?: boolean;

  /**
   * The most pools one step of a family reads. The rest wait for the next steps, each reading at its
   * own block, and the family is published once every pool was read or tried. Unset: all in one step.
   */
  poolReadsPerStep?: number;

  /**
   * The most state reads one process has in flight at once, and the same number again for range-log
   * reads. Unset: 1, as it was while the families stepped one after the other: every endpoint's
   * page size and rate were measured that way, and side by side (D87) a start would send all the
   * families' pages together. The multicall's `concurrency` does nothing above this number.
   */
  maxReadsInFlight?: number;
}

/** `url` is a `wss://` one. Its host tells which operator pushed a header, as it does for `RpcEndpoint.url`. */
export interface HeadSocketEndpoint {
  url: string;
  probedAt: string;
}

/**
 *  - `state` block-pinned `eth_call`/multicall: snapshots, repair, token metadata
 *  - `logs`  `eth_getLogs` over a block range, including topic-only filters
 *  - `block-logs`  `eth_getLogs` for one block by its hash, what the runner reads for every new
 *    block. Apart from `logs` because the best endpoint differs (D66): the fastest at the tip may
 *    serve short ranges only, and the widest ranges may come from a slow one. On a chain with
 *    `headSockets` also the one range read of all new blocks.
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
  /** serves state at the chain's first block with state: block 1, or its `stateHistoryFromBlock` */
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
