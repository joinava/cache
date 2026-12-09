import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

import { postgresEnvironmentIsConfigured } from "../../../test/fixtures.js";
import type {
  AnyValidators,
  CacheSpec,
  Entry,
  Logger,
  NormalizedParams,
  NormalizedProducerDirectives,
  NormalizedVary,
} from "../../types/index.js";
import PostgresStore, {
  type PostgresStoreSupportedParams,
} from "./PostgresStore.js";

type StringSpec = CacheSpec<string, string>;
type Params = PostgresStoreSupportedParams;
type StoreOptions = Omit<
  ConstructorParameters<typeof PostgresStore>[1],
  "schemaName" | "tableName" | "logger"
>;

const noParams = {} as unknown as NormalizedParams<Params>;

/**
 * One sweep per hour: the first call starts a sweep and no later call does,
 * within a test.
 */
const oneSweep = { expirySweepIntervalSeconds: 3600 };

/**
 * A new sweep on every call, unless one is running. With `sweepNow`, a test
 * can run one sweep and wait for it.
 */
const sweepOnEveryCall = { expirySweepIntervalSeconds: 0 };

/**
 * Starts a sweep through a public call and waits for it. `getMany([])`
 * reads nothing, so the sweep is the only statement it can cause.
 * `[Symbol.asyncDispose]` waits for background work and keeps the store usable.
 */
async function sweepNow(store: {
  getMany: (requests: readonly []) => Promise<unknown>;
  [Symbol.asyncDispose]: () => Promise<void>;
}) {
  await store.getMany([]);
  await store[Symbol.asyncDispose]();
}

function makeEntry(
  id: string,
  vary: Record<string, string> = {},
): Entry<StringSpec, AnyValidators, Params> {
  return {
    id,
    content: id,
    vary: vary as unknown as NormalizedVary<Params>,
    validators: {},
    directives: { freshUntilAge: 60 } as NormalizedProducerDirectives,
    initialAge: 0,
    date: new Date("2024-01-01T00:00:00.000Z"),
  };
}

function isSweepStatement(text: string) {
  return /^\s*delete\b/i.test(text) && /skip locked/i.test(text);
}

/**
 * Builds stores on their own pool and schema. `hooks.beforeQuery`, when set,
 * runs before every statement that reaches Postgres, so a test can count,
 * delay or fail statements. `queries` records every statement's text.
 */
function expiryFixture() {
  const pool = new pg.Pool({
    host: process.env["DATABASE_HOST"]!,
    port: Number(process.env["DATABASE_PORT"]!),
    database: process.env["DATABASE_NAME"]!,
    user: process.env["DATABASE_USER"]!,
    password: process.env["DATABASE_PASSWORD"]!,
  });
  const hooks: { beforeQuery?: (text: string) => Promise<void> | void } = {};
  const queries: string[] = [];
  pool.on("connect", (client) => {
    const query = client.query.bind(client) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    client.query = (async (...args: unknown[]) => {
      const [config] = args;
      const text =
        typeof config === "string"
          ? config
          : String((config as { text?: unknown }).text);
      queries.push(text);
      await hooks.beforeQuery?.(text);
      return query(...args);
    }) as unknown as typeof client.query;
  });

  const logs: { level: string; message: string; data: unknown }[] = [];
  const logger: Logger = (_component, level, message, data) => {
    logs.push({ level, message, data });
  };
  const schemaName = `cache_test_${Math.random()}`.replace(/\./g, "_");
  const tableName = `cache-test-${Math.random()}`.replace(/\./g, "_");
  const qualified = `"${schemaName}"."${tableName}"`;
  const stores: PostgresStore<StringSpec, AnyValidators, Params>[] = [];
  const createStore = (opts: StoreOptions = oneSweep) => {
    const store = new PostgresStore<StringSpec, AnyValidators, Params>(pool, {
      schemaName,
      tableName,
      logger,
      ...opts,
    });
    stores.push(store);
    return store;
  };

  return {
    pool,
    hooks,
    queries,
    logs,
    schemaName,
    tableName,
    qualified,
    createStore,
    sweepCount: () => queries.filter(isSweepStatement).length,
    async rowCount(id?: string) {
      const { rows } = await pool.query<{ count: string }>(
        id === undefined
          ? `select count(*) from ${qualified}`
          : `select count(*) from ${qualified} where resource_id = $1`,
        id === undefined ? [] : [id],
      );
      return Number(rows[0]!.count);
    },
    async expiresAtIndexIsValid() {
      const { rows } = await pool.query<{ indisvalid: boolean }>(
        `select indisvalid from pg_index where indexrelid = to_regclass($1)`,
        [`"${schemaName}"."${tableName}_expires_at_idx"`],
      );
      return rows[0]?.indisvalid;
    },
    async cleanup() {
      delete hooks.beforeQuery;
      await Promise.all(stores.map((store) => store[Symbol.asyncDispose]()));
      await pool.query(`drop schema if exists "${schemaName}" cascade`);
      await pool.end();
    },
  };
}

describe(
  "PostgresStore expiry",
  postgresEnvironmentIsConfigured()
    ? { timeout: 60_000 }
    : { skip: "Postgres environment variables are not configured" },
  () => {
    it("skips expired rows that no sweep has deleted yet", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore();
        await store.store([
          { entry: makeEntry("a"), maxStoreForSeconds: 0.125 },
        ]);
        // The store call ran this hour's sweep, before the row expired.
        await store[Symbol.asyncDispose]();
        await sleep(500);

        assert.deepEqual(await store.get("a", noParams), []);
        assert.deepEqual(await store.getMany([{ id: "a", params: noParams }]), [
          [],
        ]);
        await store[Symbol.asyncDispose]();
        assert.equal(await fixture.rowCount("a"), 1);
        assert.equal(fixture.sweepCount(), 1);
      } finally {
        await fixture.cleanup();
      }
    });

    it("sweeps expired rows that are never read, and keeps live rows", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore(sweepOnEveryCall);
        await store.store([
          { entry: makeEntry("a"), maxStoreForSeconds: 0.125 },
          {
            entry: makeEntry("a", { format: "json" }),
            maxStoreForSeconds: 0.125,
          },
          { entry: makeEntry("b"), maxStoreForSeconds: 0.125 },
          { entry: makeEntry("live"), maxStoreForSeconds: 60 },
          { entry: makeEntry("forever"), maxStoreForSeconds: Infinity },
        ]);
        // Wait for the sweep that the store call started, then for expiry.
        await store[Symbol.asyncDispose]();
        await sleep(500);

        await sweepNow(store);
        assert.equal(await fixture.rowCount(), 2);
        assert.equal(await fixture.rowCount("live"), 1);
        assert.equal(await fixture.rowCount("forever"), 1);
      } finally {
        await fixture.cleanup();
      }
    });

    it("runs full batches back to back, up to the batch cap", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore({
          ...sweepOnEveryCall,
          expirySweepBatchSize: 2,
          expirySweepMaxBatches: 2,
        });
        await store.store(
          ["a", "b", "c", "d", "e"].map((id) => ({
            entry: makeEntry(id),
            maxStoreForSeconds: 0.125,
          })),
        );
        await store[Symbol.asyncDispose]();
        await sleep(500);

        const before = fixture.sweepCount();
        await sweepNow(store);
        assert.equal(fixture.sweepCount() - before, 2);
        assert.equal(await fixture.rowCount(), 1);
        await sweepNow(store);
        // The batch held 1 row, less than a full batch, so no second batch.
        assert.equal(fixture.sweepCount() - before, 3);
        assert.equal(await fixture.rowCount(), 0);
      } finally {
        await fixture.cleanup();
      }
    });

    it("lets concurrent sweeps split the work without blocking or failing", async () => {
      const fixture = expiryFixture();
      try {
        const first = fixture.createStore({
          ...sweepOnEveryCall,
          expirySweepBatchSize: 100,
        });
        // Initialize the table before the second store starts. Concurrent
        // first-time initialization races on CREATE SCHEMA, which is a
        // separate issue.
        await first.get("init", noParams);
        const second = fixture.createStore({
          ...sweepOnEveryCall,
          expirySweepBatchSize: 100,
        });
        await first.store(
          Array.from({ length: 1_500 }, (_, index) => ({
            entry: makeEntry(`id:${index}`),
            maxStoreForSeconds: 0.125,
          })),
        );
        await Promise.all([first, second].map((store) => store[Symbol.asyncDispose]()));
        await sleep(500);

        // Another transaction locks one expired row. SKIP LOCKED means the
        // sweeps pass over it instead of waiting for the lock.
        const locker = await fixture.pool.connect();
        try {
          await locker.query("begin");
          await locker.query(
            `select 1 from ${fixture.qualified} where resource_id = 'id:0' for update`,
          );

          // Each sweep runs up to 10 batches of 100, so together they can
          // delete all 1,499 unlocked rows. Neither waits for the lock.
          await Promise.all([sweepNow(first), sweepNow(second)]);
          assert.equal(await fixture.rowCount(), 1);
          assert.deepEqual(
            fixture.logs.filter(({ level }) => level === "error"),
            [],
          );
        } finally {
          await locker.query("rollback");
          locker.release();
        }

        await sweepNow(first);
        assert.equal(await fixture.rowCount(), 0);
      } finally {
        await fixture.cleanup();
      }
    });

    it("starts at most one throttled sweep per interval, from get, getMany or store", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore({ expirySweepIntervalSeconds: 60 });
        await store.store([
          { entry: makeEntry("a"), maxStoreForSeconds: 60 },
        ]);
        await store.get("a", noParams);
        await store.getMany([{ id: "a", params: noParams }]);
        await store.store([
          { entry: makeEntry("b"), maxStoreForSeconds: 60 },
        ]);
        await store[Symbol.asyncDispose]();
        assert.equal(fixture.sweepCount(), 1);

        // Each instance has its own throttle.
        const other = fixture.createStore({ expirySweepIntervalSeconds: 60 });
        await other.getMany([]);
        await other[Symbol.asyncDispose]();
        assert.equal(fixture.sweepCount(), 2);
      } finally {
        await fixture.cleanup();
      }
    });

    it("starts the next throttled sweep once the interval has passed", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore({ expirySweepIntervalSeconds: 0.2 });
        await store.store([
          { entry: makeEntry("a"), maxStoreForSeconds: 0.125 },
        ]);
        await store[Symbol.asyncDispose]();
        assert.equal(fixture.sweepCount(), 1);
        assert.equal(await fixture.rowCount("a"), 1);

        await sleep(500);
        await store.get("a", noParams);
        await store[Symbol.asyncDispose]();
        assert.equal(fixture.sweepCount(), 2);
        assert.equal(await fixture.rowCount("a"), 0);
      } finally {
        await fixture.cleanup();
      }
    });

    it("does not make the call wait for the throttled sweep", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore({ expirySweepIntervalSeconds: 60 });
        const release = Promise.withResolvers<void>();
        let sweepStarted = false;
        fixture.hooks.beforeQuery = async (text) => {
          if (isSweepStatement(text)) {
            sweepStarted = true;
            await release.promise;
          }
        };

        assert.deepEqual(await store.get("a", noParams), []);
        while (!sweepStarted) await sleep(10);
        // The sweep is still held, and the store still serves calls.
        await store.store([
          { entry: makeEntry("a"), maxStoreForSeconds: 60 },
        ]);
        assert.equal((await store.get("a", noParams)).length, 1);

        release.resolve();
        await store[Symbol.asyncDispose]();
        assert.equal(fixture.sweepCount(), 1);
      } finally {
        await fixture.cleanup();
      }
    });

    it("logs a failed throttled sweep and does not fail the call", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore({ expirySweepIntervalSeconds: 60 });
        const failure = new Error("sweep failed");
        fixture.hooks.beforeQuery = (text) => {
          if (isSweepStatement(text)) throw failure;
        };

        assert.deepEqual(await store.get("a", noParams), []);
        await store[Symbol.asyncDispose]();

        assert.deepEqual(
          fixture.logs.filter(({ level }) => level === "error"),
          [
            {
              level: "error",
              message: "failed to sweep expired entries",
              data: failure,
            },
          ],
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it("records a null expiry for Infinity and very long limits, and a timestamp otherwise", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore();
        await store.store([
          { entry: makeEntry("infinite"), maxStoreForSeconds: Infinity },
          { entry: makeEntry("huge"), maxStoreForSeconds: 1e15 },
          { entry: makeEntry("hour"), maxStoreForSeconds: 3600 },
        ]);

        const { rows } = await fixture.pool.query<{
          resource_id: string;
          expires_in: number | null;
        }>(
          `select resource_id,
             extract(epoch from expires_at - now())::float8 as expires_in
           from ${fixture.qualified} order by resource_id`,
        );
        const byId = Object.fromEntries(
          rows.map((row) => [row.resource_id, row.expires_in]),
        );
        assert.equal(byId["infinite"], null);
        assert.equal(byId["huge"], null);
        assert.ok(
          byId["hour"] !== null &&
            byId["hour"]! > 3500 &&
            byId["hour"]! <= 3600,
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it("creates the partial expires_at index with a new table", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore();
        await store.get("a", noParams);
        assert.equal(await fixture.expiresAtIndexIsValid(), true);
        assert.equal(
          fixture.queries.some((text) => /index concurrently/i.test(text)),
          false,
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it("adds expires_at and builds its index concurrently on a table created without them", async () => {
      const fixture = expiryFixture();
      try {
        await fixture.pool.query(`create schema "${fixture.schemaName}"`);
        await fixture.pool.query(`create table ${fixture.qualified} (
          resource_id text not null,
          vary jsonb not null,
          entry jsonb not null,
          primary key (resource_id, vary)
        )`);
        await fixture.pool.query(
          `insert into ${fixture.qualified} (resource_id, vary, entry)
           values ($1, '{}'::jsonb, $2::jsonb)`,
          ["old", JSON.stringify(makeEntry("old"))],
        );

        const store = fixture.createStore();
        assert.deepEqual(
          (await store.get("old", noParams)).map(({ content }) => content),
          ["old"],
        );
        const { rows } = await fixture.pool.query(
          `select expires_at from ${fixture.qualified}
           where resource_id = 'old'`,
        );
        assert.deepEqual(rows, [{ expires_at: null }]);

        // Disposal waits for the background index build.
        await store[Symbol.asyncDispose]();
        assert.equal(await fixture.expiresAtIndexIsValid(), true);
        assert.ok(
          fixture.queries.some((text) =>
            /create index concurrently/i.test(text),
          ),
        );

        // Old rows never expire, so the sweep that the get started kept them.
        assert.equal(fixture.sweepCount(), 1);
        assert.equal(await fixture.rowCount("old"), 1);

        // A second store on the same table finds the column and the index.
        const before = fixture.queries.length;
        const second = fixture.createStore();
        assert.equal((await second.get("old", noParams)).length, 1);
        await second[Symbol.asyncDispose]();
        assert.equal(
          fixture.queries
            .slice(before)
            .some((text) => /alter table|create index concurrently/i.test(text)),
          false,
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it("rejects invalid sweep options", () => {
      const pool = new pg.Pool();
      const make = (opts: StoreOptions) =>
        new PostgresStore(pool, {
          schemaName: "unused",
          tableName: "unused",
          assumeIsInitialized: true,
          ...opts,
        });
      assert.throws(() => make({ expirySweepIntervalSeconds: -1 }), RangeError);
      assert.throws(
        () => make({ expirySweepIntervalSeconds: Infinity }),
        RangeError,
      );
      assert.throws(() => make({ expirySweepIntervalSeconds: NaN }), RangeError);
      assert.throws(() => make({ expirySweepBatchSize: 0 }), RangeError);
      assert.throws(() => make({ expirySweepMaxBatches: 1.5 }), RangeError);
      void pool.end();
    });
  },
);
