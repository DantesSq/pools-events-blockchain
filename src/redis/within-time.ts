/**
 * The limit is spent in slices, each a timer of its own, because a process that was busy past a
 * limit runs the limit's timer before it reads the answer that came in meanwhile. A busy spell of
 * any length then costs one slice, and what was waiting is read before the next one ends. So work
 * that never answers is reported after the limit of free time: later than the clock's by the busy
 * spells in between.
 */
const SLICES = 20;

/** Rejects when `work` has not settled in time. It cannot cancel it: the caller closes what it runs on. */
export async function withinTime<T>(work: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  const limit = new TimeLimit(timeoutMs, what);
  try {
    return await Promise.race([work, limit.expired]);
  } finally {
    limit.clear();
  }
}

class TimeLimit {
  readonly expired: Promise<never>;
  private readonly reject: (error: Error) => void;
  private readonly message: string;
  private readonly sliceMs: number;
  private slicesLeft = SLICES;
  private timer: ReturnType<typeof setTimeout>;

  constructor(timeoutMs: number, what: string) {
    const { promise, reject } = Promise.withResolvers<never>();
    this.expired = promise;
    this.reject = reject;
    this.message = `${what}: no answer within ${timeoutMs} ms`;
    // rounded up: a short limit may run a few milliseconds over, never under
    this.sliceMs = Math.ceil(timeoutMs / SLICES);
    this.timer = setTimeout(() => this.endSlice(), this.sliceMs);
  }

  clear(): void {
    clearTimeout(this.timer);
  }

  private endSlice(): void {
    if (--this.slicesLeft === 0) this.reject(new Error(this.message));
    else this.timer = setTimeout(() => this.endSlice(), this.sliceMs);
  }
}
