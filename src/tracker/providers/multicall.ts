import { ContractFunctionExecutionError, type Address, type ContractFunctionParameters, type MulticallReturnType } from "viem";
import type { BlockRef } from "../discovery/types";
import type { EndpointClient } from "./endpoint-client";
import { RpcError } from "./errors";
import type { EndpointInfo, RpcPool } from "./pool";

/**
 * For an endpoint whose `maxMulticallCalls` the probe has not measured. Every snapshot so far went
 * out through viem's default split by calldata size, which is 256 `getReserves` per `eth_call`:
 * that is the most an unmeasured endpoint has been shown to answer in one request.
 */
const UNMEASURED_MULTICALL_MAX = 256;

/**
 * One page at a time: every endpoint's `maxMulticallCalls` was measured with one request in flight.
 * The pool lets no more through than `ChainConfig.maxReadsInFlight` either, so a higher number here
 * does nothing until that one is raised.
 */
export const DEFAULT_MULTICALL_CONCURRENCY = 1;

export type MulticallOptions = {
  concurrency?: number;
};

type Range = { from: number; to: number };

/**
 * Contract reads pinned to one block, in pages of one `eth_call` each, sized to the answering
 * endpoint's measured `maxMulticallCalls`. The results come back in the exact order of `contracts`,
 * each with its own success or failure. The block is pinned by NUMBER: the caller checks afterwards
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

  const results = await new MulticallPages(pool, multicall3, contracts, at, concurrency).run();
  return results as MulticallReturnType<contracts, true>;
}

/** One `multicallAt`: the ranges not yet asked for, the pages in flight and the answers so far. */
class MulticallPages {
  private readonly pool: RpcPool;
  private readonly multicall3: Address;
  private readonly contracts: readonly ContractFunctionParameters[];
  private readonly at: Readonly<BlockRef>;
  private readonly concurrency: number;
  private readonly pending: Range[];
  private readonly results: unknown[];
  private readonly done = Promise.withResolvers<void>();
  private active = 0;
  private failed = false;
  private failure: unknown;

  constructor(pool: RpcPool, multicall3: Address, contracts: readonly ContractFunctionParameters[], at: Readonly<BlockRef>, concurrency: number) {
    this.pool = pool;
    this.multicall3 = multicall3;
    this.contracts = contracts;
    this.at = at;
    this.concurrency = concurrency;
    this.pending = [{ from: 0, to: contracts.length }];
    this.results = new Array(contracts.length);
  }

  async run(): Promise<unknown[]> {
    this.spawn();
    await this.done.promise;
    return this.results;
  }

  /** Starts pages up to `concurrency`, and settles the read once none is in flight. */
  private spawn(): void {
    while (!this.failed && this.pending.length > 0 && this.active < this.concurrency) {
      this.active += 1;
      void this.readPage({ range: this.pending.shift()! });
    }
    if (this.active > 0) return;
    if (this.failed) this.done.reject(this.failure);
    else if (this.pending.length === 0) this.done.resolve();
  }

  /** Never rejects: the first failure stops new pages and is the read's failure once the pages in flight end. */
  private async readPage(claim: { range: Range }): Promise<void> {
    try {
      const page = await this.pool.use(
        { role: "state", accepts: (measured) => measured.recentState && measured.maxMulticallCalls !== 0 },
        (client, endpoint) => this.askEndpoint(client, endpoint, claim),
      );
      for (let i = 0; i < page.length; i++) this.results[claim.range.from + i] = page[i];
    } catch (error) {
      if (!this.failed) this.failure = error;
      this.failed = true;
    }
    this.active -= 1;
    this.spawn();
  }

  private async askEndpoint(client: EndpointClient, endpoint: EndpointInfo, claim: { range: Range }) {
    const cap = Math.max(1, Math.floor(endpoint.measured.maxMulticallCalls ?? UNMEASURED_MULTICALL_MAX));
    const { from, to } = claim.range;
    const hasTail = to - from > cap;
    if (hasTail) {
      // The claim stays cut to this endpoint's page: if it fails and the pool goes on to one with a
      // smaller cap, the claim is cut again and that tail goes back too.
      this.pending.unshift({ from: from + cap, to });
      claim.range = { from, to: from + cap };
    }
    const batch = this.contracts.slice(claim.range.from, claim.range.to);
    // batchSize 0 switches viem's own split off, so the page is the request.
    const answering = client.multicall({
      multicallAddress: this.multicall3,
      blockNumber: this.at.number,
      allowFailure: true,
      batchSize: 0,
      contracts: batch,
    });
    // After this page is issued, so pages go out in index order; not awaited, or the sibling pages
    // would wait for this one and for the place it holds in the pool.
    if (hasTail) this.spawn();
    const answers = await answering;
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
  }
}
