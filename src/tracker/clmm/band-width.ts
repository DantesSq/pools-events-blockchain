import type { EffectiveToken } from "../whitelist/manager";

/** How far a pool's tick band reaches from its current tick: `below` is negative, `above` positive. */
export type BandWidth = { below: number; above: number };

type PriceMove = { down: number; up: number };
type BandToken = Pick<EffectiveToken, "role" | "stablecoin">;

/** D36: how far the base token's price may fall and rise, in percent, with its ticks still held */
const STABLE: PriceMove = { down: 5, up: 5 };
const HUBS: PriceMove = { down: 30, up: 60 };
const OTHER: PriceMove = { down: 50, up: 150 };

/**
 * The band of a pair by its class: two stablecoin hubs, two hubs, anything else. The moves are
 * those of the BASE token's price in the other token: the base is the hub that is not a
 * stablecoin, or the token that is not a hub.
 */
export function bandWidth(token0: BandToken, token1: BandToken): BandWidth {
  const hubs = token0.role === "hub" && token1.role === "hub";

  if (!hubs) return orient(OTHER, token0.role === "hub", token1.role === "hub");
  const stable0 = token0.stablecoin === true;
  const stable1 = token1.stablecoin === true;
  return orient(stable0 && stable1 ? STABLE : HUBS, stable0, stable1);
}

/**
 * The pool's price is token1 per token0: the base token's price when token0 is the base, its
 * inverse when token1 is. When neither token alone is the quote, the wider side is taken both ways.
 */
function orient(move: PriceMove, token0IsQuote: boolean, token1IsQuote: boolean): BandWidth {
  const down = Math.floor(ticksOf(-move.down));
  const up = Math.ceil(ticksOf(move.up));
  if (token1IsQuote && !token0IsQuote) return { below: down, above: up };
  if (token0IsQuote && !token1IsQuote) return { below: -up, above: -down };
  const reach = Math.max(-down, up);
  return { below: -reach, above: reach };
}

/** a price change in percent as a tick distance: one tick is a price step of 0.01% */
function ticksOf(percent: number): number {
  return Math.log(1 + percent / 100) / Math.log(1.0001);
}
