import { ContractFunctionExecutionError, type Address, type ContractFunctionParameters, type MulticallReturnType } from "viem";
import type { BlockRef } from "../discovery/types";
import { RpcError } from "./errors";
import type { RpcPool } from "./pool";

/**
 * For an endpoint whose `maxMulticallCalls` the probe has not measured. Every snapshot so far went
 * out through viem's default split by calldata size, which is 256 `getReserves` per `eth_call`:
 * that is the most an unmeasured endpoint has been shown to answer in one request.
 */
const UNMEASURED_MULTICALL_MAX = 256;

/**
 * Contract reads pinned to one block, in pages of one `eth_call` each, sized by the endpoint's
 * measured `maxMulticallCalls`. The results come back in the order of `contracts`, each with its
 * own success or failure. The block is pinned by NUMBER: the caller checks afterwards that it is
 * still canonical.
 */
export async function multicallAt<const contracts extends readonly ContractFunctionParameters[]>(
  pool: RpcPool,
  multicall3: Address,
  contracts: contracts,
  at: Readonly<BlockRef>,
): Promise<MulticallReturnType<contracts, true>> {
  const results: unknown[] = [];
  while (results.length < contracts.length) {
    const from = results.length;
    const page = await pool.use(
      { role: "state", accepts: (measured) => measured.recentState && measured.maxMulticallCalls !== 0 },
      async (client, endpoint) => {
        const batch = contracts.slice(from, from + (endpoint.measured.maxMulticallCalls ?? UNMEASURED_MULTICALL_MAX));
        // batchSize 0 switches viem's own split off, so the page is the request
        const answers = await client.multicall({ multicallAddress: multicall3, blockNumber: at.number, allowFailure: true, batchSize: 0, contracts: batch });
        if (answers.length !== batch.length) {
          throw new RpcError("Multicall answered with a different number of results", { method: "eth_call", knownKind: "invalid-response" });
        }
        // viem answers a failed REQUEST (a 429, a timeout) as a failure of every call in it. Thrown
        // instead, it is the endpoint's failure and the pool reads the page from another one.
        const first = answers[0];
        if (first?.status === "failure" && first.error instanceof ContractFunctionExecutionError && first.error.functionName === "aggregate3") throw first.error;
        return answers;
      },
    );
    results.push(...page);
  }
  return results as MulticallReturnType<contracts, true>;
}
