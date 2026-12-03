/** Runs operations that share a key one at a time, in call order; different keys run concurrently. */
export class KeyedLock {
  /** Tail of the promise chain per key. */
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    this.tails.set(key, new Promise<void>((resolve) => {
      release = resolve;
    }));
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
