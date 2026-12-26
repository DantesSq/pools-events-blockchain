import { describe, expect, it } from "bun:test";
import { toEventSelector } from "viem";
import { ALGEBRA_FACTORY_POOL_EVENT, ALGEBRA_TICK_SPACING_EVENT } from "@/pools/algebra/core/events";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { POOL_STATE_EVENTS } from "@/pools/v4/core/events";
import { discoveryDeployments } from "../../discovery/targets";
import { v3StateEvents } from "../../v3/state/decode-log";
import { tipEvents } from "../tip-events";

describe("the events of a tip read", () => {
  it("are those of every reader of the chain, each once", () => {
    const selectors = tipEvents("ETH").map((event) => toEventSelector(event));
    expect(new Set(selectors).size).toBe(selectors.length);
    const readers = [UNIV2_SYNC_EVENT, ...v3StateEvents("ETH").events, ...POOL_STATE_EVENTS, ...discoveryDeployments("ETH").map(({ creationEvent }) => creationEvent.event)];
    expect(new Set(selectors)).toEqual(new Set(readers.map((event) => toEventSelector(event))));
  });

  it("leave out the families a chain has not registered", () => {
    // BSC registers v2, v3 and v4 and no Algebra factory; no chain is left with v2 alone
    const selectors = new Set(tipEvents("BSC").map((event) => toEventSelector(event)));
    expect(new Set(discoveryDeployments("BSC").map(({ target }) => target.family))).toEqual(new Set(["v2", "v3", "v4"]));
    const readers = [UNIV2_SYNC_EVENT, ...v3StateEvents("BSC").events, ...POOL_STATE_EVENTS, ...discoveryDeployments("BSC").map(({ creationEvent }) => creationEvent.event)];
    expect(selectors).toEqual(new Set(readers.map((event) => toEventSelector(event))));
    expect(selectors.has(toEventSelector(ALGEBRA_FACTORY_POOL_EVENT))).toBe(false);
    expect(selectors.has(toEventSelector(ALGEBRA_TICK_SPACING_EVENT))).toBe(false);
    expect(new Set(tipEvents("ARBITRUM").map((event) => toEventSelector(event))).has(toEventSelector(ALGEBRA_FACTORY_POOL_EVENT))).toBe(true);
  });

  it("hold no Sync on a chain that registers no v2 DEX", () => {
    const selectors = new Set(tipEvents("MANTLE").map((event) => toEventSelector(event)));
    expect(new Set(discoveryDeployments("MANTLE").map(({ target }) => target.family))).toEqual(new Set(["v3"]));
    const readers = [...v3StateEvents("MANTLE").events, ...discoveryDeployments("MANTLE").map(({ creationEvent }) => creationEvent.event)];
    expect(selectors).toEqual(new Set(readers.map((event) => toEventSelector(event))));
    expect(selectors.has(toEventSelector(UNIV2_SYNC_EVENT))).toBe(false);
  });

  it("refuse a chain with nothing registered, whose empty list would ask for every log", () => {
    expect(() => tipEvents("XRP")).toThrow("No protocol is registered for XRP");
  });
});
