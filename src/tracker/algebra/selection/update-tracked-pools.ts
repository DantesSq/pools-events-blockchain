import type { Address } from "viem";
import { planRepairs } from "../../clmm/repairs";
import type { RpcPool } from "../../providers/pool";
import { planMembership, type MembershipUpdate } from "../../state/plan-membership";
import { ReadBatches } from "../../state/read-batches";
import type { RegistryPools } from "../../state/registry-pools";
import type { PoolId } from "../../state/undo-journal";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { readAlgebraSnapshot, type AlgebraSnapshot } from "../snapshot";
import type { AlgebraPoller, AlgebraStream } from "../state";
import { selectAlgebraEligible } from "./eligible";

export type AlgebraPoolsUpdate = MembershipUpdate & { rebanded: number; uninitialized: PoolId[] };

export async function updateTrackedAlgebraPools(options: {
  registry: RegistryPools;
  pool: RpcPool;
  multicall3: Address;
  whitelist: EffectiveWhitelist;
  stream: AlgebraStream;
  poller: AlgebraPoller;
  uninitialized: ReadonlySet<PoolId>;
  banned?: ReadonlySet<string>;
  batches?: ReadBatches;
}): Promise<AlgebraPoolsUpdate> {
  const { registry, pool, multicall3, whitelist, stream, poller, uninitialized, banned, batches = new ReadBatches() } = options;

  const eligible = selectAlgebraEligible(registry.byTokens(whitelist.tokens.keys()), whitelist, stream.scope.chain, banned);
  const repairs = planRepairs(stream.states(), eligible);

  if (repairs.inconsistent.length > 0) stream.markResyncing(repairs.inconsistent);
  const statuses = stream.statuses();
  const plan = planMembership(statuses, new Set(eligible.keys()));

  const { evicted } = stream.evict(plan.evict);

  const { admit, resync, drifted } = batches.next({
    admit: plan.admit.filter((poolId) => !uninitialized.has(poolId)),
    resync: plan.resync,
    drifted: repairs.drifted.filter((poolId) => statuses.get(poolId) === "synced"),
  });
  const reads = [...admit, ...resync, ...drifted].map((poolId) => eligible.get(poolId)!);

  let snapshot: AlgebraSnapshot = { states: new Map(), failed: [], uninitialized: [] };
  if (reads.length > 0) {
    await poller.admit(async (at) => {
      snapshot = await readAlgebraSnapshot(pool, multicall3, reads, at);
      return snapshot.states;
    });
  }

  batches.finish(snapshot.states);

  const admitted = admit.filter((poolId) => snapshot.states.has(poolId)).length;
  const resynced = resync.filter((poolId) => snapshot.states.has(poolId)).length;
  const rebanded = drifted.filter((poolId) => snapshot.states.has(poolId)).length;
  return {
    admitted,
    resynced,
    rebanded,
    evicted,
    failed: snapshot.failed,
    eligible: eligible.size,
    uninitialized: snapshot.uninitialized,
    waiting: batches.waiting,
  };
}
