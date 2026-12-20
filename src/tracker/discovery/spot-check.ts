import type { TrackerDb } from "../db/open";
import { listPoolIds } from "../db/repositories/pools";
import type { RpcPool } from "../providers/pool";
import type { DiscoveryDeployment } from "./targets";
import type { DiscoverySource } from "./types";

/**
 * "Is the registry complete?" — answered against the CHAIN, for sampled block windows.
 *
 * v2 has an exact global answer (`allPairsLength()` at the pinned block). v4 has none: pools live
 * in a singleton that keeps no count. So completeness is sampled instead — for each window, the
 * set of pool ids in the registry must EQUAL the set of creation logs the chain emitted there.
 * Both directions matter: `missing` is a pool the source lost, `extra` is a pool it invented or
 * misdated.
 *
 * A sample cannot prove completeness; it can only fail to disprove it. That is why the windows
 * always include the FIRST blocks after deployment and the LAST blocks before the pin — the two
 * places an indexer is most likely to be wrong — and why log-based discovery, not this check,
 * remains what makes coverage gapless.
 */

export interface BlockWindow {
  from: bigint;
  to: bigint;
}

export interface WindowResult {
  from: bigint;
  to: bigint;
  onChain: number;
  inRegistry: number;
  missing: string[];
  extra: string[];
}

/**
 * The block a deployment's windows start at. A v2 window is held to the factory's count one block
 * before it and at its end, so where a chain's first blocks hold no state it starts one block after
 * state does. v3 and v4 windows compare logs alone and start at the deploy block everywhere.
 */
export function firstSampledBlock(deployment: DiscoveryDeployment, stateHistoryFromBlock?: bigint): bigint {
  const { target, deployBlock } = deployment;
  if (target.family !== "v2" || stateHistoryFromBlock === undefined || deployBlock >= stateHistoryFromBlock) return deployBlock;
  return stateHistoryFromBlock + 1n;
}

/** `count` windows of `size` blocks: the first and the last of the range, the rest evenly between. */
export function sampleWindows(
  from: bigint,
  to: bigint,
  size: bigint,
  count: number,
): BlockWindow[] {
  const span = to - from + 1n;
  if (span <= size || count <= 1)
    return [{ from, to: span <= size ? to : from + size - 1n }];

  const lastStart = to - size + 1n;
  const starts = new Set<bigint>();
  for (let i = 0; i < count; i++)
    starts.add(from + ((lastStart - from) * BigInt(i)) / BigInt(count - 1));
  return [...starts]
    .sort((a, b) => (a < b ? -1 : 1))
    .map((start) => ({ from: start, to: start + size - 1n }));
}

/** Ids of the pools the chain says `deployment` created in a window — its creation logs, decoded by viem. */
export function createdPoolIdsReader(pool: RpcPool, source: DiscoverySource) {
  if (source.id !== "logs")
    throw new Error("Creation spot checks require a log discovery source");

  return async ({ from, to }: BlockWindow): Promise<string[]> => {
    if (from < 0n || to < from) throw new Error("Invalid spot-check range");

    const pin = await pool.use({ role: "head" }, async (client) => {

      const block = await client.getBlock({
        blockNumber: to,
        includeTransactions: false,
      });

      if (block.number !== to || !block.hash)
        throw new Error("Invalid spot-check pin");
      return { number: to, hash: block.hash };
    });

    const ids: string[] = [];

    await source.checkPin(pin);
    let next = from;
    while (next <= to) {
      const page = await source.page({ from: next, to, pin });
      if (page.rejected > 0)
        throw new Error(
          `Rejected creation logs in spot-check range ${from}..${to}`,
        );

      ids.push(...page.records.map((record) => record.poolId));
      next = page.range.to + 1n;
    }
    return ids;
  };
}

export async function spotCheck(args: {
  db: TrackerDb;
  deployment: DiscoveryDeployment;
  windows: readonly BlockWindow[];
  readCreatedPoolIds(window: BlockWindow): Promise<string[]>;
}): Promise<WindowResult[]> {
  const { db, deployment, windows, readCreatedPoolIds } = args;
  const results: WindowResult[] = [];

  for (const window of windows) {
    const onChain = new Set(await readCreatedPoolIds(window));
    const inRegistry = new Set(
      listPoolIds(db, deployment.target, window.from, window.to),
    );
    results.push({
      ...window,
      onChain: onChain.size,
      inRegistry: inRegistry.size,
      missing: [...onChain].filter((id) => !inRegistry.has(id)),
      extra: [...inRegistry].filter((id) => !onChain.has(id)),
    });
  }
  return results;
}
