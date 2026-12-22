import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, mock } from "node:test";
import pg from "pg";
import { normalizeVary } from "../../utils/normalization.js";
import type {
  AnyValidators,
  CacheSpec,
  Entry,
  NormalizedParams,
  NormalizedProducerDirectives,
  NormalizedVary,
  StoreEntryInput,
} from "../../types/index.js";
import PostgresStore, {
  type PostgresStoreSupportedParams,
} from "./PostgresStore.js";

type Spec = CacheSpec<string, { value: number }>;
type Params = PostgresStoreSupportedParams;
type Input = StoreEntryInput<Spec, AnyValidators, Params>;
type Statement = { sql: string; parameters: readonly unknown[] };
const emptyVary = {} as NormalizedVary<Params>;
const directives = { freshUntilAge: 60 } as NormalizedProducerDirectives;
function input(id: string, value: number, date = new Date(1_000)): Input {
  const entry: Entry<Spec, AnyValidators, Params> = {
    id,
    content: { value },
    vary: emptyVary,
    directives,
    validators: { etag: String(value) },
    initialAge: 0,
    date,
  };
  return { entry, maxStoreForSeconds: 60 };
}
async function fixture() {
  const schema = `cache_bulk_${randomUUID().replaceAll("-", "")}`;
  const qualified = `"${schema}"."entries"`;
  const pool = new pg.Pool({
    host: process.env["DATABASE_HOST"],
    port: Number(process.env["DATABASE_PORT"]),
    user: process.env["DATABASE_USER"],
    password: process.env["DATABASE_PASSWORD"],
    database: process.env["DATABASE_NAME"],
    statement_timeout: 15_000,
  });
  const store = new PostgresStore<Spec, AnyValidators, Params>(pool, {
    schemaName: schema,
    tableName: "entries",
    // Some tests count statements, and a background sweep would add some.
    expirySweep: false,
  });
  await store.get("initialize", {} as NormalizedParams<Params>);
  return {
    store,
    pool,
    schema,
    qualified,
    cleanup: async () => {
      await pool.query(`drop schema "${schema}" cascade`);
      await pool.end();
    },
  };
}
function observeQueries(
  beforeQuery?: (statement: Statement) => Promise<void> | undefined,
) {
  const statements: Statement[] = [];
  // oxlint-disable-next-line typescript-eslint/unbound-method -- Reflect.apply below restores each actual client as the receiver.
  const original = pg.Client.prototype.query;
  const query = mock.method(pg.Client.prototype, "query", function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const statement = {
      sql: String(args[0]),
      parameters: Array.isArray(args[1]) ? args[1] : [],
    };
    statements.push(statement);
    const pending = beforeQuery?.(statement);
    return pending === undefined
      ? Reflect.apply(original, this, args)
      : pending.then(() => Reflect.apply(original, this, args));
  } as typeof pg.Client.prototype.query);
  return { statements, restore: () => query.mock.restore() };
}
const postgresConfigured = [
  "DATABASE_HOST",
  "DATABASE_PORT",
  "DATABASE_USER",
  "DATABASE_PASSWORD",
  "DATABASE_NAME",
].every((key) => process.env[key] !== undefined);

describe(
  "PostgresStore bulk persistence",
  postgresConfigured ? {} : { skip: "Postgres is not configured" },
  () => {
    it("keeps the one-statement fast path for a small write", async () => {
      const f = await fixture();
      const observed = observeQueries();
      try {
        assert.deepEqual(await f.store.store([input("one", 1)]), [
          { relationshipToExistingStoredData: "is-new" },
        ]);
        assert.equal(observed.statements.length, 1);
        assert.match(observed.statements[0]!.sql, /^with "old"/i);
      } finally {
        observed.restore();
        await f.cleanup();
      }
    });

    it(
      "stores 23000 unique slots beyond the former bind limit with ordered duplicate metadata",
      { timeout: 30_000 },
      async () => {
        const f = await fixture();
        const entries = Array.from({ length: 23_000 }, (_, index) =>
          input(`id:${String(index).padStart(5, "0")}`, 1),
        );
        entries[0] = input(
          JSON.stringify(["visit", 'quote" and slash\\ and newline\n']),
          1,
        );
        entries.push(
          input("id:01000", 2, new Date(2_000)),
          input("id:01000", 0, new Date(0)),
        );
        try {
          const results = await f.store.store(entries.toReversed());
          assert.equal(results.length, entries.length);
          assert.deepEqual(results[0], {});
          assert.deepEqual(results[1], {
            relationshipToExistingStoredData: "is-new",
          });
          assert.deepEqual(results[entries.length - 1 - 1_000], {});
          assert.equal(
            results.filter(
              (result) => result.relationshipToExistingStoredData === "is-new",
            ).length,
            23_000,
          );
          // One statement for all 23,000 rows would need far more than the
          // 65,535 bind parameters Postgres allows, so this write succeeding
          // shows that the store splits it.
          const rows = await f.pool.query<{ count: number }>(
            `select count(*)::int as count from ${f.qualified}`,
          );
          assert.equal(rows.rows[0]!.count, 23_000);
          const winner = await f.store.get(
            "id:01000",
            {} as NormalizedParams<Params>,
          );
          assert.equal(winner[0]!.content.value, 2);
          const repeated = await f.store.store(entries.toReversed());
          assert.equal(
            repeated.filter(
              (result) =>
                result.relationshipToExistingStoredData === "unchanged",
            ).length,
            23_000,
          );
        } finally {
          await f.cleanup();
        }
      },
    );

    it("compares only each batch's slots when one id has variants across batches", async () => {
      const f = await fixture();
      const entries = Array.from({ length: 1_001 }, (_, index) => {
        const value = input("shared", 1);
        return {
          ...value,
          entry: {
            ...value.entry,
            vary: normalizeVary<Params>((name) => name, (_name, item) => { assert.ok(typeof item === "number"); return item; }, { variant: index }),
          },
        };
      });
      try {
        await f.store.store(entries);
        const results = await f.store.store(entries.map((value) => ({
          ...value,
          entry: { ...value.entry, validators: { etag: "2" } },
        })));
        assert.equal(results.length, entries.length);
        assert.ok(results.every((result) => result.relationshipToExistingStoredData === "changed"));
      } finally {
        await f.cleanup();
      }
    });

    it("rolls every batch back if a later batch fails", async () => {
      const f = await fixture();
      await f.store.store([input("id:00000", 1)]);
      await f.pool.query(
        `alter table ${f.qualified} add constraint reject_last check (resource_id <> 'zz:reject')`,
      );
      const observed = observeQueries();
      try {
        const entries = Array.from({ length: 1_500 }, (_, index) =>
          input(`id:${String(index).padStart(5, "0")}`, 2),
        );
        entries.push(input("zz:reject", 2));
        await assert.rejects(
          f.store.store(entries),
          (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "23514",
        );
        assert.equal(
          observed.statements.filter((statement) =>
            /^with "old"/i.test(statement.sql),
          ).length,
          2,
        );
        assert.ok(
          observed.statements.some((statement) =>
            /^rollback/i.test(statement.sql),
          ),
        );
        const rows = await f.pool.query<{
          resource_id: string;
          entry: { content: { value: number } };
        }>(`select resource_id, entry from ${f.qualified}`);
        assert.equal(rows.rows.length, 1);
        assert.equal(rows.rows[0]!.resource_id, "id:00000");
        assert.equal(rows.rows[0]!.entry.content.value, 1);
      } finally {
        observed.restore();
        await f.cleanup();
      }
    });

    it("compares each batch against its own pre-write metadata snapshot", async () => {
      const f = await fixture();
      const keys = Array.from(
        { length: 2_001 },
        (_, index) => `id:${String(index).padStart(5, "0")}`,
      );
      await f.store.store(keys.map((id) => input(id, 1)));
      const lateId = keys[1_500]!;
      const progress = { writes: 0, interfered: false };
      const observed = observeQueries((statement) => {
        if (/^with "old"/i.test(statement.sql)) {
          progress.writes += 1;
          if (progress.writes === 2) {
            return f.pool
              .query(
                `update ${f.qualified} set entry = $1::jsonb where resource_id = $2`,
                [JSON.stringify(input(lateId, 9).entry), lateId],
              )
              .then(() => {
                progress.interfered = true;
              });
          }
        }
        return undefined;
      });
      try {
        const results = await f.store.store(
          keys.map((id) => input(id, id === lateId ? 1 : 2)),
        );
        assert.equal(progress.interfered, true);
        assert.deepEqual(results[1_500], {
          relationshipToExistingStoredData: "changed",
          existingStoredDataBirthDate: new Date(1_000),
        });
        assert.deepEqual(results[0], {
          relationshipToExistingStoredData: "changed",
          existingStoredDataBirthDate: new Date(1_000),
        });
        const stored = await f.store.get(
          lateId,
          {} as NormalizedParams<Params>,
        );
        assert.equal(stored[0]!.content.value, 1);
      } finally {
        observed.restore();
        await f.cleanup();
      }
    });

    it(
      "locks rows in UTF-16 order, the order other writers (including older versions) use",
      { timeout: 30_000 },
      async () => {
        const f = await fixture();
        // UTF-16 order puts "id:\u{10000}" (a surrogate pair, 0xD800...)
        // before "id:\ue000"; code point order puts it after.
        const first = "id:\u{10000}";
        const last = "id:\ue000";
        const keys = [
          ...Array.from(
            { length: 2_001 },
            (_, index) => `id:${String(index).padStart(5, "0")}`,
          ),
          first,
          last,
        ];
        await f.store.store(keys.map((id) => input(id, 1)));
        const locker = await f.pool.connect();
        try {
          await locker.query("begin");
          await locker.query(
            `select 1 from ${f.qualified} where resource_id = $1 for update`,
            [first],
          );
          // The input order is reversed; the store must sort it.
          const write = f.store.store(
            keys.toReversed().map((id) => input(id, 2)),
          );
          const settled = write.then(
            () => undefined,
            (error: unknown) => error,
          );

          // Wait until the store's write is blocked on the locked row.
          for (;;) {
            const { rows } = await f.pool.query<{ waiting: number }>(
              `select count(*)::int as waiting from pg_stat_activity
               where wait_event_type = 'Lock' and query like $1`,
              [`%${f.schema}%`],
            );
            if (rows[0]!.waiting > 0) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }

          // In UTF-16 order the store has not reached `last`, so it holds no
          // lock on it and this lock succeeds. In any other order the store
          // already holds `last` while it waits for `first`, so Postgres
          // reports a deadlock and aborts one of the two transactions.
          await locker.query(
            `select 1 from ${f.qualified} where resource_id = $1 for update`,
            [last],
          );
          await locker.query("commit");
          assert.equal(await settled, undefined);

          const values = await f.pool.query<{ value: number }>(
            `select distinct (entry->'content'->>'value')::int as value from ${f.qualified}`,
          );
          assert.deepEqual(values.rows, [{ value: 2 }]);
        } finally {
          await locker.query("rollback").catch(() => undefined);
          locker.release();
          await f.cleanup();
        }
      },
    );
  },
);
