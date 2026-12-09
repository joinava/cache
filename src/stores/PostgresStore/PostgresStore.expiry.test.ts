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

const noParams = {} as unknown as NormalizedParams<Params>;
const formatParams = { format: "json" } as unknown as NormalizedParams<Params>;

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

type DeleteHook = () => Promise<void>;

/**
 * Builds a store on its own pool and schema. `onDelete`, when set, runs before
 * every DELETE statement that reaches Postgres, so a test can delay or fail
 * the background delete of expired rows.
 */
function expiryFixture() {
  const pool = new pg.Pool({
    host: process.env["DATABASE_HOST"]!,
    port: Number(process.env["DATABASE_PORT"]!),
    database: process.env["DATABASE_NAME"]!,
    user: process.env["DATABASE_USER"]!,
    password: process.env["DATABASE_PASSWORD"]!,
  });
  const hooks: { onDelete?: DeleteHook } = {};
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
      if (hooks.onDelete && /^\s*delete\b/i.test(text)) {
        await hooks.onDelete();
      }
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
  const createStore = () =>
    new PostgresStore<StringSpec, AnyValidators, Params>(pool, {
      schemaName,
      tableName,
      logger,
    });

  return {
    pool,
    hooks,
    logs,
    schemaName,
    tableName,
    qualified,
    createStore,
    async rowCount(id: string) {
      const { rows } = await pool.query<{ count: string }>(
        `select count(*) from ${qualified} where resource_id = $1`,
        [id],
      );
      return Number(rows[0]!.count);
    },
    async cleanup() {
      delete hooks.onDelete;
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
    it("deletes expired rows after a get, and the get does not wait for the delete", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore();
        await store.store([
          { entry: makeEntry("a"), maxStoreForSeconds: 0.125 },
          {
            entry: makeEntry("a", { format: "json" }),
            maxStoreForSeconds: 0.125,
          },
          { entry: makeEntry("b"), maxStoreForSeconds: 60 },
        ]);
        await sleep(500);

        let releaseDelete!: () => void;
        const deleteReleased = new Promise<void>((resolve) => {
          releaseDelete = resolve;
        });
        let deleteStarted = false;
        fixture.hooks.onDelete = async () => {
          deleteStarted = true;
          await deleteReleased;
        };

        // The get matches only the empty-vary row, but the delete removes
        // every expired row of the resource.
        assert.deepEqual(await store.get("a", noParams), []);
        // The get has returned. The delete starts later and is held.
        while (!deleteStarted) await sleep(10);
        assert.equal(await fixture.rowCount("a"), 2);

        releaseDelete();
        await store[Symbol.asyncDispose]();
        assert.equal(await fixture.rowCount("a"), 0);
        assert.equal(await fixture.rowCount("b"), 1);
      } finally {
        await fixture.cleanup();
      }
    });

    it("deletes expired rows after a getMany", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore();
        await store.store([
          { entry: makeEntry("a"), maxStoreForSeconds: 0.125 },
          { entry: makeEntry("b"), maxStoreForSeconds: 0.125 },
          { entry: makeEntry("c"), maxStoreForSeconds: 60 },
        ]);
        await sleep(500);

        const result = await store.getMany(
          ["a", "b", "c", "a"].map((id) => ({ id, params: formatParams })),
        );
        assert.deepEqual(
          result.map((entries) => {
            assert.ok(!(entries instanceof Error));
            return entries.map(({ content }) => content);
          }),
          [[], [], ["c"], []],
        );

        await store[Symbol.asyncDispose]();
        assert.equal(await fixture.rowCount("a"), 0);
        assert.equal(await fixture.rowCount("b"), 0);
        assert.equal(await fixture.rowCount("c"), 1);
      } finally {
        await fixture.cleanup();
      }
    });

    it("logs a failed delete and does not fail the read", async () => {
      const fixture = expiryFixture();
      try {
        const store = fixture.createStore();
        await store.store([
          { entry: makeEntry("a"), maxStoreForSeconds: 0.125 },
        ]);
        await sleep(500);

        const failure = new Error("delete failed");
        fixture.hooks.onDelete = () => Promise.reject(failure);

        assert.deepEqual(await store.get("a", noParams), []);
        await store[Symbol.asyncDispose]();
        const result = await store.getMany([{ id: "a", params: noParams }]);
        assert.deepEqual(result, [[]]);
        await store[Symbol.asyncDispose]();

        const errors = fixture.logs.filter(({ level }) => level === "error");
        assert.equal(errors.length, 2);
        for (const { message, data } of errors) {
          assert.equal(message, "failed to delete expired entries");
          assert.deepEqual(data, { ids: ["a"], error: failure });
        }
        // The row stays until a later read deletes it.
        assert.equal(await fixture.rowCount("a"), 1);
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

    it("adds expires_at to a table created without it, and keeps old rows readable", async () => {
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

        await store.store([
          { entry: makeEntry("new"), maxStoreForSeconds: 0.125 },
        ]);
        await sleep(500);
        assert.deepEqual(await store.get("new", noParams), []);
        assert.equal((await store.get("old", noParams)).length, 1);

        // A second store on the same table does not fail on the column.
        const second = fixture.createStore();
        assert.equal((await second.get("old", noParams)).length, 1);
        await store[Symbol.asyncDispose]();
      } finally {
        await fixture.cleanup();
      }
    });
  },
);
