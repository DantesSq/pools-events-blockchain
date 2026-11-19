import { isHex } from "viem";
import type { TrackerDb } from "../../db/open";
import { listCheckpoints, readCheckpoint, type EncodedCheckpoint } from "../../db/repositories/checkpoints";
import type { BlockRef, RegistryRecord } from "../../discovery/types";
import { RpcError } from "../../providers/errors";
import type { RpcPool } from "../../providers/pool";
import type { StreamScope } from "../types";

/** Return one complete canonical snapshot; RPC failures must never masquerade as orphaned history. */
export async function restoreCheckpoint<State extends object>(options: {
  db: TrackerDb;
  pool: RpcPool;
  scope: StreamScope;
  decodeState: (json: string) => State;
}) {
  const { db, pool, decodeState } = options;
  const scope = Object.freeze({ ...options.scope });
  const candidates = listCheckpoints(db, scope);
  for (const candidate of candidates) {
    const canonical = await readCanonicalBlock(pool, candidate.cursor.number);
    if (canonical.hash !== candidate.cursor.hash) continue;
    const checkpoint = readCheckpoint(db, scope, candidate.cursor);
    if (!checkpoint) throw new Error("Checkpoint changed or was pruned during recovery; retry recovery");
    const states = decodeStates(checkpoint, decodeState);
    // Decoding a large tick map can take time; recheck before handing the snapshot to a new stream.
    await readCanonicalBlock(pool, candidate.cursor.number, candidate.cursor);
    return {
      kind: "restored" as const,
      snapshot: { scope: checkpoint.scope, cursor: checkpoint.cursor, states, statuses: checkpoint.statuses },
      replayFrom: checkpoint.cursor.number + 1n,
    };
  }
  return {
    kind: "snapshot-required" as const,
    reason: candidates.length === 0 ? "no-checkpoints" as const : "no-canonical-checkpoint" as const,
  };
}

function decodeStates<State extends object>(checkpoint: EncodedCheckpoint, decode: (json: string) => State) {
  const states = new Map<RegistryRecord["poolId"], State>();
  for (const [poolId, json] of checkpoint.states) {
    const state = decode(json);
    if (state === null || typeof state !== "object") throw new Error("Checkpoint decoder must return a state object");
    states.set(poolId, structuredClone(state));
  }
  return states;
}

async function readCanonicalBlock(pool: RpcPool, number: bigint, expected?: BlockRef): Promise<Readonly<BlockRef>> {
  return pool.use({ role: "head" }, async (client) => {
    const block = await client.getBlock({ blockNumber: number, includeTransactions: false });
    if (block.number === null || block.hash === null) {
      throw new RpcError("Checkpoint block was not returned", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
    }
    if (block.number !== number || !isHex(block.hash, { strict: true }) || block.hash.length !== 66) {
      throw new RpcError("Checkpoint verification returned an invalid header", { method: "eth_getBlockByNumber", knownKind: "invalid-response" });
    }
    const hash = block.hash.toLowerCase() as BlockRef["hash"];
    if (expected && hash !== expected.hash) {
      throw new RpcError("Checkpoint block changed during recovery", { method: "eth_getBlockByNumber", knownKind: "head-moved" });
    }
    return Object.freeze({ number, hash });
  });
}
