/**
 * @fileoverview `close({ signal })`: what a client's shutdown deadline cuts
 * off, what it leaves alone, and what `close()` reports. Also
 * `[Symbol.asyncDispose]()`, which calls it with a default deadline.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  cacheOver,
  lookup,
  spiedStore,
  suiteOptions,
} from "../../test/fixtures.js";
import {
  captureChannels,
  freshFor100,
  staleWhileRevalidating,
  waitUntil,
} from "../../test/v2AcceptanceHelpers.js";
import {
  bulkProducerByIdType,
  producerByIdType,
  type ProducerCallOptions,
} from "../index.js";
import { wrapHashedInputProducer } from "./wrapHashedInputProducer.js";
import wrapProducer from "./wrapProducer.js";

const deadline = new Error("shutdown deadline");

/** A producer that ignores its signal. Its calls stay open until released. */
const stuckProducer = () => {
  const signals: AbortSignal[] = [];
  const gate = Promise.withResolvers<void>();
  const run = async (signal: AbortSignal) => {
    signals.push(signal);
    await gate.promise;
    return { content: "late", directives: freshFor100 };
  };
  return {
    signals,
    release: gate.resolve,
    single: async (_: unknown, { signal }: ProducerCallOptions) => run(signal),
    bulk: async (
      requests: readonly unknown[],
      { signal }: ProducerCallOptions,
    ) => {
      const result = await run(signal);
      return requests.map(() => result);
    },
    started: async (count: number) =>
      waitUntil(() => signals.length === count, `${count} calls started`),
  };
};

/** Whether `promise` has settled once pending work had some turns to run. */
const settlesSoon = async (promise: Promise<unknown>) => {
  let settled = false;
  const settle = () => {
    settled = true;
  };
  void promise.then(settle, settle);
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
  return settled;
};

const rejectsWithDeadline = async (promise: Promise<unknown>) =>
  assert.rejects(promise, (error) => error === deadline);

describe("close({ signal })", suiteOptions, () => {
  for (const kind of ["single", "bulk"] as const) {
    const wrap = (
      producer: ReturnType<typeof stuckProducer>,
      cache = cacheOver(),
      extra: { maxConcurrentProducerCalls?: number } = {},
    ) =>
      kind === "single"
        ? wrapProducer({ cache, ...extra, produce: producer.single })
        : wrapProducer({
            cache,
            ...extra,
            producerBatching: { maxBatchSize: 1 },
            produceMany: producer.bulk,
          });

    it(`cuts off a ${kind} producer that ignores its signal`, async () => {
      const producer = stuckProducer();
      const controller = new AbortController();
      const client = wrap(producer);

      const read = client.get({ id: "a" });
      const many = client.getMany([{ id: "b" }]);
      await producer.started(2);
      const closing = client.close({ signal: controller.signal });
      assert.equal(await settlesSoon(closing), false);
      assert.equal(producer.signals[0]?.aborted, false);

      controller.abort(deadline);

      await rejectsWithDeadline(read);
      assert.deepEqual(await many, [deadline]);
      await rejectsWithDeadline(closing);
      assert.equal(producer.signals[0]?.reason, deadline);
    });

    it(`never starts the ${kind} producer calls that wait for a slot`, async () => {
      const producer = stuckProducer();
      const controller = new AbortController();
      const cache = cacheOver();
      const client = wrap(producer, cache, { maxConcurrentProducerCalls: 1 });
      const capture = captureChannels(cache.name);

      const reads = ["a", "b", "c"].map(async (id) => client.get({ id }));
      await producer.started(1);
      const closing = client.close({ signal: controller.signal });
      controller.abort(deadline);

      await Promise.all(reads.map(rejectsWithDeadline));
      await rejectsWithDeadline(closing);
      capture.stop();
      assert.equal(producer.signals.length, 1);
      // Only the call that started publishes a message.
      assert.equal(capture.produce.length, 1);
    });
  }

  it("does not store a result that arrives after the cutoff", async () => {
    const producer = stuckProducer();
    const { store } = spiedStore();
    const cache = cacheOver(store);
    const client = wrapProducer({ cache, produce: producer.single });

    const read = client.get({ id: "a" });
    await producer.started(1);
    const closing = client.close({ signal: AbortSignal.abort(deadline) });
    await rejectsWithDeadline(read);
    await rejectsWithDeadline(closing);

    producer.release();
    for (let turn = 0; turn < 20; turn += 1) await nextTurn();
    assert.equal((await cache.get(lookup("a"))).usable, undefined);
    await cache.close();
  });

  it("cuts off a background refresh, after its caller got the stale entry", async () => {
    const producer = stuckProducer();
    const cache = cacheOver();
    await cache.store([{ id: "a", ...staleWhileRevalidating("stale") }]);
    const client = wrapProducer({ cache, produce: producer.single });

    assert.equal((await client.get({ id: "a" })).content, "stale");
    await producer.started(1);
    await rejectsWithDeadline(
      client.close({ signal: AbortSignal.abort(deadline) }),
    );
  });

  it("serves a stale entry that is usable after a producer error", async () => {
    const producer = stuckProducer();
    const cache = cacheOver();
    await cache.store([
      {
        id: "a",
        content: "stale",
        initialAge: 10,
        directives: {
          freshUntilAge: 0,
          maxStale: {
            withoutRevalidation: 0,
            whileRevalidate: 0,
            ifError: 100,
          },
        },
      },
    ]);
    const client = wrapProducer({
      cache,
      produce: producer.single,
      logger: () => {},
    });

    const read = client.get({ id: "a" });
    await producer.started(1);
    const closing = client.close({ signal: AbortSignal.abort(deadline) });
    assert.equal((await read).content, "stale");
    await rejectsWithDeadline(closing);
  });

  it("still waits for a write that started before the cutoff, and resolves", async () => {
    const write = Promise.withResolvers<void>();
    const { store } = spiedStore();
    const storeEntries = store.store.bind(store);
    store.store = async (entries) => {
      await write.promise;
      return storeEntries(entries);
    };
    const client = wrapProducer({
      cache: cacheOver(store),
      produce: async () => ({ content: "a", directives: freshFor100 }),
    });

    await client.get({ id: "a" });
    const closing = client.close({ signal: AbortSignal.abort(deadline) });
    assert.equal(await settlesSoon(closing), false);
    write.resolve();
    // Every producer call finished, so nothing was cut off.
    await closing;
  });

  it("resolves for an idle client, whatever the signal does", async () => {
    const client = wrapProducer({
      cache: cacheOver(),
      produce: stuckProducer().single,
    });
    await client.close({ signal: AbortSignal.abort(deadline) });
  });

  it("lets a repeated close() add a deadline to the drain in progress", async () => {
    const producer = stuckProducer();
    const client = wrapProducer({
      cache: cacheOver(),
      produce: producer.single,
    });
    const read = client.get({ id: "a" });
    await producer.started(1);

    const first = client.close();
    const second = client.close({ signal: AbortSignal.abort(deadline) });
    assert.equal(first, second);
    await rejectsWithDeadline(read);
    await rejectsWithDeadline(first);
  });

  it("does not abort the producer's signal for a caller's abort, or for close() alone", async () => {
    const producer = stuckProducer();
    const controller = new AbortController();
    const client = wrapProducer({
      cache: cacheOver(),
      produce: producer.single,
    });
    const read = client.get({ id: "a" }, { signal: controller.signal });
    await producer.started(1);
    controller.abort(deadline);
    await rejectsWithDeadline(read);

    const closing = client.close();
    await nextTurn();
    assert.equal(producer.signals[0]?.aborted, false);
    producer.release();
    await closing;
    assert.equal(producer.signals[0]?.aborted, false);
  });

  it("gives the signal to sub-producers chosen by id type", async () => {
    const cache = cacheOver();
    const single = stuckProducer();
    const bulk = stuckProducer();
    const clients = [
      wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, {
          visits: single.single,
        }),
      }),
      wrapProducer({
        cache,
        produceMany: bulkProducerByIdType(cache.resourceTypes, {
          visits: bulk.bulk,
        }),
      }),
    ];
    const reads = clients.map(async (client) => client.get({ id: "a" }));
    await Promise.all([single.started(1), bulk.started(1)]);
    const closings = clients.map(async (client) =>
      client.close({ signal: AbortSignal.abort(deadline) }),
    );
    await Promise.all([...reads, ...closings].map(rejectsWithDeadline));
    assert.equal(single.signals[0]?.aborted, true);
    assert.equal(bulk.signals[0]?.aborted, true);
  });
});

describe("close({ signal }) of a hashed-input client", suiteOptions, () => {
  for (const kind of ["single", "bulk"] as const) {
    it(`cuts off a ${kind} producer that ignores its signal`, async () => {
      const producer = stuckProducer();
      const hashInput = (input: string) => `hash:${input}`;
      const client =
        kind === "single"
          ? wrapHashedInputProducer({
              cache: cacheOver(),
              hashInput,
              produce: producer.single,
            })
          : wrapHashedInputProducer({
              cache: cacheOver(),
              hashInput,
              produceMany: producer.bulk,
            });
      const controller = new AbortController();

      const read = client.get("a");
      await producer.started(1);
      const closing = client.close({ signal: controller.signal });
      assert.equal(await settlesSoon(closing), false);
      controller.abort(deadline);

      await rejectsWithDeadline(read);
      await rejectsWithDeadline(closing);
      assert.equal(producer.signals[0]?.reason, deadline);
    });
  }

  it("cuts off input hashing that never finishes", async () => {
    const producer = stuckProducer();
    const client = wrapHashedInputProducer({
      cache: cacheOver(),
      hashInput: async (_: string) => new Promise<string>(() => {}),
      produce: producer.single,
    });
    const controller = new AbortController();

    const read = client.get("a");
    const closing = client.close({ signal: controller.signal });
    assert.equal(await settlesSoon(closing), false);
    controller.abort(deadline);

    await rejectsWithDeadline(read);
    await rejectsWithDeadline(closing);
    assert.equal(producer.signals.length, 0);
  });
});

describe("the producer clients' lifecycle", suiteOptions, () => {
  const wrappers = {
    single: (
      { single }: ReturnType<typeof stuckProducer>,
      options: { disposeTimeoutMs?: number } = {},
    ) => {
      const client = wrapProducer({
        cache: cacheOver(),
        ...options,
        produce: single,
      });
      return { ...client, get: async (id: string) => client.get({ id }) };
    },
    bulk: (
      { bulk }: ReturnType<typeof stuckProducer>,
      options: { disposeTimeoutMs?: number } = {},
    ) => {
      const client = wrapProducer({
        cache: cacheOver(),
        ...options,
        producerBatching: { maxBatchSize: 1 },
        produceMany: bulk,
      });
      return { ...client, get: async (id: string) => client.get({ id }) };
    },
    "hashed-input": (
      { single }: ReturnType<typeof stuckProducer>,
      options: { disposeTimeoutMs?: number } = {},
    ) => {
      const client = wrapHashedInputProducer({
        cache: cacheOver(),
        ...options,
        hashInput: ({ id }: { id: string }) => id,
        produce: single,
      });
      return { ...client, get: async (id: string) => client.get({ id }) };
    },
  };

  for (const [name, wrap] of Object.entries(wrappers)) {
    it(`aborts the signals of running ${name} producer calls only`, async () => {
      const finished = stuckProducer();
      const running = stuckProducer();
      const first = wrap({
        ...finished,
        single: async (request, options) =>
          (finished.signals.length === 0 ? finished : running).single(
            request,
            options,
          ),
        bulk: async (requests, options) =>
          (finished.signals.length === 0 ? finished : running).bulk(
            requests,
            options,
          ),
      });
      const done = first.get("a");
      await finished.started(1);
      finished.release();
      await done;

      const read = first.get("b");
      await running.started(1);
      const closing = first.close({ signal: AbortSignal.abort(deadline) });

      await Promise.all([read, closing].map(rejectsWithDeadline));
      assert.equal(running.signals[0]?.reason, deadline);
      assert.equal(finished.signals[0]?.aborted, false);
    });

    it(`disposes a ${name} client with the configured deadline`, async () => {
      const producer = stuckProducer();
      const client = wrap(producer, { disposeTimeoutMs: 20 });
      const read = client.get("a");
      await producer.started(1);

      // `AbortSignal.timeout` does not keep the process alive.
      const keepAlive = setTimeout(() => {}, 5_000);
      try {
        const timeout = { name: "TimeoutError" };
        await Promise.all([
          assert.rejects(client[Symbol.asyncDispose](), timeout),
          assert.rejects(read, timeout),
        ]);
      } finally {
        clearTimeout(keepAlive);
      }
    });

    it(`disposes a ${name} client after 20 seconds by default, and never with Infinity`, async (t) => {
      const timeout = t.mock.method(AbortSignal, "timeout");
      await wrap(stuckProducer())[Symbol.asyncDispose]();
      await wrap(stuckProducer(), { disposeTimeoutMs: Infinity })[
        Symbol.asyncDispose
      ]();
      assert.deepEqual(
        timeout.mock.calls.map((call) => call.arguments),
        [[20_000]],
      );
    });

    it(`rejects a ${name} dispose timeout that a timer cannot hold`, () => {
      for (const disposeTimeoutMs of [-1, 1.5, NaN, 2 ** 31]) {
        assert.throws(
          () => wrap(stuckProducer(), { disposeTimeoutMs }),
          RangeError,
        );
      }
    });
  }
});
