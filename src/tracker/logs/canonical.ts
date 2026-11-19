import type { BlockRef } from "../discovery/types";
import { RpcError } from "../providers/errors";
import type { RpcPool } from "../providers/pool";
import type { BlockHeader } from "./types";

/**
 * The canonical header at a height. The head journal answers for every height it holds: it is the
 * chain as this cycle's head poll verified it, and a reorg since then is the next poll's to report.
 * Only a height outside the journal costs a request.
 */
export async function canonicalHeader(pool: RpcPool, number: bigint, journal: readonly BlockHeader[] = []): Promise<BlockHeader> {
  const journaled = journal.find((header) => header.number === number);
  if (journaled) return journaled;
  return pool.use({ role: "head" }, async (client) => {
    const block = await client.getBlock({ blockNumber: number, includeTransactions: false });
    if (block.number !== number || !block.hash) {
      throw new RpcError(`Endpoint did not return block ${number}`, { method: "eth_getBlockByNumber", knownKind: "behind-head" });
    }
    return Object.freeze({ number, hash: block.hash, parentHash: block.parentHash });
  });
}

/**
 * Throws `head-moved` unless `pin` is still the canonical block at its height. Pass no journal for
 * what was read by block NUMBER (a range page, a snapshot): only the chain itself can say that
 * height still holds the same block.
 */
export async function checkPin(pool: RpcPool, pin: BlockRef, journal: readonly BlockHeader[] = [], label = "Pinned block"): Promise<void> {
  const canonical = await canonicalHeader(pool, pin.number, journal);
  if (canonical.hash.toLowerCase() !== pin.hash.toLowerCase()) {
    throw new RpcError(`${label} ${pin.number} is no longer canonical`, { method: "eth_getBlockByNumber", knownKind: "head-moved" });
  }
}
