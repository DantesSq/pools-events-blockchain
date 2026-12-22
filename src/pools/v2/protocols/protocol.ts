import type { AbiEvent, Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { V2Deployment } from "../core/types";
import type { EventLog } from "./univ2-events";

export type DecodedV2Creation = {
  token0: Address;
  token1: Address;
  pool: Address;
  pairCount: bigint;
  stable?: boolean;
};

/**
 * THE extension point. Adding a v2 fork means writing one of these plus a file per chain — no new
 * logic anywhere else in the tree.
 *
 * Every field exists because that thing actually diverges across the six forks registered here.
 * Nothing is present for symmetry, and each one carries the failure mode it prevents — because, as
 * in v3, most of these fail SILENTLY.
 *
 * v2's divergences are NOT v3's. Two in particular have no v3 counterpart:
 *
 *  - THE FEE IS NOT ON THE PAIR. v3 reads `fee()` from the pool. A v2 pair exposes nothing at all,
 *    so the fee is off-chain knowledge per fork — and Solidly forks put it on the FACTORY, per pool,
 *    changeable by the owner. That is why `fee` is a source description rather than a number.
 *  - THE CURVE IS NOT THE SAME. Solidly forks run `x³y + y³x = k` on their stable pools. There is no
 *    v3 analogue of "the same protocol prices two pools with two different functions".
 */
export interface V2Protocol {
  /** Matches the repo's dexId vocabulary — see `connectors/dex/discovery/dex-registry`. */
  id: string;

  /**
   * Which family of v2 this is, and therefore which curve, which salt and which ABIs apply.
   *
   * THE DISCRIMINATOR
   * This single field drives the core structural differences:
   *   `univ2`   — `x·y=k`, salt = keccak(packed(token0,token1)),        router takes `address[] path`
   *   `solidly` — two curves + a `stable` flag, salt includes `stable`, router takes `Route[]`
   *   `camelot` — single pair per token pair (UniV2 salt & PairCreated), mutable per-pair `stableSwap()`
   *               and directional fees out of 100,000 (`token0FeePercent`/`token1FeePercent`)
   */
  readonly flavor: "univ2" | "solidly" | "camelot";

  /** Factory pool-count view selector. Default: `"allPairsLength"`. Aerodrome uses `"allPoolsLength"`. */
  readonly countMethod?: "allPairsLength" | "allPoolsLength";

  /** Arg name in `events.pairCreated` holding the new pool's address. Default: `"pair"`. Aerodrome uses `"pool"`. */
  readonly creationPoolIdArg?: "pair" | "pool";

  /**
   * Protocol-specific creation-log decoder. Optional: defaults to `decodePairCreated` for `univ2` / `camelot`.
   * Required for Solidly forks (Aerodrome indexes `stable` in `PoolCreated`; Ramses keeps `stable` unindexed in `PairCreated`).
   */
  decodePairCreated?(log: EventLog, event?: AbiEvent): DecodedV2Creation;

  /**
   * Checks whether `pool` matches this deployment's offline CREATE2 derivation. Optional: defaults to
   * comparing `pairAddress(...)` directly. Override for upgradeable factories (e.g. Ramses V2) whose
   * older pairs were created under earlier `historicalInitCodeHashes`.
   */
  matchesPairAddress?(deployment: V2Deployment, tokenA: Address, tokenB: Address, pool: Address, stable?: boolean): boolean;

  /**
   * WHERE the swap fee comes from. See `V2FeeSource` — this is the biggest structural difference
   * from v3, where the fee is simply readable from the pool.
   */
  readonly fee: V2FeeSource;

  /**
   * This fork's pair events.
   *
   * `Swap` diverges between the two flavours in ARGUMENT ORDER, not just in extra fields: UniV2 is
   * `(sender, amount0In, amount1In, amount0Out, amount1Out, to)` while Solidly is
   * `(sender, to, amount0In, amount1In, amount0Out, amount1Out)`. Different topic0 → zero logs and
   * no error. `Sync` diverges in width — `(uint112,uint112)` vs `(uint256,uint256)` — which also
   * changes topic0, so a reserve-tracking subscription silently receives nothing.
   *
   * `pairCreated` is the FACTORY's event and the discovery stream. It diverges the same way: Solidly
   * emits `PoolCreated(token0, token1, bool stable, pool, uint256)` — another topic0, and a `stable`
   * flag the registry must keep. Topic0s are always derived from these declarations
   * (`toEventSelector`), never pasted.
   */
  readonly events: { swap: AbiEvent; sync: AbiEvent; pairCreated: AbiEvent };

  /**
   * Deterministic pair address, without an RPC call.
   *
   * CREATE2 over `keccak256(abi.encodePacked(token0, token1))` — **encodePacked, not encode**. The
   * v3 derivation uses `abi.encode`, which left-pads each address to 32 bytes; v2 concatenates the
   * raw 20-byte words. Using v3's helper here produces a well-formed address with no contract at it.
   *
   * `resolve/` verifies this against `factory.getPair` rather than trusting it, and the conformance
   * suite runs that check for every registered venue.
   */
  pairAddress(deployment: V2Deployment, tokenA: Address, tokenB: Address, stable?: boolean): Address;

  /** Per-chain addresses. Partial because no fork is deployed everywhere. */
  readonly chains: Partial<Record<NormalizedChain, V2Deployment>>;
}

/**
 * Where a fork's swap fee comes from.
 *
 * THIS IS THE FIELD v3 DOES NOT NEED. A v3 pool answers `fee()`; a v2 pair answers nothing, so the
 * fee is either a constant this repo has to know, or a factory read.
 *
 * The constants are not invented here — they are the ones already recorded in
 * `connectors/dex/discovery/dex-registry.ts`, which is the source of truth for per-fork fees in this
 * codebase, and each is re-derived against that fork's own router by the conformance suite.
 *
 * A wrong fee is quiet in both directions. Too low and every `amountOutMinimum` is optimistic, so
 * swaps revert with INSUFFICIENT_OUTPUT_AMOUNT and look like a slippage problem. Too high and every
 * quote understates the fill, so the bot passes on trades that were profitable — which produces no
 * error at all, ever.
 */
export type V2FeeSource =
  /**
   * A constant for the whole fork. `bps` of the input: 30 = 0.30%.
   *
   * Forks write the same fee with different denominators (Uniswap `997/1000`, Pancake `9975/10000`,
   * ApeSwap `998/1000`); all are expressed here in bips out of 10000, which is exact rather than
   * approximate — see the note in `core/cpmm-math.ts`. Each value is the one already recorded in
   * `dex-registry.ts` AND re-derived against that fork's own router by the conformance suite.
   */
  | { readonly kind: "static"; readonly bps: number }
  /**
   * PER PAIR, read from `pair.swapFee()`.
   *
   * Biswap is the exception to "v2 fees are not on the pair", and ignoring it costs real money:
   * `dex-registry.ts` records biswap at 10 bps, but every live pair measured (WBNB/USDT, BSW/WBNB,
   * WBNB/BUSD) returns `swapFee() == 2`, and Biswap's library reads that as PER-MILLE — 0.20%, twice
   * the registry's figure. Quoting at 10 bps overstates the fill on every Biswap trade and the swap
   * reverts on its own `amountOutMinimum` with no hint as to why.
   *
   * `bpsPerUnit` is the conversion, not a scale factor to tune: Biswap's router computes
   * `amountIn * (1000 - swapFee)`, so one unit of `swapFee` is 10 bips.
   */
  | { readonly kind: "pair-swapFee"; readonly bpsPerUnit: number }
  /**
   * PER POOL, read from `factory.getFee(pool, stable)` at the current block, already in bips.
   *
   * Solidly forks let the factory owner set a fee per pool, and Aerodrome's live pools really do
   * differ: 5 bps on WETH/USDC stable, 30 on WETH/USDC volatile, 100 on WETH/AERO volatile, 200 on
   * AERO/USDC stable. Treating any single one of those as "the Aerodrome fee" misprices the other
   * three by up to 40x.
   *
   * `stableFee()`/`volatileFee()` are NOT a fallback: they are what a NEW pool is created with and
   * say nothing about an existing one. This layer never substitutes them for a real read.
   */
  | { readonly kind: "factory-getFee" }
  /**
   * PER PAIR, read from `factory.pairFee(pair)` in bips (out of 10,000), on Solidly v1 forks
   * (Ramses V2 on Arbitrum, where `getFee(pair, stable)` reverts).
   */
  | { readonly kind: "factory-pairFee" }
  /**
   * PER PAIR, read from `pair.stableSwap()` and 4-value `pair.getReserves()` returning directional
   * fees `(token0FeePercent, token1FeePercent)` out of 100,000 (Camelot V2 on Arbitrum).
   */
  | { readonly kind: "pair-camelot" };
