import { describe, expect, it } from "bun:test";
import { toEventSelector } from "viem";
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
    const selectors = new Set(tipEvents("BSC").map((event) => toEventSelector(event)));
    expect(discoveryDeployments("BSC").map(({ target }) => target.family)).toEqual(["v2"]);
    expect(selectors.has(toEventSelector(UNIV2_SYNC_EVENT))).toBe(true);
    expect(selectors.has(toEventSelector(POOL_STATE_EVENTS[0]!))).toBe(false);
    expect(selectors.size).toBe(2);
  });
});
