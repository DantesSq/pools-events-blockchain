import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import { UNIV2_FACTORY_ABI } from "@/pools/v2/protocols/univ2-abi";
import { RpcError } from "../providers/errors";
import type { RpcPool } from "../providers/pool";

/** `allPairsLength` of every factory at `blockNumber`, in one multicall; same order as `factories`. */
export async function readFactoryCounts(
  pool: RpcPool,
  config: Pick<ChainConfig, "multicall3">,
  factories: readonly Address[],
  blockNumber: bigint
): Promise<bigint[]> {
  if (factories.length === 0) return [];
  return pool.use({ role: "state", needsArchive: true, accepts: (measured) => measured.maxMulticallCalls !== 0 }, async (client) => {
    const counts = await client.multicall({
      multicallAddress: config.multicall3,
      blockNumber,
      allowFailure: false,
      contracts: factories.map((address) => ({ address, abi: UNIV2_FACTORY_ABI, functionName: "allPairsLength" } as const)),
    });
    if (counts.length !== factories.length) {
      throw new RpcError("Multicall answered with a different number of results", { method: "eth_call", knownKind: "invalid-response" });
    }
    return counts;
  });
}
