import { describe, expect, it } from "bun:test";
import { bitmapWord, initializedTicks, wordRange } from "./tick-bitmap";
import { MAX_TICK, MIN_TICK } from "../v4/core/tick-math";

describe("tick bitmap geometry", () => {
  it("puts 256 compressed ticks in a word, counting down from zero for negative ticks", () => {
    expect([0, 255, 256, -1, -256, -257].map((tick) => bitmapWord(tick, 1))).toEqual([0, 0, 1, -1, -1, -2]);
    expect([0, 15_300, 15_360, -60, -15_360, -15_420].map((tick) => bitmapWord(tick, 60))).toEqual([0, 0, 1, -1, -1, -2]);
  });

  it("counts a tick between two usable ticks with the one below it", () => {
    expect(bitmapWord(59, 60)).toBe(0);
    expect(bitmapWord(-1, 60)).toBe(-1);
    expect(bitmapWord(-15_361, 60)).toBe(-2);
  });

  it("keeps the whole tick range inside int16 words", () => {
    expect(bitmapWord(MIN_TICK, 1)).toBe(-3_466);
    expect(bitmapWord(MAX_TICK, 1)).toBe(3_465);
  });

  it("gives the first and last tick of a word, up to the tick before the next word", () => {
    expect(wordRange(0, 60)).toEqual({ first: 0, last: 15_359 });
    expect(wordRange(-1, 60)).toEqual({ first: -15_360, last: -1 });
    expect(wordRange(3, 1)).toEqual({ first: 768, last: 1_023 });
  });

  it("covers exactly the ticks bitmapWord puts in the word", () => {
    for (const [wordPos, tickSpacing] of [[0, 60], [-1, 60], [2, 200], [-3, 10], [5, 1]] as const) {
      const { first, last } = wordRange(wordPos, tickSpacing);
      expect([first - 1, first, last, last + 1].map((tick) => bitmapWord(tick, tickSpacing))).toEqual([wordPos - 1, wordPos, wordPos, wordPos + 1]);
    }
  });

  it("lists the initialized ticks of a word in ascending order", () => {
    const word = 1n | (1n << 2n) | (1n << 255n);
    expect(initializedTicks(word, 0, 60)).toEqual([0, 120, 15_300]);
    expect(initializedTicks(word, -1, 60)).toEqual([-15_360, -15_240, -60]);
    expect(initializedTicks(word, 3, 1)).toEqual([768, 770, 1_023]);
  });

  it("lists nothing for an empty word", () => {
    expect(initializedTicks(0n, 5, 10)).toEqual([]);
  });

  it("agrees with bitmapWord for every tick it lists", () => {
    for (const wordPos of [-3, -1, 0, 2]) {
      for (const tick of initializedTicks((1n << 256n) - 1n, wordPos, 200)) expect(bitmapWord(tick, 200)).toBe(wordPos);
    }
  });
});
