/**
 * @fileoverview The shutdown that every producer wrapper shares: `close()`,
 * its one drain, and the cutoff that ends producer work when a deadline
 * passes.
 *
 * @module
 */
import { addAbortListener } from "node:events";

import { PendingPromisesTracker } from "@zingage/scheduling";
import type { ProducerCallOptions } from "../types/05_RequestPairedProducer.js";
import { raceWithSignal } from "./utils.js";

/** The options of a wrapped producer's `close()`. */
export type CloseOptions = {
  /**
   * Ends the wait for producers. Without it, `close()` waits for every
   * accepted producer call, however long it takes.
   *
   * When it aborts, no new producer call starts, and running calls are cut
   * off: the wrapper stops waiting for them, aborts the signal that it gave
   * them, and drops their results. Requests that wait for a cut-off call fail
   * with the signal's reason, or get their stale entry where the wrapper
   * permits one after a producer error. `close()` then rejects with the same
   * reason.
   *
   * It does not limit store reads and writes. `close()` still waits for
   * those, so that the cache can close next.
   *
   * A repeated `close()` can pass a signal to an earlier call's drain.
   */
  signal?: AbortSignal | undefined;
};

/** What every wrapped producer function carries besides its call signature. */
export type WrappedProducerLifecycle = {
  /**
   * Rejects new calls, and waits for the accepted ones and for everything
   * they started: producer calls, background refreshes, and store writes. It
   * does not close the cache, which other wrappers can share.
   *
   * It rejects only if a deadline cut work off. Repeated calls share one
   * shutdown and one result. So if the signal of any call cuts work off, every
   * call rejects, including one that passed no signal. Failed producer calls
   * and failed writes are reported where they always are.
   */
  readonly close: (options?: CloseOptions) => Promise<void>;
  /**
   * Calls `close()` with a signal that aborts after the wrapper's
   * `disposeTimeoutMs`.
   */
  readonly [Symbol.asyncDispose]: () => Promise<void>;
};

const DEFAULT_DISPOSE_TIMEOUT_MS = 20_000;

/** Node's timers run a longer delay after 1 ms instead. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * One wrapper's shutdown. The wrapper's public function goes through
 * {@link ProducerShutdown.guard}. Everything that can outlive the call that
 * started it goes through {@link ProducerShutdown.operations}, and everything
 * that can outlast a deadline goes through {@link ProducerShutdown.run}.
 */
export class ProducerShutdown {
  readonly #cacheName: string;
  readonly #cutoff = new AbortController();
  #closing: Promise<void> | undefined;
  #cutWorkOff = false;

  /** What `close()` waits for. */
  readonly operations = new PendingPromisesTracker();

  constructor(cacheName: string) {
    this.#cacheName = cacheName;
  }

  /** Throws the cutoff's reason if it happened, and records that work was cut off. */
  throwIfCutOff(): void {
    if (!this.#cutoff.signal.aborted) return;
    this.#cutWorkOff = true;
    throw this.#cutoff.signal.reason;
  }

  /**
   * Runs `start` synchronously, and rejects with the cutoff's reason as soon
   * as it happens, even if `start`'s promise never settles. `start` does not
   * run after the cutoff.
   *
   * `start` receives a signal of its own, linked to the cutoff only until this
   * method ends. So a listener that `start` leaves on it is freed with the
   * call, instead of staying for the wrapper's lifetime.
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

  /**
   * Turns a wrapper's inner function into its public one: calls are rejected
   * once `close()` was called, and `close()` waits for the accepted ones. The
   * result keeps the whole type of `call`, including any overloads.
   */
  guard<F extends (...args: never[]) => Promise<unknown>>(
    call: F,
    disposeTimeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS,
  ): F & WrappedProducerLifecycle {
    const isTimerDelay =
      Number.isInteger(disposeTimeoutMs) &&
      disposeTimeoutMs >= 0 &&
      disposeTimeoutMs <= MAX_TIMER_MS;
    if (disposeTimeoutMs !== Infinity && !isTimerDelay) {
      throw new RangeError(
        `disposeTimeoutMs must be Infinity or an integer from 0 to ${String(MAX_TIMER_MS)}, but it is ${String(disposeTimeoutMs)}`,
      );
    }

    const guarded = (...args: never[]): Promise<unknown> =>
      this.#closing === undefined
        ? this.operations.track(call(...args))
        : Promise.reject(
            new Error(
              `The producer wrapper over cache "${this.#cacheName}" is closed`,
            ),
          );

    // SAFETY: `guarded` passes its arguments to `call` and returns the promise
    // that `call` returned, or one that rejects. So each call signature of `F`
    // also describes `guarded`.
    return Object.assign(guarded as F, {
      close: (options?: CloseOptions) => this.#close(options?.signal),
      [Symbol.asyncDispose]: () =>
        this.#close(
          disposeTimeoutMs === Infinity
            ? undefined
            : AbortSignal.timeout(disposeTimeoutMs),
        ),
    });
  }

  #close(signal: AbortSignal | undefined): Promise<void> {
    this.#closing ??= (async () => {
      await this.operations.drain();
      if (this.#cutWorkOff) throw this.#cutoff.signal.reason;
    })();

    if (signal === undefined) return this.#closing;

    const cutOff = () => {
      this.#cutoff.abort(signal.reason);
    };
    if (signal.aborted) {
      cutOff();
      return this.#closing;
    }
    signal.addEventListener("abort", cutOff, { once: true });
    const stopListening = () => {
      signal.removeEventListener("abort", cutOff);
    };
    void this.#closing.then(stopListening, stopListening);
    return this.#closing;
  }
}
