import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "../../db/open";
import type { RpcPool } from "../../providers/pool";
import { restoreCheckpoint } from "../../state/checkpoints/restore";
import { createV3Stream, decodeV3State, v3StreamScope } from "../state";

/** The newest checkpoint of the chain's v3 stream whose block is still canonical, as a stream at that block. */
export async function restoreV3Stream(options: { db: TrackerDb; pool: RpcPool; config: Pick<ChainConfig, "chain" | "reorgDepth"> }) {
  const { db, pool, config } = options;
  const restored = await restoreCheckpoint({ db, pool, scope: v3StreamScope(config.chain), decodeState: decodeV3State });
  if (restored.kind !== "restored") return restored;
  return {
    kind: restored.kind,
    stream: createV3Stream({ chain: config.chain, reorgDepth: config.reorgDepth, initial: restored.snapshot }),
  };
}
