/**
 * The block a contract was deployed in, by binary search over "does it have code at block X".
 *
 * Needs an ARCHIVE endpoint (`RpcCapabilities.archive`) — a pruned node answers old blocks with an
 * error, which must surface as a failure and never be read as "no code yet". That is why
 * `hasCodeAt` is expected to THROW on a transport error instead of returning false.
 *
 * Assumes code, once present, stays present. True for every factory and singleton this is used
 * on; a contract that self-destructs and is recreated would need a log-based search instead.
 */
export async function findDeployBlock(
  hasCodeAt: (block: bigint) => Promise<boolean>,
  head: bigint
): Promise<bigint> {
  if (!(await hasCodeAt(head))) throw new Error(`no code at head block ${head}`);

  let low = 0n; // invariant: the deploy block is in [low, high]
  let high = head; // invariant: code exists at `high`
  while (low < high) {
    const mid = (low + high) / 2n;
    if (await hasCodeAt(mid)) high = mid;
    else low = mid + 1n;
  }
  return high;
}
