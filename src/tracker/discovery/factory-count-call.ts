import { parseAbi } from "viem";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import type { DiscoveryTarget } from "./flavours";

const FACTORY_COUNT_ABI = parseAbi([
  "function allPairsLength() view returns (uint256)",
  "function allPoolsLength() view returns (uint256)",
]);

/**
 * The read of how many pools a v2 factory has created: the number its creation logs must add up to.
 * A Solidly factory names it `allPoolsLength`. Aerodrome's code has no `allPairsLength`, and a
 * call that reverts fails the whole multicall the head shares between a chain's factories.
 */
export function factoryCountCall(target: Pick<DiscoveryTarget, "chain" | "protocol" | "sourceAddress">) {
  const { protocol } = resolveV2Venue(target.protocol, target.chain);
  return {
    address: target.sourceAddress, abi: FACTORY_COUNT_ABI,
    functionName: protocol.flavor === "solidly" ? "allPoolsLength" : "allPairsLength",
  } as const;
}
