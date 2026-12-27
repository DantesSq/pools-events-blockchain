import { openTrackerDb } from "@/tracker/db/open";
import { coverageEnd } from "@/tracker/discovery/head";
import { discoveryDeployments, type DiscoveryDeployment } from "@/tracker/discovery/targets";
import type { NormalizedChain } from "@/types/chains";

/** a check waits this long behind the tracker's checkpoint, not the 5 s a writer can afford */
const BUSY_TIMEOUT_MS = 2_000;

export type Coverage = { deployment: string; coveredTo: number };

/**
 * How far discovery has read for each deployment of a chain. The tracker's database is opened
 * read-only and closed again on every check, so no read transaction outlives it and a file that was
 * replaced is read anew.
 */
export function readCoverage(path: string, chain: NormalizedChain): Coverage[] {
  const db = openTrackerDb(path, { readonly: true, busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
    const deployments = discoveryDeployments(chain);
    return deployments.map((deployment) => ({
      deployment: coverageLabel(deployment, deployments),
      coveredTo: Number(coverageEnd(db, deployment)),
    }));
  } finally {
    db.close();
  }
}

/** A problem is keyed by its label, so a protocol's second factory on a chain (Slipstream has three on Base) is named with its address. */
export function coverageLabel(deployment: DiscoveryDeployment, all: readonly DiscoveryDeployment[]): string {
  const { family, protocol, sourceAddress } = deployment.target;
  const alone = all.filter(({ target }) => target.family === family && target.protocol === protocol).length === 1;
  return alone ? `${family}:${protocol}` : `${family}:${protocol}:${sourceAddress}`;
}
