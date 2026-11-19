import { describe, expect, it } from "bun:test";
import { parseAbi, toEventSelector } from "viem";
import { POOL_MANAGER_EVENTS } from "./abi";

/**
 * Topic0s are DERIVED from `POOL_MANAGER_EVENTS`, never pasted into filters. These constants are
 * the independent half of that check — the hashes as published — so an edit to a declaration
 * fails here instead of producing a log filter that silently matches nothing.
 */
const EXPECTED: Record<string, string> = {
  Initialize: "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438",
  ModifyLiquidity: "0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec",
  Swap: "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f",
  ProtocolFeeUpdated: "0xe9c42593e71f84403b84352cd168d693e2c9fcd1fdbcc3feb21d92b43e6696f9",
};

describe("v4 PoolManager event topic0s", () => {
  const events = parseAbi(POOL_MANAGER_EVENTS);

  it("declares exactly the tracked events — and not Donate", () => {
    const declared: string[] = events.map((e) => e.name);
    expect(declared.sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const event of events) {
    it(`${event.name} hashes to its published topic0`, () => {
      const topic0: string = toEventSelector(event);
      expect(topic0).toBe(EXPECTED[event.name]!);
    });
  }
});
