/**
 * The operations that a shutdown must wait for.
 *
 * An operation that starts another one must register it before its own end.
 * Then {@link PendingOperations.drain} waits for the whole chain.
 */
export class PendingOperations {
  readonly #pending = new Set<Promise<unknown>>();

  /** Registers `promise` until it settles, and returns it unchanged. */
  track<T>(promise: Promise<T>): Promise<T> {
    this.#pending.add(promise);
    const untrack = () => {
      this.#pending.delete(promise);
    };
    // `.then(f, f)`, not `.finally(f)`: the latter would reject again, and
    // nothing handles that second rejection.
    void promise.then(untrack, untrack);
    return promise;
  }

  /**
   * Registers an operation that ends when the returned value is disposed.
   * Declare it with `using` to cover the rest of a function.
   */
  start(): Disposable {
    const { promise, resolve } = Promise.withResolvers<void>();
    void this.track(promise);
    return { [Symbol.dispose]: resolve };
  }

  /**
   * Resolves when nothing is pending, including operations that were
   * registered during the wait. It never rejects: each operation's owner
   * handles its failure.
   */
  async drain(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled(this.#pending);
  }
}
