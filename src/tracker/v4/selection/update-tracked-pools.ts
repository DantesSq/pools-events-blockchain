import type { Address } from "viem";
import type { V4Deployment } from "@/pools/v4/core/types";
import type { RpcPool } from "../../providers/pool";
import { planMembership, type MembershipUpdate } from "../../state/plan-membership";
import { ReadBatches } from "../../state/read-batches";
import type { RegistryPools } from "../../state/registry-pools";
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
  /** the v4 registry */
  registry: RegistryPools;
  pool: RpcPool;
  deployment: Pick<V4Deployment, "stateView" | "multicall3">;
  whitelist: EffectiveWhitelist;
  stream: V4Stream;
  poller: V4Poller;
  /** the ban list's pools of this stream (D65): a tracked one is evicted like one that left the whitelist */
  banned?: ReadonlySet<string>;
  /** the stream's own, where a step's reads are limited */
  batches?: ReadBatches;
}): Promise<V4PoolsUpdate> {
  const { registry, pool, deployment, whitelist, stream, poller, banned, batches = new ReadBatches() } = options;

  const eligible = selectV4Eligible(registry.byTokens(whitelist.tokens.keys()), whitelist, stream.scope.stream as Address, banned);
  const repairs = planRepairs(stream.states(), eligible);

  if (repairs.inconsistent.length > 0) stream.markResyncing(repairs.inconsistent);
  const statuses = stream.statuses();
  const plan = planMembership(statuses, new Set(eligible.keys()));

  const { evicted } = stream.evict(plan.evict);

  // a drifted pool keeps its status: only a pool that is already resyncing is read as one
  const { admit, resync, drifted } = batches.next({
    admit: plan.admit, resync: plan.resync, drifted: repairs.drifted.filter((poolId) => statuses.get(poolId) === "synced"),
  });
  const reads = [...admit, ...resync, ...drifted].map((poolId) => eligible.get(poolId)!);

  let snapshot: V4Snapshot = { states: new Map(), failed: [] };

  if (reads.length > 0) {
    await poller.admit(async (at) => {
      snapshot = await readV4Snapshot(pool, deployment, reads, at);
      return snapshot.states;
    });
  }

  batches.finish(snapshot.states);

  const admitted = admit.filter((poolId) => snapshot.states.has(poolId)).length;
  const resynced = resync.filter((poolId) => snapshot.states.has(poolId)).length;
  const rebanded = drifted.filter((poolId) => snapshot.states.has(poolId)).length;
  return { admitted, resynced, rebanded, evicted, failed: snapshot.failed, eligible: eligible.size, waiting: batches.waiting };
}
