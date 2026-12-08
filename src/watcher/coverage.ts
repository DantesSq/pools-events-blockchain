import { openTrackerDb } from "@/tracker/db/open";
import { coverageEnd } from "@/tracker/discovery/head";
import { discoveryDeployments } from "@/tracker/discovery/targets";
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
    return discoveryDeployments(chain).map((deployment) => ({
      deployment: `${deployment.target.family}:${deployment.target.protocol}`,
      coveredTo: Number(coverageEnd(db, deployment)),
    }));
  } finally {
    db.close();
  }
}
