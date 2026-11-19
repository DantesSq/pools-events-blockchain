import { allV3Venues } from "@/pools/v3/protocols/registry";
import { allV4Venues } from "@/pools/v4/protocols/registry";
import type { NormalizedChain } from "@/types/chains";

/**
 * The families the full mode steps besides v2: v4 and v3 unless opted out, each only where the
 * chain registers it, so the same default runs on a chain without them. `missing` names a family
 * asked for that the chain has no deployment of.
 */
export function stateFamilies(chain: NormalizedChain, options: { v4: boolean; v3: boolean }) {
  const v4 = options.v4 ? allV4Venues().filter(({ deployment }) => deployment.chain === chain).map(({ deployment }) => deployment) : [];
  const v3 = options.v3 && allV3Venues().some(({ deployment }) => deployment.chain === chain);
  const missing = [...(options.v4 && v4.length === 0 ? ["v4"] : []), ...(options.v3 && !v3 ? ["v3"] : [])];
  return { v4, v3, missing };
}
