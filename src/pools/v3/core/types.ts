import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { SubgraphRef } from "@/types/subgraph";

/**
 * Shapes shared by every Uniswap-V3-family fork.
 *
 * Deliberately free of protocol names and of any address that is not passed in: `core/` describes
 * what a v3 pool IS, never which one. Anything that differs between Uniswap and PancakeSwap belongs
 * in `../protocols/`, and anything that differs between chains belongs in a `V3Deployment`.
 *
 * Chains are keyed by `NormalizedChain` — the repo's one chain vocabulary — rather than a local
 * union, so adding a chain never touches a type here. Most of that union is not EVM (Solana, TON,
 * Cosmos), which is fine: deployments live in a Partial record, exactly as EVM_CHAINS does, so only
 * the keys actually present exist and `resolve()` throws for anything else.
 *
 * NO NUMERAIRE. A pool's own price is token1-per-token0 and that is always well defined; "which leg
 * is dollars" is NOT. Plenty of real pools have no stable leg at all (WBNB/TOKEN, SPCX/shitcoin),
 * and pricing those needs an external feed or a route — a decision belonging to whoever is doing the
 * valuing. So every USD figure in this layer is a caller-supplied INPUT (see `Valuation`), never a
 * property of the pool.
 */

/**
 * A deployment's tick-mutation event declaration — which log topics can move tick liquidity.
 *
 * POSITIVE-ONLY BY CONSTRUCTION. There is no "unsupported" variant here, and that is the whole
 * design: absence IS unsupported, so an unverified deployment has no way to say anything, and
 * fail-closed is structural rather than a default someone can edit. A declaration is an assertion
 * about THIS factory's deployed pools — never about a sibling deployment of the same protocol, and
 * never about the protocol as a whole. `V3Protocol.swapEvent` is protocol-global because that
 * topic0 was checked against every deployment; nothing equivalent has been done for Mint/Burn,
 * which is why this lives one level down.
 *
 * The stakes are asymmetric: an over-declared topic costs a spurious rebuild; an UNDER-declared
 * one makes "zero logs" indistinguishable from "no events" — a licence to reuse a dead tick
 * window, silently, on every quote after the missed mutation.
 */
export interface V3TickMutationDeclaration {
  /** every topic0 that can change a `liquidityNet` or flip a bitmap bit on this deployment */
  readonly topics0: readonly `0x${string}`[];
  /** the run that proved it: script, block range, pools, intervals, misses. Never "by analogy". */
  readonly evidence: string;
}

export interface V3SwapHook {
  hook: Address;
  mevTaxModule: Address;
}

/**
 * Everything needed to talk to one protocol on one chain.
 *
 * `deployer` is separate from `factory` on purpose: PancakeSwap derives pool addresses via CREATE2
 * from a dedicated PoolDeployer (`0x41ff9AA7…` on BSC), Uniswap from the factory itself. Collapsing
 * them silently produces wrong addresses for one of the two — both directions verified in resolve/.
 */
export interface V3Deployment {
  chain: NormalizedChain;
  factory: Address;
  /** CREATE2 salt origin. Omitted when a fork deploys from the factory directly. */
  deployer?: Address;
  /**
   * keccak256 of the pool creation code — the other half of CREATE2. A wrong value fails silently.
   *
   * Omit for forks that deploy ERC-1167 CLONES (Slipstream): there the init code embeds the
   * implementation address, so the hash is DERIVED from `poolImplementation` at call time. Pinning a
   * constant there would break silently the moment the factory is upgraded.
   */
  initCodeHash?: `0x${string}`;
  /** ERC-1167 clone forks only — `factory.poolImplementation()`. Drives the derived init code hash. */
  poolImplementation?: Address;
  /** Slipstream only: `factory.swapFeeModule()` as verified. The factory's owner can replace it, which `V3MovingFees.describes` then reports. */
  feeModule?: Address;
  /**
   * Slipstream's hook generation only, in place of `feeModule`: the swap hooks whose code was read,
   * each with the MEV tax module it named then. A pool on any other hook has no fee to publish.
   */
  swapHooks?: readonly V3SwapHook[];
  positionManager: Address;
  quoter: Address;
  router: Address;
  multicall3: Address;
  /** The factory's creation block, where `PoolCreated` discovery starts. Found by `find-deploy-blocks.ts`, never typed from memory. */
  deployBlock: bigint;
  subgraph?: SubgraphRef;
  /**
   * The pool keys THIS factory enables, mapped to their tick spacings — an override for a
   * deployment that diverges from its protocol's table.
   *
   * ONE FIELD, not `poolKeys` plus a spacing function: they are the same fact, and stored
   * separately they drift.
   *
   * IT REPLACES, IT NEVER UNIONS. An override must be able to REMOVE a key as well as add one — a
   * sibling factory that enables {1,50,100,200,500,2000} and not 10 is described wrongly by a
   * union, and "described wrongly" means `tiersFor` queries a key the factory does not have and
   * silently skips one it does.
   *
   * ABSENT means "identical to the protocol", which is the common case and must stay one word.
   * Verified live: the conformance suite's `tickSpacings()` set-equality test compares against the
   * per-venue table, so a declared override that disagrees with the chain fails loudly.
   */
  readonly poolKeyTable?: Readonly<Record<number, number>>;
  /**
   * Verified tick-mutation topics for THIS factory. Set only after
   * `src/scripts/v3-tick-mutation-verify.ts` passes for this deployment with zero missed
   * mutations and per-topic positive evidence. Absence = unsupported = every cycle is a full
   * tick refresh, which is always sound.
   */
  readonly tickMutation?: V3TickMutationDeclaration;
}

/**
 * A chain's deployments for one protocol: AT LEAST one. A chain key that exists cannot hold an
 * empty list — the type says so, which is what lets `resolveV3Venue` distinguish "not deployed"
 * (key absent) from "ambiguous" (two entries) without an emptiness check anybody could forget.
 */
export type V3DeploymentSet = readonly [V3Deployment, ...V3Deployment[]];

/**
 * A pool's IMMUTABLE identity — every field here is fixed at deployment and can never change, which
 * is what makes it safe to read once and cache forever.
 *
 * Note what is deliberately absent: observation cardinality. It looks like an identity field but
 * anyone can raise it via `increaseObservationCardinalityNext()`, so it lives in state below.
 */
export interface V3PoolMeta {
  address: Address;
  token0: Address;
  token1: Address;
  decimals0: number;
  decimals1: number;
  symbol0: string;
  symbol1: string;
  /** hundredths of a bip: 3000 = 0.30% */
  fee: number;
  /**
   * The tick grid. A pool reverts on any tick that is not a multiple of this, so it is also the
   * NARROWEST band that exists — 200 on the 1% tier is a 2.0200% floor, and a "±1% range" there is
   * not tight, it is unrepresentable. Always read from the pool, never inferred from the fee.
   */
  tickSpacing: number;
}

/** The mutable half, always captured at one block so a multi-call read is internally coherent. */
export interface V3PoolState {
  sqrtPriceX96: bigint;
  tick: number;
  /** in-range liquidity at `tick` */
  liquidity: bigint;
  feeGrowthGlobal0X128: bigint;
  feeGrowthGlobal1X128: bigint;
  /**
   * How many price observations the pool retains for its TWAP oracle.
   *
   * 1 means it stores only the current observation, so `observe()` yields no usable history and no
   * TWAP — and therefore no manipulation-resistant price and no way to reconstruct LVR from chain
   * data alone. Above 1 (60 is common) that history exists. Real pools differ: two of the three
   * pools this repo LPs report 1, the third reports 60.
   *
   * Mutable on purpose — anyone may call `increaseObservationCardinalityNext()` — which is exactly
   * why it is state and not identity. Read it, never assume it.
   */
  observationCardinality: number;
  /** the block every field above was read at */
  blockNumber: bigint;
}

export interface V3Position {
  tokenId: bigint;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  /** principal at the current price, derived from `liquidity` — not a stored field */
  amount0: bigint;
  amount1: bigint;
  /** owed + accrued-since-last-poke, from the fee-growth accumulators */
  uncollectedFees0: bigint;
  uncollectedFees1: bigint;
  inRange: boolean;
}

/**
 * Per-leg prices in whatever numeraire the CALLER is working in, supplied by the caller.
 *
 * This is the whole answer to "how do I value a position in dollars": you tell this layer. For a
 * stable-quoted pool one side is simply 1. For WBNB/TOKEN both sides come from an external feed. For
 * a pool with no priceable leg you do not call the valuation helpers at all — the position is still
 * fully readable in token terms, which is what `V3Position` gives you.
 */
export interface Valuation {
  price0: number;
  price1: number;
}
