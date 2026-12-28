import { throwIfAnyError } from "./utils/utils.js";
import { expect } from "chai";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from "node:timers/promises";

import { cacheOver, suiteOptions } from "../test/fixtures.js";
import {
  captureChannels,
  expectCachePathFetch,
  expectProducerPathFetch,
  expectProduceMessage,
  expectRejection,
  RESOURCE_PREFIX_REGISTRY,
  sortByResourceId,
  uniqueCacheName,
  V2_CHANNEL_NAMES,
  waitUntil,
} from "../test/v2AcceptanceHelpers.js";
import Cache from "./cache/Cache.js";
import {
  CACHE_FETCH_CHANNEL_NAME,
  CACHE_PRODUCE_CHANNEL_NAME,
  CACHE_READ_CHANNEL_NAME,
  CACHE_READ_STORE_CHANNEL_NAME,
  CACHE_STORE_ENTRY_CHANNEL_NAME,
  cacheFetchChannel,
  cacheProduceChannel,
  cacheReadChannel,
  cacheStoreEntryChannel,
  bulkProducerByIdType,
  idStartsWith,
  MemoryStore,
  producerByIdType,
  resourceType,
  wrapProducer,
  wrapHashedInputProducer,
  type CacheFetchMessage,
  type CacheProduceMessage,
  type CacheReadMessage,
  type CacheStoreEntryComparison,
  type CacheStoreEntryMessage,
  type ResourceTypes,
  type StoreEntryResult,
} from "./index.js";

/**
 * Conformance tests for the four §6.5 diagnostics channels: exact channel
 * names, full message payloads (field-by-field), the documented emission
 * points (read per lookup, fetch per logical call at SETTLEMENT, produce per
 * actual producer invocation, store-entry per stored entry), and correct
 * `{ cache, resourceType }` attribution everywhere -- including supplemental
 * writes attributed to their OWN resource type. Ends with §7's golden
 * end-to-end simulation.
 */

const registry = {
  site_day: resourceType<string>()({ matches: idStartsWith("site:") }),
  business_slice: resourceType<string>()({ matches: idStartsWith("biz:") }),
} satisfies ResourceTypes;

const soleVisitsRegistry = {
  visits: resourceType<string>()({
    matches: (id): id is string => typeof id === "string",
  }),
} satisfies ResourceTypes;

const freshFor100 = { freshUntilAge: 100 };
const secondsAgo = (s: number) => new Date(Date.now() - s * 1000);

/** Directives whose entry is, ~1s after `date`, stale but within a long SWR window. */
const swrWindowDirectives = {
  freshUntilAge: 0.5,
  maxStale: { withoutRevalidation: 0, whileRevalidate: 3600, ifError: 3600 },
};

/** Directives whose entry is, ~1s after `date`, stale, outside SWR, within if-error. */
const ifErrorWindowDirectives = {
  freshUntilAge: 0.5,
  maxStale: { withoutRevalidation: 0, whileRevalidate: 0, ifError: 3600 },
};

const makeHarness = (label: string) => {
  const name = uniqueCacheName(label);
  const store = new MemoryStore();
  const cache = new Cache({
    store: store,
    name,
    resourceTypes: registry,
  });
  return { name, store, cache };
};

describe("diagnostics channels (§6.5)", () => {
  describe("channel names and typed-channel exports", () => {
    it("exports exactly the documented channel-name constants", () => {
      expect(CACHE_READ_CHANNEL_NAME).to.equal("@zingage/cache:read");
      expect(CACHE_FETCH_CHANNEL_NAME).to.equal("@zingage/cache:fetch");
      expect(CACHE_PRODUCE_CHANNEL_NAME).to.equal("@zingage/cache:produce");
      expect(CACHE_STORE_ENTRY_CHANNEL_NAME).to.equal(
        "@zingage/cache:store-entry",
      );
      expect(CACHE_READ_STORE_CHANNEL_NAME).to.equal(
        "@zingage/cache:read-store",
      );
    });

    it("the typed channel objects publish on those exact names and support subscribe/unsubscribe", async () => {
      const { name, cache } = makeHarness("typed-channels");

      expect(cacheReadChannel.name).to.equal(V2_CHANNEL_NAMES.read);
      expect(cacheFetchChannel.name).to.equal(V2_CHANNEL_NAMES.fetch);
      expect(cacheProduceChannel.name).to.equal(V2_CHANNEL_NAMES.produce);
      expect(cacheStoreEntryChannel.name).to.equal(V2_CHANNEL_NAMES.storeEntry);

      const reads: CacheReadMessage[] = [];
      const fetches: CacheFetchMessage[] = [];
      const produces: CacheProduceMessage[] = [];
      const storeEntries: CacheStoreEntryMessage[] = [];
      const onRead = (m: CacheReadMessage) => {
        if (m.cache === name) reads.push(m);
      };
      const onFetch = (m: CacheFetchMessage) => {
        if (m.cache === name) fetches.push(m);
      };
      const onProduce = (m: CacheProduceMessage) => {
        if (m.cache === name) produces.push(m);
      };
      const onStoreEntry = (m: CacheStoreEntryMessage) => {
        if (m.cache === name) storeEntries.push(m);
      };
      cacheReadChannel.subscribe(onRead);
      cacheFetchChannel.subscribe(onFetch);
      cacheProduceChannel.subscribe(onProduce);
      cacheStoreEntryChannel.subscribe(onStoreEntry);
      try {
        const producer = mock.fn(async (req: { readonly id: string }) => ({
          content: `content-${req.id}`,
          directives: freshFor100,
        }));
        const getSite = wrapProducer({
          cache,
          produce: producerByIdType(cache.resourceTypes, {
            site_day: producer,
          }),
        });
        await getSite.get({ id: "site:typed" });
        await waitUntil(
          () => storeEntries.length >= 1 && produces.length >= 1,
          "typed channels received the miss cascade",
        );

        expect(reads.length).to.be.at.least(1);
        expect(fetches.length).to.be.at.least(1);
        expect(produces.length).to.be.at.least(1);
        expect(storeEntries.length).to.be.at.least(1);
      } finally {
        expect(cacheReadChannel.unsubscribe(onRead)).to.equal(true);
        expect(cacheFetchChannel.unsubscribe(onFetch)).to.equal(true);
        expect(cacheProduceChannel.unsubscribe(onProduce)).to.equal(true);
        expect(cacheStoreEntryChannel.unsubscribe(onStoreEntry)).to.equal(true);
        await cache.close();
      }
    });
  });

  describe("read channel (§6.5.1)", () => {
    it("direct Cache.get on a miss publishes exactly one fully-attributed message with found: 'none'", async () => {
      const { name, cache } = makeHarness("read-miss");
      const capture = captureChannels(name);
      try {
        await cache.get({ id: "site:missing", params: {}, directives: {} });
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:missing",
            found: "none",
          },
        ]);
        // A direct read involves no wrapper: nothing else is published.
        expect(capture.fetch).to.deep.equal([]);
        expect(capture.produce).to.deep.equal([]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("found: 'usable' when the request is satisfiable from cache alone", async () => {
      const { name, cache } = makeHarness("read-usable");
      await cache.store([
        { id: "site:a", content: "fresh", directives: freshFor100 },
      ]);
      const capture = captureChannels(name);
      try {
        const res = await cache.get({
          id: "site:a",
          params: {},
          directives: {},
        });
        expect(res.usable?.content).to.equal("fresh");
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable",
            vary: {},
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("found: 'usable-while-revalidate' when only usable paired with a background refresh", async () => {
      const { name, cache } = makeHarness("read-swr");
      await cache.store([
        {
          id: "site:a",
          content: "stale",
          directives: swrWindowDirectives,
          date: secondsAgo(1),
        },
      ]);
      const capture = captureChannels(name);
      try {
        const res = await cache.get({
          id: "site:a",
          params: {},
          directives: {},
        });
        expect(res.usableWhileRevalidate?.content).to.equal("stale");
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable-while-revalidate",
            vary: {},
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("found: 'usable-if-error' when only usable as a producer-failure fallback", async () => {
      const { name, cache } = makeHarness("read-if-error");
      await cache.store([
        {
          id: "site:a",
          content: "stale",
          directives: ifErrorWindowDirectives,
          date: secondsAgo(1),
        },
      ]);
      const capture = captureChannels(name);
      try {
        const res = await cache.get({
          id: "site:a",
          params: {},
          directives: {},
        });
        expect(res.usableIfError?.content).to.equal("stale");
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable-if-error",
            vary: {},
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("merely-validatable entries report found: 'none' (conditional revalidation is reserved)", async () => {
      const { name, cache } = makeHarness("read-validatable");
      await cache.store([
        {
          id: "site:a",
          content: "expired-but-validatable",
          directives: { freshUntilAge: 0.5 },
          validators: { etag: "w/1" },
          date: secondsAgo(1),
        },
      ]);
      const capture = captureChannels(name);
      try {
        const res = await cache.get({
          id: "site:a",
          params: {},
          directives: {},
        });
        // Self-check of the fixture: the entry really is merely validatable.
        expect(res.usable).to.equal(undefined);
        expect(res.usableWhileRevalidate).to.equal(undefined);
        expect(res.usableIfError).to.equal(undefined);
        expect(res.validatable).to.have.lengthOf(1);

        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "none",
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("getMany publishes one message PER request (duplicates included), each independently attributed", async () => {
      const { name, cache } = makeHarness("read-getmany");
      await cache.store([
        { id: "site:a", content: "fresh", directives: freshFor100 },
      ]);
      const capture = captureChannels(name);
      try {
        await cache
          .getMany(
            [
              { id: "site:a", params: {}, directives: {} },
              { id: "biz:b", params: {}, directives: {} },
              { id: "site:a", params: {}, directives: {} },
            ],
            { autoBatch: false },
          )
          .then(throwIfAnyError);
        expect(capture.read).to.have.lengthOf(3);
        expect(sortByResourceId(capture.read)).to.deep.equal([
          {
            cache: name,
            resourceType: "business_slice",
            resourceId: "biz:b",
            found: "none",
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable",
            vary: {},
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable",
            vary: {},
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("after close with 'act-empty'/'no-op': reads still publish (found: 'none'), store() returns [], delete() no-ops", async () => {
      // An act-empty read is still a lookup the
      // channel reports, and a no-op store returns an empty results array.
      const name = uniqueCacheName("read-after-close");
      const store = new MemoryStore();
      const cache = new Cache({
        store: store,
        name,
        resourceTypes: registry,
        onGetAfterClose: "act-empty",
        onStoreAfterClose: "no-op",
      });
      await cache.close();
      const capture = captureChannels(name);
      try {
        const res = await cache.get({
          id: "site:a",
          params: {},
          directives: {},
        });
        expect(res.usable).to.equal(undefined);
        expect(res.validatable).to.deep.equal([]);
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "none",
          },
        ]);

        const storeResults = await cache.store([
          { id: "site:a", content: "late", directives: freshFor100 },
        ]);
        expect(storeResults).to.deep.equal([]);
        expect(capture.storeEntry).to.deep.equal([]);

        // Deletes are writes, so they follow onStoreAfterClose too: under
        // "no-op" a post-close delete resolves without touching the store.
        store.delete = async () => {
          throw new Error("store.delete must not be called after close");
        };
        await cache.delete("site:a");
      } finally {
        capture.stop();
      }
    });

    it("a failed cache read publishes found: 'read-failed' carrying the error, and the error still propagates from Cache.get", async () => {
      const { name, store, cache } = makeHarness("read-failure");
      const readError = new Error("store exploded");
      store.get = async () => {
        throw readError;
      };
      const capture = captureChannels(name);
      try {
        const thrown = await expectRejection(() =>
          cache.get({ id: "site:a", params: {}, directives: {} }),
        );
        expect(thrown).to.equal(readError);
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "read-failed",
            error: readError,
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("a failed getMany read publishes one 'read-failed' PER request, so per-id read counts match the successful path", async () => {
      const { name, store, cache } = makeHarness("read-failure-many");
      const readError = new Error("store exploded");
      store.get = async () => {
        throw readError;
      };
      const capture = captureChannels(name);
      try {
        const thrown = await expectRejection(() =>
          cache
            .getMany(
              [
                { id: "site:a", params: {}, directives: {} },
                { id: "biz:b", params: {}, directives: {} },
                // A duplicate gets its own message, exactly as on the success path.
                { id: "site:a", params: {}, directives: {} },
              ],
              { autoBatch: false },
            )
            .then(throwIfAnyError),
        );
        expect(thrown).to.equal(readError);
        expect(capture.read).to.have.lengthOf(3);
        // Each is attributed to its OWN resource type, not the batch's first.
        expect(sortByResourceId(capture.read)).to.deep.equal([
          {
            cache: name,
            resourceType: "business_slice",
            resourceId: "biz:b",
            found: "read-failed",
            error: readError,
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "read-failed",
            error: readError,
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "read-failed",
            error: readError,
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("an ABORTED read is not a failed read: it publishes nothing, matching the pre-aborted fast path", async () => {
      const { name, store, cache } = makeHarness("read-abort-not-failure");
      const controller = new AbortController();
      // Reject the way a signal-aware store does once the signal fires.
      store.get = async () => {
        controller.abort();
        throw new Error("aborted by signal");
      };
      const capture = captureChannels(name);
      try {
        await expectRejection(() =>
          cache.get(
            { id: "site:a", params: {}, directives: {} },
            { signal: controller.signal },
          ),
        );
        expect(capture.read).to.deep.equal([]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });
  });

  describe("fetch channel (§6.5.2)", () => {
    [
      { label: "produce", bulk: false },
      { label: "produceMany", bulk: true },
    ].forEach(({ label, bulk }) => {
      it(`${label}: every cache-served disposition reports the served entry's age, counted from its birth date`, async () => {
        const { name, cache } = makeHarness("fetch-served-age");
        // Each was already 20s old when its producer returned it, 10s ago.
        const stored = { content: "v", date: secondsAgo(10), initialAge: 20 };
        await cache.store([
          { ...stored, id: "site:fresh", directives: freshFor100 },
          { ...stored, id: "site:swr", directives: swrWindowDirectives },
          {
            ...stored,
            id: "site:if-error",
            directives: ifErrorWindowDirectives,
          },
        ]);
        const capture = captureChannels(name);
        const failing = async () => {
          throw new Error("origin down");
        };
        const client = bulk
          ? wrapProducer({
              cache,
              produceMany: bulkProducerByIdType(cache.resourceTypes, {
                site_day: async (reqs) =>
                  reqs.map(() => new Error("origin down")),
              }),
            })
          : wrapProducer({
              cache,
              produce: producerByIdType(cache.resourceTypes, {
                site_day: failing,
              }),
            });
        const ids = ["site:fresh", "site:swr", "site:if-error"] as const;
        try {
          await client.getMany(ids.map((id) => ({ id })));
          const byId = new Map(capture.fetch.map((m) => [m.resourceId, m]));
          expect(ids.map((id) => byId.get(id)?.disposition)).to.deep.equal([
            "served-from-cache",
            "served-stale-while-revalidating",
            "served-stale-after-error",
          ]);
          ids.forEach((id) => {
            expect(byId.get(id)?.age).to.be.within(30, 35);
          });
        } finally {
          capture.stop();
          await cache.close();
        }
      });
    });

    it("served-from-cache: a hit settles the fetch without producer contact", async () => {
      const { name, cache } = makeHarness("fetch-hit");
      await cache.store([
        { id: "site:a", content: "cached", directives: freshFor100 },
      ]);
      const capture = captureChannels(name);
      const producer = mock.fn(async () => ({
        content: "never",
        directives: freshFor100,
      }));
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        const res = await getSite.get({ id: "site:a" });
        expect(res.content).to.equal("cached");
        expect(producer.mock.callCount()).to.equal(0);

        expect(capture.fetch).to.have.lengthOf(1);
        expectCachePathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "served-from-cache",
          collapsed: false,
          vary: {},
        });
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable",
            vary: {},
          },
        ]);
        expect(capture.produce).to.deep.equal([]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("served-from-producer is published at SETTLEMENT, after the producer resolves -- not at classification time", async () => {
      const { name, cache } = makeHarness("fetch-settlement");
      const capture = captureChannels(name);
      const { promise: gate, resolve: releaseProducer } =
        Promise.withResolvers<void>();
      const producer = mock.fn(async (req: { readonly id: string }) => {
        await gate;
        return { content: `content-${req.id}`, directives: freshFor100 };
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        const pending = getSite.get({ id: "site:a" });
        await waitUntil(
          () => producer.mock.callCount() === 1,
          "producer invoked",
        );
        await delay(20);
        // The request has been classified and missed, but has NOT settled:
        // 1.6.0 published its result message here; 2.0 must not have.
        expect(capture.fetch).to.deep.equal([]);
        expect(capture.produce).to.deep.equal([]);

        releaseProducer();
        const res = await pending;
        expect(res.content).to.equal("content-site:a");
        expect(capture.fetch).to.have.lengthOf(1);
        expectProducerPathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [{ resourceType: "site_day", resourceId: "site:a" }],
          collapsedRequestCount: 0,
          outcome: "success",
          minDurationMs: 15,
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("producer-error: the error propagates; the fetch message arrives only after the producer rejects", async () => {
      const { name, cache } = makeHarness("fetch-producer-error");
      const capture = captureChannels(name);
      const producerError = new Error("origin down");
      const { promise: gate, resolve: releaseProducer } =
        Promise.withResolvers<void>();
      const producer = mock.fn(async () => {
        await gate;
        throw producerError;
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        const pending = getSite.get({ id: "site:a" });
        await waitUntil(
          () => producer.mock.callCount() === 1,
          "producer invoked",
        );
        await delay(20);
        expect(capture.fetch).to.deep.equal([]);

        releaseProducer();
        const thrown = await expectRejection(pending);
        expect(thrown).to.equal(producerError);

        expect(capture.fetch).to.have.lengthOf(1);
        expectProducerPathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "producer-error",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [{ resourceType: "site_day", resourceId: "site:a" }],
          collapsedRequestCount: 0,
          outcome: "error",
          minDurationMs: 15,
        });
        expect(capture.storeEntry).to.deep.equal([]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("served-stale-while-revalidating settles first; the revalidation's produce message arrives after (trigger: 'revalidation')", async () => {
      const { name, cache } = makeHarness("fetch-swr");
      await cache.store([
        {
          id: "site:a",
          content: "stale-v1",
          directives: swrWindowDirectives,
          date: secondsAgo(1),
        },
      ]);
      const capture = captureChannels(name);
      const producer = mock.fn(async () => {
        await delay(30);
        return { content: "fresh-v2", directives: freshFor100 };
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        const res = await getSite.get({ id: "site:a" });
        expect(res.content).to.equal("stale-v1");
        expect(capture.fetch).to.have.lengthOf(1);
        expectCachePathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "served-stale-while-revalidating",
          collapsed: false,
          vary: {},
        });
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable-while-revalidate",
            vary: {},
          },
        ]);

        // The background revalidation settles AFTER the fetch already shipped.
        await waitUntil(
          () => capture.produce.length === 1,
          "revalidation produce message",
        );
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "revalidation",
          requests: [{ resourceType: "site_day", resourceId: "site:a" }],
          collapsedRequestCount: 0,
          outcome: "success",
          minDurationMs: 20,
        });
        const fetchIndex = capture.all.findIndex((m) => m.channel === "fetch");
        const produceIndex = capture.all.findIndex(
          (m) => m.channel === "produce",
        );
        expect(fetchIndex).to.be.greaterThanOrEqual(0);
        expect(produceIndex).to.be.greaterThan(fetchIndex);

        // The revalidated content lands in the cache.
        await waitUntil(
          () => capture.storeEntry.length === 1,
          "revalidated entry stored",
        );
        expect(capture.storeEntry[0]).to.deep.equal({
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          vary: {},
          validators: {},
          relationshipToExistingStoredData: undefined,
        });
        const after = await getSite.get({ id: "site:a" });
        expect(after.content).to.equal("fresh-v2");
        expect(producer.mock.callCount()).to.equal(1);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("a failed background revalidation reports produce outcome: 'error' while the stale serve already succeeded", async () => {
      const { name, cache } = makeHarness("fetch-swr-error");
      await cache.store([
        {
          id: "site:a",
          content: "stale-v1",
          directives: swrWindowDirectives,
          date: secondsAgo(1),
        },
      ]);
      const capture = captureChannels(name);
      const producer = mock.fn(async () => {
        await delay(10);
        throw new Error("origin down");
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        const res = await getSite.get({ id: "site:a" });
        expect(res.content).to.equal("stale-v1");

        await waitUntil(
          () => capture.produce.length === 1,
          "failed revalidation produce message",
        );
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "revalidation",
          requests: [{ resourceType: "site_day", resourceId: "site:a" }],
          collapsedRequestCount: 0,
          outcome: "error",
        });
        // The logical request settled as a stale serve -- exactly one fetch,
        // and it is not an error disposition.
        expect(capture.fetch).to.have.lengthOf(1);
        expectCachePathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "served-stale-while-revalidating",
          collapsed: false,
          vary: {},
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("served-stale-after-error: a foreground producer failure falls back to the if-error entry", async () => {
      const { name, cache } = makeHarness("fetch-stale-after-error");
      await cache.store([
        {
          id: "site:a",
          content: "stale-v1",
          directives: ifErrorWindowDirectives,
          date: secondsAgo(1),
        },
      ]);
      const capture = captureChannels(name);
      const producer = mock.fn(async () => {
        await delay(10);
        throw new Error("origin down");
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        const res = await getSite.get({ id: "site:a" });
        expect(res.content).to.equal("stale-v1");

        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable-if-error",
            vary: {},
          },
        ]);
        expect(capture.fetch).to.have.lengthOf(1);
        expectCachePathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "served-stale-after-error",
          collapsed: false,
          vary: {},
        });
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [{ resourceType: "site_day", resourceId: "site:a" }],
          collapsedRequestCount: 0,
          outcome: "error",
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("aborted: the fetch settles as 'aborted' BEFORE the invocation's produce message; the result is still stored", async () => {
      const { name, cache } = makeHarness("fetch-abort-mid-producer");
      const capture = captureChannels(name);
      const producer = mock.fn(async () => {
        await delay(80);
        return { content: "slow-but-stored", directives: freshFor100 };
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      const controller = new AbortController();
      try {
        const pending = getSite.get(
          { id: "site:a" },
          { signal: controller.signal },
        );
        await waitUntil(
          () => producer.mock.callCount() === 1,
          "producer invoked",
        );
        controller.abort(new Error("caller-gone"));
        await assert.rejects(pending, { message: "caller-gone" });

        // The aborted fetch settled before its invocation did (§6.5's
        // temporal decoupling): the producer is still running here (it takes
        // another ~65ms), so no produce message can exist yet.
        await waitUntil(
          () => capture.fetch.length === 1,
          "aborted fetch message",
          500,
        );
        expectProducerPathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "aborted",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expect(capture.produce).to.deep.equal([]);

        // The collapsed producer call keeps running and stores its result.
        await waitUntil(
          () => capture.produce.length === 1,
          "abandoned invocation settled",
        );
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [{ resourceType: "site_day", resourceId: "site:a" }],
          collapsedRequestCount: 0,
          outcome: "success",
          minDurationMs: 50,
        });
        await waitUntil(
          () => capture.storeEntry.length === 1,
          "abandoned result stored",
        );
        const after = await getSite.get({ id: "site:a" });
        expect(after.content).to.equal("slow-but-stored");
        expect(producer.mock.callCount()).to.equal(1);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("aborted while riding another caller's task: the fetch reports collapsed: true", async () => {
      const { name, cache } = makeHarness("fetch-abort-rider");
      const capture = captureChannels(name);
      const release = Promise.withResolvers<void>();
      const producer = mock.fn(async () => {
        await release.promise;
        return { content: "shared", directives: freshFor100 };
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      const controller = new AbortController();
      try {
        const starter = getSite.get({ id: "site:a" });
        await waitUntil(
          () => producer.mock.callCount() === 1,
          "producer invoked",
        );
        const rider = getSite.get(
          { id: "site:a" },
          { signal: controller.signal },
        );
        // The rider must finish its cache read and join the task before the
        // abort, or it would abort during the read and never ride. It joins
        // in the same microtask chain that follows its read message, and
        // waitUntil polls on a later timer.
        await waitUntil(() => capture.read.length === 2, "rider's read");
        controller.abort(new Error("rider-gone"));
        await assert.rejects(rider, { message: "rider-gone" });

        await waitUntil(
          () => capture.fetch.length === 1,
          "aborted fetch message",
          500,
        );
        expectProducerPathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "aborted",
          directivesImpliedBypass: false,
          collapsed: true,
        });

        release.resolve();
        expect((await starter).content).to.equal("shared");
        expect(producer.mock.callCount()).to.equal(1);
      } finally {
        release.resolve();
        capture.stop();
        await cache.close();
      }
    });

    it("an abort landing during the cache read settles as 'aborted' (emitted nothing in 1.6.0); the producer is never contacted", async () => {
      const { name, store, cache } = makeHarness("fetch-abort-during-read");
      const { promise: storeRead, resolve: releaseStoreRead } =
        Promise.withResolvers<never[]>();
      store.get = (async () => storeRead) as typeof store.get;
      const capture = captureChannels(name);
      const producer = mock.fn(async () => ({
        content: "never",
        directives: freshFor100,
      }));
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      const controller = new AbortController();
      try {
        const pending = getSite.get(
          { id: "site:a" },
          { signal: controller.signal },
        );
        await delay(10);
        controller.abort(new Error("cancelled-during-read"));
        releaseStoreRead([]);

        await assert.rejects(pending, { message: "cancelled-during-read" });

        await waitUntil(
          () => capture.fetch.length === 1,
          "aborted fetch message",
          500,
        );
        expect(producer.mock.callCount()).to.equal(0);
        expect(capture.produce).to.deep.equal([]);
        expectProducerPathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "aborted",
          directivesImpliedBypass: false,
          collapsed: false,
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("a pre-aborted signal settles as 'aborted' with no read message (the read never happened, so there is nothing to report -- distinct from a read that happened and failed)", async () => {
      const { name, cache } = makeHarness("fetch-pre-aborted");
      const capture = captureChannels(name);
      const producer = mock.fn(async () => ({
        content: "never",
        directives: freshFor100,
      }));
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      const controller = new AbortController();
      controller.abort(new Error("pre-aborted"));
      try {
        await assert.rejects(
          () => getSite.get({ id: "site:a" }, { signal: controller.signal }),
          {
            message: "pre-aborted",
          },
        );

        await waitUntil(
          () => capture.fetch.length === 1,
          "aborted fetch message",
          500,
        );
        expect(producer.mock.callCount()).to.equal(0);
        expect(capture.read).to.deep.equal([]);
        expect(capture.produce).to.deep.equal([]);
        expectProducerPathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "aborted",
          directivesImpliedBypass: false,
          collapsed: false,
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("riders: a concurrent identical request performs its own read, then rides the in-flight invocation -- no new produce, fetch collapsed: true, collapsedRequestCount 1 (§7)", async () => {
      const { name, cache } = makeHarness("fetch-rider");
      const capture = captureChannels(name);
      // Gated rather than delayed, so the initiator's invocation is held
      // open for as long as the rider's read takes (a fixed pending window
      // flakes under suite load: the invocation settles and stores first,
      // turning the would-be rider into a cache hit).
      let releaseProducer = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseProducer = resolve;
      });
      const producer = mock.fn(async () => {
        await gate;
        return { content: "shared", directives: freshFor100 };
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        // Directives are part of the collapse key, so the one set that the
        // produce message carries is true of the rider too.
        const directives = { maxAge: 60 };
        const first = getSite.get({ id: "site:a", directives });
        await waitUntil(
          () => producer.mock.callCount() === 1,
          "the initiator's invocation starting",
          10_000,
        );
        const second = getSite.get({
          id: "site:a",
          directives: { maxAge: 60 },
        });
        // The rider publishes its own read BEFORE consulting the collapse
        // registry, so once its read is visible the attach has already
        // happened -- on an invocation the gate guarantees is still
        // in flight.
        await waitUntil(
          () => capture.read.length === 2,
          "the rider's own read",
          10_000,
        );
        releaseProducer();
        const [res1, res2] = await Promise.all([first, second]);
        expect(res1.content).to.equal("shared");
        expect(res2.content).to.equal("shared");
        expect(producer.mock.callCount()).to.equal(1);

        // EVERY logical request performs and reports its
        // own lookup -- the rider emits its own read -- while only the
        // producer invocation is shared (one produce message).
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "none",
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "none",
          },
        ]);
        expect(capture.produce).to.have.lengthOf(1);
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [
            { resourceType: "site_day", resourceId: "site:a", directives },
          ],
          collapsedRequestCount: 1,
          outcome: "success",
        });

        expect(capture.fetch).to.have.lengthOf(2);
        const fetches = capture.fetch.toSorted(
          (a, b) => Number(a.collapsed) - Number(b.collapsed),
        );
        expectProducerPathFetch(fetches[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          directives,
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expectProducerPathFetch(fetches[1], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          directives,
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: true,
        });
      } finally {
        releaseProducer();
        capture.stop();
        await cache.close();
      }
    });

    it("SWR riders: a second stale-served caller rides the in-flight revalidation -- its revalidation's ride counts in collapsedRequestCount, but its fetch stays collapsed: false (settlement-centric)", async () => {
      const { name, cache } = makeHarness("fetch-swr-rider");
      // Seeded (before capture starts) as stale but well inside the SWR
      // window, backdated so no wall-clock wait is involved.
      await cache.store([
        {
          id: "site:swr",
          content: "old",
          date: secondsAgo(30),
          directives: swrWindowDirectives,
        },
      ]);
      const capture = captureChannels(name);
      let releaseProducer = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseProducer = resolve;
      });
      const producer = mock.fn(async () => {
        await gate;
        return { content: "new", directives: freshFor100 };
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        // Both calls are served stale immediately; the first starts a
        // background revalidation (held open by the gate), the second's
        // revalidation rides it.
        const res1 = await getSite.get({ id: "site:swr" });
        const res2 = await getSite.get({ id: "site:swr" });
        expect(res1.content).to.equal("old");
        expect(res2.content).to.equal("old");

        releaseProducer();
        await waitUntil(
          () => capture.produce.length === 1,
          "the shared revalidation settling",
        );
        expect(producer.mock.callCount()).to.equal(1);

        // Both settlements were the cached entry -- neither depended on the
        // shared invocation -- so both fetches report collapsed: false,
        // while the produce message counts the rider. The channels
        // deliberately reconcile as an inequality:
        // Σ collapsedRequestCount ≥ #collapsed-true fetches (§6.5.3).
        expect(capture.fetch).to.have.lengthOf(2);
        capture.fetch.forEach((message) => {
          expectCachePathFetch(message, {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:swr",
            disposition: "served-stale-while-revalidating",
            collapsed: false,
            vary: {},
          });
        });
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "revalidation",
          requests: [{ resourceType: "site_day", resourceId: "site:swr" }],
          collapsedRequestCount: 1,
          outcome: "success",
        });
      } finally {
        releaseProducer();
        capture.stop();
        await cache.close();
      }
    });

    it("onCacheReadFailure default ('call-producer'): the read-failure is visible on the read channel even though the fetch settles as an ordinary producer serve", async () => {
      const { name, store, cache } = makeHarness("fetch-read-failure-default");
      const readError = new Error("store exploded");
      store.get = async () => {
        throw readError;
      };
      const capture = captureChannels(name);
      const producer = mock.fn(async () => ({
        content: "from-producer",
        directives: freshFor100,
      }));
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        const res = await getSite.get({ id: "site:a" });
        expect(res.content).to.equal("from-producer");
        // This is the case the read-failed variant exists for: the wrapper
        // absorbs the error and substitutes an empty lookup, so the fetch below
        // is indistinguishable from a plain miss. Without this message a store
        // failing every read would look like a pure cache-miss workload.
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "read-failed",
            error: readError,
          },
        ]);
        expect(capture.fetch).to.have.lengthOf(1);
        expectProducerPathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: false,
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("onCacheReadFailure: 'throw' reports the failed logical fetch", async () => {
      const { name, store, cache } = makeHarness("fetch-read-failure-throw");
      const readError = new Error("store exploded");
      store.get = async () => {
        throw readError;
      };
      const capture = captureChannels(name);
      const producer = mock.fn(async () => ({
        content: "never",
        directives: freshFor100,
      }));
      const getSite = wrapProducer({
        cache,
        onCacheReadFailure: "throw",
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        const thrown = await expectRejection(() =>
          getSite.get({ id: "site:a" }),
        );
        expect(thrown).to.equal(readError);
        expect(producer.mock.callCount()).to.equal(0);
        // The Store failure and failed logical fetch have separate observations.
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "read-failed",
            error: readError,
          },
        ]);
        expect(
          capture.fetch.map(({ disposition }) => disposition),
        ).to.deep.equal(["cache-read-error"]);
        expect(capture.produce).to.deep.equal([]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("produceMany + onCacheReadFailure: 'throw': a mixed bypass and failed read returns independent slot outcomes", async () => {
      const { name, store, cache } = makeHarness("fetch-bulk-throw-bypass");
      const readError = new Error("store exploded");
      store.get = async () => {
        throw readError;
      };
      const capture = captureChannels(name);
      const producer = mock.fn(
        async (reqs: readonly { readonly id: string }[]) =>
          reqs.map((req) => ({
            content: `ok-${req.id}`,
            directives: freshFor100,
          })),
      );
      const getBulk = wrapProducer({
        cache,
        onCacheReadFailure: "throw",
        produceMany: bulkProducerByIdType(cache.resourceTypes, {
          site_day: producer,
        }),
      });
      try {
        const results = await getBulk.getMany([
          { id: "site:bypass", directives: { maxAge: 0 } },
          { id: "site:read" },
        ]);
        assert.ok(!(results[0] instanceof Error));
        expect(results[0].content).to.equal("ok-site:bypass");
        expect(results[1]).to.equal(readError);

        await waitUntil(
          () => capture.produce.length === 1 && capture.storeEntry.length === 1,
          "bypass invocation settling after the call rejected",
        );
        await delay(20);
        // Only the non-bypass element reached the store, so only it reports a
        // failed read: bypass requests skip the read entirely and never appear
        // on this channel at all (not even as a failure).
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:read",
            found: "read-failed",
            error: readError,
          },
        ]);
        expect(
          capture.fetch.map(({ disposition }) => disposition),
        ).to.deep.equal(["served-from-producer", "cache-read-error"]);
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: true,
          trigger: "bypass",
          requests: [{ resourceType: "site_day", resourceId: "site:bypass" }],
          collapsedRequestCount: 0,
          outcome: "success",
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("sole-type caches attribute every message to the sole resource type, even with the trivial guard", async () => {
      const name = uniqueCacheName("fetch-sole-type");
      const cache = new Cache({
        store: new MemoryStore(),
        name,
        resourceTypes: soleVisitsRegistry,
      });
      const capture = captureChannels(name);
      const producer = mock.fn(async (req: { readonly id: string }) => ({
        content: `content-${req.id}`,
        directives: freshFor100,
      }));
      // A sole-type registry: the producer covers the whole registry, so it
      // goes in bare -- no helper, no declared covered set.
      const getVisits = wrapProducer({ cache, produce: producer });
      try {
        await getVisits.get({ id: "no-structure-at-all" });
        await waitUntil(
          () => capture.storeEntry.length === 1 && capture.produce.length === 1,
          "sole-type miss cascade",
        );
        expect(capture.read[0]?.resourceType).to.equal("visits");
        expect(capture.fetch[0]?.resourceType).to.equal("visits");
        expect(capture.produce[0]?.requests).to.deep.equal([
          {
            resourceType: "visits",
            resourceId: "no-structure-at-all",
            directives: {},
          },
        ]);
        expect(capture.storeEntry[0]?.resourceType).to.equal("visits");
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    describe("Bulk cancellation diagnostics", { timeout: 5_000 }, () => {
      it("a pre-aborted mixed batch publishes every aborted fetch before any read starts", async () => {
        const store = new MemoryStore();
        const cache = new Cache({
          store,
          name: uniqueCacheName("bulk-cancellation"),
          resourceTypes: RESOURCE_PREFIX_REGISTRY,
        });
        const capture = captureChannels(cache.name);
        const read = mock.method(store, "get");
        const producer = mock.fn(async () => []);
        const wrapped = wrapProducer({ cache, produceMany: producer });
        const reason = new Error("already aborted");
        try {
          await assert.rejects(
            wrapped.getMany(
              [
                { id: "resource:bypass", directives: { maxAge: 0 } },
                { id: "resource:read" },
              ],
              { signal: AbortSignal.abort(reason) },
            ),
            (error) => error === reason,
          );
          assert.deepEqual(
            capture.fetch.map(({ resourceId, disposition }) => ({
              resourceId,
              disposition,
            })),
            [
              { resourceId: "resource:bypass", disposition: "aborted" },
              { resourceId: "resource:read", disposition: "aborted" },
            ],
          );
          assert.equal(read.mock.callCount(), 0);
          assert.equal(producer.mock.callCount(), 0);
        } finally {
          capture.stop();
          await wrapped.close();
          await cache.close();
        }
      });
    });
  });

  // The rest of the suite runs against non-varying producers, where every
  // variant's vary is `{}` -- which cannot tell a publisher that reports the
  // real vary apart from one that hardcodes `{}`. These cases use a producer
  // that actually varies, so the variant is observable, and check the two
  // things `{}` hides: that the value reported is the SERVED ENTRY's vary
  // (not the request's params, which are a superset), and that "no entry"
  // omits the key instead of falling back to `{}` -- which identifies a real
  // variant.
  describe("vary: per-variant attribution on read and fetch", () => {
    /** Two variants of ONE id, plus a param neither variant varies on. */
    const frVary = { locale: "fr" };
    const enVary = { locale: "en" };
    /** A request that matches the `fr` variant, with one extra param. */
    const frRequestParams = { locale: "fr", tracking: "req-1" };

    it("read reports the SELECTED variant's vary, so two variants of one id are distinguishable", async () => {
      const { name, cache } = makeHarness("vary-read-variants");
      await cache.store([
        {
          id: "site:a",
          vary: frVary,
          content: "bonjour",
          directives: freshFor100,
        },
        {
          id: "site:a",
          vary: enVary,
          content: "hello",
          directives: freshFor100,
        },
      ]);
      const capture = captureChannels(name);
      try {
        const fr = await cache.get({
          id: "site:a",
          params: { locale: "fr" },
          directives: {},
        });
        const en = await cache.get({
          id: "site:a",
          params: { locale: "en" },
          directives: {},
        });
        // Self-check of the fixture: two distinct variants really do exist.
        expect(fr.usable?.content).to.equal("bonjour");
        expect(en.usable?.content).to.equal("hello");

        // Same cache, same id, same `found` -- only `vary` tells the two
        // lookups apart, which is the whole point of the field.
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable",
            vary: frVary,
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable",
            vary: enVary,
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("the vary reported is the served entry's, NOT the request's params (which are a superset of it)", async () => {
      const { name, cache } = makeHarness("vary-is-entrys-not-requests");
      await cache.store([
        {
          id: "site:a",
          vary: frVary,
          content: "bonjour",
          directives: freshFor100,
        },
      ]);
      const capture = captureChannels(name);
      const producer = mock.fn(async () => ({
        content: "never",
        directives: freshFor100,
      }));
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        // `tracking` is a param the stored entry does not vary on, so the
        // entry still matches -- and reporting the request's params here
        // would produce a key no store-entry message will ever carry.
        const res = await getSite.get({
          id: "site:a",
          params: frRequestParams,
        });
        expect(res.content).to.equal("bonjour");
        expect(producer.mock.callCount()).to.equal(0);

        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable",
            vary: frVary,
          },
        ]);
        expectCachePathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "served-from-cache",
          collapsed: false,
          vary: frVary,
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("getMany reports each request's own selected variant", async () => {
      const { name, cache } = makeHarness("vary-getmany-variants");
      await cache.store([
        {
          id: "site:a",
          vary: frVary,
          content: "bonjour",
          directives: freshFor100,
        },
        {
          id: "site:a",
          vary: enVary,
          content: "hello",
          directives: freshFor100,
        },
      ]);
      const capture = captureChannels(name);
      try {
        await cache
          .getMany(
            [
              { id: "site:a", params: { locale: "en" }, directives: {} },
              { id: "site:a", params: { locale: "fr" }, directives: {} },
              // No matching variant: `found: "none"`, and so no variant to identify.
              { id: "site:a", params: { locale: "de" }, directives: {} },
            ],
            { autoBatch: false },
          )
          .then(throwIfAnyError);
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable",
            vary: enVary,
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "usable",
            vary: frVary,
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "none",
          },
        ]);
        expect(capture.read[2]).to.not.have.property("vary");
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("stale dispositions report the STALE entry's variant: served-stale-while-revalidating and served-stale-after-error", async () => {
      const { name, cache } = makeHarness("vary-stale-dispositions");
      await cache.store([
        {
          id: "site:swr",
          vary: frVary,
          content: "stale-fr",
          directives: swrWindowDirectives,
          date: secondsAgo(1),
        },
        {
          id: "site:if-error",
          vary: enVary,
          content: "stale-en",
          directives: ifErrorWindowDirectives,
          date: secondsAgo(1),
        },
      ]);
      const capture = captureChannels(name);
      const producer = mock.fn(async () => {
        await delay(10);
        throw new Error("origin down");
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        const swr = await getSite.get({
          id: "site:swr",
          params: frRequestParams,
        });
        expect(swr.content).to.equal("stale-fr");
        expectCachePathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:swr",
          disposition: "served-stale-while-revalidating",
          collapsed: false,
          vary: frVary,
        });

        const ifError = await getSite.get({
          id: "site:if-error",
          params: { locale: "en" },
        });
        expect(ifError.content).to.equal("stale-en");
        expectCachePathFetch(capture.fetch[1], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:if-error",
          disposition: "served-stale-after-error",
          collapsed: false,
          vary: enVary,
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("a varying producer's serves join to its stores on (resourceId, vary) -- the correlation the field exists for", async () => {
      const { name, cache } = makeHarness("vary-store-correlation");
      const capture = captureChannels(name);
      const producer = mock.fn(
        async (req: { readonly params: Readonly<Record<string, unknown>> }) => {
          const locale = req.params["locale"] === "fr" ? "fr" : "en";
          return {
            content: `content-${locale}`,
            directives: freshFor100,
            vary: { locale },
          };
        },
      );
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        // One miss per locale, then two more serves out of the `fr` variant.
        await getSite.get({ id: "site:a", params: { locale: "fr" } });
        await getSite.get({ id: "site:a", params: { locale: "en" } });
        await waitUntil(
          () => capture.storeEntry.length === 2,
          "both variants stored",
        );
        await getSite.get({ id: "site:a", params: frRequestParams });
        await getSite.get({ id: "site:a", params: { locale: "fr" } });
        expect(producer.mock.callCount()).to.equal(2);

        // The stores landed in two distinct variants under ONE id.
        expect(capture.storeEntry.map((m) => m.vary)).to.deep.equal([
          frVary,
          enVary,
        ]);

        // The two misses served from the producer, so they identify no variant...
        const [frMiss, enMiss, ...hits] = capture.fetch;
        [frMiss, enMiss].forEach((message) => {
          expectProducerPathFetch(message, {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            disposition: "served-from-producer",
            directivesImpliedBypass: false,
            collapsed: false,
          });
          expect(message).to.not.have.property("vary");
        });

        // ...while both later hits credit the `fr` variant specifically. Keyed on
        // resourceId alone these two would be indistinguishable from serves of
        // the `en` value.
        expect(hits).to.have.lengthOf(2);
        hits.forEach((message) => {
          expectCachePathFetch(message, {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            disposition: "served-from-cache",
            collapsed: false,
            vary: frVary,
          });
        });

        // The join a subscriber would actually perform: every cache-served
        // fetch matches a store-entry message on (resourceId, vary).
        const storedSlots = capture.storeEntry.map(
          (m) => `${m.resourceId}|${JSON.stringify(m.vary)}`,
        );
        hits.forEach((message) => {
          expect(storedSlots).to.include(
            `${message.resourceId}|${JSON.stringify(message.vary)}`,
          );
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("dispositions with no served variant OMIT the key rather than reporting `{}` (a real variant)", async () => {
      const { name, cache } = makeHarness("vary-absent-not-empty");
      const capture = captureChannels(name);
      const producerError = new Error("origin down");
      const producer = mock.fn(async () => {
        throw producerError;
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      const controller = new AbortController();
      controller.abort(new Error("pre-aborted"));
      try {
        // producer-error: the read found nothing and the producer failed.
        const thrown = await expectRejection(() =>
          getSite.get({ id: "site:a", params: { locale: "fr" } }),
        );
        expect(thrown).to.equal(producerError);
        // aborted: the request never reached a value at all.
        await assert.rejects(
          () => getSite.get({ id: "site:a" }, { signal: controller.signal }),
          {
            message: "pre-aborted",
          },
        );

        expect(capture.fetch).to.have.lengthOf(2);
        capture.fetch.forEach((message) => {
          expect(message).to.not.have.property("vary");
        });
        // Same for the miss on the read channel -- and note the request DID
        // carry params, so `{}` would not even have been the honest answer.
        expect(capture.read).to.have.lengthOf(1);
        expect(capture.read[0]?.found).to.equal("none");
        expect(capture.read[0]).to.not.have.property("vary");
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("a read-failed message identifies no variant either (there is no lookup result to take one from)", async () => {
      const { name, store, cache } = makeHarness("vary-read-failed");
      const readError = new Error("store exploded");
      store.get = async () => {
        throw readError;
      };
      const capture = captureChannels(name);
      try {
        await expectRejection(() =>
          cache.get({
            id: "site:a",
            params: { locale: "fr" },
            directives: {},
          }),
        );
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            found: "read-failed",
            error: readError,
          },
        ]);
        expect(capture.read[0]).to.not.have.property("vary");
      } finally {
        capture.stop();
        await cache.close();
      }
    });
  });

  describe("produce channel (§6.5.3)", () => {
    it("durationMs measures invocation time", async () => {
      const { name, cache } = makeHarness("produce-duration");
      const capture = captureChannels(name);
      const producer = mock.fn(async () => {
        await delay(60);
        return { content: "slow", directives: freshFor100 };
      });
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        await getSite.get({ id: "site:a" });
        expect(capture.produce).to.have.lengthOf(1);
        const message = capture.produce[0];
        expect(message?.durationMs).to.be.a("number");
        expect(message?.durationMs).to.be.at.least(40);
        expect(message?.durationMs).to.be.below(10_000);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    describe("producer duration boundaries", suiteOptions, () => {
      it("separates queue and invocation time from every logical known-set slot", async (t) => {
        const clock = { now: 0 };
        t.mock.method(performance, "now", () => clock.now);
        const cache = cacheOver(undefined, { name: "producer-duration" });
        await cache.store([
          { id: "hit", content: "cached", directives: freshFor100 },
        ]);
        const scheduled = Promise.withResolvers<() => void>();
        const producerGate = Promise.withResolvers<void>();
        const client = wrapProducer({
          cache,
          producerBatching: { batchScheduleFn: scheduled.resolve },
          produceMany: async (requests) => {
            await producerGate.promise;
            return requests.map(({ id }) => ({
              content: id,
              directives: freshFor100,
            }));
          },
        });
        const capture = captureChannels(cache.name, { measurements: true });
        try {
          const result = client.getMany([
            { id: "hit" },
            { id: "a" },
            { id: "b" },
          ]);
          const dispatch = await scheduled.promise;
          await nextTurn();
          assert.equal(capture.fetch.length, 0);
          clock.now = 5;
          dispatch();
          // The producer call starts in a microtask after the schedule runs.
          await nextTurn();
          clock.now = 12;
          producerGate.resolve();
          assert.equal((await result).length, 3);
          assert.equal(capture.produce.length, 1);
          const operation = capture.produce[0]!;
          assert.equal(operation.autoBatched, true);
          assert.equal(operation.requestCount, 2);
          assert.equal(operation.failedRequestCount, 0);
          assert.equal(operation.collapsedRequestCount, 0);
          assert.equal(operation.queueWaitTotalMs, 10);
          assert.equal(operation.durationMs, 7);
          assert.deepEqual(
            capture.fetch.map(({ durationMs }) => durationMs),
            [12, 12, 12],
          );
          await client.close();
        } finally {
          capture.stop();
          await cache.close();
        }
      });
    });

    it("produceMany via bulkProducerByIdType: ONE invocation (and one produce message) per window whose requests[] spans types, while each sub-producer's batch stays type-pure", async () => {
      const { name, cache } = makeHarness("produce-bulk");
      const capture = captureChannels(name);
      const siteBulk = mock.fn(
        async (reqs: readonly { readonly id: string }[]) =>
          reqs.map((req) => ({
            content: `site-content-${req.id}`,
            directives: freshFor100,
          })),
      );
      const bizBulk = mock.fn(
        async (reqs: readonly { readonly id: string }[]) =>
          reqs.map((req) => ({
            content: `biz-content-${req.id}`,
            directives: freshFor100,
          })),
      );
      const getBulk = wrapProducer({
        cache,
        produceMany: bulkProducerByIdType(cache.resourceTypes, {
          site_day: siteBulk,
          business_slice: bizBulk,
        }),
      });
      try {
        // One batch, a different set of directives per element.
        const siteDirectives = { maxAge: 60 };
        const bizDirectives = {
          maxAge: 600,
          maxStale: { withoutRevalidation: 5, whileRevalidate: 5, ifError: 5 },
        };
        const results = await getBulk.getMany([
          { id: "site:a", directives: siteDirectives },
          { id: "biz:b", directives: bizDirectives },
          { id: "site:c" },
        ]);

        // Results stay request-paired across the helper's split-and-reassemble
        // (positional, so a repeated id can't misroute).
        const contents = results.map((r) => {
          if (r instanceof Error) throw r;
          return r.content;
        });
        expect(contents).to.deep.equal([
          "site-content-site:a",
          "biz-content-biz:b",
          "site-content-site:c",
        ]);

        // Each type's SUB-producer saw one batch containing ONLY its own ids:
        // that partition is the helper's job now, not the wrapper's.
        expect(siteBulk.mock.callCount()).to.equal(1);
        expect(bizBulk.mock.callCount()).to.equal(1);
        expect(
          siteBulk.mock.calls[0]?.arguments[0]?.map((r) => r.id).sort(),
        ).to.deep.equal(["site:a", "site:c"]);
        expect(
          bizBulk.mock.calls[0]?.arguments[0]?.map((r) => r.id),
        ).to.deep.equal(["biz:b"]);

        // But the WRAPPER made a single producer invocation, so there is one
        // produce message, and its requests[] spans resource types in the
        // caller's order -- each element carrying its own resourceType (the
        // §6.5.3 invariant that all elements share one type is deleted).
        expect(capture.produce).to.have.lengthOf(1);
        expect(capture.produce[0]?.trigger).to.equal("miss");
        expect(capture.produce[0]?.outcome).to.equal("success");
        expect(capture.produce[0]?.requests).to.deep.equal([
          {
            resourceType: "site_day",
            resourceId: "site:a",
            directives: siteDirectives,
          },
          {
            resourceType: "business_slice",
            resourceId: "biz:b",
            directives: bizDirectives,
          },
          { resourceType: "site_day", resourceId: "site:c", directives: {} },
        ]);

        // One read and one fetch per request element.
        expect(capture.read).to.have.lengthOf(3);
        expect(capture.fetch).to.have.lengthOf(3);
        const fetches = sortByResourceId(capture.fetch);
        expectProducerPathFetch(fetches[0], {
          cache: name,
          resourceType: "business_slice",
          resourceId: "biz:b",
          directives: bizDirectives,
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expectProducerPathFetch(fetches[1], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          directives: siteDirectives,
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expectProducerPathFetch(fetches[2], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:c",
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: false,
        });
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("produceMany: per-request Error elements are returned in place; their fetch settles as producer-error", async () => {
      const { name, cache } = makeHarness("produce-bulk-errors");
      const capture = captureChannels(name);
      const perRequestError = new Error("this one failed");
      const siteBulk = mock.fn(
        async (reqs: readonly { readonly id: string }[]) =>
          reqs.map((req) =>
            req.id === "site:bad"
              ? perRequestError
              : { content: `ok-${req.id}`, directives: freshFor100 },
          ),
      );
      const getBulk = wrapProducer({
        cache,
        produceMany: bulkProducerByIdType(cache.resourceTypes, {
          site_day: siteBulk,
        }),
      });
      try {
        const results = await getBulk.getMany([
          { id: "site:ok" },
          { id: "site:bad" },
        ]);
        const first = results[0];
        if (first instanceof Error) throw first;
        expect(first.content).to.equal("ok-site:ok");
        expect(results[1]).to.equal(perRequestError);

        expect(capture.fetch).to.have.lengthOf(2);
        const fetches = sortByResourceId(capture.fetch);
        expectProducerPathFetch(fetches[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:bad",
          disposition: "producer-error",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expectProducerPathFetch(fetches[1], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:ok",
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: false,
        });

        // One invocation covered both requests:
        // `outcome` reports invocation SETTLEMENT: a resolved batch is a
        // "success" even when elements are ErrorType (those settle as
        // per-element producer-error fetches above).
        expect(capture.produce).to.have.lengthOf(1);
        expect(capture.produce[0]?.trigger).to.equal("miss");
        expect(capture.produce[0]?.outcome).to.equal("success");
        expect(
          sortByResourceId(capture.produce[0]?.requests ?? []),
        ).to.deep.equal([
          { resourceType: "site_day", resourceId: "site:bad", directives: {} },
          { resourceType: "site_day", resourceId: "site:ok", directives: {} },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("produceMany: a short result array fails the whole invocation: contract errors reject without slot outcomes or writes", async () => {
      const { name, cache } = makeHarness("produce-bulk-short");
      const capture = captureChannels(name);
      // A buggy producer that returns one result for three requests. An
      // under-return poisons the positional (result, request) pairing -- a
      // dropped MIDDLE element would pair later results with the wrong
      // requests -- so no element reports a fetch outcome (the call rejects;
      // nothing is delivered), and the prefix must not store.
      //
      // A BARE producer, deliberately: this is the wrapper's OWN under-return
      // check, and a bare producer is the only way left to reach it.
      // `bulkProducerByIdType` rejects a count mismatch in its own slice before
      // the merged batch ever gets here (see its suite), so routing through the
      // helper would test the helper's check instead of this one.
      const siteBulk = mock.fn(
        async (reqs: readonly { readonly id: string }[]) =>
          reqs.slice(0, 1).map((req) => ({
            content: `ok-${req.id}`,
            directives: freshFor100,
          })),
      );
      const getBulk = wrapProducer({ cache, produceMany: siteBulk });
      try {
        await assert.rejects(
          () =>
            getBulk.getMany([
              { id: "site:a" },
              { id: "biz:b" },
              { id: "site:c" },
            ]),
          {
            // `name` pins it to the contract error, which is also the "not a
            // coverage failure" check: NoProducerForResourceTypeError would
            // carry its own name.
            name: "CacheContractError",
            message: /returned 1 results for 3 requests/,
          },
        );

        expect(capture.fetch).to.deep.equal([]);

        // The invocation settled by rejecting (the contract violation), so
        // produce reports error -- and the untrustworthy prefix is not
        // stored.
        expect(capture.produce).to.have.lengthOf(1);
        expect(capture.produce[0]?.outcome).to.equal("error");
        expect(capture.storeEntry).to.deep.equal([]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("produceMany: a wholesale producer rejection settles every element's fetch as producer-error and returns positional Errors", async () => {
      const { name, cache } = makeHarness("produce-bulk-wholesale");
      const capture = captureChannels(name);
      const wholesaleError = new Error("entire batch failed");
      const siteBulk = mock.fn(async () => {
        throw wholesaleError;
      });
      // Whole operational failures preserve the same Error in every result slot.
      const getBulk = wrapProducer({ cache, produceMany: siteBulk });
      try {
        const results = await getBulk.getMany([
          { id: "site:a" },
          { id: "site:b" },
        ]);
        expect(results).to.deep.equal([wholesaleError, wholesaleError]);

        expect(capture.fetch).to.have.lengthOf(2);
        const fetches = sortByResourceId(capture.fetch);
        expectProducerPathFetch(fetches[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:a",
          disposition: "producer-error",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expectProducerPathFetch(fetches[1], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:b",
          disposition: "producer-error",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        // The producer invocation rejected, so produce reports "error" even
        // though the call resolved with positional Errors.
        expect(capture.produce).to.have.lengthOf(1);
        expect(capture.produce[0]?.outcome).to.equal("error");
        expect(capture.storeEntry).to.deep.equal([]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("hashed-input wrappers publish the same channel stream, attributed with minted ids: miss emits read/produce/store-entry/fetch; hit emits read/fetch only", async () => {
      const { name, cache } = makeHarness("produce-computing-channels");
      const capture = captureChannels(name);
      // One resource type, so no hashed-input producer is needed: the two functions
      // are the whole contract.
      const compute = wrapHashedInputProducer({
        cache,
        hashInput: (input: { key: string }): `site:${string}` =>
          `site:${input.key}`,
        produce: async (input) => ({
          content: `computed-${input.key}`,
          directives: freshFor100,
        }),
      });
      try {
        await compute.get({ key: "k1" });
        await waitUntil(
          () => capture.storeEntry.length === 1,
          "computed result stored",
        );
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:k1",
            found: "none",
          },
        ]);
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [{ resourceType: "site_day", resourceId: "site:k1" }],
          collapsedRequestCount: 0,
          outcome: "success",
        });
        expect(capture.fetch).to.have.lengthOf(1);
        expectProducerPathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:k1",
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expect(capture.storeEntry[0]).to.deep.include({
          cache: name,
          resourceType: "site_day",
          resourceId: "site:k1",
        });

        // A repeat compute() is a hit: one more read + fetch, nothing else.
        await compute.get({ key: "k1" });
        expect(capture.read).to.have.lengthOf(2);
        expect(capture.read[1]?.found).to.equal("usable");
        expect(capture.fetch).to.have.lengthOf(2);
        expectCachePathFetch(capture.fetch[1], {
          cache: name,
          resourceType: "site_day",
          resourceId: "site:k1",
          disposition: "served-from-cache",
          collapsed: false,
          vary: {},
        });
        expect(capture.produce).to.have.lengthOf(1);
        expect(capture.storeEntry).to.have.lengthOf(1);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    describe("producer failed request counts", () => {
      for (const mode of [
        "scalar-success",
        "scalar-failure",
        "partial",
        "rejection",
        "contract",
      ] as const) {
        it(`counts failed slots for ${mode}`, async () => {
          const { name, cache } = makeHarness(`failed-count-${mode}`);
          const capture = captureChannels(name, { measurements: true });
          const scalar = mode.startsWith("scalar");
          const client = scalar
            ? wrapProducer({
                cache,
                produce: async () => {
                  if (mode === "scalar-failure") {
                    throw new Error("scalar failed");
                  }
                  return { content: "ok", directives: freshFor100 };
                },
              })
            : wrapProducer({
                cache,
                produceMany: async (requests) => {
                  if (mode === "rejection") throw new Error("batch failed");
                  if (mode === "contract") return [];
                  return requests.map((_, index) =>
                    index === 0
                      ? new Error("slot failed")
                      : { content: "ok", directives: freshFor100 },
                  );
                },
              });
          try {
            const pending = client.getMany(
              scalar
                ? [{ id: "site:a" }]
                : [{ id: "site:a" }, { id: "site:b" }],
            );
            if (mode === "contract") {
              await assert.rejects(pending, /results for/);
            } else await pending;
            assert.equal(capture.produce.length, 1);
            assert.equal(
              capture.produce[0]?.failedRequestCount,
              mode === "scalar-success"
                ? 0
                : mode === "rejection" || mode === "contract"
                  ? 2
                  : 1,
            );
            assert.equal(
              capture.produce[0]?.outcome,
              mode === "scalar-success" || mode === "partial"
                ? "success"
                : "error",
            );
          } finally {
            capture.stop();
            await client.close();
            await cache.close();
          }
        });
      }
    });
  });

  describe("store-entry channel (§6.5.4)", () => {
    it("publishes one fully-attributed message per stored entry, carrying vary, validators, and the store-reported relationship", async () => {
      const { name, cache } = makeHarness("store-entry-basic");
      const capture = captureChannels(name);
      const vary = { someParam: "someValue" };
      const base = Date.now();
      try {
        await cache.store([
          {
            id: "site:a",
            vary,
            content: "v1",
            validators: { contentHash: "a" },
            directives: freshFor100,
            date: new Date(base - 20_000),
          },
        ]);
        await cache.store([
          {
            id: "site:a",
            vary,
            content: "v1",
            validators: { contentHash: "a" },
            directives: freshFor100,
            date: new Date(base - 10_000),
          },
        ]);
        await cache.store([
          {
            id: "site:a",
            vary,
            content: "v2",
            validators: { contentHash: "b" },
            directives: freshFor100,
            date: new Date(base),
          },
        ]);

        expect(capture.storeEntry).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            vary,
            validators: { contentHash: "a" },
            relationshipToExistingStoredData: "is-new",
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            vary,
            validators: { contentHash: "a" },
            relationshipToExistingStoredData: "unchanged",
            ageOfExistingStoredData: 10,
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            vary,
            validators: { contentHash: "b" },
            relationshipToExistingStoredData: "changed",
            ageOfExistingStoredData: 10,
          },
        ]);
        // The StoreOrigin concept was cut: the message has no initiator field.
        expect(capture.storeEntry[0]).to.not.have.property("origin");
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("publishes nothing for an entry with no retention time", async () => {
      const { name, cache } = makeHarness("store-entry-no-retention");
      const capture = captureChannels(name);
      try {
        const results = await cache.store([
          {
            id: "site:a",
            content: "v",
            validators: { contentHash: "v" },
            directives: { freshUntilAge: 100, storeFor: 0 },
          },
        ]);
        expect(results).to.deep.equal([{}]);
        expect(capture.storeEntry).to.deep.equal([]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("ageOfExistingStoredData is the time between the two birth dates, negative when older data overwrites newer", async () => {
      const { name, cache } = makeHarness("store-entry-age");
      const capture = captureChannels(name);
      const storeAt = async (contentHash: string, date: Date, initialAge = 0) =>
        cache.store([
          {
            id: "site:a",
            content: contentHash,
            validators: { contentHash },
            directives: freshFor100,
            date,
            initialAge,
          },
        ]);
      const base = Date.now();
      const at = (seconds: number) => new Date(base + seconds * 1000);
      try {
        await storeAt("a", at(-30));
        // Born at -40: its producer had already held it for 40 seconds.
        await storeAt("b", at(0), 40);
        await storeAt("b", at(0));
        expect(
          capture.storeEntry.map((m) => [
            m.relationshipToExistingStoredData,
            m.ageOfExistingStoredData,
          ]),
        ).to.deep.equal([
          ["is-new", undefined],
          ["changed", -10],
          ["unchanged", 40],
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("ageOfExistingStoredData is omitted when either entry's birth date is invalid", async () => {
      const { name, cache } = makeHarness("store-entry-age-invalid");
      const capture = captureChannels(name);
      try {
        // Each NaN makes two comparisons unmeasurable: as the new entry, then
        // as the stored one.
        for (const initialAge of [0, NaN, 0, 0]) {
          await cache.store([
            {
              id: "site:a",
              content: "v",
              validators: { contentHash: "v" },
              directives: freshFor100,
              initialAge,
            },
          ]);
        }
        expect(
          capture.storeEntry.map((m) => [
            m.relationshipToExistingStoredData,
            "ageOfExistingStoredData" in m,
          ]),
        ).to.deep.equal([
          ["is-new", false],
          ["unchanged", false],
          ["unchanged", false],
          ["unchanged", true],
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("the types allow an age or birth date only beside a comparison", () => {
      const compared: StoreEntryResult = {
        relationshipToExistingStoredData: "changed",
        existingStoredDataBirthDate: new Date(0),
      };
      // @ts-expect-error -- "is-new" compared nothing
      const isNew: StoreEntryResult = {
        relationshipToExistingStoredData: "is-new",
        existingStoredDataBirthDate: new Date(0),
      };
      // @ts-expect-error -- no relationship, so nothing was compared
      const notCompared: StoreEntryResult = {
        existingStoredDataBirthDate: new Date(0),
      };
      // @ts-expect-error -- "is-new" compared nothing
      const message: CacheStoreEntryComparison = {
        relationshipToExistingStoredData: "is-new",
        ageOfExistingStoredData: 1,
      };
      void [compared, isNew, notCompared, message];
    });

    it("ageOfExistingStoredData is omitted when the store doesn't report a birth date", async () => {
      const { name, store, cache } = makeHarness("store-entry-age-unreported");
      const capture = captureChannels(name);
      mock.method(store, "store", async () => [
        { relationshipToExistingStoredData: "changed" as const },
      ]);
      try {
        await cache.store([
          {
            id: "site:a",
            content: "v",
            validators: { contentHash: "v" },
            directives: freshFor100,
          },
        ]);
        expect(capture.storeEntry).to.have.lengthOf(1);
        expect(capture.storeEntry[0]).to.not.have.property(
          "ageOfExistingStoredData",
        );
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("relationshipToExistingStoredData is undefined when not comparable (empty validators)", async () => {
      const { name, cache } = makeHarness("store-entry-uncomparable");
      const capture = captureChannels(name);
      try {
        await cache.store([
          {
            id: "site:no-validators",
            content: "a",
            directives: freshFor100,
          },
          {
            id: "site:with-validators",
            content: "b",
            validators: { rowVersion: 1 },
            directives: freshFor100,
          },
        ]);
        expect(sortByResourceId(capture.storeEntry)).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:no-validators",
            vary: {},
            validators: {},
            relationshipToExistingStoredData: undefined,
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:with-validators",
            vary: {},
            validators: { rowVersion: 1 },
            relationshipToExistingStoredData: "is-new",
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("in-call same-variant duplicates still emit one message each; the losing duplicate's relationship is undefined", async () => {
      const { name, cache } = makeHarness("store-entry-duplicates");
      const capture = captureChannels(name);
      try {
        await cache.store([
          {
            id: "site:dup",
            content: "older",
            validators: { contentHash: "old" },
            directives: freshFor100,
            date: secondsAgo(2),
          },
          {
            id: "site:dup",
            content: "newer",
            validators: { contentHash: "new" },
            directives: freshFor100,
            date: secondsAgo(1),
          },
        ]);
        expect(capture.storeEntry).to.have.lengthOf(2);
        const relationships = capture.storeEntry
          .map((m) => m.relationshipToExistingStoredData)
          .sort((a, b) => String(a).localeCompare(String(b)));
        expect(relationships).to.deep.equal(["is-new", undefined]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("supplemental entries are attributed to THEIR OWN resource type, not the producing flow's", async () => {
      const { name, cache } = makeHarness("store-entry-supplemental");
      const capture = captureChannels(name);
      const producer = mock.fn(async () => ({
        content: "site-content",
        validators: { contentHash: "h-site" },
        directives: freshFor100,
        supplementalResources: [
          {
            id: "biz:1" as const,
            content: "slice-1",
            validators: { contentHash: "h-b1" },
            directives: freshFor100,
          },
          {
            id: "biz:2" as const,
            content: "slice-2",
            validators: { contentHash: "h-b2" },
            directives: freshFor100,
          },
        ],
      }));
      const getSite = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, { site_day: producer }),
      });
      try {
        await getSite.get({ id: "site:a" });
        await waitUntil(
          () => capture.storeEntry.length === 3,
          "primary + supplemental store-entry messages",
        );
        expect(sortByResourceId(capture.storeEntry)).to.deep.equal([
          {
            cache: name,
            resourceType: "business_slice",
            resourceId: "biz:1",
            vary: {},
            validators: { contentHash: "h-b1" },
            relationshipToExistingStoredData: "is-new",
          },
          {
            cache: name,
            resourceType: "business_slice",
            resourceId: "biz:2",
            vary: {},
            validators: { contentHash: "h-b2" },
            relationshipToExistingStoredData: "is-new",
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: "site:a",
            vary: {},
            validators: { contentHash: "h-site" },
            relationshipToExistingStoredData: "is-new",
          },
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });
  });

  describe("§7 execution pattern: the golden end-to-end simulation", () => {
    it("walks the documented message stream: miss cascade, rider, slice hit, SWR revalidation, outage", async () => {
      const name = uniqueCacheName("golden-e2e");
      const store = new MemoryStore();
      const cache = new Cache({
        store: store,
        name,
        resourceTypes: registry,
      });
      const capture = captureChannels(name);
      // §7 documents the cache-level channels only, so the positional
      // assertions below skip read-store messages.
      const documentedMessages = () =>
        capture.all.filter((m) => m.channel !== "read-store");

      const siteId = "site:X" as const;
      const bizIds = ["biz:B1", "biz:B2"] as const;
      const phase = { producerHealthy: true };
      const outageError = new Error("vendor outage");
      // One-shot gate for the t=0 rider phase: holds the FIRST invocation
      // open until the rider has provably attached (a fixed pending window
      // flakes under suite load). Once released, later phases' invocations
      // pass straight through it.
      let releaseT0Invocation = () => {};
      const t0Gate = new Promise<void>((resolve) => {
        releaseT0Invocation = resolve;
      });
      const siteProducer = mock.fn(async () => {
        await t0Gate;
        await delay(25);
        if (!phase.producerHealthy) throw outageError;
        return {
          content: "site-visits-v1",
          validators: { contentHash: "h1" },
          directives: {
            freshUntilAge: 0.1,
            maxStale: {
              withoutRevalidation: 0,
              whileRevalidate: 100,
              ifError: 100,
            },
          },
          supplementalResources: bizIds.map((id) => ({
            id,
            content: `slice-${id}`,
            validators: { contentHash: `h-${id}` },
            directives: freshFor100,
          })),
        };
      });
      const bizProducer = mock.fn(async (req: { readonly id: string }) => ({
        content: `derived-${req.id}`,
        directives: freshFor100,
      }));
      const getVisits = wrapProducer({
        cache,
        produce: producerByIdType(cache.resourceTypes, {
          site_day: siteProducer,
          business_slice: bizProducer,
        }),
      });

      try {
        // ---- t=0: first read of site:X (miss), with a concurrent rider ----
        const initiator = getVisits.get({ id: siteId });
        await waitUntil(
          () => siteProducer.mock.callCount() === 1,
          "the initiator's invocation starting",
          10_000,
        );
        const rider = getVisits.get({ id: siteId });
        // The rider publishes its own read BEFORE consulting the collapse
        // registry, so once its read is visible it has attached to the
        // still-gated invocation.
        await waitUntil(
          () => capture.read.length === 2,
          "the rider's own read",
          10_000,
        );
        releaseT0Invocation();
        const [initiatorRes, riderRes] = await Promise.all([initiator, rider]);
        expect(initiatorRes.content).to.equal("site-visits-v1");
        expect(riderRes.content).to.equal("site-visits-v1");
        expect(siteProducer.mock.callCount()).to.equal(1);

        await waitUntil(
          () => capture.storeEntry.length === 3 && capture.fetch.length === 2,
          "t=0 miss cascade fully published",
        );

        // Both the initiator and the rider report their own lookups (§7 as
        // adjudicated); only the producer invocation is shared.
        expect(capture.read).to.deep.equal([
          {
            cache: name,
            resourceType: "site_day",
            resourceId: siteId,
            found: "none",
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: siteId,
            found: "none",
          },
        ]);
        expect(capture.produce).to.have.lengthOf(1);
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [{ resourceType: "site_day", resourceId: siteId }],
          collapsedRequestCount: 1,
          outcome: "success",
          minDurationMs: 15,
        });
        expect(sortByResourceId(capture.storeEntry)).to.deep.equal([
          {
            cache: name,
            resourceType: "business_slice",
            resourceId: "biz:B1",
            vary: {},
            validators: { contentHash: "h-biz:B1" },
            relationshipToExistingStoredData: "is-new",
          },
          {
            cache: name,
            resourceType: "business_slice",
            resourceId: "biz:B2",
            vary: {},
            validators: { contentHash: "h-biz:B2" },
            relationshipToExistingStoredData: "is-new",
          },
          {
            cache: name,
            resourceType: "site_day",
            resourceId: siteId,
            vary: {},
            validators: { contentHash: "h1" },
            relationshipToExistingStoredData: "is-new",
          },
        ]);
        const t0Fetches = capture.fetch.toSorted(
          (a, b) => Number(a.collapsed) - Number(b.collapsed),
        );
        expectProducerPathFetch(t0Fetches[0], {
          cache: name,
          resourceType: "site_day",
          resourceId: siteId,
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expectProducerPathFetch(t0Fetches[1], {
          cache: name,
          resourceType: "site_day",
          resourceId: siteId,
          disposition: "served-from-producer",
          directivesImpliedBypass: false,
          collapsed: true,
        });

        // §7 presents the t=0 flow as a cascade beginning
        // read -> produce -> store-entry x3, with the fetches settling after
        // the read. (The relative order of the fetch settlements vs the
        // store-entry publishes is NOT asserted: the doc leaves open whether
        // callers settle before the fire-and-forget store completes.)
        const channelOrder = documentedMessages().map((m) => m.channel);
        expect(channelOrder.indexOf("read")).to.equal(0);
        expect(channelOrder.indexOf("produce")).to.be.greaterThan(
          channelOrder.indexOf("read"),
        );
        expect(channelOrder.indexOf("store-entry")).to.be.greaterThan(
          channelOrder.indexOf("produce"),
        );
        expect(channelOrder.indexOf("fetch")).to.be.greaterThan(
          channelOrder.indexOf("read"),
        );

        // ---- t=1: business B1's slice, served from cache ----
        const t1Start = documentedMessages().length;
        const sliceRes = await getVisits.get({ id: "biz:B1" });
        expect(sliceRes.content).to.equal("slice-biz:B1");
        expect(bizProducer.mock.callCount()).to.equal(0);
        const t1Messages = documentedMessages().slice(t1Start);
        expect(t1Messages).to.have.lengthOf(2);
        expect(t1Messages[0]).to.deep.equal({
          channel: "read",
          message: {
            cache: name,
            resourceType: "business_slice",
            resourceId: "biz:B1",
            found: "usable",
            vary: {},
          },
        });
        expect(t1Messages[1]?.channel).to.equal("fetch");
        expectCachePathFetch(
          t1Messages[1]?.channel === "fetch"
            ? t1Messages[1].message
            : undefined,
          {
            cache: name,
            resourceType: "business_slice",
            resourceId: "biz:B1",
            disposition: "served-from-cache",
            collapsed: false,
            vary: {},
          },
        );

        // ---- t=2 (> TTL, inside SWR window): stale serve + revalidation ----
        await delay(150); // site entry (freshUntilAge 0.1) is now stale
        const t2Start = documentedMessages().length;
        // No consumer directives: the producer's generous whileRevalidate
        // window (100s) selects the SWR path regardless of exactly how stale
        // the entry has become by now.
        const swrRes = await getVisits.get({ id: siteId });
        expect(swrRes.content).to.equal("site-visits-v1");
        const t2Read = documentedMessages()[t2Start];
        expect(t2Read).to.deep.equal({
          channel: "read",
          message: {
            cache: name,
            resourceType: "site_day",
            resourceId: siteId,
            found: "usable-while-revalidate",
            vary: {},
          },
        });
        const t2Fetch = capture.fetch.at(-1);
        expectCachePathFetch(t2Fetch, {
          cache: name,
          resourceType: "site_day",
          resourceId: siteId,
          disposition: "served-stale-while-revalidating",
          collapsed: false,
          vary: {},
        });

        // The revalidation settles after the fetch already shipped...
        await waitUntil(
          () => capture.produce.length === 2,
          "revalidation produce message",
        );
        expectProduceMessage(capture.produce[1], {
          cache: name,
          autoBatched: false,
          trigger: "revalidation",
          requests: [{ resourceType: "site_day", resourceId: siteId }],
          collapsedRequestCount: 0,
          outcome: "success",
          minDurationMs: 15,
        });
        // ...and the vendor data didn't move (same contentHash), so the
        // re-stored entries report "unchanged".
        await waitUntil(
          () => capture.storeEntry.length === 6,
          "revalidation store-entry messages",
        );
        const t2StoreEntries = capture.storeEntry.slice(3);
        expect(
          sortByResourceId(t2StoreEntries).map((m) => ({
            resourceId: m.resourceId,
            resourceType: m.resourceType,
            relationship: m.relationshipToExistingStoredData,
          })),
        ).to.deep.equal([
          {
            resourceId: "biz:B1",
            resourceType: "business_slice",
            relationship: "unchanged",
          },
          {
            resourceId: "biz:B2",
            resourceType: "business_slice",
            relationship: "unchanged",
          },
          {
            resourceId: siteId,
            resourceType: "site_day",
            relationship: "unchanged",
          },
        ]);
        expect(siteProducer.mock.callCount()).to.equal(2);

        // ---- producer outage; foreground caller inside the if-error window ----
        phase.producerHealthy = false;
        await delay(150); // the revalidated entry (freshUntilAge 0.1) is stale again
        const t3Start = documentedMessages().length;
        const ifErrorWindowDirectives = {
          maxStale: {
            withoutRevalidation: 0,
            whileRevalidate: 0,
            ifError: 100,
          },
        };
        const ifErrorRes = await getVisits.get({
          id: siteId,
          // Consumer directives put this request outside the SWR window but
          // inside the if-error window.
          directives: ifErrorWindowDirectives,
        });
        expect(ifErrorRes.content).to.equal("site-visits-v1");
        expect(documentedMessages()[t3Start]).to.deep.equal({
          channel: "read",
          message: {
            cache: name,
            resourceType: "site_day",
            resourceId: siteId,
            found: "usable-if-error",
            vary: {},
          },
        });
        expectCachePathFetch(capture.fetch.at(-1), {
          cache: name,
          resourceType: "site_day",
          resourceId: siteId,
          directives: ifErrorWindowDirectives,
          disposition: "served-stale-after-error",
          collapsed: false,
          vary: {},
        });
        expect(capture.produce).to.have.lengthOf(3);
        expectProduceMessage(capture.produce[2], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [
            {
              resourceType: "site_day",
              resourceId: siteId,
              directives: ifErrorWindowDirectives,
            },
          ],
          collapsedRequestCount: 0,
          outcome: "error",
          minDurationMs: 15,
        });

        // ---- outage, caller OUTSIDE the if-error window: the error surfaces ----
        const t4Start = documentedMessages().length;
        const noStaleDirectives = {
          maxStale: { withoutRevalidation: 0, whileRevalidate: 0, ifError: 0 },
        };
        const thrown = await expectRejection(() =>
          getVisits.get({
            id: siteId,
            directives: noStaleDirectives,
          }),
        );
        expect(thrown).to.equal(outageError);
        expect(documentedMessages()[t4Start]).to.deep.equal({
          channel: "read",
          message: {
            cache: name,
            resourceType: "site_day",
            resourceId: siteId,
            found: "none",
          },
        });
        expectProducerPathFetch(capture.fetch.at(-1), {
          cache: name,
          resourceType: "site_day",
          resourceId: siteId,
          directives: noStaleDirectives,
          disposition: "producer-error",
          directivesImpliedBypass: false,
          collapsed: false,
        });
        expectProduceMessage(capture.produce[3], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [
            {
              resourceType: "site_day",
              resourceId: siteId,
              directives: noStaleDirectives,
            },
          ],
          collapsedRequestCount: 0,
          outcome: "error",
          minDurationMs: 15,
        });

        // ---- final sweep: totals and universal attribution ----
        // (6 reads: the t=0 initiator AND rider each report one, plus one per
        // later phase.)
        expect(capture.read).to.have.lengthOf(6);
        expect(capture.fetch).to.have.lengthOf(6);
        expect(capture.produce).to.have.lengthOf(4);
        expect(capture.storeEntry).to.have.lengthOf(6);
        expect(siteProducer.mock.callCount()).to.equal(4);
        expect(bizProducer.mock.callCount()).to.equal(0);
        capture.all.forEach(({ channel, message }) => {
          expect(message.cache).to.equal(name);
          if (channel === "produce") {
            message.requests.forEach((r) => {
              expect(["site_day", "business_slice"]).to.include(r.resourceType);
            });
          } else if (channel !== "read-store") {
            expect(["site_day", "business_slice"]).to.include(
              message.resourceType,
            );
          }
        });
      } finally {
        releaseT0Invocation();
        capture.stop();
        await cache.close();
      }
    });
  });
});
