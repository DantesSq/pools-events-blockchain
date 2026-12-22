import { parseAbi } from "viem";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import type { DiscoveryTarget } from "./flavours";

const FACTORY_COUNT_ABI = parseAbi([
  "function allPairsLength() view returns (uint256)",
  "function allPoolsLength() view returns (uint256)",
]);

/**
 * The read of how many pools a v2 factory has created: the number its creation logs must add up to.
 * Each protocol declares its selector (`countMethod`, default `allPairsLength`): Aerodrome uses
 * `allPoolsLength` and has no `allPairsLength`, whereas Ramses V2 (also Solidly) uses
 * `allPairsLength` and has no `allPoolsLength`. A reverting call fails the shared multicall.
 */
export function factoryCountCall(target: Pick<DiscoveryTarget, "chain" | "protocol" | "sourceAddress">) {
  const { protocol } = resolveV2Venue(target.protocol, target.chain);
  return {
    address: target.sourceAddress, abi: FACTORY_COUNT_ABI,
    functionName: protocol.countMethod ?? "allPairsLength",
  } as const;
}
