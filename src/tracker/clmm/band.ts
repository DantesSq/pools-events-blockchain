/** as the pool's tick storage names them; a tick is initialized while `liquidityGross` is above zero */
export type BandTick = { liquidityGross: bigint; liquidityNet: bigint };

/**
 * The tick map inside one price band, both bounds inclusive. Every initialized tick of the band is
 * in `ticks`; a tick OUTSIDE the band is unknown, not empty.
 */
export type TickBand = {
  lower: number;
  upper: number;
  ticks: Map<number, BandTick>;
  /** keys of `ticks`, ascending; touched only when a tick's `liquidityGross` goes from or to zero */
  sorted: number[];
};

/** What a v3 or v4 tracked state shares: the part a liquidity change touches. */
export type LiquidityState = {
  readonly tick: number;
  readonly liquidity: bigint;
  readonly blockNumber: bigint;
  readonly band?: TickBand;
  /**
   * A liquidity change the chain could not have produced from this state was seen, so the state
   * was wrong before it: the pool must be read again and not used meanwhile.
   */
  readonly inconsistent?: true;
};

/** v3's `Mint` and `Burn`, v4's `ModifyLiquidity`: one position's liquidity changing. */
export type LiquidityDelta = { tickLower: number; tickUpper: number; liquidityDelta: bigint };

/**
 * A delta is right only on top of a state that was right before it. The draft is the stream's own
 * copy of the state, so its band is edited in place.
 */
export function applyLiquidityDelta<State extends LiquidityState>(draft: State, change: LiquidityDelta, blockNumber: bigint): State {
  const { tickLower, tickUpper, liquidityDelta } = change;
  // collecting fees is a change of zero
  if (liquidityDelta === 0n) return draft;
  // the position counts as in range by the pool's tick, whether or not its ends are in the band
  const inRange = tickLower <= draft.tick && tickUpper > draft.tick;

  const liquidity = inRange ? draft.liquidity + liquidityDelta : draft.liquidity;

  const possible = liquidity >= 0n &&
    (!draft.band ||
      (moveBandTick(draft.band, tickLower, liquidityDelta, liquidityDelta) &&
        moveBandTick(draft.band, tickUpper, liquidityDelta, -liquidityDelta)));
  if (!possible) return { ...draft, band: undefined, inconsistent: true, blockNumber };
  return { ...draft, liquidity, blockNumber };
}

/** One end of a position. False when the band could not have held that position. */
function moveBandTick(band: TickBand, tick: number, grossDelta: bigint, netDelta: bigint): boolean {
  if (tick < band.lower || tick > band.upper) return true;
  const held = band.ticks.get(tick);
  const liquidityGross = (held?.liquidityGross ?? 0n) + grossDelta;
  const liquidityNet = (held?.liquidityNet ?? 0n) + netDelta;
  // the pool clears a tick whose gross liquidity reaches zero, so no net liquidity can be left on it
  if (liquidityGross < 0n || (liquidityGross === 0n && liquidityNet !== 0n)) return false;
  if (liquidityGross === 0n) {
    band.ticks.delete(tick);
    band.sorted.splice(band.sorted.indexOf(tick), 1);
    return true;
  }
  if (!held) {
    const next = band.sorted.findIndex((other) => other > tick);
    band.sorted.splice(next === -1 ? band.sorted.length : next, 0, tick);
  }
  band.ticks.set(tick, { liquidityGross, liquidityNet });
  return true;
}
