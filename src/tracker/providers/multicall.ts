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

/** Maximum concurrent multicall pages in flight across the pool's `state` endpoints. */
export const DEFAULT_MULTICALL_CONCURRENCY = 4;

export type MulticallOptions = {
  /** Maximum pages in flight at once; defaults to `DEFAULT_MULTICALL_CONCURRENCY` (4). */
  concurrency?: number;
};

type Range = { from: number; to: number };

/**
 * Contract reads pinned to one block, in pages of one `eth_call` each, sized dynamically to each
 * chosen endpoint's measured `maxMulticallCalls` and executed with bounded concurrency across the
 * pool's healthy `state` endpoints. The results come back in the exact order of `contracts`, each
 * with its own success or failure. The block is pinned by NUMBER: the caller checks afterwards
 * that it is still canonical.
 */
export async function multicallAt<const contracts extends readonly ContractFunctionParameters[]>(
  pool: RpcPool,
  multicall3: Address,
  contracts: contracts,
  at: Readonly<BlockRef>,
  options?: MulticallOptions,
): Promise<MulticallReturnType<contracts, true>> {
  if (contracts.length === 0) return [] as unknown as MulticallReturnType<contracts, true>;

  const concurrency = options?.concurrency ?? DEFAULT_MULTICALL_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid multicall concurrency: ${concurrency}`);
  }

  const pending: Range[] = [{ from: 0, to: contracts.length }];
  const results: unknown[] = new Array(contracts.length);
  let active = 0;
  let aborted = false;
  let hasError = false;
  let firstError: unknown;

  await new Promise<void>((resolve, reject) => {
    const finishIfDone = () => {
      if (active > 0) return;
      if (hasError) reject(firstError);
      else if (pending.length === 0) resolve();
    };

    const runRange = async (initial: Range): Promise<void> => {
      let range = initial;
      const page = await pool.use(
        { role: "state", accepts: (measured) => measured.recentState && measured.maxMulticallCalls !== 0 },
        async (client, endpoint) => {
          const cap = Math.max(1, Math.floor(endpoint.measured.maxMulticallCalls ?? UNMEASURED_MULTICALL_MAX));
          let hasTail = false;
          if (range.to - range.from > cap) {
            // Hand the tail back so sibling workers fan out once this page's RPC is issued.
            // If this endpoint fails and `pool.use` fails over to a smaller-cap endpoint, `range`
            // is already shrunk to this attempt's prefix and will shrink again if needed.
            pending.unshift({ from: range.from + cap, to: range.to });
            range = { from: range.from, to: range.from + cap };
            hasTail = true;
          }
          const batch = contracts.slice(range.from, range.to);
          // Issue this page before waking sibling workers so pages launch in natural index order,
          // then spawn before awaiting so sibling pages execute concurrently.
          // batchSize 0 switches viem's own split off, so the page is the request.
          const pendingAnswers = client.multicall({
            multicallAddress: multicall3,
            blockNumber: at.number,
            allowFailure: true,
            batchSize: 0,
            contracts: batch,
          });
          if (hasTail) spawn();
          const answers = await pendingAnswers;
          if (answers.length !== batch.length) {
            throw new RpcError("Multicall answered with a different number of results", {
              method: "eth_call",
              knownKind: "invalid-response",
            });
          }
          // viem answers a failed REQUEST (a 429, a timeout) as a failure of every call in it. Thrown
          // instead, it is the endpoint's failure and the pool reads the page from another one.
          const first = answers[0];
          if (first?.status === "failure" && first.error instanceof ContractFunctionExecutionError && first.error.functionName === "aggregate3") {
            throw first.error;
          }
          return answers;
        },
      );
      for (let i = 0; i < page.length; i++) results[range.from + i] = page[i];
    };

    const spawn = () => {
      while (!aborted && pending.length > 0 && active < concurrency) {
        const next = pending.shift()!;
        active++;
        void runRange(next)
          .catch((error) => {
            if (!hasError) {
              hasError = true;
              firstError = error;
            }
            aborted = true;
          })
          .finally(() => {
            active--;
            if (!aborted) spawn();
            finishIfDone();
          });
      }
      finishIfDone();
    };

    spawn();
  });

  return results as MulticallReturnType<contracts, true>;
}
