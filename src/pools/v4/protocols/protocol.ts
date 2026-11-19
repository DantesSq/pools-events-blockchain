import type { NormalizedChain } from "@/types/chains";
import type { V4DeploymentSet } from "../core/types";

/**
 * THE extension point — but a v4 "protocol" is a much smaller thing than a v3 one, and the type
 * says so by carrying almost nothing.
 *
 * A v4 protocol is ONE PoolManager singleton per chain plus its periphery lenses. There are no
 * per-pool contracts, no CREATE2 addresses, no init-code hashes — a pool is a PoolKey hashed into
 * a bytes32 poolId inside the singleton, so everything the v3 family had to parameterize about
 * address derivation simply does not exist here. What identifies "the protocol" on a chain is the
 * PoolManager address, which is also the canonical source id every poolId is namespaced under.
 *
 * The extension point still has to exist, for two reasons:
 *
 *  - PANCAKE INFINITY AND THE OTHER V4-ALIKES ARE NOT THIS PROTOCOL. They run a different
 *    singleton with different periphery (different lens ABIs, different quoter), and their pools
 *    live in a different poolId namespace. Registering them as extra `chains` entries of uniswap
 *    would merge two namespaces that share nothing but a hash function.
 *  - THE POOL MANAGER ADDRESS IS THE CANONICAL SOURCE ID, and the registry is the one place that
 *    binds (chain, manager) to a protocol — `v4VenueBySourceId` resolves through it exactly as
 *    v3's factory index resolves through factories.
 *
 * DELIBERATELY ABSENT (the v2/v3 doctrine: every field is justified by an OBSERVED divergence,
 * nothing exists for symmetry):
 *
 *  - No `poolKeys`/tier table. v4 pool keys are open-ended — any (fee, tickSpacing, hooks) combo
 *    can be initialized by anyone — so tier enumeration is DISCOVERY's job, not the registry's.
 *    A declared tier list here would be a fiction the chain never promised.
 *  - No ABI fields. The read surface (StateView, posm, quoter, manager events) is universal for
 *    this family and lives in `core/abi.ts`; the first v4-alike whose lens ABI actually diverges
 *    earns the field, with the divergence recorded.
 */
export interface V4Protocol {
  /** Matches the repo's dexId vocabulary — "uniswap". */
  id: string;

  /**
   * Per-chain deployments. Partial because no protocol is deployed everywhere; a NON-EMPTY LIST
   * per chain because nothing prevents a protocol from ever shipping a second same-chain
   * singleton — and when one exists, `(protocolId, chain)` stops naming a deployment. The
   * canonical PoolManager address does: resolve with `v4VenueBySourceId`; `resolveV4Venue`
   * survives as a convenience that THROWS when the pair is ambiguous.
   */
  readonly chains: Partial<Record<NormalizedChain, V4DeploymentSet>>;
}
