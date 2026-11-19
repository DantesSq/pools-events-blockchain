import { bandDifferences } from "../../../clmm/__tests__/fixtures/band-differences";
import type { PoolId } from "../../../state/undo-journal";
import type { V4SnapshotRequest } from "../../snapshot";
import type { V4TrackedState } from "../../state";

/** A read of exactly the words a tracked state holds: its band's bounds, relative to its own tick. */
export function sameBandRequest(poolId: PoolId, held: V4TrackedState, tickSpacing: number): V4SnapshotRequest {
  return { poolId, tickSpacing, band: { below: held.band!.lower - held.tick, above: held.band!.upper - held.tick } };
}

/** The fields in which a tracked state differs from the chain's; `blockNumber` is the last change, not the read. */
export function differences(held: V4TrackedState, chain: V4TrackedState | undefined): string[] {
  if (!chain?.band || !held.band) return ["unread"];
  const fields: string[] = [];
  for (const field of ["sqrtPriceX96", "tick", "liquidity", "protocolFee", "lpFee"] as const) {
    if (held[field] !== chain[field]) fields.push(field);
  }
  return [...fields, ...bandDifferences(held.band, chain.band)];
}
