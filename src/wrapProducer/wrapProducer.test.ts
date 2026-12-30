import { expect } from "chai";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { schedulingErrorVocabulary } from "@zingage/scheduling";
import { setTimeout as delay } from "timers/promises";
import { staleWhileRevalidating } from "../../test/v2AcceptanceHelpers.js";
import Cache from "../cache/Cache.js";
import {
  MemoryStore,
  resourceType,
  type ResourceTypes,
  type SpecOf,
} from "../index.js";
import type {
  AnyParams,
  AnyValidators,
  ConsumerDirectives,
  Entry,
  RequestPairedProducerResult,
} from "../types/index.js";
import wrapProducer from "./wrapProducer.js";

// The wrapper takes ONE producer function over a required registry, and a bare
// function covers the whole registry. This suite's behavior is
// id-structure-agnostic, so it uses a sole-type registry and passes its
// producers bare; per-type dispatch (`producerByIdType`) and
// coverage/classification behavior live in coverageRuntime.test.ts and
// resourceTypeClassification.test.ts.
const testRegistry = {
  resources: resourceType<unknown>()({
    matches: (id): id is string => typeof id === "string",
  }),
} satisfies ResourceTypes;
const testCacheOptions = {
  name: "wrap-producer-test",
  resourceTypes: testRegistry,
};
const makeTestCache = () =>
  new Cache({
    store: new MemoryStore<SpecOf<typeof testRegistry>>(),
    ...testCacheOptions,
  });
type TestCache = ReturnType<typeof makeTestCache>;
type WrappedFn = (
  req: {
    id: string;
    params?: Partial<AnyParams>;
    directives?: ConsumerDirectives;
  },
  options?: { signal?: AbortSignal; onStore?: (stored: Promise<void>) => void },
) => Promise<Entry<SpecOf<typeof testRegistry>, AnyValidators, AnyParams>>;

/* eslint-disable @typescript-eslint/no-explicit-any */
describe("wrapProducer", () => {
  let fetcher: ReturnType<
      typeof mock.fn<
        (it: {
          id: string;
        }) => Promise<RequestPairedProducerResult<any, any, any>>
      >
    >,
    cache: TestCache,
    client: { get: WrappedFn; close: () => Promise<void> },
    sut: WrappedFn;

  beforeEach(() => {
    cache = makeTestCache();
    fetcher = mock.fn(
      async (_req) =>
        ({
          content: new Date().toISOString(),
          directives: {
            freshUntilAge: 0.1,
            maxStale: {
              withoutRevalidation: 0,
              whileRevalidate: 0.4,
              ifError: 0.4,
            },
          },
          supplementalResources: [
            {
              id: "s",
              vary: { dummy: true },
              content: "supplemental",
              directives: { freshUntilAge: 1 },
            },
          ],
        }) satisfies RequestPairedProducerResult<any, any, any>,
    );

    client = wrapProducer({
      cache,
      collapseOverlappingRequestsTime: 0,
      produce: fetcher,
    });
    sut = client.get;
  });

  afterEach(async () => {
    await client.close();
    await cache.close();
  });

  it("should call the fetcher at first", async () => {
    await sut({ id: "myUrl" });
    expect(fetcher.mock.callCount()).to.eq(1);
    expect(fetcher.mock.calls[0]?.arguments[0]).to.deep.eq({
      id: "myUrl",
      params: {},
      directives: {},
    });
  });

  it("should add supplemental resources to the cache", async () => {
    await sut({ id: "myUrl" });
    expect(fetcher.mock.callCount()).to.eq(1);
    expect(fetcher.mock.calls[0]?.arguments[0]).to.deep.eq({
      id: "myUrl",
      params: {},
      directives: {},
    });

    const res = await sut({ id: "s", params: { dummy: true } });
    expect(fetcher.mock.callCount()).to.eq(1);
    expect(res).to.deep.include({
      id: "s",
      vary: { dummy: true },
      content: "supplemental",
      directives: { freshUntilAge: 1 },
    });
  });

  it("should not call the fetcher again during the freshness window", async () => {
    // A wide self-owned freshness window: the shared fixture's 100ms window
    // is routinely exceeded by (first call + 30ms delay) under full-suite
    // load, flaking this test. The subject — a second request within the
    // freshness window must not refetch — is unchanged.
    const freshFetcher = mock.fn(
      async (_req: { id: string }) =>
        ({
          content: "fresh",
          directives: { freshUntilAge: 30 },
        }) satisfies RequestPairedProducerResult<any, any, any>,
    );
    const freshSut = wrapProducer({
      cache,
      collapseOverlappingRequestsTime: 0,
      produce: freshFetcher,
    });

    await freshSut.get({ id: "myUrl" });
    await delay(30);
    await freshSut.get({ id: "myUrl" });

    expect(freshFetcher.mock.callCount()).to.eq(1);
  });

  it("should call but not block on the fetcher during the staleWhileRefresh window, if any", async () => {
    // Per-test wrapper with wide windows: the fixture's 100ms/400ms windows
    // require the second request to land inside a 400ms wall-clock band,
    // which full-suite load stalls (>1s observed) can miss. First result:
    // 1s fresh + 30s SWR band; refreshed results are hour-fresh so the
    // settle-polling below can never trigger further revalidations.
    let producerCalls = 0;
    const swrFetcher = mock.fn(async () => {
      producerCalls += 1;
      return {
        content: `produced-${producerCalls}`,
        directives:
          producerCalls === 1
            ? {
                freshUntilAge: 1,
                maxStale: {
                  withoutRevalidation: 0,
                  whileRevalidate: 30,
                  ifError: 30,
                },
              }
            : { freshUntilAge: 3600 },
      } satisfies RequestPairedProducerResult<any, any, any>;
    });
    const swrSut = wrapProducer({
      cache,
      collapseOverlappingRequestsTime: 0,
      produce: swrFetcher,
    });

    // Load content into the cache.
    const res1 = await swrSut.get({ id: "myUrl", params: {} });

    // Get past the 1s freshness window (structurally guaranteed — the timer
    // can only fire later than its deadline) into the 30s-wide SWR band.
    await delay(1100);

    // Request cached data, which should come back to us immediately w/ the
    // old result (faster than the fetcher loads), while a second load is
    // triggered.
    const res2 = await swrSut.get({ id: "myUrl" });
    expect(res1.content).to.deep.eq(res2.content);

    // Wait for the refresh's fire-and-forget store to become visible using
    // DIRECT cache reads, which never trigger producers. Polling through the
    // wrapper instead would serve-stale again on every pre-visibility poll
    // and fire an extra revalidation each time, breaking the exact
    // call-count below. The old entry is past its 1s freshness, so `usable`
    // is populated if and only if the refreshed (hour-fresh) entry landed.
    const waitForRefreshedEntry = async (attempt: number): Promise<void> => {
      const direct = await cache.get({
        id: "myUrl",
        params: {},
        directives: {},
      });
      if (direct.usable !== undefined || attempt >= 200) return;
      await delay(25);
      return waitForRefreshedEntry(attempt + 1);
    };
    await waitForRefreshedEntry(0);

    const res3 = await swrSut.get({ id: "myUrl" });
    expect(res2.content).to.not.deep.eq(res3.content);
    expect(swrFetcher.mock.callCount()).to.eq(2);
  });

  it("should call the fetcher again and block after the expiration window", async () => {
    const res1 = await sut({ id: "myUrl" });
    await delay(600);
    const res2 = await sut({ id: "myUrl" });

    expect(res1.content).not.to.deep.eq(res2.content);
    expect(fetcher.mock.callCount()).to.eq(2);
  });

  it("should return the error if the fetcher rejects", async () => {
    const testError = new Error("test");
    const rejectingFetcher = mock.fn(async () => Promise.reject(testError));
    const sut2 = wrapProducer({ cache, produce: rejectingFetcher });

    return sut2.get({ id: "someUrl" }).then(
      () => {
        throw new Error("should have rejected");
      },
      (e: unknown) => {
        expect(e).to.eql(testError);
      },
    );
  });

  it("should use the cached response if fetcher rejects during the staleIfError window", async () => {
    const testError = new Error("test");
    // Windows sized so each phase keeps seconds of margin: the original
    // 50ms/100ms windows required the stale-if-error request to land inside
    // a 100ms-wide wall-clock band, which full-suite load stalls (>1s
    // observed) routinely miss. Phase boundaries: fresh until 1s, if-error
    // usable until 5s.
    const testResult = {
      content: { body: { test: true }, headers: {} },
      directives: {
        freshUntilAge: 1,
        maxStale: {
          withoutRevalidation: 0,
          whileRevalidate: 0,
          ifError: 4,
        },
      },
    } satisfies RequestPairedProducerResult<any, any, any>;

    let customFetcherCallCount = 0;
    const customTestFetcher = mock.fn(async () => {
      const currentCall = customFetcherCallCount;
      customFetcherCallCount++;
      switch (currentCall) {
        case 0:
          return testResult;
        case 1:
        case 2:
          throw testError;
        case 3:
          return testResult;
        default:
          throw new Error("unexpected number of calls");
      }
    });

    const sut2 = wrapProducer({ cache, produce: customTestFetcher });

    const firstRes = await sut2.get({ id: "someUrl" });
    expect(firstRes).to.deep.include(testResult);

    await delay(1100); // past 1s freshness, well inside the 5s if-error bound

    // first res is expired, and the fetcher errored, but we should
    // be able to reuse the first res anyway because of staleIfError.
    const secondRes = await sut2.get({ id: "someUrl" });
    expect(secondRes).to.deep.include(testResult);
    expect(customTestFetcher.mock.callCount()).to.eq(2);

    await delay(4600); // now past the 5s if-error bound

    // now, the staleIfError window should be up, so we have to go back
    // to the fetcher, but it errors again, so we should get that error.
    try {
      await sut2.get({ id: "someUrl" });
    } catch (e) {
      expect(e).to.deep.eq(testError);
      expect(customTestFetcher.mock.callCount()).to.eq(3);
    }

    // finally, the server comes back online for the next request
    const fourthRes = await sut2.get({ id: "someUrl" });
    expect(fourthRes).to.deep.include({ content: testResult.content });
  });

  it("should treat resolution values with Error-instance content as success", async () => {
    const test404 = new Error("test");
    const resolveWithErrorFetcher = mock.fn(
      async () =>
        ({
          content: test404 as unknown,
          directives: { freshUntilAge: 0 },
        }) satisfies RequestPairedProducerResult<any, any, any>,
    );
    const sut2 = wrapProducer({ cache, produce: resolveWithErrorFetcher });

    return sut2.get({ id: "someUrl2" }).then((it) => {
      expect(it).to.include({ content: test404 });
    });
  });

  it("should respect consumer directives too", async () => {
    const randomId = String(Math.random());

    // Even though producer says the data's good for 100ms,
    // it should get called twice if the client sets its maxAge to 0
    await sut({ id: randomId, directives: { maxAge: 0 } });
    await delay(5);
    await sut({ id: randomId, directives: { maxAge: 0 } });
    expect(fetcher.mock.callCount()).to.eq(2);

    // but this third call should use the cache, because no consumer directive
    await sut({ id: randomId });
    expect(fetcher.mock.callCount()).to.eq(2);
  });

  describe("the onCacheReadFailure setting", async () => {
    const err = new Error("Cache get error 2");
    let mockCache: TestCache;

    beforeEach(() => {
      mockCache = makeTestCache();
      mockCache.get = async () => {
        throw err;
      };
    });

    afterEach(async () => {
      await mockCache.close();
    });

    it("should throw if configured and cache's get method rejects", async () => {
      const wrappedProducer = wrapProducer({
        cache: mockCache,
        onCacheReadFailure: "throw",
        produce: async ({ id }) => ({
          content: id,
          directives: { freshUntilAge: 1 },
        }),
      });

      await wrappedProducer.get({ id: "test" }).then(
        () => {
          throw new Error("should've rejected");
        },
        (e) => {
          expect(e).to.eq(err);
        },
      );
    });

    it("should call the producer if configured and cache's get method rejects", async () => {
      const mockProducer = mock.fn(async ({ id }: { id: string }) => ({
        content: id,
        directives: { freshUntilAge: 1 },
      }));

      const wrappedProducer = wrapProducer({
        cache: mockCache,
        onCacheReadFailure: "call-producer",
        produce: mockProducer,
      });

      const res = await wrappedProducer.get({ id: "test" });
      expect(res.content).to.eq("test");
    });

    it("rethrows a contract error of @zingage/scheduling from the cache read instead of calling the producer", async () => {
      const contractError =
        schedulingErrorVocabulary.types.SCHEDULING_WAIT_RESUMED_EARLY({
          message: "broken read",
        });
      mockCache.get = async () => {
        throw contractError;
      };
      const mockProducer = mock.fn(async ({ id }: { id: string }) => ({
        content: id,
        directives: { freshUntilAge: 1 },
      }));
      const wrappedProducer = wrapProducer({
        cache: mockCache,
        onCacheReadFailure: "call-producer",
        produce: mockProducer,
      });

      await assert.rejects(
        wrappedProducer.get({ id: "test" }),
        (error) => error === contractError,
      );
      assert.equal(mockProducer.mock.callCount(), 0);
    });

    it("should call the producer by default if cache's get method rejects", async () => {
      const mockProducer = mock.fn(async ({ id }: { id: string }) => ({
        content: id,
        directives: { freshUntilAge: 1 },
      }));

      const wrappedProducer = wrapProducer({
        cache: mockCache,
        produce: mockProducer,
      });

      const res = await wrappedProducer.get({ id: "test" });
      expect(res.content).to.eq("test");
    });
  });

  it("rethrows a contract error of @zingage/scheduling from the producer instead of serving the if-error entry", async () => {
    const contractError =
      schedulingErrorVocabulary.types.SCHEDULING_WAIT_RESUMED_EARLY({
        message: "broken producer",
      });
    const produce = mock.fn(async () => {
      if (produce.mock.callCount() > 0) throw contractError;
      return {
        content: "fallback",
        date: new Date(Date.now() - 10_000),
        directives: {
          freshUntilAge: 1,
          maxStale: { whileRevalidate: 0, ifError: 60, withoutRevalidation: 0 },
        },
      };
    });
    const fallbackCache = makeTestCache();
    const wrapped = wrapProducer({ cache: fallbackCache, produce });
    const stored = Promise.withResolvers<void>();
    await wrapped.get(
      { id: "x" },
      { onStore: (write) => stored.resolve(write) },
    );
    await stored.promise;
    await assert.rejects(
      wrapped.get({ id: "x" }),
      (error) => error === contractError,
    );
    assert.equal(produce.mock.callCount(), 2);
    await fallbackCache.close();
  });

  describe("AbortSignal support", () => {
    it("should reject immediately with an already-aborted signal", async () => {
      const controller = new AbortController();
      controller.abort(new Error("pre-aborted"));

      try {
        await sut({ id: "myUrl" }, { signal: controller.signal });
        throw new Error("should have rejected");
      } catch (e) {
        expect(e).to.be.instanceOf(Error);
        expect((e as Error).message).to.eq("pre-aborted");
      }

      expect(fetcher.mock.callCount()).to.eq(0);
    });

    it("should reject if signal is aborted before the cache read completes (i.e., before producer is called)", async () => {
      const controller = new AbortController();
      let cacheGetResolve: (v: any) => void;

      const mockCache = makeTestCache();

      // Make cache.get hang until we resolve it manually, simulating a slow
      // cache read during which the signal fires.
      mockCache.get = () =>
        new Promise((resolve) => {
          cacheGetResolve = resolve;
        });

      const producerFn = mock.fn(async () => ({
        content: "test",
        directives: { freshUntilAge: 1 },
      }));

      const sut2 = wrapProducer({
        cache: mockCache,
        collapseOverlappingRequestsTime: 0,
        produce: producerFn,
      });

      const resultPromise = sut2.get(
        { id: "abort-during-read" },
        { signal: controller.signal },
      );

      await delay(5);
      controller.abort(new Error("cancelled-during-read"));

      // Resolve the cache read after the abort — the throwIfAborted checkpoint
      // after the cache read should fire.
      cacheGetResolve!({ validatable: [] });

      try {
        await resultPromise;
        throw new Error("should have rejected");
      } catch (e) {
        expect(e).to.be.instanceOf(Error);
        expect((e as Error).message).to.eq("cancelled-during-read");
      }

      // Producer should never have been called
      expect(producerFn.mock.callCount()).to.eq(0);

      await mockCache.close();
    });

    it("should reject when signal is aborted mid-producer, but still store the producer's result", async () => {
      const controller = new AbortController();

      const slowFetcher = mock.fn(
        async () =>
          new Promise<RequestPairedProducerResult<any, any, any>>((resolve) => {
            setTimeout(
              () =>
                resolve({
                  content: "slow-but-stored",
                  directives: { freshUntilAge: 10 },
                }),
              100,
            );
          }),
      );

      const slowSut = wrapProducer({
        cache,
        collapseOverlappingRequestsTime: 0,
        produce: slowFetcher,
      });

      const resultPromise = slowSut.get(
        { id: "mid-producer-abort" },
        { signal: controller.signal },
      );

      // Abort mid-producer-call — caller should reject immediately.
      await delay(10);
      controller.abort(new Error("cancelled-mid-producer"));

      try {
        await resultPromise;
        throw new Error("should have rejected");
      } catch (e) {
        expect((e as Error).message).to.eq("cancelled-mid-producer");
      }

      // Wait for the producer to finish and store its result.
      await delay(150);

      // Verify the result was still stored: a subsequent request should hit.
      const result = await slowSut.get({ id: "mid-producer-abort" });
      expect(result.content).to.eq("slow-but-stored");
      expect(slowFetcher.mock.callCount()).to.eq(1);
    });

    it("should reject the aborting caller but not the other, and still store the collapsed result", async () => {
      const controller = new AbortController();

      const slowFetcher = mock.fn(
        async () =>
          new Promise<RequestPairedProducerResult<any, any, any>>((resolve) => {
            setTimeout(
              () =>
                resolve({
                  content: "shared-result",
                  directives: { freshUntilAge: 10 },
                }),
              80,
            );
          }),
      );

      const collapsingSut = wrapProducer({
        cache,
        collapseOverlappingRequestsTime: 10,
        produce: slowFetcher,
      });

      const req = { id: "collapse-abort-store" };

      const abortablePromise = collapsingSut.get(req, {
        signal: controller.signal,
      });
      const normalPromise = collapsingSut.get(req);

      await delay(5);
      controller.abort(new Error("caller1-aborted"));

      // The aborting caller should reject immediately.
      try {
        await abortablePromise;
        throw new Error("should have rejected");
      } catch (e) {
        expect((e as Error).message).to.eq("caller1-aborted");
      }

      // The non-aborting caller should still get the result.
      const normalResult = await normalPromise;
      expect(normalResult.content).to.eq("shared-result");

      // Only one producer call should have been made (collapsed)
      expect(slowFetcher.mock.callCount()).to.eq(1);

      // And the result should be stored — a third call should hit the cache.
      await delay(10);
      const cachedResult = await collapsingSut.get(req);
      expect(cachedResult.content).to.eq("shared-result");
      expect(slowFetcher.mock.callCount()).to.eq(1);
    });

    it("should still return a cache hit even when signal is provided", async () => {
      const controller = new AbortController();

      // First, populate the cache
      await sut({ id: "cached-signal-test" });
      expect(fetcher.mock.callCount()).to.eq(1);

      // Second call with signal should still get a cache hit
      const result = await sut(
        { id: "cached-signal-test" },
        { signal: controller.signal },
      );
      expect(result.content).to.be.a("string");
      expect(fetcher.mock.callCount()).to.eq(1);
    });
  });

  describe("in-flight stores", () => {
    /**
     * A MemoryStore whose `store()` does not complete until the test says so:
     * each call parks on a gate the test can release (the write then lands in
     * memory as usual) or fail (the write is lost and `store()` rejects). No
     * timers anywhere -- the window under test is held open exactly as long
     * as the test needs it.
     */
    class GatedStore extends MemoryStore<SpecOf<typeof testRegistry>> {
      readonly gates: { release: () => void; fail: (e: unknown) => void }[] =
        [];

      override async store(
        ...args: Parameters<MemoryStore<SpecOf<typeof testRegistry>>["store"]>
      ) {
        await new Promise<void>((resolve, reject) => {
          this.gates.push({ release: resolve, fail: reject });
        });
        return super.store(...args);
      }

      releaseAll() {
        this.gates.splice(0).forEach((gate) => gate.release());
      }

      failAll(error: unknown) {
        this.gates.splice(0).forEach((gate) => gate.fail(error));
      }
    }

    /**
     * Resolves once the wrapper's own `cache.store()` promise for the i-th
     * store call has settled AND the wrapper's settlement handlers have run.
     * The wrapper attaches those handlers synchronously when it fires the
     * store, so a handler attached here (later) runs after them.
     */
    const storeSettled = async (
      storeSpy: { mock: { calls: { result?: unknown }[] } },
      i: number,
    ) => {
      const result = storeSpy.mock.calls[i]?.result;
      assert.ok(result instanceof Promise);
      await result.then(
        () => undefined,
        () => undefined,
      );
    };

    let store: GatedStore;
    let gatedCache: TestCache;
    let producer: ReturnType<
      typeof mock.fn<
        (it: {
          id: string;
          params: AnyParams;
        }) => Promise<RequestPairedProducerResult<any, any, any>>
      >
    >;
    let gatedSut: WrappedFn;

    beforeEach(() => {
      store = new GatedStore();
      gatedCache = new Cache({ store, ...testCacheOptions });
      producer = mock.fn(async (req) => ({
        content: `produced-${producer.mock.callCount()}`,
        directives: { freshUntilAge: 100 },
        ...(req.id === "with-supplemental"
          ? {
              supplementalResources: [
                {
                  id: "supplemental",
                  content: "supplemental-content",
                  directives: { freshUntilAge: 100 },
                },
              ],
            }
          : {}),
      }));
      // Collapse window 0: no call joins another's running producer call
      // unless it arrives in the millisecond in which that call started, and
      // these tests never leave work waiting. So the tests below exercise
      // the overlay, not request collapsing (which has its own test here).
      gatedSut = wrapProducer({
        cache: gatedCache,
        collapseOverlappingRequestsTime: 0,
        produce: producer,
      }).get;
    });

    afterEach(async () => {
      store.releaseAll();
      await gatedCache.close();
    });

    for (const newerStoreFor of [undefined, 0]) {
      it(`retains eligible duplicate-slot candidates when the newer duplicate has storeFor ${newerStoreFor}`, async () => {
        const now = Date.now();
        const produce = mock.fn(async () => ({
          content: "primary",
          directives: { freshUntilAge: 100 },
          supplementalResources: [
            {
              id: "supplemental",
              content: "older-fresh",
              date: new Date(now - 2000),
              directives: { freshUntilAge: 100 },
            },
            {
              id: "supplemental",
              content: "newer-stale",
              date: new Date(now - 1000),
              directives: {
                freshUntilAge: 0,
                ...(newerStoreFor === undefined
                  ? {}
                  : { storeFor: newerStoreFor }),
              },
            },
          ],
        }));
        const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
        await wrapped.get({ id: "x" });
        assert.equal(
          (await wrapped.get({ id: "supplemental" })).content,
          "older-fresh",
        );
        assert.equal(produce.mock.callCount(), 1);
      });
    }

    it("an immediate sequential repeat is a hit while the store is in flight: the producer runs once", async () => {
      const storeGet = mock.method(store, "get");
      const storeSpy = mock.method(gatedCache, "store");

      const first = await gatedSut({ id: "x" });
      expect(producer.mock.callCount()).to.eq(1);
      expect(store.gates).to.have.lengthOf(1); // the write is parked
      expect(storeGet.mock.callCount()).to.eq(1); // the miss that led to it

      const second = await gatedSut({ id: "x" });
      expect(producer.mock.callCount()).to.eq(1);
      expect(second.content).to.eq(first.content);
      // The store is also consulted; its miss merges with the pending entry.
      expect(storeGet.mock.callCount()).to.eq(2);

      // Once the write lands, the store answers and the overlay is empty:
      // the next call is a store read that hits.
      store.releaseAll();
      await storeSettled(storeSpy, 0);
      const third = await gatedSut({ id: "x" });
      expect(producer.mock.callCount()).to.eq(1);
      expect(third.content).to.eq(first.content);
      expect(storeGet.mock.callCount()).to.eq(3);
    });

    it("a failed store does not pin the entry: the next call goes back to the producer", async () => {
      const storeSpy = mock.method(gatedCache, "store");

      await gatedSut({ id: "x" });
      expect(producer.mock.callCount()).to.eq(1);

      // Still a hit while the (doomed) write is in flight...
      await gatedSut({ id: "x" });
      expect(producer.mock.callCount()).to.eq(1);

      // ...but once it has failed, the overlay forgets the entry and the
      // store never had it, so the producer runs again.
      store.failAll(new Error("disk full"));
      await storeSettled(storeSpy, 0);

      const afterFailure = await gatedSut({ id: "x" });
      expect(producer.mock.callCount()).to.eq(2);
      expect(afterFailure.content).to.eq("produced-1");

      // And that second write, once it lands, is what later calls hit.
      store.releaseAll();
      await storeSettled(storeSpy, 1);
      const afterSuccess = await gatedSut({ id: "x" });
      expect(producer.mock.callCount()).to.eq(2);
      expect(afterSuccess.content).to.eq("produced-1");
    });

    it("concurrent duplicates still collapse onto one producer call, and the collapsed result is a hit while its store is in flight", async () => {
      let resolveProducer!: (
        it: RequestPairedProducerResult<any, any, any>,
      ) => void;
      let onProducerCalled!: () => void;
      const producerCalled = new Promise<void>((resolve) => {
        onProducerCalled = resolve;
      });
      // The FIRST invocation parks until the test resolves it (so both
      // callers can attach to it); any later one resolves at once with
      // distinguishable content, so a regression here fails rather than
      // hangs.
      let invocations = 0;
      const slowProducer = mock.fn(
        async (): Promise<RequestPairedProducerResult<any, any, any>> => {
          invocations += 1;
          return invocations === 1
            ? new Promise((resolve) => {
                resolveProducer = resolve;
                onProducerCalled();
              })
            : { content: "not-shared", directives: { freshUntilAge: 100 } };
        },
      );
      const collapsingSut = wrapProducer({
        cache: gatedCache,
        collapseOverlappingRequestsTime: 10,
        produce: slowProducer,
      });

      const a = collapsingSut.get({ id: "x" });
      const b = collapsingSut.get({ id: "x" });
      await producerCalled;

      resolveProducer({
        content: "shared",
        directives: { freshUntilAge: 100 },
      });
      const [resA, resB] = await Promise.all([a, b]);
      expect(resA.content).to.eq("shared");
      expect(resB.content).to.eq("shared");
      expect(slowProducer.mock.callCount()).to.eq(1);

      // The invocation is over (so nothing to collapse onto) and its write is
      // parked: a third, sequential call is answered from the overlay.
      expect(store.gates).to.have.lengthOf(1);
      const resC = await collapsingSut.get({ id: "x" });
      expect(resC.content).to.eq("shared");
      expect(slowProducer.mock.callCount()).to.eq(1);
    });

    it("honors variants: a pending entry is only a hit for requests its vary matches", async () => {
      const varyingProducer = mock.fn(
        async (req: { id: string; params: AnyParams }) => ({
          content: `lang=${req.params["lang"] as string}`,
          vary: { lang: req.params["lang"] },
          directives: { freshUntilAge: 100 },
        }),
      );
      const varyingSut = wrapProducer({
        cache: gatedCache,
        collapseOverlappingRequestsTime: 0,
        produce: varyingProducer,
      });

      const fr = await varyingSut.get({ id: "x", params: { lang: "fr" } });
      expect(fr.content).to.eq("lang=fr");
      expect(varyingProducer.mock.callCount()).to.eq(1);

      // Same id, different variant: the pending `fr` entry must not answer.
      const en = await varyingSut.get({ id: "x", params: { lang: "en" } });
      expect(en.content).to.eq("lang=en");
      expect(varyingProducer.mock.callCount()).to.eq(2);

      // Both writes are still parked; each variant is a hit for its own params.
      expect(store.gates).to.have.lengthOf(2);
      expect(
        (await varyingSut.get({ id: "x", params: { lang: "fr" } })).content,
      ).to.eq("lang=fr");
      expect(
        (await varyingSut.get({ id: "x", params: { lang: "en" } })).content,
      ).to.eq("lang=en");
      expect(varyingProducer.mock.callCount()).to.eq(2);
    });

    it("honors consumer directives: a bypass request (maxAge: 0) still reaches the producer", async () => {
      await gatedSut({ id: "x" });
      expect(producer.mock.callCount()).to.eq(1);

      await gatedSut({ id: "x", directives: { maxAge: 0 } });
      expect(producer.mock.callCount()).to.eq(2);
    });

    it("does not serve an entry the store would not retain (storeFor: 0)", async () => {
      const unstorableProducer = mock.fn(async () => ({
        content: "do-not-store",
        directives: { freshUntilAge: 100, storeFor: 0 },
      }));
      const unstorableSut = wrapProducer({
        cache: gatedCache,
        collapseOverlappingRequestsTime: 0,
        produce: unstorableProducer,
      });

      await unstorableSut.get({ id: "x" });
      await unstorableSut.get({ id: "x" });
      expect(unstorableProducer.mock.callCount()).to.eq(2);
    });

    it("a supplemental resource whose store is in flight is a hit for its own id", async () => {
      await gatedSut({ id: "with-supplemental" });
      expect(producer.mock.callCount()).to.eq(1);
      expect(store.gates).to.have.lengthOf(1);

      const supplemental = await gatedSut({ id: "supplemental" });
      expect(supplemental.content).to.eq("supplemental-content");
      expect(producer.mock.callCount()).to.eq(1);
    });

    for (const id of ["x", "supplemental"]) {
      it(`an overlay hit for ${id} observes its original write through onStore`, async () => {
        const first = Promise.withResolvers<{ stored: Promise<void> }>();
        const second = Promise.withResolvers<{ stored: Promise<void> }>();
        await gatedSut(
          { id: id === "supplemental" ? "with-supplemental" : id },
          {
            onStore: (stored) => first.resolve({ stored }),
          },
        );
        await gatedSut(
          { id },
          {
            onStore: (stored) => second.resolve({ stored }),
          },
        );
        const firstWrite = (await first.promise).stored;
        const secondWrite = (await second.promise).stored;
        let settled = false;
        void secondWrite.then(() => {
          settled = true;
        });
        await Promise.resolve();
        assert.equal(settled, false);
        assert.equal(producer.mock.callCount(), 1);
        store.releaseAll();
        await Promise.all([firstWrite, secondWrite]);
        assert.equal(settled, true);
      });
    }

    it("an overlay hit observes write failure and forgets the failed entry", async () => {
      await gatedSut({ id: "x" });
      const captured = Promise.withResolvers<{ stored: Promise<void> }>();
      await gatedSut(
        { id: "x" },
        { onStore: (stored) => captured.resolve({ stored }) },
      );
      const failure = new Error("pending write failed");
      const rejected = assert.rejects(
        (await captured.promise).stored,
        (error) => error === failure,
      );
      store.failAll(failure);
      await rejected;
      await gatedSut({ id: "x" });
      assert.equal(producer.mock.callCount(), 2);
    });

    it("settling an older write leaves the newer pending entry and its write observable", async () => {
      const now = Date.now();
      const produce = mock.fn(async () => ({
        content: `value-${produce.mock.callCount() + 1}`,
        date: new Date(now - 1000 + produce.mock.callCount()),
        directives: { freshUntilAge: 100 },
      }));
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      await wrapped.get({ id: "x", directives: { maxAge: 0 } });
      await wrapped.get({ id: "x" });
      // The second request uses the overlay; force a separate production.
      await wrapped.get({
        id: "x",
        directives: { maxAge: 0 },
        params: { distinct: "second" },
      });
      assert.equal(produce.mock.callCount(), 2);
      const older = store.gates.shift();
      assert.ok(older);
      older.release();
      const captured = Promise.withResolvers<{ stored: Promise<void> }>();
      const hit = await wrapped.get(
        { id: "x" },
        { onStore: (stored) => captured.resolve({ stored }) },
      );
      assert.equal(hit.content, "value-2");
      const failure = new Error("newer write failed");
      const rejected = assert.rejects(
        (await captured.promise).stored,
        (error) => error === failure,
      );
      store.failAll(failure);
      await rejected;
    });

    it("a successful newer write does not reveal an older pending value", async () => {
      const originalNow = Date.now();
      const produce = mock.fn(async () => ({
        content: `value-${produce.mock.callCount() + 1}`,
        date: new Date(originalNow - 1000 + produce.mock.callCount()),
        directives: { freshUntilAge: 100 },
      }));
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      await wrapped.get({ id: "x", directives: { maxAge: 0 } });
      const latest = Promise.withResolvers<{ stored: Promise<void> }>();
      await wrapped.get(
        { id: "x", params: { distinct: "new" }, directives: { maxAge: 0 } },
        {
          onStore: (stored) => latest.resolve({ stored }),
        },
      );
      assert.equal(store.gates.length, 2);
      store.gates[1]!.release();
      await (
        await latest.promise
      ).stored;
      const hit = await wrapped.get({ id: "x" });
      assert.equal(hit.content, "value-2");
      assert.equal(produce.mock.callCount(), 2);
    });

    it("misses normalize Store reads and sharing keys without an unnecessary overlay lookup", async () => {
      const normalize = mock.fn<
        NonNullable<
          ConstructorParameters<typeof Cache>[0]["normalizeParamValue"]
        >
      >((_name, value) => value);
      const cache = new Cache({
        store,
        ...testCacheOptions,
        normalizeParamValue: normalize,
      });
      const wrapped = wrapProducer({ cache, produce: producer });
      await wrapped.get({ id: "first", params: { language: "en" } });
      const before = normalize.mock.callCount();
      await wrapped.get({ id: "second", params: { language: "fr" } });
      // Cache reads and sharing keys each normalize the original parameters.
      // An unnecessary overlay lookup would add a third normalization.
      assert.equal(normalize.mock.callCount() - before, 2);
      store.releaseAll();
      await cache.close();
    });

    it("pending entries do not bypass the cache's closed-read policy", async () => {
      const wrapped = wrapProducer({
        cache: gatedCache,
        onCacheReadFailure: "throw",
        produce: producer,
      });
      await wrapped.get({ id: "x" });
      const closing = gatedCache.close();
      await assert.rejects(wrapped.get({ id: "x" }), /closed/);
      assert.equal(producer.mock.callCount(), 1);
      store.releaseAll();
      await closing;
    });

    it("pending stale-while-revalidate returns stale data and observes only its existing write", async () => {
      const refresh =
        Promise.withResolvers<
          RequestPairedProducerResult<
            SpecOf<typeof testRegistry>,
            AnyValidators,
            AnyParams
          >
        >();
      const refreshing = Promise.withResolvers<void>();
      const produce = mock.fn(async () => {
        if (produce.mock.callCount() > 0) {
          refreshing.resolve();
          return await refresh.promise;
        }
        return {
          ...staleWhileRevalidating("stale", { ifError: 100 }),
        };
      });
      const originalStore = gatedCache.store.bind(gatedCache);
      const refreshWrite = Promise.withResolvers<{
        stored: Promise<readonly unknown[]>;
      }>();
      mock.method(
        gatedCache,
        "store",
        (entries: Parameters<TestCache["store"]>[0]) => {
          const stored = originalStore(entries);
          if (entries[0]?.content === "fresh") refreshWrite.resolve({ stored });
          return stored;
        },
      );
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      await wrapped.get({ id: "x" });
      const captured = Promise.withResolvers<{ stored: Promise<void> }>();
      const stale = await wrapped.get(
        { id: "x" },
        { onStore: (stored) => captured.resolve({ stored }) },
      );
      assert.equal(stale.content, "stale");
      await refreshing.promise;
      assert.equal(produce.mock.callCount(), 2);
      store.releaseAll();
      await (
        await captured.promise
      ).stored;
      // Persistence of the returned stale entry does not await its refresh.
      refresh.resolve({ content: "fresh", directives: { freshUntilAge: 100 } });
      const write = await refreshWrite.promise;
      store.releaseAll();
      await write.stored;
    });

    it("a failed background refresh does not reject the pending stale return", async () => {
      const produce = mock.fn(async () => {
        if (produce.mock.callCount() > 0)
          throw new Error("background origin failed");
        return {
          ...staleWhileRevalidating("stale", { ifError: 100 }),
        };
      });
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      await wrapped.get({ id: "x" });
      const captured = Promise.withResolvers<{ stored: Promise<void> }>();
      const stale = await wrapped.get(
        { id: "x" },
        { onStore: (stored) => captured.resolve({ stored }) },
      );
      assert.equal(stale.content, "stale");
      assert.equal(produce.mock.callCount(), 2);
      store.releaseAll();
      await (
        await captured.promise
      ).stored;
    });

    it("pending stale-if-error falls back on refresh failure and exposes its write failure", async () => {
      const produce = mock.fn(async () => {
        if (produce.mock.callCount() > 0) throw new Error("origin failed");
        return {
          content: "fallback",
          date: new Date(Date.now() - 10_000),
          directives: {
            freshUntilAge: 1,
            maxStale: {
              whileRevalidate: 0,
              ifError: 60,
              withoutRevalidation: 0,
            },
          },
        };
      });
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      await wrapped.get({ id: "x" });
      const captured = Promise.withResolvers<{ stored: Promise<void> }>();
      const fallback = await wrapped.get(
        { id: "x" },
        { onStore: (stored) => captured.resolve({ stored }) },
      );
      assert.equal(fallback.content, "fallback");
      const failure = new Error("fallback write failed");
      const rejected = assert.rejects(
        (await captured.promise).stored,
        (error) => error === failure,
      );
      store.failAll(failure);
      await rejected;
      await assert.rejects(wrapped.get({ id: "x" }), /origin failed/);
    });

    it("pending stale-if-error returns a successful refresh and observes its new write", async () => {
      const produce = mock.fn(async () =>
        produce.mock.callCount() === 0
          ? {
              content: "stale",
              date: new Date(Date.now() - 10_000),
              directives: {
                freshUntilAge: 1,
                maxStale: {
                  whileRevalidate: 0,
                  ifError: 60,
                  withoutRevalidation: 0,
                },
              },
            }
          : { content: "fresh", directives: { freshUntilAge: 100 } },
      );
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      await wrapped.get({ id: "x" });
      const captured = Promise.withResolvers<{ stored: Promise<void> }>();
      const fresh = await wrapped.get(
        { id: "x" },
        { onStore: (stored) => captured.resolve({ stored }) },
      );
      assert.equal(fresh.content, "fresh");
      const failure = new Error("refresh write failed");
      const rejected = assert.rejects(
        (await captured.promise).stored,
        (error) => error === failure,
      );
      assert.equal(store.gates.length, 2);
      store.gates[1]!.fail(failure);
      await rejected;
    });

    it("a persisted fresh entry takes precedence over a pending stale entry", async () => {
      const persisted = gatedCache.store([
        {
          id: "x",
          content: "persisted-fresh",
          directives: { freshUntilAge: 100 },
        },
      ]);
      await Promise.resolve();
      store.releaseAll();
      await persisted;
      const produce = mock.fn(async () => ({
        ...staleWhileRevalidating("pending-stale", { ifError: 100 }),
      }));
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      await wrapped.get({ id: "x", directives: { maxAge: 0 } });
      const hit = await wrapped.get({ id: "x" });
      assert.equal(hit.content, "persisted-fresh");
      assert.equal(produce.mock.callCount(), 1);
    });

    it("does not serve pending stale data past the resource ceiling", async () => {
      const cache = new Cache({
        store,
        ...testCacheOptions,
        staleCeiling: (id) => (id === "x" ? 5 : undefined),
      });
      const produce = mock.fn(async () => ({
        content: "fresh",
        initialAge: 0,
        directives: { freshUntilAge: 100 },
      }));
      produce.mock.mockImplementationOnce(async () => ({
        content: "pending-stale",
        initialAge: 10,
        directives: { freshUntilAge: 1 },
      }));
      const wrapped = wrapProducer({ cache, produce });
      try {
        const first = await wrapped.get({ id: "x" });
        assert.equal(first.content, "pending-stale");
        assert.equal(store.gates.length, 1);

        const second = await wrapped.get({
          id: "x",
          directives: {
            maxStale: {
              withoutRevalidation: 60,
              whileRevalidate: 60,
              ifError: 60,
            },
          },
        });
        assert.equal(second.content, "fresh");
        assert.equal(produce.mock.callCount(), 2);
      } finally {
        store.releaseAll();
        await cache.close();
      }
    });

    it("pending selection uses the same equal-date tie rule as Cache.get", async () => {
      const date = new Date();
      const produce = mock.fn(
        async (request: { params: Partial<AnyParams> }) => ({
          content: request.params["language"] === "en" ? "specific" : "general",
          vary: request.params["language"] === "en" ? { language: "en" } : {},
          date,
          directives: { freshUntilAge: 100 },
        }),
      );
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      await wrapped.get({ id: "x", directives: { maxAge: 0 } });
      const captured = Promise.withResolvers<{ stored: Promise<void> }>();
      await wrapped.get(
        { id: "x", params: { language: "en" }, directives: { maxAge: 0 } },
        { onStore: (stored) => captured.resolve({ stored }) },
      );
      const pending = await wrapped.get({
        id: "x",
        params: { language: "en" },
      });
      assert.equal(pending.content, "specific");
      store.releaseAll();
      await (
        await captured.promise
      ).stored;
      const persisted = await gatedCache.get({
        id: "x",
        params: { language: "en" },
        directives: {},
      });
      assert.equal(persisted.usable?.content, pending.content);
    });

    it("newer persisted fresh data beats an older pending fresh variant", async () => {
      const newer = new Date();
      const persisted = gatedCache.store([
        {
          id: "x",
          content: "persisted-newer",
          vary: { language: "en" },
          date: newer,
          directives: { freshUntilAge: 100 },
        },
      ]);
      await Promise.resolve();
      store.releaseAll();
      await persisted;
      const produce = mock.fn(async () => ({
        content: "pending-older",
        date: new Date(newer.valueOf() - 10_000),
        directives: { freshUntilAge: 100 },
      }));
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      await wrapped.get({ id: "x", directives: { maxAge: 0 } });
      const captured = Promise.withResolvers<{ stored: Promise<void> }>();
      const hit = await wrapped.get(
        { id: "x", params: { language: "en" } },
        { onStore: (stored) => captured.resolve({ stored }) },
      );
      assert.equal(hit.content, "persisted-newer");
      assert.equal(produce.mock.callCount(), 1);
      // The selected stored entry has no pending persistence dependency.
      await (
        await captured.promise
      ).stored;
      assert.equal(store.gates.length, 1);
    });

    it("retains a pending snapshot when its write lands after the store snapshots a miss", async () => {
      const firstWrite = Promise.withResolvers<{ stored: Promise<void> }>();
      const first = await gatedSut(
        { id: "x" },
        { onStore: (stored) => firstWrite.resolve({ stored }) },
      );
      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<void>();
      const getMany = store.get.bind(store);
      mock.method(
        store,
        "get",
        async (...args: Parameters<typeof store.get>) => {
          const snapshot = await getMany(...args);
          readStarted.resolve();
          await releaseRead.promise;
          return snapshot;
        },
      );
      const pending = gatedSut({ id: "x" });
      await readStarted.promise;
      store.releaseAll();
      await (
        await firstWrite.promise
      ).stored;
      releaseRead.resolve();
      const hit = await pending;
      assert.equal(hit.content, first.content);
      assert.equal(producer.mock.callCount(), 1);
    });

    for (const behavior of ["throw", "call-producer", "abort"] as const) {
      it(`pending variant normalization follows ${behavior}`, async () => {
        const failure = new Error("normalization failed");
        const aborted = new Error("caller aborted during normalization");
        const controller = new AbortController();
        const policy = behavior === "throw" ? "throw" : "call-producer";
        const state = { fail: false };
        const normalize = mock.fn<
          NonNullable<
            ConstructorParameters<typeof Cache>[0]["normalizeParamValue"]
          >
        >((_name, value) => {
          if (state.fail) {
            if (behavior === "abort") controller.abort(aborted);
            throw failure;
          }
          return value;
        });
        const cache = new Cache({
          store,
          ...testCacheOptions,
          normalizeParamValue: normalize,
        });
        const produce = mock.fn(async () =>
          produce.mock.callCount() === 0
            ? {
                content: "pending-fr",
                vary: { language: "fr" },
                directives: { freshUntilAge: 100 },
              }
            : { content: "produced-again", directives: { freshUntilAge: 100 } },
        );
        const wrapped = wrapProducer({
          cache,
          onCacheReadFailure: policy,
          produce: produce,
        });
        await wrapped.get({ id: "x", params: { language: "fr" } });
        state.fail = true;
        const call = wrapped.get(
          { id: "x", params: { language: "en" } },
          { signal: controller.signal },
        );
        if (behavior === "abort") {
          await assert.rejects(call, (error) => error === aborted);
          assert.equal(produce.mock.callCount(), 1);
        } else if (policy === "throw") {
          await assert.rejects(call, (error) => error === failure);
          assert.equal(produce.mock.callCount(), 1);
        } else {
          assert.equal((await call).content, "produced-again");
          assert.equal(produce.mock.callCount(), 2);
        }
        store.releaseAll();
        await cache.close();
      });
    }

    it("pending writes compete by origin birth date rather than invocation or completion order", async () => {
      const now = Date.now();
      const produce = mock.fn(async () =>
        produce.mock.callCount() === 0
          ? {
              content: "newer-origin-pending",
              date: new Date(now - 1000),
              directives: { freshUntilAge: 100 },
            }
          : {
              content: "older-origin-persisted",
              date: new Date(now - 10_000),
              directives: { freshUntilAge: 100 },
            },
      );
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      const newer = Promise.withResolvers<{ stored: Promise<void> }>();
      const older = Promise.withResolvers<{ stored: Promise<void> }>();
      await wrapped.get(
        { id: "x", directives: { maxAge: 0 } },
        { onStore: (stored) => newer.resolve({ stored }) },
      );
      await wrapped.get(
        { id: "x", params: { distinct: "second" }, directives: { maxAge: 0 } },
        { onStore: (stored) => older.resolve({ stored }) },
      );
      assert.equal(store.gates.length, 2);
      store.gates[1]!.release();
      await (
        await older.promise
      ).stored;
      const selected = Promise.withResolvers<{ stored: Promise<void> }>();
      const hit = await wrapped.get(
        { id: "x" },
        { onStore: (stored) => selected.resolve({ stored }) },
      );
      assert.equal(hit.content, "newer-origin-pending");
      const failure = new Error("newer origin write failed");
      const rejected = assert.rejects(
        (await selected.promise).stored,
        (error) => error === failure,
      );
      store.gates[0]!.fail(failure);
      await rejected;
      await assert.rejects(
        (await newer.promise).stored,
        (error) => error === failure,
      );
    });

    const withVaryingSupplemental = () => {
      const produce = mock.fn(async () => ({
        content: "primary",
        directives: { freshUntilAge: 100 },
        supplementalResources: [
          {
            id: "supplemental",
            content: "fr",
            vary: { language: "fr" },
            directives: { freshUntilAge: 100 },
          },
        ],
      }));
      return {
        produce,
        wrapped: wrapProducer({ cache: gatedCache, produce: produce }),
      };
    };

    for (const outcome of ["success", "failure"] as const) {
      it(`unread pending writes avoid duplicate normalization through ${outcome}`, async () => {
        const normalize = mock.method(gatedCache, "normalizeParamValue");
        const { wrapped } = withVaryingSupplemental();
        const captured = Promise.withResolvers<{ stored: Promise<void> }>();
        await wrapped.get(
          { id: "primary" },
          { onStore: (stored) => captured.resolve({ stored }) },
        );
        // Only the actual write normalizes the supplemental vary fields.
        assert.equal(normalize.mock.callCount(), 1);
        const stored = (await captured.promise).stored;
        if (outcome === "success") {
          store.releaseAll();
          await stored;
        } else {
          const failure = new Error("unread write failed");
          const rejected = assert.rejects(stored, (error) => error === failure);
          store.failAll(failure);
          await rejected;
        }
        // Cleanup must not evaluate lazy entry getters.
        assert.equal(normalize.mock.callCount(), 1);
      });
    }

    it("normalizes a pending resource once and reuses it across later reads", async () => {
      const normalize = mock.method(gatedCache, "normalizeParamValue");
      const { wrapped, produce } = withVaryingSupplemental();
      await wrapped.get({ id: "primary" });
      assert.equal(normalize.mock.callCount(), 1);
      const first = await wrapped.get({
        id: "supplemental",
        params: { language: "fr" },
      });
      assert.equal(first.content, "fr");
      // Two request normalizations plus the first lazy entry normalization.
      assert.equal(normalize.mock.callCount(), 4);
      const second = await wrapped.get({
        id: "supplemental",
        params: { language: "fr" },
      });
      assert.equal(second.content, "fr");
      // Later reads normalize request params, but reuse the normalized entry.
      assert.equal(normalize.mock.callCount(), 6);
      assert.equal(produce.mock.callCount(), 1);
    });

    it("lazy normalization preserves the write-time age instead of refreshing the date", async (context) => {
      const now = Date.now();
      context.mock.timers.enable({ apis: ["Date"], now });
      const produce = mock.fn(async () => ({
        content: "value",
        directives: {
          freshUntilAge: 10,
          maxStale: { withoutRevalidation: 0, whileRevalidate: 0, ifError: 0 },
        },
      }));
      const wrapped = wrapProducer({ cache: gatedCache, produce: produce });
      const first = await wrapped.get({ id: "x" });
      assert.equal(first.date.valueOf(), now);
      context.mock.timers.setTime(now + 20_000);
      const second = await wrapped.get({ id: "x" });
      assert.equal(produce.mock.callCount(), 2);
      assert.equal(second.date.valueOf(), now + 20_000);
    });

    it("the overlay is per cache: a second wrapper over the same cache finds the first wrapper's pending write", async () => {
      const otherProducer = mock.fn(async () => ({
        content: "other",
        directives: { freshUntilAge: 100 },
      }));
      const otherSut = wrapProducer({
        cache: gatedCache,
        collapseOverlappingRequestsTime: 0,
        produce: otherProducer,
      });

      await gatedSut({ id: "x" });
      expect(producer.mock.callCount()).to.eq(1);

      // The first wrapper's write is still parked. The second wrapper reads
      // the same cache, so it finds the pending entry and does not produce.
      expect((await otherSut.get({ id: "x" })).content).to.not.eq("other");
      expect(otherProducer.mock.callCount()).to.eq(0);
    });
  });
});
/* eslint-enable @typescript-eslint/no-explicit-any */
