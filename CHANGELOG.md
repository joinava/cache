# Changelog

## 4.0.0 — Unreleased

### Breaking changes

- `Cache.close()` waits for every read, write and delete that the cache
  accepted, and then closes the store. Before, it closed the store at once.
  Repeated calls return the same result.
- `Cache.close()` and `SqliteStore.close()` take no timeout, and
  `[Symbol.asyncDispose]()` no longer adds one of 60 seconds. To bound a
  shutdown, race the returned promise against your own deadline.
- A `Store` must have `close()`. `[Symbol.asyncDispose]` is optional, and a
  `Cache` no longer calls it. Add `close()` to a custom store that only has
  `[Symbol.asyncDispose]`.

### Features and fixes

- `PostgresStore` has `close()`. It waits for the expiry sweep and the index
  build, and leaves the pool open.
- `SqliteStore.close()` waits for all accepted work. Before, it abandoned the
  tasks that still ran after 30 seconds.
