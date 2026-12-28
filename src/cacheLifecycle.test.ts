/**
 * @fileoverview `Cache.close()`: what it waits for, and what it reports.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  ACCEPT_ANY_REGISTRY,
  freshFor100,
  uniqueCacheName,
} from "../test/v2AcceptanceHelpers.js";
import Cache from "./Cache.js";
import MemoryStore from "./stores/MemoryStore/MemoryStore.js";
import type { CacheSpec } from "./types/00_CacheSpec.js";
import type { AnyParams, AnyValidators, Store } from "./types/index.js";

type Spec = CacheSpec<string, string>;

const cacheOver = (
  store: Store<Spec, AnyValidators, AnyParams>,
  batchReads?: false,
) =>
  new Cache({
    store,
    name: uniqueCacheName("lifecycle"),
    resourceTypes: ACCEPT_ANY_REGISTRY,
    ...(batchReads === false && { batchReads }),
  });

const lookup = (id: string) => ({ id, params: {}, directives: {} });

describe("Cache.close()", { timeout: 20_000 }, () => {
  const operations: Record<
    string,
    {
      method: "get" | "getMany" | "store" | "delete";
      run: (cache: ReturnType<typeof cacheOver>) => Promise<unknown>;
      batchReads?: false;
    }
  > = {
    "a batched get": {
      method: "getMany",
      run: async (cache) => cache.get(lookup("a")),
    },
    "an unbatched get": {
      method: "get",
      run: async (cache) => cache.get(lookup("a")),
      batchReads: false,
    },
    "a getMany": {
      method: "getMany",
      run: async (cache) => cache.getMany([lookup("a"), lookup("b")]),
    },
    "a store": {
      method: "store",
      run: async (cache) =>
        cache.store([{ id: "a", content: "a", directives: freshFor100 }]),
    },
    "a delete": {
      method: "delete",
      run: async (cache) => cache.delete("a"),
    },
  };

  for (const [name, { method, run, batchReads }] of Object.entries(
    operations,
  )) {
    for (const outcome of ["succeeds", "fails"] as const) {
      it(`waits for ${name} that ${outcome}, then closes the store`, async (t) => {
        const store = new MemoryStore<Spec>();
        const gate = Promise.withResolvers<void>();
        const failure = new Error("store operation failed");
        const events: string[] = [];
        const original = (
          store[method] as (...args: unknown[]) => Promise<unknown>
        ).bind(store);
        t.mock.method(store, method, async (...args: unknown[]) => {
          await gate.promise;
          events.push("operation settled");
          if (outcome === "fails") throw failure;
          return original(...args);
        });
        t.mock.method(store, "close", async () => {
          events.push("store closed");
        });
        const cache = cacheOver(store, batchReads);

        const operation = run(cache);
        const settled = Promise.allSettled([operation]);
        const closing = cache.close();
        for (let turn = 0; turn < 5; turn += 1) await nextTurn();
        assert.deepEqual(events, []);

        gate.resolve();
        // The operation's failure belongs to its own caller, not to close().
        await closing;
        assert.deepEqual(events, ["operation settled", "store closed"]);
        const [result] = await settled;
        assert.equal(
          result.status,
          outcome === "fails" ? "rejected" : "fulfilled",
        );
      });
    }
  }

  it("closes the store once, and every call reports its failure", async (t) => {
    const store = new MemoryStore<Spec>();
    const failure = new Error("cleanup failed");
    const close = t.mock.method(store, "close", async () => {
      throw failure;
    });
    const cache = cacheOver(store);

    const results = await Promise.allSettled([
      cache.close(),
      cache.close(),
      cache[Symbol.asyncDispose](),
    ]);

    assert.equal(close.mock.callCount(), 1);
    results.forEach((result) => {
      assert.equal(result.status === "rejected" && result.reason, failure);
    });
  });

  it("needs only close() from a store", async (t) => {
    const memory = new MemoryStore<Spec>();
    const close = t.mock.fn(async () => memory.close());
    const store: Store<Spec, AnyValidators, AnyParams> = {
      get: memory.get.bind(memory),
      getMany: memory.getMany.bind(memory),
      store: memory.store.bind(memory),
      delete: memory.delete.bind(memory),
      close,
    };

    {
      await using cache = cacheOver(store);
      await cache.store([{ id: "a", content: "a", directives: freshFor100 }]);
    }

    assert.equal(close.mock.callCount(), 1);
  });
});
