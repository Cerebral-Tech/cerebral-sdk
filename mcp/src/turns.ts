/** Spreads the calls of a client out: some at once, and each a little after the one before. A gateway counts the requests of an address, and a model may ask for much at once. */
export class Turns {
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  private nextAt = 0;

  constructor(
    private readonly atOnce: number,
    private readonly spacingMs: number,
  ) {}

  /** Do `work` when it is its turn. A call whose signal ends while it waits gives its turn up. */
  async take<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.running < this.atOnce) {
      this.running += 1;
    } else {
      await this.queue(signal); // the place of one that ended passes to this one
    }
    try {
      const now = performance.now();
      const wait = this.nextAt - now;
      this.nextAt = Math.max(now, this.nextAt) + this.spacingMs;
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    }
  }

  private queue(signal: AbortSignal): Promise<void> {
    return new Promise((done, fail) => {
      const go = (): void => {
        signal.removeEventListener('abort', stop);
        done();
      };
      const stop = (): void => {
        this.waiting.splice(this.waiting.indexOf(go), 1);
        fail(signal.reason);
      };
      this.waiting.push(go);
      signal.addEventListener('abort', stop, { once: true });
    });
  }
}
