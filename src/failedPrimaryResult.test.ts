import { expect } from "chai";
import { describe, it, mock } from "node:test";

import {
  ACCEPT_ANY_REGISTRY,
  captureChannels,
  expectProduceMessage,
  expectProducerPathFetch,
  expectRejection,
  freshFor100,
  uniqueCacheName,
} from "../test/v2AcceptanceHelpers.js";
import Cache from "./cache/Cache.js";
import { MemoryStore, wrapHashedInputProducer, wrapProducer } from "./index.js";

/**
 * A producer may answer with a `FailedPrimaryProducerResult`: the requested
 * resource failed, but its supplementals loaded. Every wrapper must store the
 * supplementals and handle the primary exactly like a producer error.
 */

/** Once stale, usable only if the producer fails, for the whole test run. */
const usableIfErrorDirectives = {
  freshUntilAge: 0.5,
  maxStale: { withoutRevalidation: 0, whileRevalidate: 0, ifError: 3600 },
};

const makeHarness = (label: string) => {
  const name = uniqueCacheName(label);
  const cache = new Cache({
    store: new MemoryStore(),
    name,
    resourceTypes: ACCEPT_ANY_REGISTRY,
  });
  return { name, cache };
};

const storedContent = async (
  cache: ReturnType<typeof makeHarness>["cache"],
  id: string,
) => {
  const res = await cache.get({ id, params: {}, directives: {} });
  return res.usable?.content ?? res.usableIfError?.content;
};

describe("FailedPrimaryProducerResult", () => {
  describe("wrapProducer with produce", () => {
    it("rejects with the error, stores the supplementals, and stores no primary", async () => {
      const { name, cache } = makeHarness("failed-primary-single");
      const failure = new Error("primary failed");
      const producer = mock.fn(async () => ({
        error: failure,
        supplementalResources: [
          { id: "supp", content: "loaded", directives: freshFor100 },
        ],
      }));
      const produce = wrapProducer({ cache, produce: producer });
      const capture = captureChannels(name);
      try {
        let stored: Promise<void> | undefined;
        const reason = await expectRejection(
          produce.get({ id: "primary" }, { onStore: (it) => (stored = it) }),
        );
        expect(reason).to.eq(failure);
        // A rejected call gets no onStore hook, as for any producer error.
        expect(stored).to.eq(undefined);

        expectProducerPathFetch(capture.fetch[0], {
          cache: name,
          resourceType: "visits",
          resourceId: "primary",
          collapsed: false,
          disposition: "producer-error",
          directivesImpliedBypass: false,
        });
        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: false,
          trigger: "miss",
          requests: [{ resourceType: "visits", resourceId: "primary" }],
          collapsedRequestCount: 0,
          outcome: "error",
          failedRequestCount: 1,
        });

        // The supplemental is a hit without another producer call.
        const supp = await produce.get({ id: "supp" });
        expect(supp.content).to.eq("loaded");
        expect(producer.mock.callCount()).to.eq(1);

        expect(await storedContent(cache, "supp")).to.eq("loaded");
        expect(await storedContent(cache, "primary")).to.eq(undefined);
        expect(capture.storeEntry.map((it) => it.resourceId)).to.deep.eq([
          "supp",
        ]);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("falls back to a stored entry usable if error, and does not replace it", async () => {
      const { name, cache } = makeHarness("failed-primary-fallback");
      await cache.store([
        {
          id: "primary",
          content: "old",
          directives: usableIfErrorDirectives,
          // Past its freshness, so only usable if the producer fails.
          date: new Date(Date.now() - 2_000),
        },
      ]);
      const produce = wrapProducer({
        cache,
        produce: async () => ({
          error: new Error("primary failed"),
          supplementalResources: [
            { id: "supp", content: "loaded", directives: freshFor100 },
          ],
        }),
      });
      const capture = captureChannels(name);
      try {
        const res = await produce.get({ id: "primary" });
        expect(res.content).to.eq("old");
        expect(capture.fetch[0]?.disposition).to.eq("served-stale-after-error");

        await produce.get({ id: "supp" });
        expect(await storedContent(cache, "supp")).to.eq("loaded");
        expect(await storedContent(cache, "primary")).to.eq("old");
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("gives every collapsed caller the same error", async () => {
      const { cache } = makeHarness("failed-primary-collapsed");
      const failure = new Error("primary failed");
      const producer = mock.fn(async () => ({
        error: failure,
        supplementalResources: [],
      }));
      const produce = wrapProducer({ cache, produce: producer });
      try {
        const reasons = await Promise.all([
          expectRejection(produce.get({ id: "primary" })),
          expectRejection(produce.get({ id: "primary" })),
        ]);
        expect(reasons).to.deep.eq([failure, failure]);
        expect(reasons[0]).to.eq(failure);
        expect(reasons[1]).to.eq(failure);
        expect(producer.mock.callCount()).to.eq(1);
      } finally {
        await cache.close();
      }
    });
  });

  describe("wrapProducer with produceMany", () => {
    it("turns the slot into its error, keeps other slots, and stores the supplementals", async () => {
      const { name, cache } = makeHarness("failed-primary-bulk");
      const failure = new Error("b failed");
      const producer = mock.fn(
        async (reqs: readonly { readonly id: string }[]) =>
          reqs.map((req) =>
            req.id === "b"
              ? {
                  error: failure,
                  supplementalResources: [
                    {
                      id: "b-supp",
                      content: "loaded",
                      directives: freshFor100,
                    },
                  ],
                }
              : { content: `content-${req.id}`, directives: freshFor100 },
          ),
      );
      const produce = wrapProducer({ cache, produceMany: producer });
      const capture = captureChannels(name);
      try {
        const [a, b] = await produce.getMany([{ id: "a" }, { id: "b" }]);
        expect(a).to.not.be.instanceOf(Error);
        expect(a instanceof Error ? undefined : a.content).to.eq("content-a");
        expect(b).to.eq(failure);

        expectProduceMessage(capture.produce[0], {
          cache: name,
          autoBatched: true,
          trigger: "miss",
          requests: [
            { resourceType: "visits", resourceId: "a" },
            { resourceType: "visits", resourceId: "b" },
          ],
          collapsedRequestCount: 0,
          outcome: "success",
          failedRequestCount: 1,
        });

        // The bulk wrapper's store is not awaited, and it has no in-flight
        // overlay, so wait for the write.
        await waitForStore(cache, "b-supp");
        expect(await storedContent(cache, "b-supp")).to.eq("loaded");
        expect(await storedContent(cache, "a")).to.eq("content-a");
        expect(await storedContent(cache, "b")).to.eq(undefined);
      } finally {
        capture.stop();
        await cache.close();
      }
    });

    it("does not read an Error slot with an `error` property as a failed primary", async () => {
      const { cache } = makeHarness("failed-primary-bulk-error-slot");
      const slotError = Object.assign(new Error("slot failed"), {
        error: "detail",
      });
      const produce = wrapProducer({
        cache,
        produceMany: async () => [slotError],
      });
      try {
        const [only] = await produce.getMany([{ id: "a" }]);
        expect(only).to.eq(slotError);
      } finally {
        await cache.close();
      }
    });
  });

  describe("answers that set both `content` and `error`", () => {
    // A producer may give successful and failed answers the same keys in the
    // same order, with the unused one `undefined`, so they share a V8 hidden
    // class.
    it("produce reads `error: undefined` as success and `content: undefined` as failure", async () => {
      const { cache } = makeHarness("failed-primary-explicit-undefined");
      const failure = new Error("primary failed");
      const produce = wrapProducer({
        cache,
        produce: async (req) =>
          req.id === "bad"
            ? {
                content: undefined,
                error: failure,
                directives: freshFor100,
                supplementalResources: [
                  { id: "supp", content: "loaded", directives: freshFor100 },
                ],
              }
            : {
                content: `content-${req.id}`,
                error: undefined,
                directives: freshFor100,
                supplementalResources: [],
              },
      });
      try {
        const good = await produce.get({ id: "good" });
        expect(good.content).to.eq("content-good");
        expect(await storedContent(cache, "good")).to.eq("content-good");

        expect(await expectRejection(produce.get({ id: "bad" }))).to.eq(
          failure,
        );
        expect(await storedContent(cache, "supp")).to.eq("loaded");
        expect(await storedContent(cache, "bad")).to.eq(undefined);
      } finally {
        await cache.close();
      }
    });

    it("produceMany reads each slot by its `error` value", async () => {
      const { cache } = makeHarness("failed-primary-bulk-explicit-undefined");
      const failure = new Error("b failed");
      const produce = wrapProducer({
        cache,
        produceMany: async (reqs: readonly { readonly id: string }[]) =>
          reqs.map((req) =>
            req.id === "b"
              ? {
                  content: undefined,
                  error: failure,
                  directives: freshFor100,
                  supplementalResources: [
                    {
                      id: "b-supp",
                      content: "loaded",
                      directives: freshFor100,
                    },
                  ],
                }
              : {
                  content: `content-${req.id}`,
                  error: undefined,
                  directives: freshFor100,
                  supplementalResources: [],
                },
          ),
      });
      try {
        const [a, b] = await produce.getMany([{ id: "a" }, { id: "b" }]);
        expect(a instanceof Error ? undefined : a.content).to.eq("content-a");
        expect(b).to.eq(failure);
        await waitForStore(cache, "b-supp");
        expect(await storedContent(cache, "a")).to.eq("content-a");
        expect(await storedContent(cache, "b")).to.eq(undefined);
      } finally {
        await cache.close();
      }
    });
  });

  describe("an `error` value that is not an Error", () => {
    it("produceMany treats a slot with `error: null` as a success", async () => {
      const { cache } = makeHarness("failed-primary-bulk-null-error");
      // An untyped (JS) producer may set `error: null` on a success. The
      // types forbid it, so this test builds the answer as an untyped value.
      const untypedAnswer: unknown = {
        content: "content-a",
        error: null,
        directives: freshFor100,
      };
      const produce = wrapProducer({
        cache,
        produceMany: async () => [
          untypedAnswer as { content: string; directives: typeof freshFor100 },
        ],
      });
      try {
        const [a] = await produce.getMany([{ id: "a" }]);
        expect(a instanceof Error ? undefined : a.content).to.eq("content-a");
        await waitForStore(cache, "a");
        expect(await storedContent(cache, "a")).to.eq("content-a");
      } finally {
        await cache.close();
      }
    });
  });

  describe("hashed-input wrappers", () => {
    type Input = { text: string };
    const hashInput = (input: Input) => `computed:${input.text}`;

    it("wrapHashedInputProducer stores an input-keyed supplemental under its hashed id", async () => {
      const { cache } = makeHarness("failed-primary-hashed");
      const failure = new Error("primary failed");
      const produce = wrapHashedInputProducer({
        cache,
        hashInput,
        produce: async (_input) => ({
          error: failure,
          supplementalResources: [
            { input: { text: "sib" }, content: "SIB", directives: freshFor100 },
          ],
        }),
      });
      try {
        expect(await expectRejection(produce.get({ text: "a" }))).to.eq(
          failure,
        );
        await waitForStore(cache, "computed:sib");
        expect(await storedContent(cache, "computed:sib")).to.eq("SIB");
        expect(await storedContent(cache, "computed:a")).to.eq(undefined);
      } finally {
        await cache.close();
      }
    });

    it("wrapHashedInputProducer rejects with the error when there are no supplementals", async () => {
      const { cache } = makeHarness("failed-primary-hashed-empty");
      const failure = new Error("primary failed");
      const produce = wrapHashedInputProducer({
        cache,
        hashInput,
        produce: async (_input) => ({
          error: failure,
          supplementalResources: [],
        }),
      });
      try {
        expect(await expectRejection(produce.get({ text: "a" }))).to.eq(
          failure,
        );
      } finally {
        await cache.close();
      }
    });

    it("wrapHashedInputProducer with produceMany turns the slot into its error and stores the supplementals", async () => {
      const { cache } = makeHarness("failed-primary-bulk-hashed");
      const failure = new Error("b failed");
      const produce = wrapHashedInputProducer({
        cache,
        hashInput,
        produceMany: async (inputs) =>
          inputs.map((input) =>
            input.text === "b"
              ? {
                  error: failure,
                  supplementalResources: [
                    {
                      id: "b-supp",
                      content: "loaded",
                      directives: freshFor100,
                    },
                  ],
                }
              : { content: input.text.toUpperCase(), directives: freshFor100 },
          ),
      });
      try {
        const [a, b] = await produce.getMany([{ text: "a" }, { text: "b" }]);
        expect(a instanceof Error ? undefined : a?.content).to.eq("A");
        expect(b).to.eq(failure);
        await waitForStore(cache, "b-supp");
        expect(await storedContent(cache, "b-supp")).to.eq("loaded");
      } finally {
        await cache.close();
      }
    });
  });
});

async function waitForStore(
  cache: ReturnType<typeof makeHarness>["cache"],
  id: string,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while ((await storedContent(cache, id)) === undefined) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${id} to be stored`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
