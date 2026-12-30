/**
 * @fileoverview The shutdown state that the producer clients share: whether
 * the client is closed, its one drain, and the signal that cuts off producer
 * work when the owner's deadline passes.
 *
 * @module
 */
import { addAbortListener } from "node:events";

import type { ProducerCallOptions } from "../types/05_Producer.js";
import { raceWithSignal } from "../utils/utils.js";

/** The options of a producer client's `close()`. */
export type CloseOptions = {
  /**
   * Ends the wait for producers. Without it, `close()` waits for every
   * accepted producer call, however long it takes.
   *
   * When it aborts, no new producer call starts, and running calls are cut
   * off: the client stops waiting for them, aborts the signal that it gave
   * them, and drops their results. Requests that wait for a cut-off call fail
   * with the signal's reason, unless their directives permit a stale entry
   * after a producer error. `close()` then rejects with the same reason.
   *
   * It does not limit Store reads and writes. `close()` still waits for
   * those, so that the Cache and its Store can close next.
   *
   * A repeated `close()` can pass a signal to an earlier call's drain.
   */
  signal?: AbortSignal | undefined;
};

/** How a producer client is closed. */
export type ProducerClientLifecycle = {
  /**
   * Rejects new calls, and waits for the accepted ones and for everything
   * they started: producer calls, background refreshes, and Store writes. It
   * does not close the Cache, which other clients can share.
   *
   * It rejects only if a deadline cut work off. Repeated calls share one
   * shutdown and one result. So if the signal of any call cuts work off, every
   * call rejects, including one that passed no signal. Failed producer calls
   * and failed writes are reported where they always are.
   */
  readonly close: (options?: CloseOptions) => Promise<void>;
  /**
   * Calls `close()` with a signal that aborts after the client's
   * `disposeTimeoutMs`.
   */
  readonly [Symbol.asyncDispose]: () => Promise<void>;
};

const DEFAULT_DISPOSE_TIMEOUT_MS = 20_000;

/** Node's timers run a longer delay after 1 ms instead. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * One client's shutdown. Work that can outlast a deadline goes through
 * {@link ClientShutdown.run}, so that one abort ends all of it.
 */
export class ClientShutdown {
  readonly #cutoff = new AbortController();
  #closing: Promise<void> | undefined;
  #closed = false;
  #cutWorkOff = false;
  readonly #disposeTimeoutMs: number;

  constructor(disposeTimeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS) {
    const isTimerDelay =
      Number.isInteger(disposeTimeoutMs) &&
      disposeTimeoutMs >= 0 &&
      disposeTimeoutMs <= MAX_TIMER_MS;
    if (disposeTimeoutMs !== Infinity && !isTimerDelay) {
      throw new RangeError(
        `disposeTimeoutMs must be Infinity or an integer from 0 to ${String(MAX_TIMER_MS)}, but it is ${String(disposeTimeoutMs)}`,
      );
    }
    this.#disposeTimeoutMs = disposeTimeoutMs;
  }

  /** Aborts when a `close()` signal does. It never aborts otherwise. */
  get signal(): AbortSignal {
    return this.#cutoff.signal;
  }

  /** Whether `close()` was called. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Throws the cutoff's reason if it happened, and records that work was cut off. */
  throwIfCutOff(): void {
    if (!this.signal.aborted) return;
    this.#cutWorkOff = true;
    throw this.signal.reason;
  }

  /**
   * Runs `start`, and rejects with the cutoff's reason as soon as it happens,
   * even if `start`'s promise never settles. `start` does not run after the
   * cutoff.
   *
   * `start` receives a signal of its own, linked to the cutoff only until this
   * method ends. So a listener that `start` leaves on it is freed with the
   * call, instead of staying for the client's lifetime.
   */
  async run<T>(
    start: (options: ProducerCallOptions) => T | Promise<T>,
  ): Promise<T> {
    this.throwIfCutOff();
    const cutoff = this.#cutoff.signal;
    const call = new AbortController();
    using _link = addAbortListener(cutoff, () => {
      call.abort(cutoff.reason);
    });
    try {
      return await raceWithSignal(
        Promise.try(start, { signal: call.signal }),
        call.signal,
      );
    } catch (error) {
      this.throwIfCutOff();
      throw error;
    }
  }

  /** Resolves when `promise` settles, or as soon as the cutoff happens. */
  async settledOrCutOff(promise: Promise<unknown>): Promise<void> {
    try {
      await raceWithSignal(promise, this.signal);
    } catch {
      // Only the end of the wait matters here. The promise's owner handles
      // its rejection.
    }
  }

  /** The client's `close()` and `[Symbol.asyncDispose]()`, over one `drain`. */
  lifecycle(drain: () => Promise<void>): ProducerClientLifecycle {
    return {
      close: (options) => this.#close(options, drain),
      [Symbol.asyncDispose]: () =>
        this.#close(
          this.#disposeTimeoutMs === Infinity
            ? undefined
            : { signal: AbortSignal.timeout(this.#disposeTimeoutMs) },
          drain,
        ),
    };
  }

  /**
   * Closes the client. The first call runs `drain`, and every call returns its
   * result. It rejects if the cutoff ended any work.
   */
  #close(
    options: CloseOptions | undefined,
    drain: () => Promise<void>,
  ): Promise<void> {
    this.#closed = true;
    this.#closing ??= (async () => {
      await drain();
      if (this.#cutWorkOff) throw this.signal.reason;
    })();

    const closing = this.#closing;
    const signal = options?.signal;
    if (signal === undefined) return closing;

    const cutOff = () => {
      this.#cutoff.abort(signal.reason);
    };
    if (signal.aborted) {
      cutOff();
      return closing;
    }
    signal.addEventListener("abort", cutOff, { once: true });
    const stopListening = () => {
      signal.removeEventListener("abort", cutOff);
    };
    void closing.then(stopListening, stopListening);
    return closing;
  }
}
