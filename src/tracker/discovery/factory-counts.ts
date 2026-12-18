import type { ChainConfig } from "@/chains/types";
import { RpcError } from "../providers/errors";
import type { RpcPool } from "../providers/pool";
import { factoryCountCall } from "./factory-count-call";
import type { DiscoveryTarget } from "./flavours";

/** The pool count of every v2 factory at `blockNumber`, in one multicall; same order as `targets`. */
export async function readFactoryCounts(
  pool: RpcPool,
  config: Pick<ChainConfig, "multicall3">,
  targets: readonly Pick<DiscoveryTarget, "chain" | "protocol" | "sourceAddress">[],
  blockNumber: bigint
): Promise<bigint[]> {
  if (targets.length === 0) return [];
  return pool.use({ role: "state", needsArchive: true, accepts: (measured) => measured.maxMulticallCalls !== 0 }, async (client) => {
    const counts = await client.multicall({
      multicallAddress: config.multicall3,
      blockNumber,
      allowFailure: false,
      contracts: targets.map((target) => factoryCountCall(target)),
    });
    if (counts.length !== targets.length) {
      throw new RpcError("Multicall answered with a different number of results", { method: "eth_call", knownKind: "invalid-response" });
    }
    return counts;
  });
}
