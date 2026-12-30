# Changelog

## 4.0.0 — 2026-12-30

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
