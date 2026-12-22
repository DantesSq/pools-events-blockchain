import type { AlgebraTrackedState } from "@/tracker/algebra/state";
import type { V2TrackedState } from "@/tracker/v2/state";
import type { V3TrackedState } from "@/tracker/v3/state";
import type { V4TrackedState } from "@/tracker/v4/state";
import type { TickBand } from "@/tracker/clmm/band";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";
import type { CamelotFee, SolidlyFee } from "@/tracker/v2/fees/factory-fees";
import {
  CONTRACT_VERSION,
  type StreamId,
  type WireAlgebraPool,
  type WireCamelotPool,
  type WireListedToken,
  type WireSolidlyPool,
  type WireSolidlyV1Pool,
  type WireToken,
  type WireV2Pool,
  type WireV3Pool,
  type WireV4Pool,
} from "./contract";

/** what a record says of a pool that its state does not: from the registry, the protocol and the token catalog */
export type PoolFacts = {
  chain: string;
  stream: StreamId;
  id: string;
  protocol: string;
  /** factory, or PoolManager */
  source: string;
  token0: WireToken;
  token1: WireToken;
};

export function v2Priceable(state: V2TrackedState): boolean {
  return state.reserve0 > 0n && state.reserve1 > 0n;
}

/** Liquidity in range, or somewhere in the band; what lies beyond the band is unknown. */
export function ticksPriceable(state: V3TrackedState | V4TrackedState | AlgebraTrackedState): boolean {
  return !state.inconsistent && state.band !== undefined && state.sqrtPriceX96 > 0n && (state.liquidity > 0n || state.band.sorted.length > 0);
}

export function v2Record(facts: PoolFacts, state: V2TrackedState, feeBps: number): WireV2Pool {
  return {
    ...base(facts, state.blockNumber), family: "v2", factory: facts.source,
    reserve0: String(state.reserve0), reserve1: String(state.reserve1), feeBps,
  };
}

export function solidlyRecord(facts: PoolFacts, state: V2TrackedState, fee: SolidlyFee): WireSolidlyPool {
  return {
    ...base(facts, state.blockNumber), family: "solidly", factory: facts.source,
    reserve0: String(state.reserve0), reserve1: String(state.reserve1), stable: fee.stable, feeBps: fee.feeBps,
  };
}

export function solidlyV1Record(facts: PoolFacts, state: V2TrackedState, fee: SolidlyFee): WireSolidlyV1Pool {
  return {
    ...base(facts, state.blockNumber), family: "solidly-v1", factory: facts.source,
    reserve0: String(state.reserve0), reserve1: String(state.reserve1), stable: fee.stable, feeBps: fee.feeBps,
  };
}

export function camelotRecord(facts: PoolFacts, state: V2TrackedState, fee: CamelotFee): WireCamelotPool {
  return {
    ...base(facts, state.blockNumber), family: "camelot", factory: facts.source,
    reserve0: String(state.reserve0), reserve1: String(state.reserve1), stable: fee.stable, fee0: fee.fee0, fee1: fee.fee1,
  };
}

export function v3Record(facts: PoolFacts, state: V3TrackedState, band: TickBand, tickSpacing: number): WireV3Pool {
  return { ...base(facts, state.blockNumber), family: "v3", factory: facts.source, ...depth(state, band, tickSpacing), fee: state.fee };
}

export function v4Record(facts: PoolFacts, state: V4TrackedState, band: TickBand, tickSpacing: number, hooks: string): WireV4Pool {
  return {
    ...base(facts, state.blockNumber), family: "v4", poolManager: facts.source, hooks, ...depth(state, band, tickSpacing),
    lpFee: state.lpFee, protocolFee: state.protocolFee,
  };
}

export function algebraRecord(
  facts: PoolFacts,
  state: AlgebraTrackedState,
  band: TickBand,
  tickStepMode: WireAlgebraPool["tickStepMode"],
): WireAlgebraPool {
  return {
    ...base(facts, state.blockNumber),
    family: "algebra",
    factory: facts.source,
    ...depth(state, band, state.tickSpacing),
    feeZto: state.feeZto,
    feeOtz: state.feeOtz,
    tickStepMode,
  };
}

/** The whitelist as the token table; a denied token is not in it. In address order, so the same whitelist is always the same table. */
export function listedTokens(whitelist: Pick<EffectiveWhitelist, "tokens">): WireListedToken[] {
  return [...whitelist.tokens.values()]
    .map(({ address, role, stablecoin, aliasOf }) => ({ address, role, stablecoin: stablecoin === true, aliasOf: aliasOf ?? null }))
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
}

function base({ chain, stream, id, protocol, token0, token1 }: PoolFacts, blockNumber: bigint) {
  return { v: CONTRACT_VERSION, chain, stream, id, protocol, token0, token1, block: Number(blockNumber) };
}

/** A walk needs each tick's net liquidity; the gross is only ours, to know when a tick is gone. */
function depth(state: V3TrackedState | V4TrackedState | AlgebraTrackedState, band: TickBand, tickSpacing: number) {
  return {
    sqrtPriceX96: String(state.sqrtPriceX96), tick: state.tick, liquidity: String(state.liquidity), tickSpacing,
    band: { lower: band.lower, upper: band.upper },
    ticks: band.sorted.map((tick): [number, string] => [tick, String(band.ticks.get(tick)!.liquidityNet)]),
  };
}
