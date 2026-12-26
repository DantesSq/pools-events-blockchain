import { allAlgebraVenues } from "@/pools/algebra/protocols/registry";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import { allV3Venues } from "@/pools/v3/protocols/registry";
import { allV4Venues } from "@/pools/v4/protocols/registry";
import type { NormalizedChain } from "@/types/chains";
import { algebraStreamScope } from "../algebra/state";
import type { StreamScope } from "../state/types";
import { v2StreamScope } from "../v2/state";
import { v3StreamScope } from "../v3/state";
import { v4StreamScope } from "../v4/state";

/**
 * The families the full mode steps: v2 always, and v4, v3 and algebra unless opted out, each only
 * where the chain registers it, so the same default runs on a chain without them. `missing` names a
 * family asked for that the chain has no deployment of.
 *
 * v2 has no opt-out, but a chain may have no v2 DEX worth following (MANTLE, D96): there it is not
 * stepped, as its reader has no `Sync` to ask for.
 */
export function stateFamilies(chain: NormalizedChain, options: { v4: boolean; v3: boolean; algebra?: boolean }) {
  const wantAlgebra = options.algebra ?? false;
  const v2 = allV2Venues().some(({ deployment }) => deployment.chain === chain);
  const v4 = options.v4 ? allV4Venues().filter(({ deployment }) => deployment.chain === chain).map(({ deployment }) => deployment) : [];
  const v3 = options.v3 && allV3Venues().some(({ deployment }) => deployment.chain === chain);
  const algebra = wantAlgebra && allAlgebraVenues().some(({ deployment }) => deployment.chain === chain);
  const missing = [
    ...(v2 ? [] : ["v2"]),
    ...(options.v4 && v4.length === 0 ? ["v4"] : []),
    ...(options.v3 && !v3 ? ["v3"] : []),
    ...(wantAlgebra && !algebra ? ["algebra"] : []),
  ];
  return { v2, v4, v3, algebra, missing };
}

/** Every state stream the full mode runs on the chain: v2, v3 and algebra where registered, one per v4 PoolManager. */
export function stateStreamScopes(chain: NormalizedChain): StreamScope[] {
  const { v2, v4, v3, algebra } = stateFamilies(chain, { v4: true, v3: true, algebra: true });
  return [
    ...(v2 ? [v2StreamScope(chain)] : []),
    ...(v3 ? [v3StreamScope(chain)] : []),
    ...(algebra ? [algebraStreamScope(chain)] : []),
    ...v4.map(({ poolManager }) => v4StreamScope(chain, poolManager)),
  ];
}
