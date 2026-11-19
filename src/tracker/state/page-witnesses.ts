import type { Hash } from "viem";
import type { BlockRef } from "../discovery/types";
import { canonicalHeader } from "../logs/canonical";
import type { BlockHeader, LogPage } from "../logs/types";
import { RpcError } from "../providers/errors";
import type { RpcPool } from "../providers/pool";
import { PageValidationError } from "./prepare-page";

/** Keep hash evidence for empty blocks too, without walking an entire historical catch-up range. */
export async function readPageWitnesses(options: {
  pool: RpcPool;
  reorgDepth: number;
  page: LogPage;
  cursor: BlockRef;
  journal: readonly BlockHeader[];
  head: BlockRef;
}) {
  const { pool, page, cursor, journal, head } = options;
  if (page.from !== cursor.number + 1n || page.to < page.from || page.to > head.number) {
    throw new PageValidationError("range", "Witness page must start immediately after the state cursor");
  }
  const depth = BigInt(options.reorgDepth);
  const journaled = new Map(journal.map((header) => [header.number, header]));
  const end = await canonicalHeader(pool, page.to, journal);
  // Blocks deeper than reorgDepth below the head can no longer be rolled back to; fetching
  // their headers during a long catch-up costs ~reorgDepth requests per page for nothing.
  const reachable = head.number - depth;
  const floor = [page.to - depth, cursor.number, reachable].reduce((a, b) => (a > b ? a : b));
  const headers = [end];
  let child = end;
  while (child.number > floor) {
    const parent = journaled.get(child.number - 1n) ?? await readParent(pool, child);
    if (parent.hash.toLowerCase() !== child.parentHash.toLowerCase()) {
      throw headMoved("Page witnesses disagree with the retained head journal");
    }
    headers.push(parent);
    child = parent;
  }
  if (child.number === cursor.number && child.hash.toLowerCase() !== cursor.hash.toLowerCase()) {
    throw headMoved("Page witnesses do not extend the state cursor");
  }
  return { end, headers: headers.reverse() };
}

async function readParent(pool: RpcPool, child: BlockHeader): Promise<BlockHeader> {
  return pool.use({ role: "head" }, async (client) => {
    const parent = minedHeader(await client.getBlock({ blockHash: child.parentHash, includeTransactions: false }));
    if (parent.hash !== child.parentHash.toLowerCase() || parent.number + 1n !== child.number) {
      throw new RpcError("Parent header does not link to the requested child", { method: "getBlock", knownKind: "invalid-response" });
    }
    return parent;
  });
}

function minedHeader(block: { number: bigint | null; hash: Hash | null; parentHash: Hash }): BlockHeader {
  if (block.number === null || block.hash === null || block.number < 0n) {
    throw new RpcError("Witness request did not return a mined block", { method: "getBlock", knownKind: "behind-head" });
  }
  return Object.freeze({
    number: block.number, hash: block.hash.toLowerCase() as Hash, parentHash: block.parentHash.toLowerCase() as Hash,
  });
}

function headMoved(message: string): RpcError {
  return new RpcError(message, { method: "getBlock", knownKind: "head-moved" });
}
