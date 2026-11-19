import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "../../db/open";
import type { RpcPool } from "../../providers/pool";
import { restoreCheckpoint } from "../../state/checkpoints/restore";
import { createV2Stream, decodeV2State, v2StreamScope } from "../state";

/** The newest v2 checkpoint whose block is still canonical, as a stream at that block. */
export async function restoreV2Stream(options: { db: TrackerDb; pool: RpcPool; config: Pick<ChainConfig, "chain" | "reorgDepth"> }) {
  const { db, pool, config } = options;
  const restored = await restoreCheckpoint({ db, pool, scope: v2StreamScope(config.chain), decodeState: decodeV2State });
  if (restored.kind !== "restored") return restored;
  return {
    kind: restored.kind,
    stream: createV2Stream({ chain: config.chain, reorgDepth: config.reorgDepth, initial: restored.snapshot }),
  };
}
