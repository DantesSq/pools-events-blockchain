import type { Address } from "viem";
import { planRepairs } from "../../clmm/repairs";
import type { RpcPool } from "../../providers/pool";
import { planMembership, type MembershipUpdate } from "../../state/plan-membership";
import { ReadBatches } from "../../state/read-batches";
import type { RegistryPools } from "../../state/registry-pools";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { readV3Snapshot, type V3Snapshot } from "../snapshot";
import type { V3Poller, V3Stream } from "../state";
import { selectV3Eligible } from "./eligible";
import type { PoolId } from "../../state/undo-journal";

/** `rebanded`: pools read again only because their price had moved out of their band */
export type V3PoolsUpdate = MembershipUpdate & { rebanded: number, uninitialized: PoolId[] };

/**
 * Makes the stream hold exactly the registry pools the rule selects, each with a state that can
 * be used: evicts what fell out of the whitelist, and in one batch pinned to the cursor admits the
 * new pools, re-reads the resyncing and inconsistent ones, and re-reads the ones whose band no
 * longer covers their price. A pool that could not be read is reported and stays as it was; the
 * next update tries it again. A pool in `uninitialized` is neither admitted nor read: the caller
 * decides when it is worth reading again.
 */
export async function updateTrackedV3Pools(options: {
  /** the v3 registry */
  registry: RegistryPools;
  pool: RpcPool;
  multicall3: Address;
  whitelist: EffectiveWhitelist;
  stream: V3Stream;
  poller: V3Poller;
  uninitialized: ReadonlySet<PoolId>;
  /** the ban list's pools of this stream (D65): a tracked one is evicted like one that left the whitelist */
  banned?: ReadonlySet<string>;
  /** the stream's own, where a step's reads are limited */
  batches?: ReadBatches;
}): Promise<V3PoolsUpdate> {
  const { registry, pool, multicall3, whitelist, stream, poller, uninitialized, banned, batches = new ReadBatches() } = options;

  const eligible = selectV3Eligible(registry.byTokens(whitelist.tokens.keys()), whitelist, stream.scope.chain, banned);
  const repairs = planRepairs(stream.states(), eligible);

  if (repairs.inconsistent.length > 0) stream.markResyncing(repairs.inconsistent);
  const statuses = stream.statuses();
  const plan = planMembership(statuses, new Set(eligible.keys()));

  const { evicted } = stream.evict(plan.evict);

  // a drifted pool keeps its status: only a pool that is already resyncing is read as one
  const { admit, resync, drifted } = batches.next({
    admit: plan.admit.filter((poolId) => !uninitialized.has(poolId)), resync: plan.resync,
    drifted: repairs.drifted.filter((poolId) => statuses.get(poolId) === "synced"),
  });
  const reads = [...admit, ...resync, ...drifted].map((poolId) => eligible.get(poolId)!);

  let snapshot: V3Snapshot = { states: new Map(), failed: [], uninitialized: [] };
  if (reads.length > 0) {
    await poller.admit(async (at) => {
      snapshot = await readV3Snapshot(pool, multicall3, reads, at);
      return snapshot.states;
    });
  }

  batches.finish(snapshot.states);

  const admitted = admit.filter((poolId) => snapshot.states.has(poolId)).length;
  const resynced = resync.filter((poolId) => snapshot.states.has(poolId)).length;
  const rebanded = drifted.filter((poolId) => snapshot.states.has(poolId)).length;
  return { admitted, resynced, rebanded, evicted, failed: snapshot.failed, eligible: eligible.size, uninitialized: snapshot.uninitialized, waiting: batches.waiting };
}
