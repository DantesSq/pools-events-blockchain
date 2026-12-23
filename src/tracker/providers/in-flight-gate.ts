/**
 * At most `limit` holders at a time; the rest wait in the order they came.
 *
 * The rate limiter spaces the STARTS of requests and does not count the ones still unanswered: at
 * 5 a second an endpoint has five pages in flight before one that takes a second has answered.
 */
export class InFlightGate {
  private readonly limit: number;
  private readonly waiting: (() => void)[] = [];
  private held = 0;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`maxReadsInFlight must be a positive whole number, got ${limit}`);
    this.limit = limit;
  }

  async acquire(): Promise<void> {
    if (this.held < this.limit) {
      this.held += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  release(): void {
    const next = this.waiting.shift();
    // handed over, not freed: one who came later could otherwise take the place before the waiter wakes
    if (next) next();
    else this.held -= 1;
  }
}
