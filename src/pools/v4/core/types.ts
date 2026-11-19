import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { SubgraphRef } from "@/types/subgraph";

/**
 * V4 family types — the vocabulary `protocols/`, `resolve/`, `reader/` and `cache/` share.
 *
 * The family's identity model is what makes it NOT v3: a pool is not a contract. Its identity
 * is a `V4PoolKey` — five values hashed into a bytes32 poolId — living inside one PoolManager
 * singleton per chain. Everything here is keyed by (manager, poolId), and nothing in this file
 * may treat a poolId as unique on its own: the same key produces the same poolId under EVERY
 * manager, so a poolId without its manager is ambiguous by construction.
 */

/**
 * The PoolKey, exactly as v4-core defines it. `poolId = keccak256(abi.encode(key))` — field
 * order and widths are part of the hash, so this type must never be reordered or widened.
 *
 * `currency0 < currency1` by raw address comparison, with the native currency (address zero)
 * sorting first. `currency0` may therefore be `0x0`; metadata ALIASES it to the wrapped native
 * for the scanner, but the key itself must keep the zero address or the hash is wrong.
 */
export interface V4PoolKey {
  readonly currency0: Address;
  readonly currency1: Address;
  /** LP fee in pips, or the dynamic-fee flag (0x800000) — which REQUIRES a hook */
  readonly fee: number;
  readonly tickSpacing: number;
  /** zero for hookless pools — the only kind this plane admits as exact */
  readonly hooks: Address;
}

/**
 * Verified tick-mutation topics for a deployment. Same doctrine and stakes as
 * `V3TickMutationDeclaration`: positive-only, per-deployment, evidence recorded, absence IS
 * unsupported. Set only after `src/tools/v4-mutation-verify.ts` passes with zero missed
 * mutations for THIS deployment — never inherited from v3, whose event signatures differ.
 */
export interface V4TickMutationDeclaration {
  /** every topic0 that can change a `liquidityNet` or flip a bitmap bit (ModifyLiquidity) */
  readonly topics0: readonly `0x${string}`[];
  /** the run that proved it: script, block range, pools, intervals, misses. Never "by analogy". */
  readonly evidence: string;
}

/**
 * Everything needed to talk to one v4 protocol on one chain.
 *
 * THE POOL MANAGER IS THE CANONICAL SOURCE ID — the singleton every pool lives in, the emitter
 * of every log, the namespace of every poolId. StateView is a read lens over it and the
 * PositionManager is periphery; neither identifies the deployment.
 *
 * THIS FILE'S REGISTRY IS THE ONLY HOME FOR THESE ADDRESSES. `evm/evm-chains.ts` owns runtime
 * policy (RPC endpoints, cadence, journal flags) and must not duplicate deployment addresses —
 * two registries eventually disagree, and the one the float path read would win silently.
 */
export interface V4Deployment {
  chain: NormalizedChain;
  /** the singleton — canonical source id (lowercased wherever used as a key) */
  poolManager: Address;
  /** the read lens: getSlot0/getLiquidity/getTickBitmap/getTickLiquidity by poolId */
  stateView: Address;
  /** periphery NFT manager — `poolKeys(bytes25)` recovers a PoolKey IF the pool was minted through it */
  positionManager: Address;
  /** V4Quoter lens — the certification oracle for the family's swap math */
  quoter: Address;
  multicall3: Address;
  /**
   * The block the POOL MANAGER was deployed in — where the log stream starts, and the lower bound
   * of `Initialize` coverage. Found by `src/tools/find-deploy-blocks.ts` (binary search on
   * `eth_getCode` against an archive node), never typed from memory.
   */
  deployBlock: bigint;
  /** optional accelerator for discovery — see `SubgraphRef` */
  subgraph?: SubgraphRef;
  readonly tickMutation?: V4TickMutationDeclaration;
}

/** At least one deployment per declared chain — same shape rule as `V3DeploymentSet`. */
export type V4DeploymentSet = readonly [V4Deployment, ...V4Deployment[]];

/**
 * A pool's immutable identity: the key, its hash, and where it lives. Everything here is fixed
 * at initialization — v4 pools cannot be re-keyed — so it is safe to read once and cache.
 */
export interface V4PoolMeta {
  readonly chain: NormalizedChain;
  /** keccak256(abi.encode(key)) — verified, never trusted from discovery */
  readonly poolId: `0x${string}`;
  readonly key: V4PoolKey;
  /** the manager this poolId is valid UNDER — half of the pool's identity */
  readonly poolManager: Address;
}

/**
 * Live pool state from one StateView read. `protocolFee` and `lpFee` are the RAW slot0 values
 * (packed directional / pips) — composition into an effective fee happens in `swap-math`, per
 * direction, at quote time.
 */
export interface V4PoolState {
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
  /** packed uint24: bits 0-11 zeroForOne, bits 12-23 oneForZero */
  readonly protocolFee: number;
  /** pips */
  readonly lpFee: number;
  readonly liquidity: bigint;
  readonly blockNumber: bigint;
}

type Hex = `0x${string}`;

/** An initialized tick with its net liquidity delta — the walker's unit. */
export interface V4TickLiquidity {
  tick: number;
  /** signed: negative when crossing the tick left-to-right removes liquidity */
  liquidityNet: bigint;
}

/**
 * The per-pool quote state read from StateView at one block.
 *
 * `protocolFee` and `lpFee` are the RAW on-chain values from `getSlot0` (see header). `lpFee`
 * is the live fee even for dynamic-fee hooks — but a nonzero hooks address never reaches this
 * plane at `policy: "exact"` in the first place (admission bars it).
 */
export interface V4QuoteState {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** raw packed uint24: bits 0-11 zeroForOne, bits 12-23 oneForZero. Pips of 1e6, each ≤ 1000. */
  protocolFee: number;
  /** raw uint24 LP fee in pips of 1e6, as `getSlot0` reported it at `blockNumber` */
  lpFee: number;
  blockNumber: bigint;
  /** hash of `blockNumber`, so a reorg is detectable without trusting the number */
  blockHash?: Hex;
}

/**
 * A block-coherent window of initialized ticks around spot, keyed by poolId.
 *
 * Same validity model as the v3 window (`read-at-block` = everything read at one block;
 * `event-verified` = ticks proven unchanged over `(readAtBlock, validThroughBlock]` by the
 * deployment's verified ModifyLiquidity topics). `event-verified` windows cannot exist before
 * the v4 journal lane's topics pass the mutation-verify gate — until then every window is
 * `read-at-block`. Truncation keeps the ticks NEAREST SPOT ON BOTH SIDES and shrinks the
 * advertised bounds to the kept ticks — never an ascending prefix (the v4 float half's
 * original prefix truncation is the documented bug this rule exists to prevent,
 * `pools/v3/cache/tick-table.ts:1124`).
 */
export interface V4TickWindow {
  chain: NormalizedChain;
  /** the canonical source id — the POOL MANAGER address, lowercased */
  sourceId: string;
  /** bytes32 pool id under that manager — never an address */
  poolId: Hex;
  tickSpacing: number;
  spotTick: number;
  /** ascending initialized ticks; only ticks inside [lowerTick, upperTick] may appear */
  ticks: readonly V4TickLiquidity[];
  lowerTick: number;
  upperTick: number;
  truncated: boolean;
  wordsBelow: number;
  wordsAbove: number;
  /** wordPos → raw bitmap word, as read from `getTickBitmap(poolId, wordPos)` */
  words: ReadonlyMap<number, bigint>;
  readAtBlock: bigint;
  readAtBlockHash?: Hex;
  validThroughBlock: bigint;
  /** present only on `event-verified` windows — the quote gate refuses the claim without it */
  validThroughBlockHash?: Hex;
  validity: "read-at-block" | "event-verified";
}

/** State + window, guaranteed same-block by the cache's own commit discipline. */
export interface V4PoolSnapshot {
  state: V4QuoteState;
  window: V4TickWindow;
}
