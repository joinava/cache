import { expect } from "chai";
import { describe, it, mock } from "node:test";
import type { IsEqual } from "type-fest";

import {
  captureChannels,
  expectCachePathFetch,
  expectRejection,
  expectType,
  freshFor100,
  uniqueCacheName,
  waitUntil,
  TWO_TYPE_REGISTRY,
} from "../test/v2AcceptanceHelpers.js";
import Cache from "./cache/Cache.js";
import {
  MemoryStore,
  wrapHashedInputProducer,
  type OnlyIfCached,
} from "./index.js";
import wrapProducer from "./wrapProducer/wrapProducer.js";

/**
 * The `onlyIfCached` call option: a request answered only from the cache,
 * never by waiting on the producer, with `undefined` for a miss.
 */

const serveAndRevalidate = {
  onUsableWhileRevalidate: "serve-and-revalidate",
} as const satisfies OnlyIfCached;
const treatAsMiss = {
  onUsableWhileRevalidate: "treat-as-miss",
} as const satisfies OnlyIfCached;

// Entries backdated 10s with a 1s freshness lifetime, so 9s stale. Neither
// depends on wall-clock timing within a test.
const staleWhileRevalidateEntry = (id: `site:${string}`) => ({
  id,
  content: "stale",
  date: new Date(Date.now() - 10_000),
  directives: {
    freshUntilAge: 1,
    maxStale: { withoutRevalidation: 0, whileRevalidate: 100, ifError: 100 },
  },
});
const staleIfErrorOnlyEntry = (id: `site:${string}`) => ({
  id,
  content: "stale-if-error",
  date: new Date(Date.now() - 10_000),
  directives: {
    freshUntilAge: 1,
    maxStale: { withoutRevalidation: 0, whileRevalidate: 5, ifError: 100 },
  },
});

const makeHarness = (label: string) => {
  const name = uniqueCacheName(label);
  const store = new MemoryStore();
  const cache = new Cache({
    store,
    name,
    resourceTypes: TWO_TYPE_REGISTRY,
  });
  const producer = mock.fn(async (_req: { id: string }) => ({
    content: "from-producer",
    directives: freshFor100,
  }));
  const capture = captureChannels(name);
  return {
    name,
    store,
    cache,
    producer,
    capture,
    async [Symbol.asyncDispose]() {
      capture.stop();
      await cache.close();
    },
  };
};

const missMessage = (
  name: string,
  resourceId: string,
  directivesImpliedBypass = false,
) => ({
  cache: name,
  resourceType: "site_day",
  resourceId,
  directives: directivesImpliedBypass ? { maxAge: 0 } : {},
  collapsed: false,
  disposition: "missed-on-only-if-cached",
  directivesImpliedBypass,
});

describe("onlyIfCached: get", () => {
  it("returns undefined on a miss, never calls the producer, and reports missed-on-only-if-cached", async () => {
    await using h = makeHarness("oic-miss");
    const get = wrapProducer({ cache: h.cache, produce: h.producer });
    const onStore = mock.fn((_stored: Promise<void>) => {});

    for (const onlyIfCached of [serveAndRevalidate, treatAsMiss]) {
      const res = await get.get({ id: "site:a" }, { onlyIfCached, onStore });
      expect(res).to.equal(undefined);
    }

    expect(h.producer.mock.callCount()).to.equal(0);
    expect(h.capture.fetch).to.deep.equal([
      missMessage(h.name, "site:a"),
      missMessage(h.name, "site:a"),
    ]);
    expect(h.capture.produce).to.deep.equal([]);
    // onStore is still notified, with nothing to wait for.
    expect(onStore.mock.callCount()).to.equal(2);
    await onStore.mock.calls[0]?.arguments[0];
  });

  it("serves a usable entry without calling the producer", async () => {
    await using h = makeHarness("oic-hit");
    await h.cache.store([
      { id: "site:a", content: "cached", directives: freshFor100 },
    ]);
    const get = wrapProducer({ cache: h.cache, produce: h.producer });

    const res = await get.get({ id: "site:a" }, { onlyIfCached: treatAsMiss });
    expect(res?.content).to.equal("cached");
    expect(h.producer.mock.callCount()).to.equal(0);
    expectCachePathFetch(h.capture.fetch[0], {
      cache: h.name,
      resourceType: "site_day",
      resourceId: "site:a",
      collapsed: false,
      disposition: "served-from-cache",
      vary: {},
    });
  });

  it('"serve-and-revalidate" serves a usable-while-revalidate entry and revalidates in the background', async () => {
    await using h = makeHarness("oic-swr-serve");
    await h.cache.store([staleWhileRevalidateEntry("site:a")]);
    const get = wrapProducer({ cache: h.cache, produce: h.producer });

    const res = await get.get(
      { id: "site:a" },
      { onlyIfCached: serveAndRevalidate },
    );
    expect(res?.content).to.equal("stale");
    expect(h.capture.fetch[0]?.disposition).to.equal(
      "served-stale-while-revalidating",
    );
    await waitUntil(() => h.capture.produce.length === 1, "revalidation");
    expect(h.capture.produce[0]?.trigger).to.equal("revalidation");
    expect(h.producer.mock.callCount()).to.equal(1);
  });

  it('"treat-as-miss" returns undefined for a usable-while-revalidate entry and never contacts the producer', async () => {
    await using h = makeHarness("oic-swr-miss");
    await h.cache.store([staleWhileRevalidateEntry("site:a")]);
    const get = wrapProducer({ cache: h.cache, produce: h.producer });

    const res = await get.get({ id: "site:a" }, { onlyIfCached: treatAsMiss });
    expect(res).to.equal(undefined);
    expect(h.capture.fetch).to.deep.equal([missMessage(h.name, "site:a")]);
    // Give a (wrongly started) background revalidation time to show up.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.producer.mock.callCount()).to.equal(0);
    expect(h.capture.produce).to.deep.equal([]);
  });

  it("does not serve an entry that is usable only if the producer errors", async () => {
    await using h = makeHarness("oic-if-error");
    await h.cache.store([staleIfErrorOnlyEntry("site:a")]);
    const get = wrapProducer({ cache: h.cache, produce: h.producer });

    for (const onlyIfCached of [serveAndRevalidate, treatAsMiss]) {
      expect(await get.get({ id: "site:a" }, { onlyIfCached })).to.equal(
        undefined,
      );
    }
    expect(h.producer.mock.callCount()).to.equal(0);
  });

  it("does not wait on a producer invocation already in flight", async () => {
    await using h = makeHarness("oic-in-flight");
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const slowProducer = mock.fn(async (_req: { id: string }) => {
      await release;
      return { content: "slow", directives: freshFor100 };
    });
    const get = wrapProducer({ cache: h.cache, produce: slowProducer });

    const normal = get.get({ id: "site:a" });
    await waitUntil(() => slowProducer.mock.callCount() === 1, "producer");
    const res = await get.get({ id: "site:a" }, { onlyIfCached: treatAsMiss });
    expect(res).to.equal(undefined);

    resolve();
    expect((await normal).content).to.equal("slow");
    expect(slowProducer.mock.callCount()).to.equal(1);
  });

  it("serves an entry whose store write is still in flight", async () => {
    await using h = makeHarness("oic-pending-write");
    const { promise: writeGate, resolve: releaseWrite } =
      Promise.withResolvers<void>();
    const realStore = h.store.store.bind(h.store);
    mock.method(
      h.store,
      "store",
      async (...args: Parameters<typeof realStore>) => {
        await writeGate;
        return realStore(...args);
      },
    );
    const get = wrapProducer({ cache: h.cache, produce: h.producer });

    expect((await get.get({ id: "site:a" })).content).to.equal("from-producer");
    const res = await get.get({ id: "site:a" }, { onlyIfCached: treatAsMiss });
    expect(res?.content).to.equal("from-producer");
    expect(h.producer.mock.callCount()).to.equal(1);
    // The write had not landed, so the overlay answered...
    expect(h.capture.storeEntry).to.deep.equal([]);
    releaseWrite();
    // ...and it does land once released (the gate was really in the way).
    await waitUntil(() => h.capture.storeEntry.length === 1, "write lands");
  });

  it("treats bypass directives as a miss, without reading the cache, even when a fresh entry exists", async () => {
    await using h = makeHarness("oic-bypass");
    await h.cache.store([
      { id: "site:a", content: "cached", directives: freshFor100 },
    ]);
    const getSpy = mock.method(h.store, "get");
    const get = wrapProducer({ cache: h.cache, produce: h.producer });
    const onStore = mock.fn((_stored: Promise<void>) => {});

    // e.g. a computed `Math.max(0, budget - elapsed)` that reached 0.
    const res = await get.get(
      { id: "site:a", directives: { maxAge: 0 } },
      { onlyIfCached: serveAndRevalidate, onStore },
    );
    expect(res).to.equal(undefined);
    expect(getSpy.mock.callCount()).to.equal(0);
    expect(h.capture.read).to.deep.equal([]);
    expect(h.producer.mock.callCount()).to.equal(0);
    expect(h.capture.fetch).to.deep.equal([
      missMessage(h.name, "site:a", true),
    ]);
    expect(onStore.mock.callCount()).to.equal(1);
  });

  it('rethrows a cache read failure even under onCacheReadFailure: "call-producer"', async () => {
    await using h = makeHarness("oic-read-failure");
    const readError = new Error("store down");
    mock.method(h.store, "get", async () => {
      throw readError;
    });
    const get = wrapProducer({
      cache: h.cache,
      onCacheReadFailure: "call-producer",
      produce: h.producer,
    });

    const error = await expectRejection(
      get.get({ id: "site:a" }, { onlyIfCached: serveAndRevalidate }),
    );
    expect(error).to.equal(readError);
    expect(h.producer.mock.callCount()).to.equal(0);
    expect(h.capture.fetch.map((it) => it.disposition)).to.deep.equal([
      "cache-read-error",
    ]);
  });

  it("onlyIfCached: false behaves like a plain call", async () => {
    await using h = makeHarness("oic-false");
    const get = wrapProducer({ cache: h.cache, produce: h.producer });
    const res = await get.get({ id: "site:a" }, { onlyIfCached: false });
    expect(res?.content).to.equal("from-producer");
    expect(h.producer.mock.callCount()).to.equal(1);
  });
});

describe("onlyIfCached: getMany with produceMany", () => {
  const bulkProducerFor =
    (producer: ReturnType<typeof makeHarness>["producer"]) =>
    async (reqs: readonly { id: string }[]) =>
      Promise.all(reqs.map(async (req) => producer(req)));

  it("answers each element from the cache, with undefined for misses and no holes", async () => {
    await using h = makeHarness("oic-bulk");
    await h.cache.store([
      { id: "site:hit", content: "cached", directives: freshFor100 },
      staleWhileRevalidateEntry("site:swr"),
      staleIfErrorOnlyEntry("site:if-error"),
    ]);
    const get = wrapProducer({
      cache: h.cache,
      produceMany: bulkProducerFor(h.producer),
    });
    const ids = ["site:hit", "site:miss", "site:swr", "site:if-error"] as const;

    const res = await get.getMany(
      ids.map((id) => ({ id })),
      { onlyIfCached: treatAsMiss },
    );
    expect(
      res.map((it) => (it instanceof Error ? it : it?.content)),
    ).to.deep.equal(["cached", undefined, undefined, undefined]);
    // Every slot was assigned (array methods skip holes).
    expect(Object.keys(res)).to.deep.equal(["0", "1", "2", "3"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.producer.mock.callCount()).to.equal(0);
    expect(
      h.capture.fetch.map((it) => [it.resourceId, it.disposition]),
    ).to.have.deep.members([
      ["site:hit", "served-from-cache"],
      ["site:miss", "missed-on-only-if-cached"],
      ["site:swr", "missed-on-only-if-cached"],
      ["site:if-error", "missed-on-only-if-cached"],
    ]);

    const served = await get.getMany(
      ids.map((id) => ({ id })),
      { onlyIfCached: serveAndRevalidate },
    );
    expect(
      served.map((it) => (it instanceof Error ? it : it?.content)),
    ).to.deep.equal(["cached", undefined, "stale", undefined]);
    await waitUntil(() => h.capture.produce.length === 1, "revalidation");
    expect(h.capture.produce[0]).to.deep.include({
      trigger: "revalidation",
      requests: [
        { resourceType: "site_day", resourceId: "site:swr", directives: {} },
      ],
    });
  });

  it("treats bypass elements as misses, reading only the other elements", async () => {
    await using h = makeHarness("oic-bulk-bypass");
    await h.cache.store([
      { id: "site:a", content: "cached-a", directives: freshFor100 },
      { id: "site:b", content: "cached-b", directives: freshFor100 },
    ]);
    const getSpy = mock.method(h.store, "get");
    const get = wrapProducer({
      cache: h.cache,
      produceMany: bulkProducerFor(h.producer),
    });

    const res = await get.getMany(
      [{ id: "site:a" }, { id: "site:b", directives: { maxAge: 0 } }] as const,
      { onlyIfCached: serveAndRevalidate },
    );
    expect(
      res.map((it) => (it instanceof Error ? it : it?.content)),
    ).to.deep.equal(["cached-a", undefined]);
    expect(Object.keys(res)).to.deep.equal(["0", "1"]);
    expect(getSpy.mock.calls.map((call) => call.arguments[0].id)).to.deep.equal(
      ["site:a"],
    );
    expect(h.producer.mock.callCount()).to.equal(0);
    expect(
      h.capture.fetch.find((it) => it.resourceId === "site:b"),
    ).to.deep.equal(missMessage(h.name, "site:b", true));
  });

  it("an all-bypass batch misses without any read", async () => {
    await using h = makeHarness("oic-bulk-all-bypass");
    const getSpy = mock.method(h.store, "get");
    const get = wrapProducer({
      cache: h.cache,
      produceMany: bulkProducerFor(h.producer),
    });

    const res = await get.getMany(
      [{ id: "site:a", directives: { maxAge: 0 } }],
      {
        onlyIfCached: treatAsMiss,
      },
    );
    expect(res).to.deep.equal([undefined]);
    expect(getSpy.mock.callCount()).to.equal(0);
    expect(h.producer.mock.callCount()).to.equal(0);
    expect(h.capture.fetch).to.deep.equal([
      missMessage(h.name, "site:a", true),
    ]);
  });

  it('puts a cache read failure in its slot even under onCacheReadFailure: "call-producer"', async () => {
    await using h = makeHarness("oic-bulk-read-failure");
    const readError = new Error("store down");
    await h.cache.store([
      { id: "site:ok", content: "cached", directives: freshFor100 },
    ]);
    const realGet = h.store.get.bind(h.store);
    mock.method(h.store, "get", async (...args: Parameters<typeof realGet>) => {
      if (args[0].id === "site:down") throw readError;
      return realGet(...args);
    });
    const get = wrapProducer({
      cache: h.cache,
      produceMany: bulkProducerFor(h.producer),
    });

    const [down, ok] = await get.getMany(
      [{ id: "site:down" }, { id: "site:ok" }],
      { onlyIfCached: treatAsMiss },
    );
    expect(down).to.equal(readError);
    expect(ok instanceof Error ? ok : ok?.content).to.equal("cached");
    expect(h.producer.mock.callCount()).to.equal(0);
    expect(
      h.capture.fetch.find((it) => it.resourceId === "site:down")?.disposition,
    ).to.equal("cache-read-error");
  });
});

describe("onlyIfCached: hashed-input wrappers", () => {
  it("passes the option through, single and bulk", async () => {
    await using h = makeHarness("oic-hashed");
    await h.cache.store([
      { id: "site:hit", content: "cached", directives: freshFor100 },
    ]);
    const produce = mock.fn(async (_input: string) => ({
      content: "computed",
      directives: freshFor100,
    }));
    const hashInput = (input: string) => `site:${input}` as const;

    const compute = wrapHashedInputProducer({
      cache: h.cache,
      hashInput,
      produce,
    });
    expect(
      (await compute.get("hit", { onlyIfCached: treatAsMiss }))?.content,
    ).to.equal("cached");
    expect(await compute.get("miss", { onlyIfCached: treatAsMiss })).to.equal(
      undefined,
    );

    const computeMany = wrapHashedInputProducer({
      cache: h.cache,
      hashInput,
      produceMany: async (inputs) => Promise.all(inputs.map(produce)),
    });
    const res = await computeMany.getMany(["hit", "miss"], {
      onlyIfCached: treatAsMiss,
    });
    expect(
      res.map((it) => (it instanceof Error ? it : it?.content)),
    ).to.deep.equal(["cached", undefined]);
    expect(produce.mock.callCount()).to.equal(0);
  });
});

describe("onlyIfCached: result types", () => {
  it("adds undefined to the result only when onlyIfCached may be an object", () => {
    const cache = new Cache({
      store: new MemoryStore(),
      name: uniqueCacheName("oic-types"),
      resourceTypes: TWO_TYPE_REGISTRY,
    });
    const get = wrapProducer({
      cache,
      produce: async () => ({ content: "x", directives: freshFor100 }),
    });
    const getMany = wrapProducer({
      cache,
      produceMany: async (reqs) =>
        reqs.map(() => ({ content: "x", directives: freshFor100 })),
    });
    const hashInput = (input: string) => `site:${input}` as const;
    const compute = wrapHashedInputProducer({
      cache,
      hashInput,
      produce: async () => ({ content: "x", directives: freshFor100 }),
    });
    const computeMany = wrapHashedInputProducer({
      cache,
      hashInput,
      produceMany: async (inputs) =>
        inputs.map(() => ({ content: "x", directives: freshFor100 })),
    });

    const maybe = false as false | OnlyIfCached;
    // Typed exactly `false`, but not a literal at the call site.
    const off = false as false;

    type Plain = Awaited<ReturnType<typeof get.get<"site:a">>>;
    type HashedPlain = Awaited<ReturnType<typeof compute.get>>;
    expectType<IsEqual<undefined extends Plain ? true : false, false>>();
    expectType<IsEqual<undefined extends HashedPlain ? true : false, false>>();

    if (false as boolean) {
      const req = { id: "site:a" } as const;

      // get
      const plainCall = get.get(req, {});
      expectType<IsEqual<Awaited<typeof plainCall>, Plain>>();
      const withObject = get.get(req, { onlyIfCached: treatAsMiss });
      const withLiteralFalse = get.get(req, { onlyIfCached: false });
      const withFalseValue = get.get(req, { onlyIfCached: off });
      const withUnion = get.get(req, { onlyIfCached: maybe });
      expectType<IsEqual<Awaited<typeof withObject>, Plain | undefined>>();
      expectType<IsEqual<Awaited<typeof withLiteralFalse>, Plain>>();
      expectType<IsEqual<Awaited<typeof withFalseValue>, Plain>>();
      expectType<IsEqual<Awaited<typeof withUnion>, Plain | undefined>>();

      // getMany
      const bulkPlain = getMany.getMany([req]);
      const bulkObject = getMany.getMany([req], { onlyIfCached: treatAsMiss });
      const bulkLiteralFalse = getMany.getMany([req], { onlyIfCached: false });
      const bulkFalseValue = getMany.getMany([req], { onlyIfCached: off });
      const bulkUnion = getMany.getMany([req], { onlyIfCached: maybe });
      expectType<IsEqual<Awaited<typeof bulkPlain>[0], Plain | Error>>();
      expectType<
        IsEqual<Awaited<typeof bulkObject>[0], Plain | Error | undefined>
      >();
      expectType<IsEqual<Awaited<typeof bulkLiteralFalse>[0], Plain | Error>>();
      expectType<IsEqual<Awaited<typeof bulkFalseValue>[0], Plain | Error>>();
      expectType<
        IsEqual<Awaited<typeof bulkUnion>[0], Plain | Error | undefined>
      >();

      // hashed get
      const hashedObject = compute.get("a", { onlyIfCached: treatAsMiss });
      const hashedLiteralFalse = compute.get("a", { onlyIfCached: false });
      const hashedUnion = compute.get("a", { onlyIfCached: maybe });
      expectType<
        IsEqual<Awaited<typeof hashedObject>, HashedPlain | undefined>
      >();
      expectType<IsEqual<Awaited<typeof hashedLiteralFalse>, HashedPlain>>();
      expectType<
        IsEqual<Awaited<typeof hashedUnion>, HashedPlain | undefined>
      >();

      // hashed get
      const hashedManyPlain = computeMany.getMany(["a"]);
      const hashedManyObject = computeMany.getMany(["a"], {
        onlyIfCached: treatAsMiss,
      });
      const hashedManyLiteralFalse = computeMany.getMany(["a"], {
        onlyIfCached: false,
      });
      const hashedManyUnion = computeMany.getMany(["a"], {
        onlyIfCached: maybe,
      });
      expectType<
        IsEqual<Awaited<typeof hashedManyPlain>[number], HashedPlain | Error>
      >();
      expectType<
        IsEqual<
          Awaited<typeof hashedManyObject>[number],
          HashedPlain | Error | undefined
        >
      >();
      expectType<
        IsEqual<
          Awaited<typeof hashedManyLiteralFalse>[number],
          HashedPlain | Error
        >
      >();
      expectType<
        IsEqual<
          Awaited<typeof hashedManyUnion>[number],
          HashedPlain | Error | undefined
        >
      >();

      // @ts-expect-error -- the mode must be chosen; `true` is not accepted.
      void get.get(req, { onlyIfCached: true });
    }
  });
});
