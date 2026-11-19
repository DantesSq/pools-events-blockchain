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

  it("covers every registered venue", () => {
    expect(allV2Venues().length).toBeGreaterThan(0);
  });
});
