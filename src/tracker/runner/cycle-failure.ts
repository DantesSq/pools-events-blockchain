import { RpcError, type RpcErrorKind } from "../providers/errors";

/** what no later cycle can cure: a block too big for every endpoint, a request that is wrong, a call the chain itself rejects */
const NEEDS_A_HUMAN: readonly RpcErrorKind[] = ["stuck-stream", "invalid-request", "execution"];

/**
 * A cycle that failed on its endpoints (rate limits, timeouts, lagging nodes) is tried again on the
 * next poll: discovery resumes at its uncovered ranges and a state stream at its cursor. Any other
 * error stops the runner: it is a finding about the data or the code, not about an endpoint.
 */
export function retriesNextCycle(error: unknown): boolean {
  return error instanceof RpcError && !NEEDS_A_HUMAN.includes(error.kind);
}
