import type { Address } from "viem";
import type { V4Deployment } from "@/pools/v4/core/types";
import type { TrackerDb } from "../../db/open";
import { listPoolsByTokens } from "../../db/repositories/pools";
import type { RpcPool } from "../../providers/pool";
import { planMembership, type MembershipUpdate } from "../../state/plan-membership";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { readV4Snapshot, type V4Snapshot } from "../snapshot";
import type { V4Poller, V4Stream } from "../state";
import { selectV4Eligible } from "./eligible";
import { planRepairs } from "../../clmm/repairs";

/** `rebanded`: pools read again only because their price had moved out of their band */
export type V4PoolsUpdate = MembershipUpdate & { rebanded: number };

/**
 * Makes the stream hold exactly the registry pools the rule selects, each with a state that can
 * be used: evicts what fell out of the whitelist, and in one batch pinned to the cursor admits the
 * new pools, re-reads the resyncing and inconsistent ones, and re-reads the ones whose band no
 * longer covers their price. A pool that could not be read is reported and stays as it was; the
 * next update tries it again.
 */
export async function updateTrackedV4Pools(options: {
  db: TrackerDb;
  pool: RpcPool;
  deployment: Pick<V4Deployment, "stateView" | "multicall3">;
  whitelist: EffectiveWhitelist;
  stream: V4Stream;
  poller: V4Poller;
}): Promise<V4PoolsUpdate> {
  const { db, pool, deployment, whitelist, stream, poller } = options;

  const registry = listPoolsByTokens(db, { chain: stream.scope.chain, family: "v4" }, whitelist.tokens.keys());
  const eligible = selectV4Eligible(registry, whitelist, stream.scope.stream as Address);
  const repairs = planRepairs(stream.snapshot().states, eligible);

  if (repairs.inconsistent.length > 0) stream.markResyncing(repairs.inconsistent);
  const statuses = stream.statuses();
  const plan = planMembership(statuses, new Set(eligible.keys()));

  const { evicted } = stream.evict(plan.evict);

  // a drifted pool keeps its status: only a pool that is already resyncing is read as one
  const drifted = repairs.drifted.filter((poolId) => statuses.get(poolId) === "synced");
  const reads = [...plan.admit, ...plan.resync, ...drifted].map((poolId) => eligible.get(poolId)!);

  let snapshot: V4Snapshot = { states: new Map(), failed: [] };

  if (reads.length > 0) {
    await poller.admit(async (at) => {
      snapshot = await readV4Snapshot(pool, deployment, reads, at);
      return snapshot.states;
    });
  }

  const admitted = plan.admit.filter((poolId) => snapshot.states.has(poolId)).length;
  const resynced = plan.resync.filter((poolId) => snapshot.states.has(poolId)).length;
  const rebanded = drifted.filter((poolId) => snapshot.states.has(poolId)).length;
  return { admitted, resynced, rebanded, evicted, failed: snapshot.failed, eligible: eligible.size };
}
