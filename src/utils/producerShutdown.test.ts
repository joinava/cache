/**
 * @fileoverview `close()`, `close({ signal })` and `[Symbol.asyncDispose]()` of
 * the producer wrappers: what they wait for, what a deadline cuts off, and
 * what they report. Most tests run against all four wrappers.
 */
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  ACCEPT_ANY_REGISTRY,
  captureChannels,
  freshFor100,
  uniqueCacheName,
  waitUntil,
} from "../../test/v2AcceptanceHelpers.js";
import Cache from "../Cache.js";
import {
  bulkHashedInputProducerByInputType,
  bulkProducerByIdType,
  hashedInputProducerByInputType,
  producerByIdType,
  type CloseOptions,
  type HashedInputVariant,
  type ProducerCallOptions,
  type ProducerDirectives,
} from "../index.js";
import MemoryStore from "../stores/MemoryStore/MemoryStore.js";
import { wrapBulkProducer } from "./wrapBulkProducer.js";
import {
  wrapBulkHashedInputProducer,
  wrapHashedInputProducer,
} from "./wrapHashedInputProducer.js";
import wrapProducer from "./wrapProducer.js";

const deadline = new Error("shutdown deadline");

const cacheOver = (
  store = new MemoryStore<{ id: string; content: string }>(),
) =>
  new Cache({
    store,
    name: uniqueCacheName("shutdown"),
    resourceTypes: ACCEPT_ANY_REGISTRY,
  });

type TestCache = ReturnType<typeof cacheOver>;
type Result = { content: string; directives: ProducerDirectives };
type Produce = (id: string, signal: AbortSignal) => Promise<Result>;
type Settings = {
  cache: TestCache;
  disposeTimeoutMs?: number;
  hashInput?: (input: string) => string | Promise<string>;
};
/** One wrapper, called with one id at a time and with one result per call. */
type Client = {
  get: (id: string, options?: { signal?: AbortSignal }) => Promise<unknown>;
  close: (options?: CloseOptions) => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
};

const bulkOf =
  <T>(produce: Produce, idOf: (request: T) => string) =>
  async (requests: readonly T[], { signal }: ProducerCallOptions) =>
    Promise.all(requests.map(async (it) => produce(idOf(it), signal)));

const wrappers = {
  wrapProducer: (settings, produce): Client => {
    const wrapped = wrapProducer(settings, async ({ id }, { signal }) =>
      produce(id, signal),
    );
    return {
      get: async (id, options) => (await wrapped({ id }, options)).content,
      close: wrapped.close,
      [Symbol.asyncDispose]: wrapped[Symbol.asyncDispose],
    };
  },
  wrapBulkProducer: (settings, produce): Client => {
    const wrapped = wrapBulkProducer(
      settings,
      bulkOf(produce, ({ id }: { readonly id: string }) => id),
    );
    return {
      get: async (id, options) => {
        const [result] = await wrapped([{ id }], options);
        return result instanceof Error ? result : result.content;
      },
      close: wrapped.close,
      [Symbol.asyncDispose]: wrapped[Symbol.asyncDispose],
    };
  },
  wrapHashedInputProducer: (settings, produce): Client => {
    const wrapped = wrapHashedInputProducer({
      hashInput: (input: string) => input,
      ...settings,
      produce: async (input, { signal }) => produce(input, signal),
    });
    return {
      get: async (id, options) => (await wrapped(id, options)).content,
      close: wrapped.close,
      [Symbol.asyncDispose]: wrapped[Symbol.asyncDispose],
    };
  },
  wrapBulkHashedInputProducer: (settings, produce): Client => {
    const wrapped = wrapBulkHashedInputProducer({
      hashInput: (input: string) => input,
      ...settings,
      produce: bulkOf(produce, (input: string) => input),
    });
    return {
      get: async (id, options) => {
        const [result] = await wrapped([id], options);
        return result instanceof Error ? result : result?.content;
      },
      close: wrapped.close,
      [Symbol.asyncDispose]: wrapped[Symbol.asyncDispose],
    };
  },
} satisfies Record<string, (settings: Settings, produce: Produce) => Client>;

/** A producer that ignores its signal. Its calls stay open until released. */
const stuckProducer = () => {
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  return {
    signals,
    release: gate.resolve,
    fail: gate.reject,
    started: async (count = 1) =>
      waitUntil(
        () => signals.length === count,
        `${String(count)} calls started`,
      ),
    produce: async (id: string, signal: AbortSignal): Promise<Result> => {
      signals.push(signal);
      await gate.promise;
      return { content: `produced ${id}`, directives: freshFor100 };
    },
  };
};

const turns = async () => {
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
};

/** Whether `promise` has settled once pending work had some turns to run. */
const settlesSoon = async (promise: Promise<unknown>) => {
  let settled = false;
  const settle = () => {
    settled = true;
  };
  void promise.then(settle, settle);
  await turns();
  return settled;
};

const rejectsWithDeadline = async (promise: Promise<unknown>) =>
  assert.rejects(promise, (error) => error === deadline);

const storedContent = async (cache: TestCache, id: string) =>
  (await cache.get({ id, params: {}, directives: {} })).usable?.content;

const storeStale = async (
  cache: TestCache,
  maxStale: { whileRevalidate: number; ifError: number },
) =>
  cache.store([
    {
      id: "a",
      content: "stale",
      initialAge: 10,
      directives: {
        freshUntilAge: 1,
        maxStale: { withoutRevalidation: 0, ...maxStale },
      },
    },
  ]);

// A drain that never ends would otherwise hang the run.
const suiteOptions = { timeout: 20_000 };

for (const [name, wrap] of Object.entries(wrappers)) {
  describe(`${name} shutdown`, suiteOptions, () => {
    it("rejects new calls, and waits for the accepted call and its write", async () => {
      const producer = stuckProducer();
      const cache = cacheOver();
      const writeGate = Promise.withResolvers<void>();
      const store = cache.store.bind(cache);
      mock.method(cache, "store", async (...args: Parameters<typeof store>) => {
        await writeGate.promise;
        return store(...args);
      });
      const client = wrap({ cache }, producer.produce);

      const accepted = client.get("a");
      // close() starts before the cache read ends, so the producer call that
      // it must wait for has not started yet.
      const closing = client.close();
      assert.equal(client.close(), closing);
      await assert.rejects(
        client.get("b"),
        new RegExp(`producer wrapper over cache "${cache.name}" is closed`),
      );
      await producer.started();
      assert.equal(await settlesSoon(closing), false);

      producer.release();
      assert.equal(await accepted, "produced a");
      assert.equal(await settlesSoon(closing), false);

      writeGate.resolve();
      await closing;
      // The cache is still open, because other wrappers can share it.
      assert.equal(await storedContent(cache, "a"), "produced a");
      assert.equal(producer.signals.length, 1);
      assert.equal(producer.signals[0]?.aborted, false);
      await cache.close();
    });

    it("waits for a background refresh", async () => {
      const producer = stuckProducer();
      const cache = cacheOver();
      await storeStale(cache, { whileRevalidate: 1_000, ifError: 0 });
      const client = wrap({ cache }, producer.produce);

      assert.equal(await client.get("a"), "stale");
      const closing = client.close();
      assert.equal(await settlesSoon(closing), false);

      producer.release();
      await closing;
      assert.equal(await storedContent(cache, "a"), "produced a");
      await cache.close();
    });

    it("waits for a producer call whose caller aborted", async () => {
      const producer = stuckProducer();
      const cache = cacheOver();
      const client = wrap({ cache }, producer.produce);
      const controller = new AbortController();

      const call = client.get("a", { signal: controller.signal });
      await producer.started();
      controller.abort();
      await assert.rejects(call, { name: "AbortError" });
      // One caller's abort is not a shutdown.
      assert.equal(producer.signals[0]?.aborted, false);

      const closing = client.close();
      assert.equal(await settlesSoon(closing), false);
      producer.release();
      await closing;
      assert.equal(await storedContent(cache, "a"), "produced a");
      await cache.close();
    });

    it("resolves when a producer call or a write failed", async () => {
      const cache = cacheOver();
      mock.method(cache, "store", async () => {
        throw new Error("write failed");
      });
      const client = wrap({ cache }, async (id) => {
        if (id === "bad") throw new Error("producer failed");
        return { content: id, directives: freshFor100 };
      });

      const calls = Promise.allSettled([client.get("bad"), client.get("good")]);
      await client.close();
      assert.deepEqual(
        (await calls).map(({ status }) => status),
        ["rejected", "fulfilled"],
      );
      await cache.close();
    });

    it("cuts off a producer that ignores its signal, and drops its late result", async () => {
      const producer = stuckProducer();
      const cache = cacheOver();
      const client = wrap({ cache }, producer.produce);
      const controller = new AbortController();

      const call = client.get("a");
      await producer.started();
      const closing = client.close({ signal: controller.signal });
      assert.equal(await settlesSoon(closing), false);
      assert.equal(producer.signals[0]?.aborted, false);

      const callRejects = rejectsWithDeadline(call);
      controller.abort(deadline);
      await rejectsWithDeadline(closing);
      await callRejects;
      assert.equal(producer.signals[0]?.reason, deadline);

      producer.release();
      await turns();
      assert.equal(await storedContent(cache, "a"), undefined);
      await cache.close();
    });

    it("aborts the signals of running producer calls only", async () => {
      const producer = stuckProducer();
      const cache = cacheOver();
      const finished: AbortSignal[] = [];
      const client = wrap({ cache }, async (id, signal) => {
        if (id !== "finished") return producer.produce(id, signal);
        finished.push(signal);
        return { content: id, directives: freshFor100 };
      });

      await client.get("finished");
      const callRejects = rejectsWithDeadline(client.get("a"));
      await producer.started();
      await rejectsWithDeadline(
        client.close({ signal: AbortSignal.abort(deadline) }),
      );
      await callRejects;
      assert.equal(producer.signals[0]?.reason, deadline);
      assert.deepEqual(
        finished.map(({ aborted }) => aborted),
        [false],
      );
      await cache.close();
    });

    it("cuts off a background refresh", async () => {
      const producer = stuckProducer();
      const cache = cacheOver();
      await storeStale(cache, { whileRevalidate: 1_000, ifError: 0 });
      const client = wrap({ cache }, producer.produce);

      assert.equal(await client.get("a"), "stale");
      await rejectsWithDeadline(
        client.close({ signal: AbortSignal.abort(deadline) }),
      );
      await cache.close();
    });

    it("never starts a producer after the cutoff", async () => {
      const producer = stuckProducer();
      const cache = cacheOver();
      const readGate = Promise.withResolvers<void>();
      const method = name.includes("Bulk") ? "getMany" : "get";
      const read = (
        cache[method] as (...args: unknown[]) => Promise<unknown>
      ).bind(cache);
      mock.method(cache, method, async (...args: unknown[]) => {
        await readGate.promise;
        return read(...args);
      });
      const client = wrap({ cache }, producer.produce);
      const capture = captureChannels(cache.name);

      const callRejects = rejectsWithDeadline(client.get("a"));
      await turns();
      const closing = client.close({ signal: AbortSignal.abort(deadline) });
      // The deadline does not limit the read.
      assert.equal(await settlesSoon(closing), false);
      readGate.resolve();

      await rejectsWithDeadline(closing);
      await callRejects;
      capture.stop();
      assert.equal(producer.signals.length, 0);
      assert.equal(capture.produce.length, 0);
      await cache.close();
    });

    it("still waits for a write after the deadline", async () => {
      const cache = cacheOver();
      const writeGate = Promise.withResolvers<void>();
      const store = cache.store.bind(cache);
      mock.method(cache, "store", async (...args: Parameters<typeof store>) => {
        await writeGate.promise;
        return store(...args);
      });
      const client = wrap({ cache }, async (id) => ({
        content: id,
        directives: freshFor100,
      }));

      await client.get("a");
      const closing = client.close({ signal: AbortSignal.abort(deadline) });
      assert.equal(await settlesSoon(closing), false);
      writeGate.resolve();
      // Nothing was cut off, so close() resolves.
      await closing;
      assert.equal(await storedContent(cache, "a"), "a");
      await cache.close();
    });

    it("accepts a deadline from a repeated close(), and ignores one that aborts later", async () => {
      const stuck = stuckProducer();
      const cache = cacheOver();
      const client = wrap({ cache }, stuck.produce);
      const callRejects = rejectsWithDeadline(client.get("a"));
      await stuck.started();
      const closing = client.close();
      assert.equal(
        client.close({ signal: AbortSignal.abort(deadline) }),
        closing,
      );
      await rejectsWithDeadline(closing);
      await callRejects;

      const signals: AbortSignal[] = [];
      const idle = wrap({ cache }, async (id, signal) => {
        signals.push(signal);
        return { content: id, directives: freshFor100 };
      });
      await idle.get("b");
      const controller = new AbortController();
      await idle.close({ signal: controller.signal });
      controller.abort(deadline);
      assert.equal(signals[0]?.aborted, false);
      await cache.close();
    });

    it("disposes with the configured deadline", async () => {
      const producer = stuckProducer();
      const cache = cacheOver();
      const client = wrap({ cache, disposeTimeoutMs: 20 }, producer.produce);
      const callRejects = assert.rejects(client.get("a"), {
        name: "TimeoutError",
      });
      await producer.started();
      // The timer behind AbortSignal.timeout() does not keep Node running.
      const keepAlive = setTimeout(() => {}, 10_000);

      await assert.rejects(client[Symbol.asyncDispose](), {
        name: "TimeoutError",
      });
      clearTimeout(keepAlive);
      await callRejects;
      await cache.close();
    });

    it("disposes after 20 seconds by default, and never with Infinity", async (t) => {
      const cache = cacheOver();
      const timeout = t.mock.method(AbortSignal, "timeout");
      const produce: Produce = async (id) => ({
        content: id,
        directives: freshFor100,
      });

      await wrap({ cache }, produce)[Symbol.asyncDispose]();
      await wrap({ cache, disposeTimeoutMs: Infinity }, produce)[
        Symbol.asyncDispose
      ]();
      await wrap({ cache }, produce).close();

      assert.deepEqual(
        timeout.mock.calls.map((call) => call.arguments),
        [[20_000]],
      );
      await cache.close();
    });

    it("rejects a dispose timeout that a timer cannot hold", () => {
      const cache = cacheOver();
      for (const disposeTimeoutMs of [-1, 1.5, NaN, 2 ** 31]) {
        assert.throws(
          () => wrap({ cache, disposeTimeoutMs }, stuckProducer().produce),
          RangeError,
        );
      }
    });
  });
}

for (const name of [
  "wrapHashedInputProducer",
  "wrapBulkHashedInputProducer",
] as const) {
  describe(`${name} hashing during shutdown`, suiteOptions, () => {
    it("waits for hashInput, and then for the call", async () => {
      const cache = cacheOver();
      const hashed = Promise.withResolvers<string>();
      const client = wrappers[name](
        { cache, hashInput: async () => hashed.promise },
        async (id) => ({ content: `produced ${id}`, directives: freshFor100 }),
      );

      const call = client.get("input");
      const closing = client.close();
      assert.equal(await settlesSoon(closing), false);
      hashed.resolve("hash");
      await closing;
      assert.equal(await call, "produced input");
      assert.equal(await storedContent(cache, "hash"), "produced input");
      await cache.close();
    });

    it("cuts off hashInput", async () => {
      const cache = cacheOver();
      const producer = stuckProducer();
      const client = wrappers[name](
        { cache, hashInput: async () => new Promise<string>(() => {}) },
        producer.produce,
      );

      const callRejects = rejectsWithDeadline(client.get("input"));
      await rejectsWithDeadline(
        client.close({ signal: AbortSignal.abort(deadline) }),
      );
      await callRejects;
      assert.equal(producer.signals.length, 0);
      await cache.close();
    });
  });
}

describe("wrapped producer shutdown", suiteOptions, () => {
  it("serves a stale entry that is usable if error when a call is cut off", async () => {
    const cache = cacheOver();
    await storeStale(cache, { whileRevalidate: 0, ifError: 1_000 });
    const producer = stuckProducer();
    const client = wrappers.wrapProducer({ cache }, producer.produce);

    const call = client.get("a");
    await producer.started();
    const closing = client.close({ signal: AbortSignal.abort(deadline) });

    await rejectsWithDeadline(closing);
    assert.equal(await call, "stale");
    await cache.close();
  });

  it("is disposed by `await using`", async () => {
    const cache = cacheOver();
    const producer = mock.fn(async () => ({
      content: "a",
      directives: freshFor100,
    }));
    let escaped;
    {
      await using wrapped = wrapProducer({ cache }, producer);
      await wrapped({ id: "a" });
      escaped = wrapped;
    }
    await assert.rejects(escaped({ id: "a" }), /is closed/);
    assert.equal(await storedContent(cache, "a"), "a");
    await cache.close();
  });

  it("passes the producer options through every by-type helper", async () => {
    const received: AbortSignal[] = [];
    const single = async (_: unknown, { signal }: ProducerCallOptions) => {
      received.push(signal);
      return { content: "x", directives: freshFor100 };
    };
    const bulk = async (
      requests: readonly unknown[],
      options: ProducerCallOptions,
    ) => Promise.all(requests.map(async (it) => single(it, options)));
    const isString = (input: unknown): input is string =>
      typeof input === "string";
    type Variants = { visits: HashedInputVariant<string, string> };
    const cache = cacheOver();
    const branch = {
      name: "visits" as const,
      hashInput: (input: string) => input,
    };

    const wrapped = [
      wrapProducer(
        { cache },
        producerByIdType(ACCEPT_ANY_REGISTRY, { visits: single }),
      ),
      wrapBulkProducer(
        { cache },
        bulkProducerByIdType(ACCEPT_ANY_REGISTRY, { visits: bulk }),
      ),
      wrapHashedInputProducer({
        cache,
        hashedInputProducer: hashedInputProducerByInputType<Variants>()
          .when(isString, { ...branch, produce: single })
          .build(),
      }),
      wrapBulkHashedInputProducer({
        cache,
        hashedInputProducer: bulkHashedInputProducerByInputType<Variants>()
          .when(isString, { ...branch, produce: bulk })
          .build(),
      }),
    ] as const;
    await wrapped[0]({ id: "1" });
    await wrapped[1]([{ id: "2" }]);
    await wrapped[2]("3");
    await wrapped[3](["4"]);

    assert.equal(received.length, 4);
    received.forEach((signal) => assert.ok(signal instanceof AbortSignal));
    await Promise.all(wrapped.map(async (it) => it.close()));
    await cache.close();
  });
});
