import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "../../db/open";
import type { RpcPool } from "../../providers/pool";
import { restoreCheckpoint } from "../../state/checkpoints/restore";
import { createV4Stream, decodeV4State, v4StreamScope } from "../state";

/** The newest checkpoint of one PoolManager's stream whose block is still canonical, as a stream at that block. */
export async function restoreV4Stream(options: { db: TrackerDb; pool: RpcPool; config: Pick<ChainConfig, "chain" | "reorgDepth">; poolManager: Address }) {
  const { db, pool, config, poolManager } = options;
  const restored = await restoreCheckpoint({ db, pool, scope: v4StreamScope(config.chain, poolManager), decodeState: decodeV4State });
  if (restored.kind !== "restored") return restored;
  return {
    kind: restored.kind,
    stream: createV4Stream({ chain: config.chain, poolManager, reorgDepth: config.reorgDepth, initial: restored.snapshot }),
  };
}
