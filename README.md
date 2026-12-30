# cache

## Install

The package needs Node.js 26 or later. Install its required peer dependency, `@zingage/errors`, with it:

```sh
npm install @zingage/cache @zingage/errors
```

## Package Contents

This package provides a class, [`Cache`](./src/cache/Cache.ts), that implements caching using a model inspired by [HTTP's](https://datatracker.ietf.org/doc/html/rfc9111). The HTTP model is already incredibly powerful, and this class generalizes and extends it further in some ways.

Even though this package borrows ideas from HTTP, it can be used to cache any kind of data from any source, not just HTTP responses. Its implementation assumes no HTTP particulars (like specific header formats).

Still, you must understand a number of concepts from HTTP's caching model in order to use this package effectively. Those are explained in ["Caching Model"](./docs/caching-model.md). Please read that, or many of the names and APIs in this package won't make sense.

### Backing stores

The `Cache` class can only function with a "backing store" that actually holds the cache's entries. There is a common `Store` interface (see the [types file](./src/types/07_Store.ts)) that all stores must implement. We currently have three backing stores, one that [holds items in memory](./src/stores/MemoryStore/MemoryStore.ts); one that [stores items in Postgres](./src/stores/PostgresStore/PostgresStore.ts); and one that [uses Sqlite](./src/stores/SqliteStore/SqliteStore.ts).

Note that not all backing stores will be able to store all kinds of data, although it's recommended that general-purpose stores be able to store any data that's JSON-serializable. Store implementations can communicate the type of data they support by adding a constraint on their first type parameter, e.g., a store with the signature `class MyStore<Spec extends CacheSpec<string, string[]>, ...>` is indicating that it can only store string arrays. Trying to use a store with a `Cache` instance parameterized for entries of different types will yield a type error.

Stores never see resource-type names or classification (below); those are entirely a `Cache` concern, so any `Store` implementation works unchanged.

### The resource-type registry

Every `Cache` is built over a **resource-type registry** ([`ResourceTypes`](./src/types/00_ResourceTypes.ts)): a record naming each _kind_ of resource the cache can hold, pairing a runtime classifier for that kind's id sub-space (`matches`) with its content type (a type-level phantom). `Cache` takes a single options bag; `store`, `name` and `resourceTypes` are all required:

```ts
const storiesResourceTypes = {
  story: resourceType<Story>()({ matches: idStartsWith("story:") }),
  collection: resourceType<Story[]>()({ matches: idStartsWith("collection:") }),
} satisfies ResourceTypes;

const cache = new Cache({
  store: store,
  name: "stories", // names this cache instance in every diagnostics message
  resourceTypes: storiesResourceTypes,
});
```

The registry's `matches` guards must **partition the id space**: for every id the cache will ever see (requests, primary results, supplemental results, deletes), exactly one entry must match. `cache.classify(id)` evaluates _every_ guard: zero matches throws `UnclassifiableIdError`, two or more throws `AmbiguousResourceTypeError` — fail loud over first-match-wins, so a registry overlap is caught the first time it occurs. Classification runs on every `get`/`getMany` request id, every stored entry id (primary _and_ supplemental, all validated before anything persists — a producer minting a malformed id can't write a permanently unreadable row), and every `delete` id. Guards should be cheap (prefix checks preferred); ids must carry their type in-band: **an id must be classifiable by inspection**.

A cache with exactly **one** resource type doesn't have to name it — `singleTypeCacheOptions` builds the whole options bag, naming the type after the cache (override with `resourceTypeName`):

```ts
const cache = new Cache(
  singleTypeCacheOptions<TicketSchema>()({
    store,
    name: "zendesk_ticket_schemas",
  }),
);
```

By default its sole type accepts every id, so classification never fails and the id space is `string`. Spread the result to set anything else `CacheOptions` accepts. The one thing it gives up is precision of the resource-type _name_: `classify()` returns `string` rather than a literal, which is the point of not having to pick one.

To narrow the id space below `string` — template-literal or branded ids flowing through to every request, producer, and entry type — pass a **real guard** as `validateId`:

```ts
const cache = new Cache(
  singleTypeCacheOptions<TicketSchema>()({
    store,
    name: "zendesk_ticket_schemas",
    validateId: idStartsWith("zendesk-ticket-schema:"),
  }),
);
```

`validateId` is _required_ as soon as the id space is narrower than `string`, so a narrowed id type always has a runtime check behind it — naming a narrow `Id` by explicit type argument without supplying the guard is a compile error. The store needs no type argument to earn the narrowing: `Id` comes from the guard alone, and the store is only checked for coverage (see below).

Writing the one-entry registry out by hand stays equivalent, and is the better choice when you also want the literal resource-type name:

```ts
const cache = new Cache({
  store,
  name: "zendesk_ticket_schemas",
  resourceTypes: {
    ticket_schema: resourceType<TicketSchema>()({
      matches: idStartsWith("zendesk-ticket-schema:"),
    }),
  },
});
```

### The store may support more types than the cache

`Store` is invariant in its `Spec` — `Spec` appears both in `store()`/`delete()`'s parameters and in `get()`/`getMany()`'s return types — so a `Store<Wide>` is not assignable to a `Store<Narrow>`, even though for any id the narrow cache actually asks for, the wide store returns exactly the same thing. Since most stores are general-purpose, requiring an exact match would mean re-instantiating them with artificially narrowed type arguments.

So the cache doesn't require a match: it captures the store's own spec and only checks that it **covers** the registry. A general-purpose store just works, with no type arguments and no narrowing:

```ts
const store = new MemoryStore<SpecOf<typeof everyResourceTypeWeHave>>();
const cache = new Cache({
  store,
  name: "stories",
  resourceTypes: storiesResourceTypes,
});
```

A store that does _not_ cover the registry is still rejected, so this convenience can't silently accept a store that would fail at runtime on an id it doesn't handle. The same rule applies to `singleTypeCacheOptions`, so one general-purpose store can back several single-type caches:

```ts
const store = new MemoryStore<SpecOf<typeof everyResourceTypeWeHave>>();
const tickets = new Cache(
  singleTypeCacheOptions<TicketSchema>()({
    store,
    name: "zendesk_ticket_schemas",
    validateId: idStartsWith("zendesk-ticket-schema:"),
  }),
);
```

Nothing about the wider store leaks into the narrow cache: `tickets` still accepts only `zendesk-ticket-schema:` ids and still returns `TicketSchema`, not the store's content union.

### Per-id content typing (heterogeneous caches)

The cache's [`CacheSpec`](./src/types/00_CacheSpec.ts) union — which pairs each `id` type with the corresponding `content` type — is **derived from the registry** via `SpecOf`, so the two can never drift:

```ts
type StoriesCacheSpec = SpecOf<typeof storiesResourceTypes>;
// = CacheSpec<`story:${string}`, Story> | CacheSpec<`collection:${string}`, Story[]>

// Per-id content narrowing on read:
const storyRes = await cache.get({ id: "story:1", params: {}, directives: {} });
//    storyRes.usable?.content has type `Story | undefined`
const collRes = await cache.get({
  id: "collection:top",
  params: {},
  directives: {},
});
//    collRes.usable?.content has type `Story[] | undefined`

// The (id, content) pair is also enforced on write:
await cache.store([
  { id: "story:1", content: aStory, directives: { freshUntilAge: 60 } }, // ok
  {
    id: "collection:top",
    content: [story1, story2],
    directives: { freshUntilAge: 60 },
  }, // ok
  // @ts-expect-error -- can't store a Story[] under a story:* id
  { id: "story:bad", content: [story1], directives: { freshUntilAge: 60 } },
]);
```

This is particularly useful when a producer that fetches a collection wants to additionally cache each individual entry (via `supplementalResources`), so that point lookups for each entry by id can also be served by the same cache.

### Read capabilities and batching

Without batching, each `cache.get()` makes its own Store call. For `PostgresStore`, that is one query, and one pool connection, per call. Code that fans out one lookup per id, such as a producer client called for each id in a list, therefore runs N queries for N ids. Batching gathers those lookups into one `getMany` call.

A Store declares exactly one read primitive. MemoryStore implements `get(request)`. PostgresStore and SqliteStore implement `getMany(requests)`.
Read through a Cache. The Cache adapts to either primitive, and it publishes diagnostics for each Store read.

`cache.get()` reads one request, and `cache.getMany()` reads a known set. With a bulk-capable Store, both join the automatic accumulation by default: each request of a `getMany()` call queues as if it were its own `get()` call. Pass `{ autoBatch: false }` to either method to skip the accumulation wait: the call's reads are then ready for a Store call at once. Both accept `{ signal }`. Single-only stores dispatch every read promptly.
Configure the accumulation scheduler with `readBatching`. Its maximum batch size, 100 by default, limits every Store call, also for reads with `autoBatch: false`. Each batch is its own concurrent Store call. Dispatch runs after Promise continuations.
`maxConcurrentStoreReads` limits the Store read calls that run at one time. Reads that wait for a slot stay queued and can still be cancelled. The call that gets a slot takes the reads that wait then, up to the batch limit, so a busy Store gets fuller batches, not more calls. Reads with `autoBatch: false` wait for a slot too.

```ts
const cache = new Cache({
  store,
  name: "visits",
  resourceTypes: visitsResourceTypes,
  readBatching: { maxBatchSize: 100, batchScheduleFn: setImmediate },
});
const lookups = await Promise.all(
  requests.map((request) => cache.get(request)),
);
const partial = await cache.getMany(requests);
const complete = throwIfAnyError(partial);
const withoutTheWait = await cache.getMany(requests, { autoBatch: false });
```

- **Requests share one Store call, never one result.** Each `get()` still classifies its own id, evaluates freshness at its own `now`, selects its own entry, and publishes its own `read` message. So a batched `get()` that succeeds returns what an unbatched one returns. Accumulation never caches or shares results, even for identical requests.
- **Scheduling is configurable.** `batchScheduleFn` receives a dispatch callback and must invoke it in the immediate future; for example, pass `setImmediate` to gather reads until the next check phase. A full batch also waits for the callback. Reads can leave earlier only in a Store call that starts for other reads and has room.
- **The Store call runs in one caller's async context.** With the default scheduler, the Store calls of one accumulation run in the async context (for example, `AsyncLocalStorage` stores and the active tracing span) of the `get()` that opened the accumulation. So the query's span appears in that caller's trace only. `preserveAsyncContext` does the same for a custom scheduler that runs its callback from an unrelated context. It also keeps that context for a Store call that `close()` starts early. Reads with `autoBatch: false` go to the Store in the async context of the first such read of the turn.
- **One request's input can fail other requests.** For example, Postgres rejects a statement that binds an id with U+0000. When the whole Store call fails, every slot in it receives that Error, including other callers' requests.

`getMany(requests, { autoBatch: false })` makes the supplied known set ready for the Store's bulk primitive at once. It changes only the wait: the batch limit still splits a large set into several Store calls, and a Store call with room also takes other callers' waiting reads along, even if their schedule has not run. It does not force individual reads. `get(request, { autoBatch: false })` does the same for one request.

#### Potential issue: a call can take other callers' waiting work

When a Store or producer call starts and its batch has room, it fills that room with other work that waits in the same queue, even if the schedule of that work has not run. This makes fewer calls, but it has side effects:

- **Work can leave before its own schedule runs.** `batchScheduleFn` sets when waiting work becomes ready by itself. It is not a promise that the work waits that long, so do not rely on it to gather a complete set or to delay calls. (With a concurrency limit, work can also wait longer.)
- **A direct call is not isolated.** A call with `autoBatch: false` can include requests from unrelated callers. They share one Store or producer invocation, so they share its duration, and a failure of the whole invocation reaches all of them.
- **Accumulated batches can be smaller.** A direct call that takes part of a waiting set leaves the rest to a later call.
- **Diagnostics describe the whole call.** A call that you started with `autoBatch: false` reports `autoBatched: true` if it took accumulated work along, and its `requestCount` includes the other callers' requests.

No option turns this off. To isolate Store reads, use a separate `Cache` over the same Store; to isolate production, use a separate client. Each has its own queue. A second `Cache` does not see the pending writes of the first. Results stay correct either way, because every request keeps its own result slot.

Constructor settings control scheduling only. The `autoBatch` option of each call decides whether its reads wait for accumulation.

Bulk reads return positional lookup results or Error slots. Empty entry arrays represent successful misses.
An operational failure of an entire Store call fills every affected slot with the same Error. Cancellation and package contract violations reject the call.
`get` rejects its single Error slot. `throwIfAnyError` waits for no additional work: it throws the first Error from an already-settled result array.

Cancellation of a waiting read removes it from the queue. Cancellation after the Store call has started ends that caller's wait at once. The Store call itself gets a signal that aborts only when the signal of every read in it has aborted, so one caller cannot stop work that another caller still wants. A read without a signal never cancels, so a Store call that contains one gets no signal and always completes. A producer call that has started is never aborted: it completes and its result is stored, even if every caller has cancelled.
Duplicate IDs retain separate Store requests and freshness decisions. A bulk call promises neither a transaction nor one database snapshot.

Batching only saves round trips when the Store's `getMany` reads all of its requests in one operation. `PostgresStore` and `SqliteStore` do. A Store that declares only `get` still receives one call per request; see ["Guidelines for Authoring a Store"](./docs/implementing-a-store.md).

Postgres joins indexed request rows against stored entries and filters variants in SQL, so it transfers only matching entries. It runs sequential chunks of at most 1,000 requests (3,000 bound parameters). Duplicate requests can transfer duplicate matching payloads. SQL still evaluates candidate variants, so many variants per ID can increase database work.
Postgres uses the same SQL vary predicate for single and bulk reads, including null-as-absence. Empty stored `vary` matches every request and takes an equality fast path that skips scanning vary fields; null-only vary objects still use the general predicate.
SQLite fetches candidate variants and filters them in its worker. Both stores preserve complete successful slots when another slot or SQL chunk fails.
They continue later SQL chunks without individual retries. Each Store invocation resolves one complete array; it does not stream completed chunks.

SQL text bindings replace lone UTF-16 surrogates in IDs with U+FFFD. Both SQL stores compare returned IDs exactly with the original request, so ill-formed IDs produce misses rather than hits for a different ID. SQLite also checks the ID preserved in entry JSON: an ill-formed stored ID cannot be served under its well-formed replacement. Such writes can collide at the SQL key and evict another entry. MemoryStore preserves IDs exactly. SQLite preserves string vary keys and values through JSON and compares them exactly; Postgres rejects ill-formed strings in persisted JSONB and in both single and bulk JSONB params. An unused request param does not prevent an otherwise valid match.

### Cache-only reads (`onlyIfCached`)

Every producer client accepts a per-call `onlyIfCached` option, on `get` and on `getMany`. The call is then answered only from the cache and never by waiting on the producer. When nothing usable is cached, the call returns `undefined` (per slot, for `getMany`) instead of calling the producer. This is the counterpart of HTTP's `Cache-Control: only-if-cached`. It is a client option rather than a consumer directive because the cache itself has no notion of an origin: only a producer client has a producer to skip.

```ts
const entry = await stories.get(
  { id: "story:1" },
  { onlyIfCached: { onUsableWhileRevalidate: "treat-as-miss" } },
);
// entry: Entry | undefined
```

`onUsableWhileRevalidate` is required. It decides the one case where callers' goals differ: the best cached entry is usable only while it is revalidated in the background.

- `"serve-and-revalidate"` serves the entry and starts the background revalidation, as a normal call would. The caller never waits on the origin, but the origin is contacted. Choose it when the goal is latency.
- `"treat-as-miss"` returns `undefined` and leaves the origin alone. Choose it when the goal is not to use origin capacity at all.

Serving the entry without revalidating it is not offered, because the producer allowed serving it stale only on the condition that it be revalidated. In every other case the two modes behave the same:

- A usable entry is served.
- An entry usable only if the producer errors is not served: with no producer call, there is no error to fall back from.
- A producer invocation already in flight for an identical request is not waited on.
- An entry whose write is still pending can be served.
- A cache read failure is reported as an error, whatever `onCacheReadFailure` says: `get` rejects, and `getMany` puts the error in the failed request's slot. Falling back to the producer would contact the origin, and returning `undefined` would report the outage as a miss.
- Bypass directives (`maxAge: 0`) can only be satisfied by the producer, so under `onlyIfCached` they miss without a cache read. They are not rejected, because a computed `maxAge` such as `Math.max(0, ...)` can reach 0 without the caller asking for a bypass.

The result type includes `undefined` only when `onlyIfCached` may be an object. `onlyIfCached: false` is accepted and keeps the plain result type, so `onlyIfCached: cond && { ... }` works; that union-typed form includes `undefined`. An `onlyIfCached` miss reports the fetch disposition `missed-on-only-if-cached` (see [Diagnostics channels](#diagnostics-channels)).

### Expiry in `PostgresStore`

`PostgresStore` honors each entry's storage limit (`maxStoreForSeconds`, which the cache computes from `storeFor` and the entry's other directives). `store` records the row's expiry time in a nullable `expires_at` column. Null means the row never expires. The store computes and checks expiry with the database clock, so all application servers agree.

- `get` and `getMany` never return expired rows, whether or not a sweep has deleted them yet. Correctness does not depend on the sweep.
- A sweep deletes expired rows, including rows that no one reads again. Each store instance runs at most one sweep per `intervalSeconds` (default 300). Any `get`, `getMany` or `store` call can start it. The call does not wait for it. A failed sweep is logged at `error` level and does not fail the call.
- A sweep deletes in batches of `batchSize` rows (default 1,000). When a batch is full, it runs another at once, up to `maxBatches` batches per sweep (default 10).
- The `expirySweep` constructor option holds these settings, for example `expirySweep: { intervalSeconds: 60 }`. `intervalSeconds` must be finite. `expirySweep: false` turns the sweep off; then expired rows stay in the table (reads still skip them) until something else deletes them.
- Each batch selects its rows with `FOR UPDATE SKIP LOCKED`. So sweeps from several processes do not block each other, and reads never wait for a sweep. A `store` into a row that a batch has locked waits only for that one DELETE statement.
- A partial index on `expires_at` (where it is not null) keeps each batch from scanning the whole table.
- Change detection treats an expired row as absent, so the next `store` into its slot reports `is-new`.
- Expiry only removes rows. Freshness and `maxStale` decide which entries the cache serves.

When the store initializes on an existing table, it adds the `expires_at` column if it is missing. Old rows get null, so they never expire; a new `store` of the same slot sets its expiry. The `ALTER TABLE` waits at most 5 seconds for its lock, so it cannot hold up other queries for long, and initialization retries after a timeout. Initialization runs a statement that takes a strong table lock only when its column or index is missing.

If the index is missing, the store builds it with `CREATE INDEX CONCURRENTLY`, so writes are not blocked, and initialization does not wait for the build. A failed or interrupted build leaves an invalid index; the next start drops it and builds it again. An advisory lock makes sure only one process builds the index at a time. Until the index is valid, each sweep scans the table.

During a rolling deploy, processes on an older version still write rows. Their updates keep a row's old `expires_at`, and their inserts set none. This can only cause early cache misses or rows that never expire; it never serves wrong data.

If you pass `assumeIsInitialized: true`, create both yourself before you deploy:

```sql
alter table "<schema>"."<table>" add column if not exists expires_at timestamptz;
create index concurrently if not exists "<table>_expires_at_idx"
  on "<schema>"."<table>" (expires_at) where expires_at is not null;
```

## Key Files

- [`Cache.ts`](./src/cache/Cache.ts): this defines the basic cache class. Note that the class's job is just to return whether/which previously-stored responses are usable to satisfy an incoming request. It does not handle things like making requests to the producer for new responses when no cached response is usable.

- [`MemoryStore.ts`](./src/stores/MemoryStore/MemoryStore.ts): a store for retaining cached data in memory, with a TTL and optional LRU eviction to cap memory usage.

- [`PostgresStore.ts`](./src/stores/PostgresStore/PostgresStore.ts): a store for retaining cached data in Postgres.

The package provides two producer factories. Each returns a client with `get`, `getMany`, and `close`.

### Producers keyed by resource ID

```ts
const visits = wrapProducer({
  cache,
  produce: async (request) => ({
    content: await fetchVisits(request.id),
    directives: { freshUntilAge: 60 },
  }),
});
await visits.get({ id: "visit:1" });

const stories = wrapProducer({
  cache,
  produceMany: bulkProducerByIdType(storiesResourceTypes, producersByType),
  producerBatching: { maxBatchSize: 20 },
});
const results = await stories.getMany(requests, {
  autoBatch: { store: false },
});
```

Declare exactly one top-level capability: `produce` or `produceMany`. Single producers dispatch promptly.
Bulk producers accumulate ready requests by default. `producerBatching` controls this separate scheduler, with the same scheduling convention as Store reads. Its batch limit, 20 by default, applies to every `produceMany` call.
Per-call `{ autoBatch: { store: false, producer: false } }` skips the accumulation wait independently at each stage, on `get` and on `getMany`. The batch limit of the stage still applies. A single producer never accumulates, so `producer: false` changes nothing there.

`maxConcurrentProducerCalls` limits the `produce` or `produceMany` calls that run at one time. By default there is no limit: a `getMany` of 1,000 misses makes 1,000 concurrent `produce` calls, or 50 concurrent `produceMany` calls at the default batch limit. Work that waits for a slot stays queued, in arrival order. Other requests can still join it, and it leaves the queue when every request on it is cancelled. The call that gets a slot takes the work that waits then, up to the batch limit. Work with `autoBatch.producer: false` and background refreshes wait for a slot too. Prefer this option to a limit inside the producer function, such as `pLimit`: the client counts work that waits there as running, so it stops other requests from joining it after the sharing window, cannot cancel it, and reports the wait as producer time.

Production starts as each independent Store invocation settles, also for a `getMany` call with `autoBatch.producer: false`: each request's producer work is ready as soon as its own cache read settles, and the call does not wait for its other reads. Requests whose reads settle together reach the producer together, in `produceMany` calls of at most the batch limit.
Every producer request must remain valid when requests are added, removed, reordered, split, or deduplicated. Producers must perform side-effect-free reads.
A bulk producer returns one primary result or Error per request. Supplemental resources are stored without adding result slots.

`wrapProducer` treats the cache **`id` as a reference to a mutable entity**: the caller already has the id, and the cached value is whatever that entity currently is — a function of the `id` and time (e.g. "the current `User` for `user:123`"). The id is the natural cache key, so the producer receives it directly.

A **bare producer covers the whole registry**, and the compiler makes it prove that: its parameter must accept every registry id. **Partial coverage requires `producerByIdType`** (or `bulkProducerByIdType`), which turns a per-resource-type record into one function carrying its covered set in an optional symbol-keyed property (`coveredTypes`). That set is the client's **coverage**, and it bounds the client's request type: requests for uncovered types are compile errors (and, if reached via casts, throw `NoProducerForResourceTypeError` _before any cache read_). A bare producer can't under-cover, so that error is unreachable for it. `producerByIdType` throws at construction on an empty record.

Reaching for `producerByIdType` also buys per-branch type checking: each key narrows its sub-producer's `req.id` **and** its result to that resource type's content, so TypeScript checks the (id, content) correlation per branch. A single function's result type is the union over its covered ids, so it is free to return one variant's content for every id.

Both helpers take the **resource-type registry** (`cache.resourceTypes`, or the literal you declared it from) rather than a cache: classifying an id to pick a sub-producer is all they do, and that needs the registry alone. So a by-id-type producer is a value in its own right — buildable, drivable and unit-testable before any cache exists, and reusable across caches over the same registry. It is also the inference site for the registry type, which is why it is a parameter rather than a type argument.

```ts
const getStories = wrapProducer({
  cache,
  produce: producerByIdType(storiesResourceTypes, {
    story: async (req) => ({
      content: await fetchStory(req.id),
      directives: { freshUntilAge: 60 },
    }),
    collection: async (req) => {
      const collection = await fetchCollection(req.id);
      return {
        content: collection,
        directives: { freshUntilAge: 60 },
        // supplementals may target any registry type, covered by this client or not
        supplementalResources: collection.stories.map((s) => ({
          id: `story:${s.id}`,
          content: s,
          directives: { freshUntilAge: 60 },
        })),
      };
    },
  }),
});
```

When such a producer is driven **directly** and an id doesn't classify to exactly one covered type, it throws `UnroutableIdError` — cache-free, carrying `id`, `coveredResourceTypes`, and a `detail` discriminated on `reason` (`"uncovered"` / `"unclassifiable"` / `"ambiguous"`). Driven through a client, the client catches it and re-throws the equivalent cache-named error (`NoProducerForResourceTypeError`, `UnclassifiableIdError`, `AmbiguousResourceTypeError`), so a wrapped producer's observable errors are unchanged. Reaching it through a client at all means the registry the producer was built from disagrees with the cache's own — the client classifies first, against the cache's registry — so passing `cache.resourceTypes` (rather than another object of the same shape) is what keeps the two in step.

Writing a multi-resource-type producer **by hand** instead? `classifyIdAgainst(resourceTypesEntries(resourceTypes), id)` is the same total classification the cache and these helpers use, exported for exactly that, and it returns an outcome rather than throwing so you can render your own errors.

A bare `produceMany` receives the **full** set of requests to produce — mixed resource types and all — in one call, so it can optimize across them (a single upstream call covering several types, cross-type dedup, a join). `bulkProducerByIdType` opts into per-type dispatch instead: it splits the batch by classified resource type, calls each sub-producer once with its own type-pure slice, reassembles the results positionally into the caller's order, and isolates a sub-producer's failure — a rejection or a synchronous throw — into that type's result slots as `Error` elements, so it never discards a sibling type's results.

A type with no producer in any client is legal and normal: its entries are written as other producers' supplemental resources (or direct `store()` calls) and read via `Cache.get` — the serve-if-present contract. Partial coverage also makes capability-scoped and split clients honest: a second `wrapProducer` call can cover a different subset of the same cache.

Both per-resource-type helpers live in [`producerByIdType.ts`](./src/producer-builders/producerByIdType.ts) and [`bulkProducerByIdType.ts`](./src/producer-builders/bulkProducerByIdType.ts) — they need no client at runtime, and no `Cache`. `UnroutableIdError` is defined in `producerByIdType.ts`; the client's cache-named `NoProducerForResourceTypeError` is in [`producerClient.ts`](./src/wrapProducer/producerClient.ts).

Compatible requests share pending production. A request always joins work that still waits, in a batch or for a slot. It joins work whose producer call has started for up to three seconds after that start by default. `collapseOverlappingRequestsTime` changes that joining age.
Completed production has no additional sharing window. Per-call `{ joinInFlight: false }` keeps a call from joining a producer call that has already started. Use it with `maxAge: 0` for a read that must see a change the caller just made: without it, the read can join a producer call that started before the change. The call still joins waiting work, and later callers can join the work it starts. The call's own requests with the same key join the work that the call started. Compatibility uses the ID, normalized parameters, and directives.
Producers receive original parameters. A normalizer promises that normalized and original parameters have equivalent producer behavior.
If normalization fails during a permitted read-failure fallback, production receives original parameters and does not share work.
Callers with `autoBatch.producer: false` still join compatible pending work. They make compatible queued work ready immediately, and the producer call that it leaves in takes unrelated queued requests along while it has room (see [the potential issue above](#potential-issue-a-call-can-take-other-callers-waiting-work)). Queued requests that do not fit keep their schedule.

Producers must be **side-effect-free reads of their resource type's origin**: invocations may be shared with concurrent logical callers and their results stored, so producer calls are never 1:1 with callers. Consumers that must reach the origin send bypass directives.
`maxAge: 0` skips Store and pending-entry lookup and requires production. The result is still stored, and identical bypass requests still share production. A producer can return `storeFor: 0` to prevent retention: `Cache.store` never passes such an entry to the backing Store, so it cannot replace a usable stored entry for the same variant. Consumers that must not wait on the origin pass `onlyIfCached` (see [Cache-only reads](#cache-only-reads-onlyifcached)).
Operational read failures call the producer by default. Set `onCacheReadFailure: "throw"` to return Error slots instead; scalar calls reject.
Cancellation and package contract failures never trigger that fallback.

**A producer result is returned without a check.** When a call reaches the producer, the client returns the producer's result without checking it against the caller's directives. So a result that is already stale (for example `freshUntilAge: 0`) still goes to the caller, even a caller that sent `maxAge: 0`. `maxAge: 0` forces a producer call; it does not make the client reject the producer's answer. The returned entry carries `initialAge`, `date`, and the producer's `directives`, so a caller can compute the entry's age and decide what to do.

**A failed primary with usable supplementals.** When the requested resource failed but some supplemental resources loaded, a producer returns `{ error, supplementalResources }` (a `FailedPrimaryProducerResult`) instead of throwing. The client stores the supplementals with their own directives, then handles the primary exactly like a producer error: the caller gets a stored entry that is usable if error, or else `error` (a rejection from `get`, an `Error` slot from `getMany`). Use `storeFor: 0` instead when the caller should get the value and only the cache must not keep it. A rejected `get` gets no `onStore` callback, so its caller cannot wait for the supplementals' write.

### Producers keyed by original input

`wrapHashedInputProducer` is the "compute" counterpart to `wrapProducer`. Use it when the cached value is not an entity looked up by id but an expensive-to-compute **function of some input** — value = `f(input)`, reused whenever the same input recurs (e.g. an LLM extraction over a chunk of text). Here a hash of the input is the natural cache key, but the producer wants the original, un-hashed input to do the work.

For a cache with one resource type, the two functions are the whole contract — no record, no map, no type arguments:

```ts
const extract = wrapHashedInputProducer({
  cache,
  hashInput: (input: Chunk) =>
    `extract:${sha256(canonicalize(input))}` as const,
  produce: async (input) => ({
    content: await runLlm(input),
    directives: { freshUntilAge: Infinity },
  }),
});
```

For several resource types, [`hashedInputProducerByInputType`](./src/producer-builders/hashedInputProducerByInputType.ts) builds a **hashed-input producer** — one `.when` per covered type, dispatching on the input. It takes **no cache**: a hashed-input producer is a value in its own right, buildable (and reusable) before any cache exists, and checked against a cache's registry only where the two are wired together.

```ts
const hashedInputProducer = hashedInputProducerByInputType<{
  story: HashedInputVariant<StoryInput, Story>;
  collection: HashedInputVariant<CollInput, Story[]>;
}>()
  .when((i): i is StoryInput => i.kind === "story", {
    name: "story",
    hashInput: (input) => `extract:story:${input.id}`, // input: StoryInput
    produce: async (input) => ({
      content: await extractStory(input),
      directives,
    }),
  })
  .when((i): i is CollInput => i.kind === "collection", {
    name: "collection",
    hashInput: (input) => `extract:collection:${input.ids.join(",")}`,
    produce: async (input) => ({
      content: await extractAll(input),
      directives,
    }),
  })
  .build();

const extractTyped = wrapHashedInputProducer({
  cache,
  produce: hashedInputProducer,
});
```

The variant map declares each resource type's input and the content computed from it, so a branch is validated where it is written: `produce` must return that variant's output, `input` is narrowed to that variant's input (no casts), and a second `.when` for an already-covered variant is rejected rather than silently shadowed. `name` selects the variant and the guard is only the runtime dispatcher — which is why two variants may be computed from the _same_ input type (a summary and a translation of one story) and why a guard may prove a _subtype_ of the declared input.

Wiring a producer to a cache is what brings the registry in: each branch's minted-id type is checked against its resource type's id space, each variant's declared output against that type's content, and every variant name against the registry — reported as named, per-branch problems. `hashInput` must mint ids the branch's own registry guard accepts, and that is _also_ checked at runtime by classifying each minted id (naming the branch), which is the backstop for a mint arriving through a cast or an untyped boundary. Each way it can fail gets its own error: the mint matched no resource type (`UnclassifiableIdError`) or several (`AmbiguousResourceTypeError`), or exactly one that isn't the branch's own (`MintedIdResourceTypeMismatchError`, carrying `branch` and `classifiedResourceType` — classification succeeded there, so the mismatch indicts the branch's `hashInput` rather than the registry's guards). For accept-everything registries — a `singleTypeCacheOptions` cache with no `validateId` — the runtime check is vacuous and the compile-time one carries the weight.

The client keeps each input around (reference-counted, so it survives shared production without leaking) just long enough to hand it to `produce` on a miss, and otherwise behaves like a `wrapProducer` client — including call-time consumer `directives` (e.g. `compute.get(input, { directives: { maxAge: 0 } })` forces a recompute). A hashed-input producer may also return `supplementalResources` in two forms: **input-keyed** (`{ input, … }` — routed to a covered branch via the same guard selection as call-time inputs, hashed with that branch's `hashInput`, and mint-checked eagerly, so a later `compute.get(thatInput)` is a hit; in a hashed-input producer the `input` and `content` must come from the SAME variant) or **id-keyed** (`{ id, … }` — a plain resource for _any_ registry type, classified by its own id at store time, exactly like plain producers' supplementals; typing these needs the registry's id space, so a cache-free hashed-input producer must be declared with its `SpecOf` to return them).

For bulk production, `bulkHashedInputProducerByInputType` is the multi-type form: each branch's `produce` computes a batch of that branch's missed inputs and returns a result (or an `Error`) per input, aligned by index.

```ts
const compute = wrapHashedInputProducer({ cache, hashInput, produce });
await compute.get(input);
await compute.getMany(inputs, { directives: { maxAge: 0 } });

const grouped = wrapHashedInputProducer({
  cache,
  produceMany: bulkHashedInputProducerByInputType<Variants>()
    .when(matchesInput, { name: "result", hashInput, produce: produceBatch })
    .build(),
});
```

Typed helper descriptors belong under the matching `produce` or `produceMany` field. They carry their branch hash functions; do not supply another `hashInput`.
The wrapper checks minted IDs against the Cache registry. Input-keyed supplementals route through the same branch guards and hash functions.
ID-keyed supplementals can target any registry type. The wrapper retains original inputs until queued or dispatched production no longer needs them.

### Pending writes and persistence

Both clients return produced values before persistence finishes. Eligible primary and supplemental entries remain available while their writes are pending.
Every ordinary lookup consults the Store and merges its results with a retained pending snapshot. Canonical freshness and variant rules select the result.
Newer persisted entries can win; equal birth dates prefer pending entries. The overlay models all retention-eligible candidates, including duplicate slots.
A backing Store can retain fewer entries because of eviction, capacity, or deduplication. The overlay removes entries when writes succeed or fail.

Pass `onStore(stored)` to observe foreground persistence. The callback runs once before a successful public call returns.
Its promise waits for every relevant write, then rejects with the first failure in request order. Ignoring it does not cause an unhandled rejection.
A pending-entry hit or stale fallback observes the selected entry's original write. A stale return excludes its new background refresh.
Cache hits without pending writes and empty bulk calls receive a fulfilled promise. A synchronous callback failure rejects the public call.

The client returns produced results without awaiting persistence or the callback's return value. Callers own their wait, timeout, retry, and failure policy.
An async callback's returned promise is not awaited or observed; callers must handle their own async work. Caller cancellation does not cancel shared persistence.
Producer errors keep their existing throw, per-item error, and stale-fallback behavior; they are not store failures.

```typescript
let stored = Promise.resolve();
const result = await client.get(request, {
  onStore: (promise) => {
    stored = promise;
  },
});
await stored; // Optional: require persistence before starting subsequent work.
```

Shutdown guarantees differ by store: SQLite drains its writer, while Postgres callers own the database connection and must await persistence before closing it.

### Diagnostics

The package publishes typed `read`, `read-store`, `fetch`, `produce`, and `store-entry` channels from `node:diagnostics_channel`.
V5 removes `Cache.emitter` and its `store` event. Use `cacheStoreEntryChannel` for store diagnostics.
Producer messages require `failedRequestCount`. A resolved bulk invocation can report `outcome: "success"` with failed result slots.
Logical reads and fetches report request outcomes and public-call duration. Physical Store and producer events report actual dispatch duration, request counts, failures, and queue wait.
An operation failure is distinct from its affected logical slots. Bulk producer events can have a `mixed` trigger when requests have different production reasons.
Subscribers must use bounded cache names, resource types, operation kinds, and outcomes for metric tags. Resource IDs belong in traces or logs, not metric tags.

See [`diagnostics.ts`](./src/diagnostics.ts) for the message types. Logical read, fetch, and store-entry messages carry `{ cache, resourceType }` attribution — the cache instance's `name` and the classified resource-type name — so subscribers can build per-cache, per-resource-type metrics with no name threading. (`produce` covers a whole invocation, so it carries `cache` at the top level and each element's `resourceType` inside `requests[]`.) `read-store` messages carry only `cache` because one Store read can mix resource types. Each channel exports its name constant, its message type, and a typed channel object (`TypedChannel`).

| Channel                      | Cardinality                                                                              | Message highlights                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@zingage/cache:read`        | One per cache lookup (`Cache.get`; per request for `getMany`) — including direct callers | `found`: `"usable"` \| `"usable-while-revalidate"` \| `"usable-if-error"` \| `"none"`, evaluated against the request's directives; plus `vary` — identifying the selected entry's variant — on the three entry-selecting results, and omitted on the others. Bypass requests never appear (they skip the read). A read the store _failed_ publishes `found: "read-failed"` with the `error` — one message per request in the failed call — and _then_ the error propagates, which keeps the channel a total denominator. An **aborted** read emits nothing.                                                                                                                                                                                      |
| `@zingage/cache:read-store`  | One per actual Store read: automatic or direct                                           | Cache name, Store method, automatic or direct, success/failure/cancellation, dispatched and failed request counts, returned entry count, Store duration, and summed caller queue wait. No resource IDs or payloads.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `@zingage/cache:fetch`       | One per logical request to a producer client, at settlement                              | `disposition`: `served-from-cache`, `served-stale-while-revalidating`, `served-stale-after-error`, `served-from-producer`, `producer-error`, `cache-read-error`, `aborted`, or `missed-on-only-if-cached` (an `onlyIfCached` call found nothing usable; carries `directivesImpliedBypass` but no `vary`); `collapsed` (the settlement rode an in-flight invocation; cache-served settlements report `false` even when they attached a background revalidation as a rider); cache-served dispositions carry `vary` (identifying the served entry's variant) and `age` (how old the served entry was, in seconds), and producer-path dispositions carry `directivesImpliedBypass`; `directives` (the directives this caller sent, `{}` when none). |
| `@zingage/cache:produce`     | One per actual producer invocation (foreground misses AND background revalidations)      | `trigger`: `"miss"` \| `"revalidation"` \| `"bypass"` \| `"mixed"` (the invocation's initiating cause; riders never re-label); `requests[]` (`{resourceType, resourceId, directives}`, in the order the producer received them — a bulk batch MAY span resource types and mix directives, so read each element's own); `collapsedRequestCount` (requests that rode this invocation's tasks instead of starting producer work: 0 for a lone request; a background revalidation that rides counts too, though it has no `fetch` message); `outcome`; `failedRequestCount`; `durationMs`. `failedRequestCount` counts Error slots in a resolved bulk result, or every request if the invocation rejects or violates its contract.                   |
| `@zingage/cache:store-entry` | One per entry passed to `Cache.store()` (supplementals attributed to their own type)     | `resourceId`, `vary`, `validators`, `relationshipToExistingStoredData` (`"is-new"` \| `"unchanged"` \| `"changed"` \| `undefined`); `ageOfExistingStoredData`: how old the compared stored data was, in seconds, when the new data was generated (negative when older data replaced newer data; omitted when nothing was compared or the age isn't known). An entry with no retention time is not stored and publishes nothing.                                                                                                                                                                                                                                                                                                                  |

A cache's unit of storage is the `(id, vary)` **pair**, where `vary` is the normalized paramName→value map that defines a **variant**: a producer that varies on request params writes one entry per variant under one id. So the three channels that can identify a variant all report the same normalized `vary` object — `store-entry` for the entry written, `read`/`fetch` for the entry a lookup _selected_ — which is what lets a subscriber attribute serves to the exact stored variant (e.g. how many times one version was served before a newer one replaced it) instead of smearing every variant's serves onto whichever variant stored first. Where no variant was served the key is **omitted**, never published as `{}`, because `{}` identifies a real variant — the only one a non-varying producer ever writes. That covers `found: "none"`/`"read-failed"`/`"aborted"` on `read`, and every producer-path disposition on `fetch` — including `served-from-producer`, which did hand the caller a value: that value came from the origin, not a stored variant, and the variant it lands in is reported on `store-entry` if and when the write succeeds.

`served-from-cache` and the other cache-served fetch dispositions can select entries from the client's pending-write overlay. The read channel reports the Store lookup; fetch reports the combined result. A Store miss can therefore lead to a cache-served fetch.

`fetch` and `produce` are the two spans of one story with different subjects and cardinalities: a `fetch` is the consumer-side span (one per logical request); a `produce` is the origin-side span (one per invocation). N collapsed requests ride one invocation, one bulk invocation covers many requests, a stale-while-revalidate refresh settles _after_ its triggering fetch already shipped, and an `aborted` fetch settles _before_ its invocation does (the shared producer call keeps running and stores in the background).

`read-store` covers every actual Store read. `autoBatched` is false only when every read of the Store call had `autoBatch: false`, and for every call to a Store without `getMany`. `operation` identifies the Store method. Empty calls and entirely cancelled queued batches emit nothing. `requestCount` counts dispatched slots, including duplicates. `failedRequestCount` counts Error slots, or every request on whole-operation failure. `entryCount` counts entries in successful slots, even when another slot fails; whole-operation failures report zero entries. `queueWaitTotalMs / requestCount` gives mean dispatched caller queue wait, including the wait for a slot under `maxConcurrentStoreReads`; a read with `autoBatch: false` that got a slot at once reports a wait close to zero. `durationMs` covers the Store call, not database execution time or a physical query count: a Store may issue multiple queries or use no database.

The package does not calculate returned payload bytes, serialize values for telemetry, choose metric tags, or create monitors. Subscribers own aggregation and telemetry costs.

Upgrading from 1.6.0, whose single channel reported a `status` string: `hit` → `served-from-cache`, `stale_while_revalidate` → `served-stale-while-revalidating`, and `miss`/`bypass` → `served-from-producer` (now distinguished by `directivesImpliedBypass`).

### Migrating from v3 or v4

From v3, first make the changes that 4.0.0 needs. The [changelog](CHANGELOG.md) lists them. Then, from either version:

- Rename `@zingage/cache:read-batch` subscriptions to `@zingage/cache:read-store`. Use `CACHE_READ_STORE_CHANNEL_NAME`, `cacheReadStoreChannel`, and `CacheReadStoreMessage`; v5 provides no old-name aliases.

- Replace `batchReads` with `readBatching`. Remove constructor participation flags.
- Move the second `wrapProducer` argument into `produce`; move `wrapBulkProducer` producers into `produceMany` on `wrapProducer`.
- Replace callable wrappers with `client.get` or `client.getMany`.
- Replace `wrapBulkHashedInputProducer` with `wrapHashedInputProducer` and move its capability into `produceMany`.
- Move typed `hashedInputProducer` descriptors into the matching capability field.
- Handle bulk Error slots or explicitly call `throwIfAnyError`.
- `Cache.getMany(requests)` now joins automatic accumulation, so its reads share Store calls with other callers, and the batch limit can split it. Pass `{ autoBatch: false }` to skip the accumulation wait. The batch limit still splits the set: raise `readBatching.maxBatchSize` if the set must stay one Store call.
- Replace `CacheReadFound` with `CacheReadMessage["found"]`. Narrow on `found` instead of using `CacheReadFoundWithEntry`.
- Read through a Cache instead of reading a Store directly. The package no longer exports `getOne`, `getMany`, or `naiveGetMany`.
- Close all clients before their shared Cache, then close externally owned producer dependencies and database pools.

## Mutation ordering

Overlapping `store()` and `delete()` calls have no ordering guarantee, including calls on the same cache or store instance. Await a mutation before starting the next mutation when their order matters. MemoryStore writes also require awaiting completion before a caller can rely on their visibility. A completed delete does not prevent an in-flight producer from storing its result later. Cross-request invalidation needs a separate version or generation protocol; these APIs do not provide one.

## Store shutdown

Close producer clients first. If one client's producer calls another client, close the calling one first. A producer that calls its own client can fail during `close()`, because the nested call is new and is rejected.
Each client's `close()` rejects new calls, flushes queues, and drains accepted reads, production, background refreshes, and writes.
Accepted reads can still start production while the client drains. Cache close then drains accepted Store operations before invoking Store cleanup.
SQLite releases its workers after accepted work and its writer checkpoint finish. MemoryStore stops its expiration timer. Postgres waits for its background work (the expiry sweep and the index build) and leaves the externally owned pool open.

**Set a deadline for producers with `close({ signal })`.** By default, a client's `close()` waits for its producers for as long as they take. Pass a signal to limit that wait:

```ts
try {
  await visits.close({ signal: AbortSignal.timeout(10_000) });
} catch (error) {
  // Some producer work was cut off.
}
await cache.close();
```

When the signal aborts:

- Producer calls that have not started never start.
- The client stops waiting for running calls, also for a producer that ignores its signal. Each producer gets `{ signal }` as its second argument, which aborts now. Pass it on, for example to `fetch`, to stop the work itself.
- Requests that wait for a producer fail with the signal's reason. A request whose directives permit a stale entry after a producer error gets that entry.
- The client drops results that arrive later, so nothing reaches the Store after `close()` settles.
- `close()` rejects with the signal's reason if it cut any work off. Otherwise it resolves.

**Each producer call has its own signal.** A listener that a producer adds to it is released with the call. The signal no longer reports a cutoff once the call has ended, so it does not reach work that a producer leaves running after it returns.

**`[Symbol.asyncDispose]()` calls `close()` with a default deadline** of 20 seconds, so `await using` and dependency-injection containers cannot wait forever for a producer. Change it with the client option `disposeTimeoutMs`. `Infinity` disables it.

The signal does not limit Store reads and writes. `close()` still waits for those. A producer that ignores its signal can keep running, so its own dependencies are not safe to close until it stops.

`Cache.close()` and `Store.close()` take no signal or timeout. Repeated calls observe the same drain. Operational read, producer, and persistence failures stay on their original results and diagnostics.
Close reports lifecycle or cleanup failures; it does not replay operation failures. Await `onStore` when successful persistence matters.
The application owns its process deadline. Deadline expiry does not prove graceful completion or make dependencies safe to close.
See [store shutdown details](docs/implementing-a-store.md#store-shutdown).
