import type { ChainConfig } from "@/chains/types";
import type { RpcPool } from "../../providers/pool";
import { planMembership, type MembershipUpdate } from "../../state/plan-membership";
import type { RegistryPools } from "../../state/registry-pools";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { readV2Reserves, type V2Snapshot } from "../snapshot";
import type { V2Poller, V2Stream } from "../state";
import { selectEligible } from "./eligible";
import { trackedTokens } from "./tracked-tokens";

/**
 * Makes the stream hold exactly the registry pairs the rule selects: evicts what fell out of S,
 * admits the new ones and re-reads the resyncing ones in one batch pinned to the cursor. A pair
 * whose reserves could not be read is reported and stays out (or stays resyncing); the next
 * update tries it again.
 */
export async function updateTrackedPairs(options: {
  /** the v2 registry */
  registry: RegistryPools;
  pool: RpcPool;
  config: Pick<ChainConfig, "chain" | "multicall3">;
  whitelist: EffectiveWhitelist;
  stream: V2Stream;
  poller: V2Poller;
  /** the ban list's pairs (D65): a tracked one is evicted like one that left the whitelist */
  banned?: ReadonlySet<string>;
}): Promise<MembershipUpdate> {
  const { registry, pool, config, whitelist, stream, poller, banned } = options;

  const tokens = trackedTokens(whitelist);
  const eligible = selectEligible(registry.byTokens(tokens), tokens, banned);
  const plan = planMembership(stream.statuses(), eligible);

  const { evicted } = stream.evict(plan.evict);

  const reads = [...plan.admit, ...plan.resync];

  let snapshot: V2Snapshot = { states: new Map(), failed: [] };
  
  if (reads.length > 0) {
    await poller.admit(async (at) => {
      snapshot = await readV2Reserves(pool, config, reads, at);
      return snapshot.states;
    });
  }

  const admitted = plan.admit.filter((poolId) => snapshot.states.has(poolId)).length;
  const resynced = plan.resync.filter((poolId) => snapshot.states.has(poolId)).length;
  return { admitted, resynced, evicted, failed: snapshot.failed, eligible: eligible.size };
}
