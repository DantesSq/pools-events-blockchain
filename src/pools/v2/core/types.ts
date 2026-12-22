import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { SubgraphRef } from "@/types/subgraph";

/**
 * Shapes shared by every constant-product fork.
 *
 * Same rule as `../../v3/core/types.ts`: no protocol names, no address that is not passed in. What
 * differs between Uniswap v2 and Aerodrome belongs in `../protocols/`, what differs between chains
 * belongs in a `V2Deployment`.
 *
 * Chains are keyed by `NormalizedChain` — the repo's one chain vocabulary — in a Partial record,
 * exactly as `EVM_CHAINS` and `V3Deployment` do. A local chain union here would be a second
 * vocabulary to keep in sync, and the two would drift.
 *
 * NO NUMERAIRE, for the same reason v3 has none: a pair's own price is token1-per-token0 and is
 * always well defined; "which leg is dollars" is not. USD figures are caller-supplied inputs.
 */

/**
 * Everything needed to talk to one v2 fork on one chain.
 *
 * There is no `deployer` field, unlike `V3Deployment`: every v2 fork observed deploys pairs from its
 * factory. Adding one speculatively would be a field that is always `undefined` and never checked —
 * if a fork ever deploys from elsewhere, the CREATE2 round-trip in conformance fails loudly and the
 * field can be added then.
 *
 * There is no `quoter` either. v2 has no off-chain quoter contract; the ROUTER's `getAmountsOut` is
 * the reference implementation, and `core/` reproduces it exactly. See `reader/README.md`.
 */
export interface V2Deployment {
  chain: NormalizedChain;
  factory: Address;
  /**
   * keccak256 of the pair creation code — the other half of CREATE2. A wrong value fails SILENTLY:
   * it yields a well-formed address with no contract at it, so reads return empty and writes revert
   * with nothing useful.
   *
   * Most v2 factories expose this themselves (`INIT_CODE_PAIR_HASH()`, `INIT_CODE_HASH()`,
   * `pairCodeHash()`), and where they do, the value here was copied from the chain rather than from
   * documentation. Uniswap v2's factory has no such getter, so its hash is verified only by the
   * round-trip.
   */
  initCodeHash: `0x${string}`;
  /**
   * Earlier `pairCodeHash` values for an upgradeable factory whose older pairs were deployed under
   * previous pair bytecode (e.g. Ramses V2 on Arbitrum). `initCodeHash` stays the current hash;
   * offline CREATE2 checks and `solidlyStableOf` match against the full set `[initCodeHash, ...historicalInitCodeHashes]`.
   */
  historicalInitCodeHashes?: readonly `0x${string}`[];
  /**
   * Solidly forks deploy pools as ERC-1167 minimal proxies (`Clones.cloneDeterministic`), so their
   * `initCodeHash` is not a constant of the protocol — it is `keccak256` of the proxy bytecode with
   * THIS implementation address embedded. Recorded so the hash above can be re-derived and audited
   * rather than trusted, and so a factory upgrade that swaps the implementation is detectable.
   */
  poolImplementation?: Address;
  router: Address;
  multicall3: Address;
  /**
   * The block the FACTORY was deployed in — where log-based discovery starts, and the lower bound
   * of this deployment's `PairCreated` coverage. Found by `src/tools/find-deploy-blocks.ts`
   * (binary search on `eth_getCode` against an archive node), never typed from memory: one block
   * too late silently loses the earliest pairs, and no later check would notice.
   */
  deployBlock: bigint;
  /** optional accelerator for discovery — see `SubgraphRef` */
  subgraph?: SubgraphRef;
}

/**
 * A pair's IMMUTABLE identity. Fixed at deployment, safe to read once and cache forever.
 *
 * `stable` is here and not in state because a Solidly pool's curve is chosen at creation and can
 * never change; `feeBps` is NOT here, because for Solidly forks the factory owner can change it per
 * pool at any time. That split is the whole reason the fee is resolved in `reader/` — see
 * `V2FeeSource`.
 */
export interface V2PairMeta {
  address: Address;
  token0: Address;
  token1: Address;
  decimals0: number;
  decimals1: number;
  symbol0: string;
  symbol1: string;
  /**
   * Solidly forks only: `false` is `x·y=k`, `true` is `x³y+y³x=k`. Always `false` on a UniV2 fork.
   *
   * Getting this wrong is not a rounding error — the two curves disagree by orders of magnitude away
   * from the peg, and a stable pool priced on the constant-product curve quotes a spread that does
   * not exist.
   */
  stable: boolean;
}

/**
 * The mutable half, reduced to exactly what PRICING a swap reads. Read at ONE block, because a
 * reserve pair straddling a block is a price that never existed — and unlike v3, where a stale field
 * mostly skews a valuation, here reserve0 from one block against reserve1 from the next IS the
 * quoted price.
 *
 * WHY THIS IS SEPARATE FROM `V2PairState`. `quoteExactInput` reads `reserve0`, `reserve1` and
 * `feeBps` and NOTHING ELSE — `totalSupply` is LP accounting that no swap-pricing path touches. When
 * the quote demanded the full `V2PairState`, a bulk snapshot carrying every value the arithmetic
 * actually uses was still structurally incompatible with the quote API, so the only way to satisfy
 * the type was to spend one extra `totalSupply` call per pool per cycle, forever, on a number that is
 * then discarded. Splitting the interface is what lets `reader/bulk.ts` read three calls per pair
 * instead of four and still feed `quoteExactInput` directly.
 */
export interface V2PricingState {
  reserve0: bigint;
  reserve1: bigint;
  /** the pair's own last-touched timestamp, from getReserves() — not the block timestamp */
  blockTimestampLast: bigint;
  /**
   * Swap fee in bips of the INPUT amount, resolved at this block.
   *
   * State, not identity: a Solidly factory owner can change a pool's fee with one transaction, and
   * measured values on Aerodrome today range from 5 (WETH/USDC stable) to 200 (AERO/USDC stable) —
   * a 40x spread across pools of the same protocol. Caching it as identity would misprice trades
   * silently.
   */
  feeBps: number;
  /** the block every field above was read at */
  blockNumber: bigint;
}

/**
 * A pricing snapshot PLUS the LP-accounting field, which is what `readPairState` returns and what
 * `reader/lp.ts` needs.
 *
 * The extension is one-way on purpose: everything that prices a swap accepts the narrower
 * `V2PricingState`, so an LP-shaped state is always usable for a quote, and a bulk pricing snapshot
 * is never mistaken for something that can value an LP position.
 */
export interface V2PairState extends V2PricingState {
  /**
   * LP token supply. Needed for every LP-share calculation, so it is read with the reserves.
   *
   * NO SWAP-PRICING PATH READS IT. It lives here rather than in `V2PricingState` because paying an
   * extra call per pool per cycle to carry it through the quote path buys nothing.
   */
  totalSupply: bigint;
}

/**
 * An LP position, which in v2 is just a fungible token balance — there is no NFT, no range and no
 * per-position fee accounting.
 *
 * Fees are NOT a separate field on purpose. A UniV2 pair pays fees by leaving them in the reserves,
 * so they are already inside `amount0`/`amount1`; there is nothing to "collect" and no accumulator
 * to read. (Solidly forks are the exception — they escrow fees separately in `claimable0/1` and pay
 * them to the gauge, not to the LP token holder. Reading those is gauge business and deliberately
 * out of scope here.)
 */
export interface V2LpPosition {
  pair: Address;
  /** LP tokens held */
  liquidity: bigint;
  totalSupply: bigint;
  /** underlying at the current reserves, derived from `liquidity` — not a stored field */
  amount0: bigint;
  amount1: bigint;
}

/** Per-leg prices in the caller's numeraire. Identical contract to v3's `Valuation`. */
export interface Valuation {
  price0: number;
  price1: number;
}
