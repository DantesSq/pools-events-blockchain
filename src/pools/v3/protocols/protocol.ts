import type { Abi, AbiEvent, Address, ContractFunctionParameters, Hex } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { V3Deployment, V3DeploymentSet } from "../core/types";

export type EventLog = { data: Hex; topics: readonly Hex[] };

/** Addresses lowercase; `poolKey` in the fork's `poolKeyKind` units. */
export type V3PoolCreated = { token0: Address; token1: Address; pool: Address; poolKey: number; tickSpacing: number };

/** The price, tick and in-range liquidity after the swap. No pool id: the pool is the log's emitter. */
export type V3SwapEvent = { kind: "swap"; sqrtPriceX96: bigint; tick: number; liquidity: bigint };
/** `Mint` adds its amount and `Burn` removes it; a `Burn` of 0 only settles fees. */
export type V3LiquidityEvent = { kind: "liquidity"; tickLower: number; tickUpper: number; liquidityDelta: bigint };
export type V3PoolEvent = V3SwapEvent | V3LiquidityEvent;

/**
 * A v3 fork: one of these plus a file per chain. Every field is something that differs between
 * forks, and most get it wrong silently (a plausible address, zero logs, an off fee).
 */
export interface V3Protocol {
  id: string;

  /** What `getPool` takes: a fee (Uniswap, Pancake) or a tick spacing (Slipstream, whose fee moves). */
  readonly poolKeyKind: "fee" | "tickSpacing";

  /** Measured, never assumed: 2500 is a Pancake tier, and Uniswap returns spacing 0 for it. */
  readonly poolKeys: readonly number[];

  /** The identity when keyed by tick spacing. Checked against the factory by the conformance suite. */
  tickSpacingFor(poolKey: number): number;

  /** The fee is not the key: read `pool.fee()` (Slipstream pools with one spacing carry different fees). */
  readonly feeIsDynamic: boolean;

  /**
   * Whether the fee can change between blocks. Not derived from `feeIsDynamic`: a fork could key by
   * fee and still move it. "unclassified" is read as "mutable" and is refused for exact quotes.
   */
  readonly feeMutability: "immutable" | "mutable" | "unclassified";

  /**
   * Pool view selector returning the live swap fee for `feeMutability: "mutable"` protocols.
   * Default: `"fee"`. Ramses V2 CL keeps the immutable initial tier in `fee()` and exposes the
   * mutable live fee in `currentFee()`.
   */
  readonly feeReadMethod?: "fee" | "currentFee";

  /** Set where the fee can move while the pool logs nothing: see `V3MovingFees`. */
  readonly movingFees?: V3MovingFees;

  /** The full `slot0`: the shared `V3_POOL_ABI` stops before `feeProtocol`, which then decodes as 0. */
  readonly slot0Abi: Abi;

  /** Slipstream's slot0 index 5 is `unlocked`, a bool that would decode as a 100% protocol fee. */
  readonly protocolFeeInSlot0: boolean;

  /**
   * Per side, from the raw `slot0`. The encodings collide (Pancake: uint16 of 10,000; Uniswap: uint4
   * denominators), and a missing field must throw, never return 0.
   */
  decodeProtocolFees(rawSlot0: readonly unknown[]): { token0: number; token1: number };

  /** Pancake's `Swap` has two extra fields, so another topic0: Uniswap's signature finds no logs. */
  readonly events: {poolCreated: AbiEvent, initialize: AbiEvent, swap: AbiEvent, mint: AbiEvent, burn: AbiEvent}

  /** Slipstream's `PoolCreated` has no `fee` and keys by `tickSpacing`: each fork reads its own. */
  decodePoolCreated(log: EventLog): V3PoolCreated;

  /**
   * One per event, because forks that share a topic0 must share its decoder (`v3StateEvents`):
   * Pancake's `Swap` carries two more fields under another topic0, its `Mint` and `Burn` are Uniswap's.
   */
  readonly poolEventDecoders: {
    swap(log: EventLog): V3SwapEvent;
    mint(log: EventLog): V3LiquidityEvent;
    burn(log: EventLog): V3LiquidityEvent;
  };

  /**
   * "swap-router": deadline inside the 8-field struct, `multicall(bytes[])` (sushiswap, aerodrome).
   * "swap-router-02": 7-field struct, deadline first in `multicall(uint256, bytes[])` (uniswap,
   * pancakeswap). A wrong one reverts at broadcast.
   */
  readonly routerKind: "swap-router" | "swap-router-02";

  /** CREATE2: the deployer (Pancake's PoolDeployer) and the init code (Slipstream's clones) vary. */
  poolAddress(deployment: V3Deployment, tokenA: Address, tokenB: Address, poolKey: number): Address;

  /** Write side only; read ABIs live in `core/abi.ts`. */
  readonly abis: { npm: Abi; router: Abi; quoter: Abi };

  /** A list per chain: Aerodrome runs four Slipstream factories on BASE. Resolve by factory (`v3VenueBySourceId`). */
  readonly chains: Partial<Record<NormalizedChain, V3DeploymentSet>>;
}

/**
 * For a fork whose fee can move while the pool logs nothing (Slipstream: a module adds a part that
 * follows the distance between the tick and its average, so the fee changes with the clock). Such a
 * fee has to be read every cycle, and that is affordable only for the pools it can move on. The
 * fork says here how to tell them apart; the others are read in turn, once a minute.
 */
export interface V3MovingFees {
  /** Asked with every page of pool calls: what a pool's own answer is judged against. */
  venueCalls(deployment: V3Deployment): readonly ContractFunctionParameters[];
  /** What tells one pool's kind; `kind` gets their answers in this order. */
  poolCalls(deployment: V3Deployment, pool: Address): readonly ContractFunctionParameters[];
  /** False when the deployment is no longer what the fork describes (another fee module), which is logged once. An answer is `undefined` where its call failed. */
  describes(deployment: V3Deployment, venueAnswers: readonly unknown[]): boolean;
  /** Never "steady" when it cannot tell: a pool wrongly called steady would be published with an old fee. */
  kind(deployment: V3Deployment, venueAnswers: readonly unknown[], poolAnswers: readonly unknown[]): V3FeeKind;
  /** Gas of one call. A page of reads has to stay under an endpoint's gas limit for one `eth_call`. */
  gas(deployment: V3Deployment): V3FeeReadGas;
}

/** "withheld": a swap in the pool pays something its fee read does not answer, so the pool gets no fee and no record. */
export type V3FeeKind = "steady" | "moving" | "withheld";

export type V3FeeReadGas = { readonly movingFee: number; readonly steadyFee: number; readonly poolCall: number };

export interface V3Venue {
  protocol: V3Protocol;
  deployment: V3Deployment;
}

/** Use this, not `protocol.poolKeys`: a deployment's own table replaces the protocol's. */
export function venuePoolKeys(venue: V3Venue): readonly number[] {
  const table = venue.deployment.poolKeyTable;
  if (!table) return venue.protocol.poolKeys;
  return Object.keys(table).map(Number);
}

/** The override replaces the protocol's table, never adds to it, so it can also remove a key. */
export function venueTickSpacingFor(venue: V3Venue, poolKey: number): number {
  const table = venue.deployment.poolKeyTable;
  if (!table) return venue.protocol.tickSpacingFor(poolKey);
  const spacing = table[poolKey];
  if (spacing === undefined) {
    throw new Error(
      `${venue.protocol.id} deployment ${venue.deployment.factory} on ${venue.deployment.chain} ` +
        `has no ${poolKey} pool key (enabled: ${Object.keys(table).join(", ")})`
    );
  }
  return spacing;
}

/** Periphery structs name the key `fee` or `tickSpacing`, and viem matches tuple fields by name. */
export function poolKeyArg(protocol: V3Protocol, poolKey: number): Record<string, number> {
  return { [protocol.poolKeyKind]: poolKey };
}
