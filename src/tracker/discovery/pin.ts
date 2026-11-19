import { canonicalHeader } from "../logs/canonical";
import type { HeadTracker } from "../logs/head-tracker";
import type { RpcPool } from "../providers/pool";
import type { BlockRef } from "./types";

/** `confirmations` behind the head; the journal answers first, the network only for what it does not hold. */
export async function confirmedPin(
  pool: RpcPool,
  confirmations: number,
  earliest: bigint,
  tracker?: Pick<HeadTracker, "headers">,
): Promise<BlockRef> {
  const journal = tracker?.headers() ?? [];
  const head = journal.at(-1)?.number ?? await pool.use({ role: "head" }, (client) => client.getBlockNumber({ cacheTime: 0 }));
  const number = head - BigInt(confirmations);
  if (number < earliest) throw new Error(`Block ${earliest} has not reached the confirmation depth`);
  const { hash } = await canonicalHeader(pool, number, journal);
  return { number, hash };
}
