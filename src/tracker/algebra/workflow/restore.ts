import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "../../db/open";
import type { RpcPool } from "../../providers/pool";
import { restoreCheckpoint } from "../../state/checkpoints/restore";
import { algebraStreamScope, createAlgebraStream, decodeAlgebraState } from "../state";

/** The newest checkpoint of the chain's algebra stream whose block is still canonical, as a stream at that block. */
export async function restoreAlgebraStream(options: {
  db: TrackerDb;
  pool: RpcPool;
  config: Pick<ChainConfig, "chain" | "reorgDepth">;
}) {
  const { db, pool, config } = options;
  const restored = await restoreCheckpoint({
    db,
    pool,
    scope: algebraStreamScope(config.chain),
    decodeState: decodeAlgebraState,
  });
  if (restored.kind !== "restored") return restored;
  return {
    kind: restored.kind,
    stream: createAlgebraStream({ chain: config.chain, reorgDepth: config.reorgDepth, initial: restored.snapshot }),
  };
}
