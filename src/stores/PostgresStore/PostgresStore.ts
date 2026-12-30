import { chunk, groupBy, partition } from "es-toolkit";
import {
  timeSlicedSort,
  timeSlicedMap,
  timeSlicedForEach,
} from "@zingage/scheduling";
import type { ColumnType, PostgresPool, RawBuilder, SqlBool } from "kysely";
import { Kysely, PostgresDialect, sql } from "kysely";
import type { Tagged } from "type-fest";
import type {
  DateString,
  Jsonify,
  JsonOf,
  JSONWithUndefined,
} from "type-party";
import { parseDateString } from "type-party/runtime/dates.js";
import { entryUtils } from "../../index.js";
import type { CacheSpec, SpecForId } from "../../types/00_CacheSpec.js";
import type { AnyParams } from "../../types/01_Params.js";
import type { AnyValidators } from "../../types/02_Validators.js";
import type {
  Entry,
  JsonifiedEntry,
  NormalizedVary,
} from "../../types/06_Normalization.js";
import type {
  StoreEntryResult,
  StoreOperations,
  BulkStoreReader,
  StoreGetManyResult,
} from "../../types/07_Store.js";
import type {
  EntryForId,
  Logger,
  StoreEntryInput,
  StoreGetManyRequest,
  Vary,
} from "../../types/index.js";
import type { Bind2 } from "../../types/utils.js";
import { restoreInfinityInDirectives } from "../../utils/normalization.js";
import {
  compareWithStored,
  type StoredEntryForComparison,
  validatorsAsStored,
} from "../../utils/normalizedProducerResultResourceHelpers.js";
import {
  asError,
  CacheContractError,
  defaultLoggersByComponent,
  jsonStringify,
  keepMaxPerGroupCooperatively,
} from "../../utils/utils.js";

/** Three parameters per request: index, ID, and JSONB params. */
const MAX_REQUESTS_PER_GET_MANY_QUERY = 1_000;

/**
 * The longest `maxStoreForSeconds` that the store records as an expiry time.
 * A longer value (about 3,000 years or more) gets a null `expires_at`, so the
 * row never expires. This keeps the expiry time far below the Postgres
 * timestamp limit.
 */
const MAX_RECORDED_STORE_FOR_SECONDS = 1e11;

/**
 * How long one initialization statement may wait for a table lock before it
 * gives up and initialization retries. Without a limit, an ALTER TABLE that
 * waits behind a long query blocks every other query on the table.
 */
const INIT_LOCK_TIMEOUT = "5s";
const INIT_MAX_ATTEMPTS = 12;
const INIT_RETRY_DELAY_MS = 1_000;

/** Postgres error code for a `lock_timeout` that expired. */
const LOCK_NOT_AVAILABLE = "55P03";

/**
 * Settings for the sweep that deletes expired rows. See {@link PostgresStore}.
 */
export type PostgresStoreExpirySweepOptions = {
  /**
   * The shortest time between two sweeps by one store instance. A finite
   * number, 0 or more. Default: 300.
   */
  intervalSeconds?: number;
  /** The most rows one batch deletes. A positive integer. Default: 1,000. */
  batchSize?: number;
  /** The most batches one sweep runs. A positive integer. Default: 10. */
  maxBatches?: number;
};

const DEFAULT_EXPIRY_SWEEP = {
  intervalSeconds: 300,
  batchSize: 1_000,
  maxBatches: 10,
} as const satisfies Required<PostgresStoreExpirySweepOptions>;

type ExpirySweepSettings = {
  intervalMs: number;
  batchSize: number;
  maxBatches: number;
};

/** Applies defaults and checks the values. `false` turns the sweep off. */
function expirySweepSettings(
  options: false | PostgresStoreExpirySweepOptions = {},
): ExpirySweepSettings | false {
  if (options === false) return false;
  const { intervalSeconds, batchSize, maxBatches } = {
    ...DEFAULT_EXPIRY_SWEEP,
    ...options,
  };
  if (!Number.isFinite(intervalSeconds) || intervalSeconds < 0) {
    throw new RangeError(
      "expirySweep.intervalSeconds must be a finite number, 0 or more",
    );
  }
  for (const [name, value] of [
    ["batchSize", batchSize],
    ["maxBatches", maxBatches],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`expirySweep.${name} must be a positive integer`);
    }
  }
  return { intervalMs: intervalSeconds * 1000, batchSize, maxBatches };
}

/**
 * The SQL predicate that is true when a row has expired. A null `expires_at`
 * never expires. Every statement uses the database clock, so all
 * application servers agree on which rows have expired. We use
 * `statement_timestamp()`, not `now()`: `now()` is the transaction start,
 * which is early for the later statements of a long multi-batch write.
 */
function isExpiredSql(expiresAt: RawBuilder<unknown>): RawBuilder<boolean> {
  return sql<boolean>`(${expiresAt} is not null and ${expiresAt} <= statement_timestamp())`;
}

/**
 * Type representing the qualified name of the cache table.
 */
type CacheTableName = Tagged<string, "CacheTableName">;

/**
 * Type representing the entry in the cache table. It's basically the same as
 * the Entry type, but the date is a string since that's what it ends up as
 * after roundtripping through JSON.
 */
type TableEntry<
  Spec extends PostgresStoreCompatibleSpec,
  Validators extends AnyValidators,
  Params extends AnyParams,
  Id extends Spec["id"] = Spec["id"],
> = JsonifiedEntry<SpecForId<Spec, Id>, Validators, Params>;

type CacheTables<
  Spec extends PostgresStoreCompatibleSpec,
  Validators extends AnyValidators,
  Params extends AnyParams,
> = {
  [key in CacheTableName]: {
    // TODO: should be <Id, Id, never>, but kysely looses the tag at some point.
    resource_id: ColumnType<string, string, never>;
    // Select type is `NormalizedVary` (not `NormalizedParams`) because the
    // stored value can carry `null` values -- a `null` vary value means "this
    // variant applies only when the request omits that param".
    vary: ColumnType<
      Readonly<NormalizedVary<Params>>,
      JsonOf<NormalizedVary<Params>>,
      never
    >;
    entry: ColumnType<
      TableEntry<Spec, Validators, Params>,
      JsonOf<TableEntry<Spec, Validators, Params>>,
      JsonOf<TableEntry<Spec, Validators, Params>>
    >;
    // The time after which reads skip the row and a sweep may delete it.
    // Null means the row never expires. See `PostgresStore` for details.
    expires_at: ColumnType<Date | null, Date | null, Date | null>;
  };
};

/**
 * We restrict the params this store supports to _primitive_ values.
 *
 * Both read paths use `varyMatchesParamsSql`: non-null vary values require
 * JSONB equality, and null requires an absent param. Primitive params keep
 * the same matching contract as the Memory and SQLite stores.
 *
 * A previous implementation matched via the JSONB containment operator
 * (`vary <@ $params`). It was replaced because containment cannot express the
 * `null`-vary rule -- `<@` requires the key to be *present* with an equal
 * value, so `{"format": null}` never matched a request that omitted `format` --
 * and because it matched partially-contained nested objects rather than
 * requiring exact equality.
 */
export type PostgresStoreSupportedParams = {
  [paramName: string]: string | number | boolean | undefined;
};

/**
 * The constraint that PostgresStore places on a `Spec`'s `content`: must be
 * JSON-serializable (potentially with undefined values present, since those
 * are stripped on serialization).
 */
export type PostgresStoreCompatibleSpec = CacheSpec<string, JSONWithUndefined>;

/**
 * Builds the SQL predicate that keeps only the stored variants (rows) whose
 * `vary` requirements are satisfied by a request's `params`, implementing the
 * full matching contract in the database.
 *
 * A row matches iff *no* vary entry is violated. For each `(key, value)` in the
 * row's `vary`:
 *   - a `null` value means "the param must be *absent*", so it's violated when
 *     `params` contains that key; and
 *   - a non-null value must `jsonb`-equal `params -> key` (which is SQL `NULL`,
 *     hence `IS DISTINCT FROM`, when the param is missing).
 *
 * Both arguments are SQL expressions, so bulk reads can reference a joined
 * request's params. Empty vary matches every request, so an equality guard
 * skips the jsonb_each scan for that common case. Other candidates still
 * require scanning their vary requirements. We use
 * the `jsonb_exists` function rather than the `?` operator because `?` is
 * ambiguous with driver parameter placeholders.
 */
function varyMatchesParamsSql(
  vary: RawBuilder<unknown>,
  params: RawBuilder<unknown>,
): RawBuilder<SqlBool> {
  return sql<SqlBool>`(${vary} = '{}'::jsonb or not exists (
    select 1
    from jsonb_each(${vary}) as v(key, value)
    where case
      when jsonb_typeof(v.value) = 'null' then jsonb_exists(${params}, v.key)
      else (${params} -> v.key) is distinct from v.value
    end
  ))`;
}

/**
 * This class implements a store for cache entries, backed by Postgres. For
 * details on each method, see the Store interface.
 *
 * Each row in the table is a separate cache entry, uniquely identified by
 * (resourceId, vary) pair. Each of these rows stores the id (string), vary
 * (jsonb), and a full entry (jsonb).
 *
 * Reads narrow candidates by resource_id and evaluate vary requirements in
 * Postgres, transferring only matching entry payloads.
 *
 * Expiry: `store` records each row's expiry time in the `expires_at` column,
 * computed from the entry's `maxStoreForSeconds` with the database clock.
 * `getMany` never returns expired rows, whether or not a sweep has
 * deleted them yet. A sweep deletes expired rows:
 *
 * - Each store instance runs at most one sweep per `intervalSeconds`. Any
 *   `getMany` or `store` call can start it. The call does not wait
 *   for the sweep. A failed sweep is logged and does not fail the call.
 * - A sweep deletes in batches of `batchSize` rows. When a batch is full, it
 *   runs another, up to `maxBatches` batches per sweep.
 * - Each batch locks its rows with `FOR UPDATE SKIP LOCKED`, so sweeps from
 *   several processes do not block each other. A `store` into a row that a
 *   batch has locked waits only for that one DELETE statement.
 * - A partial index on `expires_at` (where it is not null) keeps each batch
 *   from scanning the whole table.
 * - The `expirySweep` constructor option holds these settings. `false` turns
 *   the sweep off; then expired rows stay in the table (reads still skip
 *   them) until something else deletes them.
 *
 * Expiry only removes rows; it does not change which entries the cache serves.
 * Freshness and `maxStale` decide that.
 *
 * Tables created before the `expires_at` column existed get the column when
 * the store initializes. Their old rows have a null `expires_at`, so they never
 * expire. The ALTER TABLE waits at most 5 seconds for its lock, and
 * initialization retries on a timeout. The store also builds a missing index,
 * or rebuilds an invalid one left by a failed build, with
 * `CREATE INDEX CONCURRENTLY`, without making initialization wait. Only one
 * process at a time builds it. If you pass `assumeIsInitialized: true`, create
 * both yourself:
 *
 * ```sql
 * alter table "<schema>"."<table>" add column if not exists expires_at timestamptz;
 * create index concurrently if not exists "<table>_expires_at_idx"
 *   on "<schema>"."<table>" (expires_at) where expires_at is not null;
 * ```
 *
 * `getMany` reads up to {@link MAX_REQUESTS_PER_GET_MANY_QUERY} requests in one
 * round trip (see its docs). Cache accumulates scalar reads into this bulk
 * primitive by default. Larger request sets use sequential SQL chunks.
 */
export default class PostgresStore<
  Spec extends PostgresStoreCompatibleSpec = PostgresStoreCompatibleSpec,
  Validators extends AnyValidators = AnyValidators,
  Params extends PostgresStoreSupportedParams = PostgresStoreSupportedParams,
>
  implements
    StoreOperations<Spec, Validators, Params>,
    BulkStoreReader<Spec, Validators, Params>
{
  /** Object containing info about the schema and table name */
  private readonly tableNameData: {
    schemaName: string;
    tableName: string;
    qualifiedName: CacheTableName;
  };
  private readonly db: Kysely<CacheTables<Spec, Validators, Params>>;
  /** Promise that resolves when the required tables are initialized */
  private ensureInitializedPromise: Promise<void>;
  /** The sweep settings, or `false` when the sweep is off. */
  private readonly expirySweep: ExpirySweepSettings | false;
  /** When this instance last started a sweep (`performance.now()`). */
  private lastSweepStartedAt = -Infinity;
  /** The sweep in progress, if any. */
  private runningSweep: Promise<void> | undefined;
  /**
   * Background work that no caller waits for: the sweep and the index build
   * for existing tables. {@link close} waits for it.
   */
  private readonly backgroundTasks = new Set<Promise<void>>();

  private readonly logInfo: Bind2<Logger, "postgres-store", "info">;
  private readonly logTrace: Bind2<Logger, "postgres-store", "trace">;
  private readonly logError: Bind2<Logger, "postgres-store", "error">;
  private readonly logWarn: Bind2<Logger, "postgres-store", "warn">;

  /**
   * @param pool - The postgres pool to use. Typed as Kysely's structural
   *  `PostgresPool` rather than `pg`'s `Pool`, so that this package's
   *  published declarations do not force consumers to install `@types/pg`.
   *  A real `pg.Pool` satisfies it.
   * @param opts.schemaName - The name of the schema to use
   * @param opts.tableName - The name of the table to use
   * @param opts.logger - Optional custom logger to use. Defaults to using
   *  the debug module with the @zingage/cache:postgres-store namespace
   * @param opts.expirySweep - Settings for the sweep of expired rows (see
   *  {@link PostgresStoreExpirySweepOptions}), or `false` to turn it off.
   *  Default: the sweep runs with the default settings.
   */
  constructor(
    pool: PostgresPool,
    opts: {
      schemaName: string;
      tableName: string;
      logger?: Logger;
      assumeIsInitialized?: boolean;
      expirySweep?: false | PostgresStoreExpirySweepOptions;
    },
  ) {
    this.expirySweep = expirySweepSettings(opts.expirySweep);

    const unboundLogger =
      opts.logger ?? defaultLoggersByComponent["postgres-store"];

    this.logInfo = unboundLogger.bind(null, "postgres-store", "info");
    this.logTrace = unboundLogger.bind(null, "postgres-store", "trace");
    this.logError = unboundLogger.bind(null, "postgres-store", "error");
    this.logWarn = unboundLogger.bind(null, "postgres-store", "warn");

    this.db = new Kysely({ dialect: new PostgresDialect({ pool }) });
    this.tableNameData = this.getTableNameData(opts.schemaName, opts.tableName);
    this.ensureInitializedPromise = opts.assumeIsInitialized
      ? Promise.resolve()
      : this.ensureInitialized();
    // ensureInitialized logs a failure, and every call that awaits this
    // promise still sees it. This only stops an unhandled rejection when no
    // call is ever made.
    this.ensureInitializedPromise.catch(() => undefined);
  }

  /**
   * Joins indexed requests against stored rows and filters variants in SQL
   * with the shared variant predicate. Only matching payloads reach Node.
   * Chunks run sequentially, at most 1,000 requests / 3,000 parameters each;
   * they do not share a transaction or snapshot. Duplicates retain separate
   * result slots and may transfer the same matching payload more than once.
   * Encoding and decoding failures affect their request slots. Failed SQL
   * chunks affect their own slots; subsequent chunks still run without retries.
   */
  async getMany<
    const Reqs extends readonly StoreGetManyRequest<Spec, Params>[],
  >(
    requests: Reqs,
    options?: { signal?: AbortSignal },
  ): Promise<StoreGetManyResult<Spec, Reqs, Validators, Params>> {
    const signal = options?.signal;
    signal?.throwIfAborted();

    this.logTrace("querying for multiple entries", {
      requestCount: requests.length,
    });
    this.maybeStartSweep();

    if (requests.length === 0) {
      return [] as StoreGetManyResult<Spec, Reqs, Validators, Params>;
    }

    await this.ensureInitializedPromise;

    signal?.throwIfAborted();

    type RequestRow = {
      request_index: number;
      resource_id: string;
      entry: TableEntry<Spec, Validators, Params>;
    };
    type ReadResult = Entry<Spec, Validators, Params>[] | Error;

    const readChunk = async (
      requestsChunk: readonly StoreGetManyRequest<Spec, Params>[],
      offset: number,
    ): Promise<ReadResult[]> => {
      signal?.throwIfAborted();

      const encoded = requestsChunk.map(({ id, params }, index) => {
        const requestIndex = offset + index;
        try {
          return {
            requestIndex,
            value: sql`(${requestIndex}::integer, ${id}::text, ${jsonStringify(params)}::jsonb)`,
          };
        } catch (error) {
          return asError(error);
        }
      });

      const [encodingFailures, queryRequests] = partition(
        encoded,
        (value): value is Error => value instanceof Error,
      );
      if (queryRequests.length === 0) return encodingFailures;

      const values = sql.join(queryRequests.map(({ value }) => value));
      const rows = await (async () => {
        try {
          const batch =
            await sql<RequestRow>`select r.request_index, t.resource_id, t.entry
            from ${sql.id(this.tableNameData.schemaName, this.tableNameData.tableName)} as t
            inner join (values ${values}) as r(request_index, resource_id, params)
              on t.resource_id = r.resource_id
            where ${varyMatchesParamsSql(sql.ref("t.vary"), sql.ref("r.params"))}
              and not ${isExpiredSql(sql.ref("t.expires_at"))}
          `.execute(this.db);
          return batch.rows;
        } catch (failure) {
          signal?.throwIfAborted();
          return asError(failure);
        }
      })();
      if (rows instanceof Error) {
        return encoded.map((value) => (value instanceof Error ? value : rows));
      }

      signal?.throwIfAborted();

      // Every returned row must belong to a slot included in this query.
      const expectedIndices = new Set(
        queryRequests.map(({ requestIndex }) => requestIndex),
      );
      if (rows.some((row) => !expectedIndices.has(row.request_index))) {
        throw new CacheContractError(
          "Postgres returned an unexpected request index",
        );
      }

      const rowsByRequest = groupBy(rows, (row) => row.request_index);

      return encoded.map((value, index): ReadResult => {
        if (value instanceof Error) return value;

        const request = requestsChunk[index]!;
        try {
          // SQL bindings can replace lone surrogates. A different SQL key or
          // persisted ID is a miss, even if Postgres considered it a match.
          return (rowsByRequest[value.requestIndex] ?? []).flatMap((row) => {
            if (row.resource_id !== request.id) return [];

            const entry = this.deserializeEntry(row.entry);
            return entry.id === request.id ? [entry] : [];
          });
        } catch (failure) {
          // One invalid variant invalidates the complete request result.
          return asError(failure);
        }
      });
    };

    // Keep SQL chunks sequential; ordinary failures become slots, allowing
    // later chunks to run without retries or increased concurrency.
    const results: ReadResult[][] = [];
    for (const [batchIndex, requestsChunk] of chunk(
      requests,
      MAX_REQUESTS_PER_GET_MANY_QUERY,
    ).entries()) {
      results.push(
        await readChunk(
          requestsChunk,
          batchIndex * MAX_REQUESTS_PER_GET_MANY_QUERY,
        ),
      );
    }

    // Preserve duplicate slots and misses in the original request order.
    return results.flat() as StoreGetManyResult<Spec, Reqs, Validators, Params>;
  }

  async store(
    entries: readonly StoreEntryInput<Spec, Validators, Params>[],
  ): Promise<readonly StoreEntryResult[]> {
    this.logTrace("storing entries", entries);
    this.maybeStartSweep();
    await this.ensureInitializedPromise;

    // Early return if there are no entries to store
    if (entries.length === 0) {
      this.logTrace("no entries to store, returning early");
      return [];
    }

    // Postgres only allows an ON CONFLICT to affect the same key once per
    // query, so collapse entries that share a slot (id + vary), keeping the
    // newest by birth date. Dropped duplicates report `{}` (they weren't the
    // value compared/stored).
    const deduped = await keepMaxPerGroupCooperatively({
      items: await timeSlicedMap(entries, (it, originalIndex) => ({
        it,
        originalIndex,
      })),
      groupBy: ({ it }) => this.slotKey(it.entry),
      maxBy: ({ it }) => entryUtils.birthDate(it.entry).getTime(),
    });

    // Sort the rows by a deterministic key so that every store() call acquires
    // its row locks in the same global order. Postgres processes a multi-row
    // INSERT's rows in order, locking each conflicting row as it goes, so two
    // concurrent calls whose batches share >= 2 slots in DIFFERENT orders
    // could otherwise deadlock (each holding a row the other is waiting on).
    // With a consistent order, the later call just waits for the earlier one.
    const rows = await timeSlicedSort(
      await timeSlicedMap(deduped, ({ it }) => {
        return {
          resource_id: it.entry.id,
          vary: this.serializeVary(it.entry.vary),
          entry: this.serializeEntry(it.entry),
          expires_at: this.expiresAtSql(it.maxStoreForSeconds),
        };
      }),
      (a, b) =>
        a.resource_id < b.resource_id
          ? -1
          : a.resource_id > b.resource_id
            ? 1
            : a.vary < b.vary
              ? -1
              : a.vary > b.vary
                ? 1
                : 0,
    );
    type OldRow = {
      resource_id: string;
      vary: Readonly<NormalizedVary<Params>>;
    } & StoredEntryForComparison;
    const readOldAndUpsert = (batch: typeof rows) =>
      this.db
        .with("old", (db) =>
          db
            .selectFrom([
              this.tableName,
              // One function call instead of one `entry -> 'key'` per field:
              // Postgres decompresses a large entry again for every `->`.
              sql<StoredEntryForComparison>`jsonb_to_record(${sql.ref("entry")})`.as<"old_entry">(
                sql`old_entry(validators jsonb, "date" text, "initialAge" float8)`,
              ),
            ])
            .where((eb) =>
              eb.or(
                batch.map((row) =>
                  eb.and([
                    eb("resource_id", "=", row.resource_id),
                    eb(
                      "vary",
                      "=",
                      sql<Readonly<NormalizedVary<Params>>>`${row.vary}::jsonb`,
                    ),
                  ]),
                ),
              ),
            )
            // An expired row is not live, so the new entry is compared as
            // "is-new". The upsert below replaces the expired row.
            .where(sql<SqlBool>`not ${isExpiredSql(sql.ref("expires_at"))}`)
            .select([
              "resource_id",
              "vary",
              "old_entry.validators",
              "old_entry.date",
              "old_entry.initialAge",
            ]),
        )
        .with("upsert", (db) =>
          db
            .insertInto(this.tableName)
            .values(batch)
            .onConflict((oc) =>
              oc.columns(["resource_id", "vary"]).doUpdateSet((eb) => ({
                entry: eb.ref("excluded.entry"),
                expires_at: eb.ref("excluded.expires_at"),
              })),
            ),
        )
        .selectFrom("old")
        .selectAll("old");
    const batchSize = 1_000;
    // Keep the one-statement fast path for ordinary small cache writes.
    const oldRows = (await (
      rows.length <= batchSize
        ? readOldAndUpsert(rows).execute()
        : this.db.transaction().execute(async (trx) => {
            const previous: OldRow[] = [];
            // Sort the whole call before batching to preserve global lock order.
            // Each batch reads only its own slots before replacing them.
            for (let start = 0; start < rows.length; start += batchSize) {
              const result = await trx.executeQuery<OldRow>(
                readOldAndUpsert(
                  rows.slice(start, start + batchSize),
                ).compile(),
              );
              previous.push(...result.rows);
            }
            return previous;
          })
    ).catch((error: unknown) => {
      this.logError("failed to store entries", error);
      throw error;
    })) as unknown as readonly OldRow[];
    this.logTrace("stored entries successfully");

    // Comparisons use each batch statement's pre-write snapshot.
    // A concurrent writer may still commit between that snapshot
    // and an upsert, so this metadata remains approximate under same-slot races.
    // Build comparison metadata after the transaction releases its connection.
    const oldBySlot = new Map<string, StoredEntryForComparison>();
    await timeSlicedForEach(oldRows, (row) => {
      oldBySlot.set(this.slotKey({ id: row.resource_id, vary: row.vary }), row);
    });

    // Map back onto the full input order; every input that isn't a winner (a
    // dropped within-call duplicate) is omitted.
    const results = await timeSlicedMap(entries, (): StoreEntryResult => ({}));
    // Each deduped ("winner") entry reports its relationship, keyed back to its
    // original input index.
    await timeSlicedForEach(deduped, ({ it, originalIndex }) => {
      results[originalIndex] = this.#relationshipToExisting(
        it.entry,
        oldBySlot,
      );
    });
    return results;
  }

  /**
   * A canonical key for an entry's slot (resource id + vary). `jsonStringify` is
   * a stable stringify, so the same logical slot always yields the same key
   * regardless of key order or how Postgres returns the `vary` jsonb -- which is
   * what lets us match the read-back `old` rows to inputs in JS.
   */
  private slotKey(entry: {
    id: string;
    vary: Readonly<NormalizedVary<Params>>;
  }): string {
    return jsonStringify([entry.id, entry.vary]);
  }

  /**
   * The SQL value for a new row's `expires_at`. Null when the row never
   * expires. The time comes from the database clock, like the reads' check.
   */
  private expiresAtSql(maxStoreForSeconds: number): RawBuilder<Date | null> {
    if (maxStoreForSeconds > MAX_RECORDED_STORE_FOR_SECONDS) {
      return sql<null>`null::timestamptz`;
    }
    // 0, negative values (even -Infinity) and NaN expire the row at once, as
    // in the other stores. Passing them to make_interval could overflow.
    if (!(maxStoreForSeconds > 0)) {
      return sql<Date>`statement_timestamp()`;
    }
    return sql<Date>`statement_timestamp() + make_interval(secs => ${maxStoreForSeconds}::double precision)`;
  }

  /**
   * Deletes expired rows and resolves with the number deleted. It runs batches
   * of `batchSize` rows while each batch is full, up to `maxBatches` batches,
   * so one sweep can leave expired rows behind for the next. Each batch is its own statement and skips rows that
   * another transaction has locked. Only {@link maybeStartSweep} calls it.
   */
  private async sweepExpiredEntries({
    batchSize,
    maxBatches,
  }: ExpirySweepSettings): Promise<number> {
    await this.ensureInitializedPromise;
    const table = sql.id(
      this.tableNameData.schemaName,
      this.tableNameData.tableName,
    );
    let deleted = 0;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      // `expires_at is not null` lets the planner use the partial index.
      const result = await sql`delete from ${table}
        where (resource_id, vary) in (
          select resource_id, vary from ${table}
          where expires_at is not null and expires_at <= statement_timestamp()
          limit ${batchSize}
          for update skip locked
        )`.execute(this.db);
      const count = Number(result.numAffectedRows ?? 0n);
      deleted += count;
      if (count < batchSize) break;
    }
    this.logTrace("swept expired entries", { deleted });
    return deleted;
  }

  /**
   * Starts a sweep if the sweep is on, this instance has not started one
   * within the sweep interval, and none is running. The caller does not wait
   * for it. A failure is logged, not thrown.
   */
  private maybeStartSweep(): void {
    const settings = this.expirySweep;
    const now = performance.now();
    if (
      settings === false ||
      this.runningSweep !== undefined ||
      now - this.lastSweepStartedAt < settings.intervalMs
    ) {
      return;
    }
    this.lastSweepStartedAt = now;
    const sweep = this.sweepExpiredEntries(settings).then(
      () => undefined,
      (error: unknown) => {
        this.logError("failed to sweep expired entries", error);
      },
    );
    this.runningSweep = sweep;
    this.trackBackgroundTask(
      sweep.finally(() => {
        this.runningSweep = undefined;
      }),
    );
  }

  /** Tracks a promise that never rejects, for {@link close}. */
  private trackBackgroundTask(task: Promise<void>): void {
    this.backgroundTasks.add(task);
    void task.finally(() => this.backgroundTasks.delete(task));
  }

  /**
   * How an incoming entry relates to the slot's pre-call entry. Returns `{}`
   * when the incoming validators are empty; a slot absent from the map is is-new.
   */
  #relationshipToExisting(
    entry: Entry<Spec, Validators, Params>,
    oldBySlot: ReadonlyMap<string, StoredEntryForComparison>,
  ): StoreEntryResult {
    // The old side comes back from jsonb and so is already in JSON-serialized
    // form; normalize the raw in-memory incoming side to match, so both the
    // emptiness check and the comparison agree with the other stores on
    // type-violating values (e.g. `undefined`).
    const newValidators = validatorsAsStored(entry.validators);
    if (Object.keys(newValidators).length === 0) {
      return {};
    }
    const old = oldBySlot.get(this.slotKey(entry));
    if (old === undefined) {
      return { relationshipToExistingStoredData: "is-new" };
    }
    return compareWithStored(newValidators, old);
  }

  async delete(id: Spec["id"]): Promise<void> {
    this.logTrace("deleting entries for id", id);
    await this.ensureInitializedPromise;

    try {
      await this.db
        .deleteFrom(this.tableName)
        .where("resource_id", "=", id)
        .execute();
      this.logTrace("deleted entries for id successfully", id);
    } catch (error) {
      this.logError("failed to delete entries for id", {
        id,
        error,
      });
      throw error;
    }
  }

  async close(): Promise<void> {
    // The caller owns the pool and closes it. We only wait for background
    // work (the sweep and the index build), so it doesn't run on a closed
    // pool. Initialization can still add an index build, so wait for it
    // first, then until no task is left. That work never rejects; failures
    // are already logged.
    this.logInfo("close called; waiting for background work");
    await this.ensureInitializedPromise.catch(() => undefined);
    while (this.backgroundTasks.size > 0) {
      await Promise.all(this.backgroundTasks);
    }
  }

  async [Symbol.asyncDispose]() {
    await this.close();
  }

  private getTableNameData(schemaName: string, tableName: string) {
    if (schemaName.includes(".") || tableName.includes(".")) {
      // kysely gets really confused if we allow dots to be there, it doesn't know how to properly escape them
      // we can use sql.id to bypass that, but it's not accepted by insertInto and createTable,
      // so it forces us to use raw queries for these operations
      // I decided to stick to a simpler solution, since dots in schema/table names are very rare
      throw new Error("schema name and table name cannot include dots");
    }
    return {
      schemaName,
      tableName,
      qualifiedName: `${schemaName}.${tableName}` as CacheTableName,
    };
  }

  // just a convenience getter for qualified cache table name
  private get tableName() {
    return this.tableNameData.qualifiedName;
  }

  /**
   * Initialize the database schema and table if they don't exist.
   * This is called automatically in the constructor.
   *
   * Statements that take a strong table lock (ALTER TABLE, CREATE INDEX) run
   * only when their object is missing, so a normal start takes no such lock.
   * This matters during a rolling deploy: a `create index if not exists` on
   * an existing index still takes a SHARE lock first, which would queue
   * behind another process's concurrent index build and stall every write.
   * Each statement may wait at most {@link INIT_LOCK_TIMEOUT} for a lock; on a
   * timeout, initialization retries.
   */
  private async ensureInitialized() {
    this.logTrace("initializing database schema and table");
    try {
      let tableExisted: boolean | undefined;
      for (let attempt = 1; tableExisted === undefined; attempt += 1) {
        try {
          tableExisted = await this.db
            .transaction()
            .execute(async (tx) => this.initializeInTransaction(tx));
        } catch (error) {
          if (
            attempt >= INIT_MAX_ATTEMPTS ||
            (error as { code?: unknown } | null)?.code !== LOCK_NOT_AVAILABLE
          ) {
            throw error;
          }
          this.logWarn(
            "initialization timed out waiting for a lock; retrying",
            {
              attempt,
            },
          );
          await new Promise((resolve) =>
            setTimeout(resolve, INIT_RETRY_DELAY_MS),
          );
        }
      }
      if (tableExisted) {
        this.trackBackgroundTask(this.ensureExpiresAtIndex());
      }
      this.logInfo("database schema and table initialized successfully");
    } catch (error) {
      this.logError("failed to initialize database schema and table", error);
      throw error;
    }
  }

  /** Resolves with whether the table existed before this transaction. */
  private async initializeInTransaction(
    tx: Kysely<CacheTables<Spec, Validators, Params>>,
  ): Promise<boolean> {
    await sql`set local lock_timeout = ${sql.lit(INIT_LOCK_TIMEOUT)}`.execute(
      tx,
    );
    // Serialize initialization of this table across processes, so each one
    // checks for the column and indexes only after earlier initializations
    // have committed. Without this, two processes can both see the column
    // missing; the second one's ALTER TABLE then waits for the first one's
    // concurrent index build, while that build waits for the second one's
    // transaction: a deadlock.
    await sql`select pg_advisory_xact_lock(hashtext(${"@zingage/cache:init:"} || ${this.qualifiedNameSql(this.tableNameData.tableName)}))`.execute(
      tx,
    );
    await tx.schema
      .createSchema(this.tableNameData.schemaName)
      .ifNotExists()
      .execute();

    const table = sql.id(
      this.tableNameData.schemaName,
      this.tableNameData.tableName,
    );
    const tableExisted = await this.relationExists(
      tx,
      this.tableNameData.tableName,
    );

    if (!tableExisted) {
      await tx.schema
        .createTable(this.tableName)
        .ifNotExists()
        .addColumn("resource_id", "text", (col) => col.notNull())
        .addColumn("vary", "jsonb", (col) => col.notNull())
        .addColumn("entry", "jsonb", (col) => col.notNull())
        .addColumn("expires_at", "timestamptz")
        .addPrimaryKeyConstraint(`${this.tableNameData.tableName}_pkey`, [
          "resource_id",
          "vary",
        ])
        .execute();
    } else {
      // Tables created by older versions lack `expires_at`. Old rows get
      // null, so they never expire. `if not exists` covers two processes
      // that start at the same time.
      const { rows: expiresAtColumn } = await sql`
        select 1 from information_schema.columns
        where table_schema = ${this.tableNameData.schemaName}
          and table_name = ${this.tableNameData.tableName}
          and column_name = 'expires_at'
      `.execute(tx);
      if (expiresAtColumn.length === 0) {
        await sql`alter table ${table}
          add column if not exists expires_at timestamptz`.execute(tx);
      }
    }

    // I was wondering whether to use the default jsonb_ops index or jsonb_path_ops index.
    // The second one should be faster for containment queries, but the documentation says:
    //    "A disadvantage of the jsonb_path_ops approach is that it produces no index entries
    //    for JSON structures not containing any values, such as {"a": {}}.
    //    If a search for documents containing such a structure is requested, it will require a full-index scan,
    //    which is quite slow. jsonb_path_ops is therefore ill-suited for applications that often perform such searches."
    // Seeing as we'll have empty vary values very often, I decided to use the default jsonb_ops index.
    // We can come back to this and add a special handling for empty vary values if we need the performance boost.
    if (!(await this.relationExists(tx, this.varyIndexName))) {
      await tx.schema
        .createIndex(this.varyIndexName)
        .ifNotExists()
        .on(this.tableName)
        .using("gin")
        .column("vary")
        .execute();
    }

    // A new table is empty, so building the expiry index here is cheap. On
    // an existing table, a plain CREATE INDEX would block writes while it
    // builds, so ensureExpiresAtIndex builds it CONCURRENTLY afterwards.
    if (!tableExisted) {
      await sql`create index if not exists ${sql.id(this.expiresAtIndexName)}
        on ${table} (expires_at) where expires_at is not null`.execute(tx);
    }
    return tableExisted;
  }

  /**
   * The GIN index on `vary`. Kysely creates it from the name
   * `"<schema>.<table>_vary_idx"` without splitting off the schema, so the
   * index's actual name (in the table's schema) contains the dot. Existing
   * tables have this name, so we keep it.
   */
  private get varyIndexName() {
    return `${this.tableName}_vary_idx`;
  }

  /** The partial index on `expires_at` that the sweep uses. */
  private get expiresAtIndexName() {
    return `${this.tableNameData.tableName}_expires_at_idx`;
  }

  /**
   * The SQL text `"schema"."name"` for a relation in the store's schema.
   * Postgres quotes both parts (`format('%I')`), and both are bound
   * parameters. We can't use `sql.id` here: it makes an identifier, but
   * `to_regclass` takes text.
   */
  private qualifiedNameSql(name: string): RawBuilder<string> {
    return sql<string>`format('%I.%I', ${this.tableNameData.schemaName}::text, ${name}::text)`;
  }

  /** The relation's oid, or null when it does not exist. */
  private regclassSql(name: string): RawBuilder<unknown> {
    return sql`to_regclass(${this.qualifiedNameSql(name)})`;
  }

  /** Whether a table or index with this name exists in the store's schema. */
  private async relationExists(
    db: Kysely<CacheTables<Spec, Validators, Params>>,
    name: string,
  ): Promise<boolean> {
    const { rows } = await sql<{
      exists: boolean;
    }>`select ${this.regclassSql(name)} is not null as exists`.execute(db);
    return rows[0]!.exists;
  }

  /** Whether the expiry index is missing, invalid (a failed or running build) or valid. */
  private async expiresAtIndexState(
    db: Kysely<CacheTables<Spec, Validators, Params>>,
  ): Promise<"missing" | "invalid" | "valid"> {
    const { rows } = await sql<{ indisvalid: boolean }>`
      select indisvalid from pg_index
      where indexrelid = ${this.regclassSql(this.expiresAtIndexName)}
    `.execute(db);
    if (rows.length === 0) return "missing";
    return rows[0]!.indisvalid ? "valid" : "invalid";
  }

  /**
   * Makes sure an existing table has a valid expiry index, without blocking
   * writes. Initialization does not wait for it; until the index is valid,
   * sweeps scan the table. A failure is logged, not thrown.
   *
   * A session-level advisory lock lets only one process build or repair the
   * index at a time; a process that does not get the lock leaves the work to
   * the one that has it. A failed or cut-off CONCURRENTLY build leaves an
   * invalid index, which `if not exists` would skip, so we drop it and build
   * again, unless Postgres reports a build in progress on the table (for
   * example, one that a migration runs).
   */
  private async ensureExpiresAtIndex(): Promise<void> {
    const index = this.expiresAtIndexName;
    try {
      if ((await this.expiresAtIndexState(this.db)) === "valid") return;

      // Advisory locks belong to a connection, so hold one connection for
      // the lock, the build and the unlock.
      await this.db.connection().execute(async (conn) => {
        const lockKey = sql`hashtext(${"@zingage/cache:expires_at_idx:"} || ${this.qualifiedNameSql(index)})`;
        const { rows } = await sql<{ locked: boolean }>`
          select pg_try_advisory_lock(${lockKey}) as locked
        `.execute(conn);
        if (!rows[0]!.locked) {
          this.logInfo("another process is building the expires_at index", {
            index,
          });
          return;
        }
        try {
          const state = await this.expiresAtIndexState(conn);
          if (state === "valid") return;
          if (state === "invalid") {
            const { rows: building } = await sql`
              select 1 from pg_stat_progress_create_index
              where relid = ${this.regclassSql(this.tableNameData.tableName)}
            `.execute(conn);
            if (building.length > 0) {
              this.logInfo("an expires_at index build is already running", {
                index,
              });
              return;
            }
            this.logWarn("dropping invalid expires_at index to rebuild it", {
              index,
            });
            await sql`drop index concurrently if exists ${sql.id(this.tableNameData.schemaName, index)}`.execute(
              conn,
            );
          }
          this.logInfo("building expires_at index concurrently", { index });
          // CONCURRENTLY cannot run inside a transaction block.
          await sql`create index concurrently if not exists ${sql.id(index)}
            on ${sql.id(this.tableNameData.schemaName, this.tableNameData.tableName)} (expires_at)
            where expires_at is not null`.execute(conn);
          this.logInfo("built expires_at index", { index });
        } finally {
          await sql`select pg_advisory_unlock(${lockKey})`.execute(conn);
        }
      });
    } catch (error) {
      this.logError("failed to build expires_at index", { index, error });
    }
  }

  private serializeEntry(entry: Entry<Spec, Validators, Params>) {
    return jsonStringify(entry) satisfies
      | JsonOf<Jsonify<Entry<Spec, Validators, Params>>>
      | undefined as JsonOf<
      JsonifiedEntry<SpecForId<Spec, Spec["id"]>, Validators, Params>
    >;
  }

  private serializeVary(
    vary: NormalizedVary<Params>,
  ): JsonOf<NormalizedVary<Params>> {
    // NormalizedVary is a legal Json
    return jsonStringify(vary) satisfies
      | JsonOf<Jsonify<NormalizedVary<Params>>>
      | undefined as JsonOf<NormalizedVary<Params>>;
  }

  private deserializeEntry<Id extends Spec["id"]>(
    entry: TableEntry<Spec, Validators, Params, Id>,
  ): EntryForId<Spec, Validators, Params, Id> {
    const _ = entry satisfies JsonifiedEntry<
      SpecForId<Spec, Id>,
      Validators,
      Params
    > as unknown as JsonifiedEntry<
      PostgresStoreCompatibleSpec,
      AnyValidators,
      AnyParams
    >;

    const date = parseDateString(
      _.date satisfies string as unknown as DateString,
    );
    if (!Number.isFinite(date.getTime())) {
      throw new Error("Invalid cached entry date");
    }
    return {
      id: _.id,
      content: _.content,
      vary: _.vary satisfies Vary<AnyParams> as NormalizedVary<Params>,
      validators: _.validators satisfies AnyValidators as Partial<Validators>,
      directives: restoreInfinityInDirectives(_.directives),
      initialAge: _.initialAge,
      date,
    } satisfies Entry<
      PostgresStoreCompatibleSpec,
      Validators,
      Params
    > as EntryForId<Spec, Validators, Params, Id>;
  }
}
