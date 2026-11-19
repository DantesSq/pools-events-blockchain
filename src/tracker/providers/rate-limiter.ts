/**
 * Evenly SPACED requests, no bursts: a slot every `1000 / requestsPerSecond` ms.
 *
 * Public endpoints meter in short windows, so a burst that fits a per-second budget still trips
 * them. Spacing is also what makes concurrent callers safe without a queue — each `acquire` books
 * the next slot synchronously, then sleeps until it.
 */
export interface RateLimiter {
  acquire(): Promise<void>;
}

export function createRateLimiter(options: {
  requestsPerSecond: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}): RateLimiter {
  const { requestsPerSecond, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = options;
  if (!(requestsPerSecond > 0)) throw new Error(`requestsPerSecond must be positive, got ${requestsPerSecond}`);

  const spacingMs = 1000 / requestsPerSecond;
  let nextSlotAt = -Infinity;

  return {
    async acquire() {
      const slot = Math.max(now(), nextSlotAt);
      nextSlotAt = slot + spacingMs;
      const wait = slot - now();
      if (wait > 0) await sleep(wait);
    },
  };
}
