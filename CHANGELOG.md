# Changelog

Dates below are npm publication dates (UTC). Versions 5.0.0 and 4.0.0 are
unreleased.

## 5.0.0 — Unreleased

### Breaking changes

- An option that `@zingage/scheduling` rejects, such as `maxBatchSize: 0` or
  `maxConcurrentProducerCalls: 1.5`, throws its `SCHEDULING_INVALID_ARGUMENT`
  error. To read the errors of `@zingage/scheduling` by type, add
  `schedulingErrorVocabulary` from `@zingage/scheduling` to your
  `makeErrorHelpers` call.
- The package no longer exports `collapsedTaskCreator`. Import
  `wrapWithTaskCollapsing` from `@zingage/scheduling` instead. It has the same
  semantics. It rejects with a `SCHEDULING_KEY_ALREADY_STARTING` error when its task
  creator synchronously calls it again with the same key, instead of
  recursing without end. For collapsing with cancellation, use
  `CollapsedTaskCreator` from `@zingage/scheduling`.
- Stores declare exactly one read capability: `get` or `getMany`. Read through
  a Cache, which adapts to either kind of Store. The package no longer exports
  `naiveGetMany`, because a Store no longer needs a fallback `getMany`.
- `Cache.get` and `Cache.getMany` join automatic accumulation by default, so
  reads from many calls share Store calls, and the batch limit can split a
  `getMany` set. Pass `{ autoBatch: false }` to either method to skip the
  accumulation wait. The batch limit still splits a large set, and a Store
  call with room also takes other callers' waiting reads along.
- `Cache.getMany` returns positional results containing successes or
  `Error` values. Handle each slot or use `throwIfAnyError` to reject partial
  failure.
- `onlyIfCached` (added in 3.9.0) is now an option of the clients' `get` and
  `getMany`. A cache read failure under `getMany` fills only the slots of the
  failed requests with the Error. Before, the bulk wrapper rejected the whole
  call. These requests publish a `cache-read-error` fetch message.
- Replace `batchReads` with `readBatching`, which configures automatic
  accumulation for `Cache.get`.
- `wrapProducer` and `wrapHashedInputProducer` return clients with `get`,
  `getMany`, and `close`, replacing callable wrappers. Declare exactly one
  top-level capability, `produce` or `produceMany`, in the options object.
  Replace `wrapBulkProducer` and `wrapBulkHashedInputProducer` with these
  factories; move typed hashed-input descriptors into the capability field.
  The clients keep `close({ signal })`, `[Symbol.asyncDispose]()` and
  `disposeTimeoutMs` from 4.0.0.
- Rename the `@zingage/cache:read-batch` diagnostics channel to
  `@zingage/cache:read-store`, with exports `CACHE_READ_STORE_CHANNEL_NAME`,
  `cacheReadStoreChannel`, and `CacheReadStoreMessage`. No aliases are provided.
- Remove the `RequestPairedProducer` type export. Nothing in the package
  accepted it. Type a producer with `ResourceTypeProducer` or
  `CoveringProducer` instead.
- Remove the `CacheReadFound` and `CacheReadFoundWithEntry` type exports. Use
  `CacheReadMessage["found"]` instead.
- Remove the `CacheReadOutcome` type export. Use the `found` and `vary` fields
  of `CacheReadMessage` instead.
- Replace the produce message's `collapsedCallerCount` with
  `collapsedRequestCount`: the requests that rode the invocation's tasks
  instead of starting producer work. A lone request reports 0, not 1. Bulk
  producers now collapse per request, so the count stays meaningful when one
  invocation serves several callers.
- Remove `Cache.emitter` and its `store` event. Observe Store writes through
  `cacheStoreEntryChannel`.
- Close producer clients before their shared Cache, then close externally
  owned dependencies. `close()` drains accepted work without an implicit
  timeout; applications own their shutdown deadline.

### Features and fixes

- Use the public `@zingage/scheduling` package for cooperative processing and
  stable sorting. The default processing budget is now 4 ms instead of 8 ms.

- Separate Store-read and producer queues automatically batch bulk-capable
  operations. The default maximum batch size is 100 for Store reads and 20
  for producers. By default, batches run concurrently, with no limit.
  Single-only capabilities dispatch promptly. Wrapper calls can skip the Store
  and the producer accumulation wait independently with `autoBatch` options.
  The batch limit applies to every Store and producer call, so a call with
  `autoBatch: false` is not guaranteed to be one invocation, and its
  invocation takes other callers' waiting work along while it has room, even
  before the schedule of that work runs. A wrapped `getMany` with `autoBatch.producer: false` sends each
  request's producer work as soon as that request's cache read settles. It
  does not wait for the whole set.
- Batching, sharing and call limits are built on the dispatcher of
  `@zingage/scheduling` (`createDispatcher`, `Sharing`, `ConcurrencyLimit`).
  A batched Store or producer call now starts in a microtask after its work
  becomes ready, not synchronously inside the schedule callback or `close()`.
  With `preserveAsyncContext`, every Store or producer call of one
  accumulation runs in the async context of the request that opened the
  accumulation, also when `close()` starts the call. Queue waits in
  diagnostics are measured times, so a call that nothing held back reports
  a wait close to zero, not exactly zero. Work that is submitted after
  `close()` no longer logs a warning.
- A Store read call receives an `AbortSignal` that aborts when the signal of
  every read in the call has aborted, also for an automatic batch. So the
  Store call can stop only when no caller wants its result any more, and the
  `read-store` message then reports `cancelled`. When every read carries the
  same signal, the Store gets that signal itself. A Store call with a read
  that has no signal gets no signal and always completes. Before, only a
  read with `autoBatch: false` passed its signal to the Store.
- A package contract violation in one producer result slot, or in one
  `bulkProducerByIdType` slice, rejects only the callers of the affected
  requests. Automatic batching merges unrelated callers into one invocation,
  so failing all of them would fail valid requests. `produce` diagnostics
  count these slots in `failedRequestCount`, and the invocation's `outcome`
  stays `"success"`. A wrong result count for the whole invocation still
  rejects every caller.
- `maxConcurrentStoreReads` (Cache) and `maxConcurrentProducerCalls`
  (producer clients) limit the Store read calls and the producer calls that
  run at one time, for single and bulk capabilities. Work that waits for a
  slot stays queued: other requests can join it, it can be cancelled, the
  call that gets the slot takes the work that waits then, up to the
  batch limit, and the wait counts as queue time in diagnostics.
- The sharing window of `collapseOverlappingRequestsTime` now runs from the
  start of the producer call, not from the request that queued the work.
  Work that still waits, in a batch or for a slot, can always be joined.
- Per-call `joinInFlight: false` keeps a wrapped read from joining a producer
  call that has already started, for reads that must see a change the caller
  just made. The call's own requests with the same key still join the work
  that the call started.
- A wrapped `get` no longer runs through `getMany`: it runs the same per-slot
  steps for its one request, without the per-call arrays.
- `Cache.get` and `Cache.getMany` also find the resources of every
  `Cache.store` call whose write has not settled. Before, only the producer
  client that started a write found it, so a second client over the same
  cache could run its producer again. Every read still reaches the Store.
  `Cache.store` settles after its resources leave the pending set.
- Compatible pending requests share producer work across calls. Producers
  receive original parameters; normalized parameters determine compatibility.
- Postgres and SQLite preserve successful request slots when another request
  or SQL chunk fails, and continue later chunks without retrying failed ones.
- Diagnostics distinguish logical duration, queue wait, and physical work;
  producer messages include `failedRequestCount` and Store-read messages
  identify automatic batching.
- **Potential issue: a call can take other callers' waiting work.** A Store or
  producer call that has room also takes work that waits in the same queue,
  even if the schedule of that work has not run. So queued work can leave
  earlier than `batchScheduleFn` suggests, a call with `autoBatch: false` can
  share its invocation (and a whole-call failure) with unrelated callers, and
  its diagnostics can report `autoBatched: true`. No option turns this off.
  See [the README](README.md#potential-issue-a-call-can-take-other-callers-waiting-work).
- Client and Cache shutdown drain accepted reads, production, background
  refreshes, and persistence before cleanup.

See the [migration guide](README.md#migrating-from-v3-or-v4),
[Store implementation guide](docs/implementing-a-store.md), and
[v5 design](docs/plans/2026-11-06-cache-v5-api.md) for details.
Storage formats and database schemas are unchanged from 3.9.0. An upgrade from
3.5.0 or earlier adds the `expires_at` column and its index (see 3.6.0).

## 4.0.0 — Unreleased

### Breaking changes

- The package needs Node 26 or later. Before, it needed Node 24.3.
- `@zingage/errors` 2.2.1 or later is a new peer dependency. The new dependency
  `@zingage/scheduling` needs it.
- `Cache.close()` waits for every read, write and delete that the cache
  accepted, and then closes the store. Before, it closed the store at once.
  Repeated calls return the same result.
- `Cache.close()` and `SqliteStore.close()` take no timeout, and
  `[Symbol.asyncDispose]()` no longer adds one of 60 seconds. To bound a
  shutdown, race the returned promise against your own deadline.
- A `Store` must have `close()`. `[Symbol.asyncDispose]` is optional, and a
  `Cache` no longer calls it. Add `close()` to a custom store that only has
  `[Symbol.asyncDispose]`.
- Producers receive a second argument, `{ signal }` (`ProducerCallOptions`).
  Check a producer function that already has an optional second parameter, and
  a test that compares all of a mock producer's arguments, because both now
  receive this object. A direct call to a producer that `producerByIdType` or
  `bulkProducerByIdType` built must pass this argument too.
- The type of a wrapped producer has `close` and `[Symbol.asyncDispose]`. A
  plain function, such as a test double, no longer satisfies it.
- A container that disposes values with `[Symbol.asyncDispose]` now closes the
  wrapped producers it holds. Calls to a closed wrapper reject.

### Features and fixes

- The functions that the four producer wrappers return have `close()`. It
  rejects new calls, and waits for the accepted ones and for their producer
  calls, background refreshes and cache writes. Close them before their cache.
- `close({ signal })` limits the wait for producers. When the signal aborts,
  waiting producer calls never start, running calls are cut off, their late
  results are dropped, and `close()` rejects with the signal's reason. It still
  waits for cache reads and writes.
- The functions also have `[Symbol.asyncDispose]()`, which calls `close()` with
  a signal that aborts after `disposeTimeoutMs`. This new wrapper option
  defaults to 20 seconds, and `Infinity` disables the deadline.
- `PostgresStore` has `close()`. It waits for the expiry sweep and the index
  build, and leaves the pool open.
- `SqliteStore.close()` waits for all accepted work. Before, it abandoned the
  tasks that still ran after 30 seconds.

## 3.9.0 — 2026-12-22

- Add the `onlyIfCached` call option, which answers a call only from the cache
  and returns `undefined` for a miss.
- Report the consumer directives on `fetch` and `produce` messages, the served
  entry's `age` on cache-served `fetch` messages, and
  `ageOfExistingStoredData` on `store-entry` messages.

## 3.8.0 — 2026-12-10

- Add the `staleCeiling` Cache option, which caps stale reuse per resource.

## 3.7.0 — 2026-12-09

- **Behavior change:** an entry is stale once its age reaches `freshUntilAge`,
  and the `maxStale` windows exclude their end.

## 3.6.0 — 2026-12-09

- `PostgresStore` honors `storeFor`: it records each row's expiry time, never
  returns expired rows, and deletes them with a throttled sweep. Initialization
  adds an `expires_at` column and a partial index to an existing table.

## 3.5.0 — 2026-12-09

- Do not pass entries that can never be served to the Store.
- Let a producer fail the requested resource and still store its supplemental
  resources, with `FailedPrimaryProducerResult`.

## 3.4.0 — 2026-11-07

- Add logical read latency and physical Store-operation diagnostics, including
  request counts, failures, dispatch duration, and queue wait.

## 3.3.0 — 2026-11-06

- Add `onStore` to producer wrappers so callers can observe and await foreground
  persistence.
- Allow per-request `Error` results from `Store.getMany`.
- Treat pending Store writes as cache hits in ordinary and hashed-input
  producer wrappers, avoiding duplicate production while persistence runs.

## 3.2.0 — 2026-11-06

- Yield cooperatively during large bulk operations and split large writes
  into bounded batches to improve event-loop responsiveness.
- Preserve change-detection results while processing writes in batches.
- Clarify mutation visibility, overlapping mutation ordering, and Store
  shutdown behavior.

## 3.1.0 — 2026-11-03

- Add configurable automatic Cache read batching with `batchReads`, enabled
  by default and backed by DataLoader.
- Batch Postgres reads into queries of up to 1,000 IDs and apply variant
  filtering in SQL.
- Require exact SQL ID matches to avoid Unicode collision hits; fix SQLite
  bulk lookup of lone-surrogate IDs.
- Preserve reader context during forced batch dispatch and avoid argument
  spread limits when flattening large Postgres results.

## 3.0.1 — 2026-08-18

- Declare `debug` as a runtime dependency.
- Correct published package contents and dependency declarations, excluding
  compiled tests and keeping `tagged-tag` development-only.
- Type Postgres pools with Kysely's `PostgresPool`, avoiding a consumer
  requirement for `@types/pg`.

## 3.0.0 — 2026-08-04

- **Breaking:** include variant information in read/fetch diagnostics and adopt
  readonly-first request types.
- Export additional public types.

## 2.0.1 — 2026-07-31

- Export `PostgresStoreCompatibleSpec` and `JSONWithUndefined`.

## 2.0.0 — 2026-07-30

- **Breaking:** introduce a resource-type registry, derived resource specs,
  redesigned diagnostics, and one Cache options object with ID validation.
- **Breaking:** producer wrappers take one producer function with the Cache
  supplied in their options. Add resource-type-aware producer builders and
  explicit coverage for producers supporting a subset of resource types.
- **Breaking:** rename computing producers to hashed-input producers and
  provide cache-independent hashing producer descriptors.
- Harden producer guard classification, synchronous error handling, result
  counts, and shutdown. Preserve directives and supplemental-resource support
  in hashed-input wrappers.

## 1.6.0 — 2026-07-27

- Report Store entry change-detection results and relationships, with public
  result types and Store-entry diagnostics.
- Improve in-call deduplication, JSON validation, and Postgres upsert ordering.
- Expose typed diagnostics-channel unsubscription and public channel APIs.

## 1.4.0 — 2026-06-25

- Add computing producer wrappers for caching by hashed input, including bulk
  production and input-keyed supplemental resources.
- Support infinite freshness values through JSON-based Stores; reject or
  drop invalid directive values during normalization.
- Add RedisStore scaffolding.

## 1.3.0 — 2026-05-16

- Add `SqliteStore`, including worker-backed reads and writes.
- Support caches whose content type depends on the resource ID.

## 1.2.0 — 2026-05-01

- Add `AbortSignal` support.

## 1.1.0 — 2026-02-10

- Integrate cache lifecycle with asynchronous disposal.
- Fix published type compatibility.

## 1.0.1 — 2026-01-15

- Fix Postgres writes containing duplicate entries and update published file
  selection.

## 1.0.0 — 2026-01-15

- Initial release.
