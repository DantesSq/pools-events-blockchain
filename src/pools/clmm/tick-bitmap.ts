/**
 * The `TickBitmap` geometry of v3 and v4 alike: a tick is divided by the pool's spacing,
 * rounding down, and 256 of those share one 256-bit word, one bit each. `tick-walk` steps by the
 * same words.
 */
const TICKS_PER_WORD = 256;

/** The word a tick's bit is in. A tick between two usable ticks counts with the one below it. */
export function bitmapWord(tick: number, tickSpacing: number): number {
  return Math.floor(Math.floor(tick / tickSpacing) / TICKS_PER_WORD);
}

/**
 * The first and last tick that `bitmapWord` puts in a word. `last` is the tick just before the next
 * word's first, not the last usable tick: a price can sit between those two, still inside this word.
 */
export function wordRange(wordPos: number, tickSpacing: number): { first: number; last: number } {
  const first = wordPos * TICKS_PER_WORD * tickSpacing;
  return { first, last: first + TICKS_PER_WORD * tickSpacing - 1 };
}

/** The initialized ticks of one bitmap word, ascending. */
export function initializedTicks(word: bigint, wordPos: number, tickSpacing: number): number[] {
  const ticks: number[] = [];
  // halving drops the lowest bit, so an odd remainder means the bit at this position is set
  for (let bit = 0, rest = word; rest > 0n; bit++, rest /= 2n) {
    if (rest % 2n === 1n) ticks.push((wordPos * TICKS_PER_WORD + bit) * tickSpacing);
  }
  return ticks;
}
