/** The bitmap word `wordPos` of a pool whose initialized ticks are `ticks`, as the chain stores it. */
export function bitmapWordOf(ticks: Iterable<number>, tickSpacing: number, wordPos: number): bigint {
  let word = 0n;
  for (const tick of ticks) {
    const bit = tick / tickSpacing - wordPos * 256;
    if (bit >= 0 && bit < 256) word += 2n ** BigInt(bit);
  }
  return word;
}
