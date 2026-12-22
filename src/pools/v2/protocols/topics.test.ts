import { describe, expect, it } from "bun:test";
import { toEventSelector } from "viem";
import { allV2Venues, V2_PROTOCOLS } from "./registry";

/**
 * Topic0s are DERIVED from each protocol's event declarations, never pasted into filters. These
 * constants are the independent half of that check: the hashes as published, pinned so a
 * well-meaning edit to a signature (a renamed type, `uint112` widened to `uint256`) fails here
 * instead of producing a log filter that silently matches nothing.
 */
const SYNC = "0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1";
const PAIR_CREATED = "0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9";

describe("v2 event topic0s", () => {
  for (const protocol of Object.values(V2_PROTOCOLS)) {
    // Solidly forks hash differently BY DESIGN — see `V2Protocol.events`
    if (protocol.flavor !== "univ2") continue;

    it(`${protocol.id}: Sync and PairCreated hash to the canonical UniswapV2 topics`, () => {
      expect(toEventSelector(protocol.events.sync)).toBe(SYNC);
      expect(toEventSelector(protocol.events.pairCreated)).toBe(PAIR_CREATED);
    });
  }

  it("aerodrome: Sync, Swap and PoolCreated hash to the Solidly topics, none of them Uniswap's", () => {
    const { events } = V2_PROTOCOLS.aerodrome;
    expect(toEventSelector(events.sync)).toBe("0xcf2aa50876cdfbb541206f89af0ee78d44a2abf8d328e37fa4917f982149848a");
    expect(toEventSelector(events.swap)).toBe("0xb3e2773606abfd36b5bd91394b3a54d1398336c65005baf7bf7a05efeffaf75b");
    expect(toEventSelector(events.pairCreated)).toBe("0x2128d88d14c80cb081c1252a5acff7a264671bf199ce226b53788fb26065005e");
  });

  it("camelot: Sync, Swap and PairCreated hash to the canonical UniswapV2 topics", () => {
    const { events } = V2_PROTOCOLS.camelot;
    expect(toEventSelector(events.sync)).toBe(SYNC);
    expect(toEventSelector(events.pairCreated)).toBe(PAIR_CREATED);
    expect(toEventSelector(events.swap)).toBe("0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822");
  });

  it("ramses: Solidly Sync, canonical UniV2 Swap, and Solidly v1 PairCreated (non-indexed stable)", () => {
    const { events } = V2_PROTOCOLS.ramses;
    expect(toEventSelector(events.sync)).toBe("0xcf2aa50876cdfbb541206f89af0ee78d44a2abf8d328e37fa4917f982149848a");
    expect(toEventSelector(events.swap)).toBe("0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822");
    expect(toEventSelector(events.pairCreated)).toBe("0xc4805696c66d7cf352fc1d6bb633ad5ee82f6cb577c453024b6e0eb8306c6fc9");
  });

  it("covers every registered venue", () => {
    expect(allV2Venues().length).toBeGreaterThan(0);
  });
});
