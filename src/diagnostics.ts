import type { Channel } from "node:diagnostics_channel";
import type { ReadonlyDeep } from "type-fest";
import * as diagnosticsChannel from "node:diagnostics_channel";
import type { PickEach } from "type-party";
import type { AnyParams } from "./types/01_Params.js";
import type { AnyValidators } from "./types/02_Validators.js";
import type { ConsumerDirectives } from "./types/03_ConsumerRequest.js";
import type { Vary } from "./types/04_ProducerResult.js";
import type { StoreEntryRelationship } from "./types/07_Store.js";
import type { CacheSpec } from "./types/index.js";
import type { CacheLookupResult } from "./utils/cacheHelpers.js";

/**
 * @fileoverview The package's diagnostics channels. There are five:
 *
 * - `@zingage/cache:read` -- what did a cache lookup find? Published by
 *   `Cache.get`/`Cache.getMany` (including direct callers that never touch a
 *   wrapper).
 * - `@zingage/cache:read-store` -- one message per physical Store read. Only a
 *   `Cache` reads a Store, so every message carries a cache name.
 * - `@zingage/cache:fetch` -- how was a logical wrapped-producer request
 *   answered? Published by the producer wrappers, once per call of the
 *   wrapped function (per request element, for bulk), at settlement.
 * - `@zingage/cache:produce` -- one message per actual producer invocation
 *   (foreground misses AND background revalidations). Producer latency and
 *   error rate live here.
 * - `@zingage/cache:store-entry` -- one message per entry passed to
 *   `Cache.store()`.
 *
 * Logical messages carry the cache name and resource-type name. `produce`
 * carries resource types per element of `requests[]`. `read-store` carries
 * only the cache name because a physical read can cover several types.
 *
 * ## `vary`: the variant key shared by `read`, `fetch`, and `store-entry`
 *
 * A cache's unit of storage is the `(id, vary)` PAIR, where `vary` is the
 * normalized paramName->value map that defines a VARIANT: a producer that
 * varies on request params writes one entry per variant under the same id. So
 * `resourceId` alone is not enough to line a serve up with the store that
 * produced the value it served -- on a varying producer every variant's
 * serves would be credited to whichever variant stored first. The three
 * channels that can identify a variant therefore all report the same
 * normalized `vary` object: `store-entry` for the entry written, and
 * `read`/`fetch` for the entry a lookup SELECTED. Where no entry was selected
 * the key is OMITTED, never published as `{}` -- `{}` identifies a real
 * variant (the only one a non-varying producer ever writes), so conflating it
 * with "unknown" would silently merge those two populations. `produce` has no
 * `vary`: an invocation is a request to the origin, and which variant(s) its
 * result occupies isn't known until it returns.
 *
 * ## Why `fetch` and `produce` are two channels, not one
 *
 * They are the two spans of the same story with different subjects and
 * cardinalities: a `fetch` is the consumer-side span (one per logical
 * request); a `produce` is the origin-side span (one per producer
 * invocation). They relate many-to-one in two ways -- request collapsing (N
 * callers ride 1 invocation; inlining invocation stats into fetch messages
 * would republish them once per rider, weighting producer error/latency
 * metrics by rider count) and bulk batching (one invocation covers
 * `requests[]`) -- and are temporally decoupled in two ways: a
 * stale-while-revalidate revalidation settles *after* its triggering fetch
 * event already shipped, and an `aborted` fetch settles *before* its
 * invocation does (the collapsed producer call keeps running and stores in
 * the background). The durations also mean different things:
 * `produce.durationMs` is invocation time, while `fetch.durationMs`
 * measures caller wait (riders wait less than the invocation took).
 */

/**
 * The attribution fields shared by every diagnostics message.
 */
type Attribution = {
  /** Cache instance name (constructor `options.name`). */
  cache: string;
  /** Resource-type name from the cache's registry (`cache.classify(id)`). */
  resourceType: string;
};

/**
 * A `diagnostics_channel` {@link Channel} whose publish/subscribe sides are
 * typed to a specific message shape.
 */
export type TypedChannel<T, Name extends string> = Omit<
  Channel,
  "publish" | "subscribe" | "unsubscribe"
> & {
  publish(message: T): void;
  subscribe(callback: (message: T, name: Name) => void): void;
  unsubscribe(callback: (message: T, name: Name) => void): boolean;
};

/**
 * Opens a channel under a typed view of its messages. Curried so the message
 * type is explicit while `Name` is inferred from the argument -- the same shape
 * as `resourceType<Content>()({ … })` elsewhere in the package.
 *
 * The one place the package asserts a message type onto `diagnostics_channel`'s
 * untyped {@link Channel}: `channel()` is the only way to obtain one, so the
 * assertion is unavoidable, and having it here once means adding a channel
 * cannot add another.
 */
const typedChannel =
  <T>() =>
  <Name extends string>(name: Name): TypedChannel<T, Name> =>
    diagnosticsChannel.channel(name) as TypedChannel<T, Name>;

/**
 * Name of the diagnostics channel that fires once per cache lookup --
 * i.e., once per `Cache.get()` call and once per request in a
 * `Cache.getMany()` call -- reporting what the lookup found.
 *
 * Wrapper requests with bypass directives (`maxAge: 0`) never appear here:
 * they skip the cache read entirely.
 *
 * A read that itself **fails** (the store threw) publishes `found:
 * "read-failed"` carrying the `error`, one message per request in the failed
 * call, and *then* the error propagates (`Cache.get`/`getMany` still reject).
 * This keeps the channel's one-message-per-lookup invariant total, so a
 * subscriber can use it as a complete denominator. It matters most under the
 * wrappers' default `onCacheReadFailure: "call-producer"`, which absorbs the
 * store error and substitutes an empty lookup result: without this message a
 * store failing every read is indistinguishable on the channels from a pure
 * cache-miss workload -- same producer traffic, same `fetch` dispositions, no
 * signal naming the cause.
 */
export const CACHE_READ_CHANNEL_NAME = "@zingage/cache:read";

/**
 * The message type published to the read diagnostics channel.
 *
 * A discriminated union rather than a flat object with an optional `error`:
 * `error` is present exactly when the read failed, so a subscriber that
 * narrows on `found === "read-failed"` gets the error without a non-null
 * assertion, and one that handles the result cases can't reach for an `error`
 * that isn't there. `vary` rides the same discriminant -- present exactly on
 * the entry-selecting results. This wire contract stays independent of the
 * cache helpers' return types, so helper changes require an explicit decision
 * about diagnostic message changes.
 */
export type CacheReadMessage = Attribution & {
  resourceId: string;
  /** Elapsed lookup time after classification, in milliseconds. Slots of one call share a start time. */
  durationMs: number;
} & (
    | {
        /**
         * The lookup SELECTED a stored entry, evaluated against the request's
         * directives:
         * - "usable":                  satisfiable from cache alone
         * - "usable-while-revalidate": only usable if paired with a background refresh
         * - "usable-if-error":         only usable as a producer-failure fallback
         */
        found: "usable" | "usable-while-revalidate" | "usable-if-error";
        /** The selected entry's normalized vary identifies its stored variant. */
        vary: Vary<AnyParams>;
        /** The lookup completed, so there is no error. */
        error?: undefined;
      }
    | {
        /**
         * The lookup completed and found nothing this request could use.
         *
         * (Reserved for future conditional revalidation: entries that are
         * merely `validatable` report "none" today.)
         */
        found: "none";
        /** No entry was selected, so there is no variant. */
        vary?: undefined;
        /** The lookup completed, so there is no error. */
        error?: undefined;
      }
    | {
        /**
         * The store threw; no lookup result exists. The error still propagates
         * to the `Cache.get`/`getMany` caller after this message is published.
         */
        found: "read-failed";
        /** Whatever the store threw. Unknown by design -- stores may reject with anything. */
        error: unknown;
        /** No lookup result, so no variant. Absent, never `{}`. */
        vary?: undefined;
      }
  );

/**
 * The diagnostics channel for read events. Subscribe with
 * `cacheReadChannel.subscribe((message) => …)` for an inferred
 * `CacheReadMessage`, or by name via `CACHE_READ_CHANNEL_NAME`.
 */
export const cacheReadChannel = typedChannel<CacheReadMessage>()(
  CACHE_READ_CHANNEL_NAME,
);

/**
 * Publishes a read event to the diagnostics channel.
 * @internal
 */
export function publishCacheRead(message: CacheReadMessage): void {
  cacheReadChannel.publish(message);
}

/**
 * The `found` and `vary` fields of the read message for a lookup that
 * completed. A lookup that failed publishes `found: "read-failed"` instead.
 * @internal
 */
export function readOutcomeOf<
  Spec extends CacheSpec,
  Validators extends AnyValidators,
  Params extends AnyParams,
>(result: CacheLookupResult<Spec, Validators, Params>): CompletedReadOutcome {
  // The checks follow the selection order in `selectCacheLookup`
  // (utils/cacheHelpers.ts), so the outcome names the entry that the lookup
  // selected. Keep the two orders the same.
  if (result.usable) return { found: "usable", vary: result.usable.vary };
  if (result.usableWhileRevalidate) {
    return {
      found: "usable-while-revalidate",
      vary: result.usableWhileRevalidate.vary,
    };
  }
  if (result.usableIfError) {
    return { found: "usable-if-error", vary: result.usableIfError.vary };
  }
  return { found: "none" };
}

/** The outcome fields of a {@link CacheReadMessage} for a completed lookup. */
type CompletedReadOutcome = Exclude<
  PickEach<CacheReadMessage, "found" | "vary" | "error">,
  { found: "read-failed" }
>;

/**
 * Name of the diagnostics channel that fires once per call of a wrapped
 * producer function (per request element, for the bulk wrappers), at
 * settlement, reporting how the logical request was answered.
 *
 * A cache-read failure that the wrapper reports to the caller (under
 * `onCacheReadFailure: "throw"`, or on an `onlyIfCached` call) publishes
 * `cache-read-error`. A call that rejects for a contract violation publishes
 * nothing.
 */
export const CACHE_FETCH_CHANNEL_NAME = "@zingage/cache:fetch";

/**
 * How a logical request was answered, and -- on the producer-path branch --
 * whether the consumer's directives forced the producer trip.
 *
 * Exported because the producer wrappers publish these: they take a value of
 * this type and spread it into the message, so the disposition vocabulary and
 * the "which branch carries the bypass flag" rule live here only. A wrapper
 * re-spelling the union locally would stay assignable while silently lacking
 * any disposition added here.
 *
 * Note that publishers OMIT `directivesImpliedBypass` on the cache-read branch
 * rather than publishing it as `false`; it is typed `?: false` there so
 * subscribers can still read the property uniformly across the union. `vary`
 * and `age` are the mirror image: present on the cache-read branch, omitted on
 * the others, and typed `?: undefined` there so they too read uniformly.
 */
export type CacheFetchDisposition =
  | {
      // Dispositions reachable only via a cache read -- which bypass
      // requests skip entirely, making this branch sound by construction
      // rather than statistically. (Without skip-read, `maxAge: 0` can be
      // satisfied: age is a ms-resolution float compared with strict `>`,
      // so a same-millisecond entry has age 0 ≤ 0, and cross-pod clock skew
      // makes age *negative* -- the producer-stamped `date` is the birth
      // basis.)
      //
      // Wrappers combine persisted entries with their own pending writes.
      // A pending entry can therefore produce a cache-served disposition even
      // when the store read reported a miss. The read channel reports the
      // actual store lookup; this channel reports the combined caller result.
      disposition:
        | "served-from-cache"
        | "served-stale-while-revalidating"
        | "served-stale-after-error";
      directivesImpliedBypass?: false;
      /**
       * The SERVED entry's (normalized) vary: identifying the
       * `(resourceId, vary)` variant the value came from. It is the same key
       * `store-entry` reports for the write that put it there (see
       * {@link CacheStoreEntryMessage.vary}), so a subscriber can attribute
       * serves to the exact stored variant -- e.g. count how many times one
       * version was served before a newer one replaced it. Keying on
       * `resourceId` alone gets that wrong the moment a producer varies:
       * every variant's serves land on whichever variant stored first.
       *
       * Reported per the branch, not the request: these entries come back
       * from the cache read already normalized, so publishing costs a property
       * read and nothing else.
       */
      vary: Vary<AnyParams>;
      /**
       * How old the SERVED entry was when it was served, in seconds since its
       * birth date (see `entryUtils.age`). This is the entry's age, not its
       * staleness: it does not depend on `freshUntilAge` or `maxAge`. It can be
       * slightly NEGATIVE when the producer's clock runs ahead of this one.
       */
      age: number;
    }
  | {
      disposition:
        | "served-from-producer"
        | "producer-error"
        | "cache-read-error"
        | "aborted";
      /**
       * True iff the consumer's directives forced producer contact
       * regardless of cache contents (`isRequestingCacheBypass`:
       * `maxAge: 0`). A pure request property -- and any of these three
       * dispositions can be bypass-triggered (the producer trip can fail
       * or be abandoned). Lets hit-rate dashboards separate bypass traffic
       * from real misses.
       */
      directivesImpliedBypass: boolean;
      /**
       * Absent on the whole producer branch, including `served-from-producer`
       * -- which DID hand the caller an entry. What this field identifies is
       * the stored variant a value was served OUT OF, and a produced value
       * came out of the origin: the variant it lands in belongs to the write,
       * which is reported on `store-entry` when (and only if) the
       * fire-and-forget store actually succeeds, and once per invocation
       * rather than once per collapsed rider. Publishing a vary here would
       * identify a variant this request never read, for a write that may
       * still fail.
       *
       * `producer-error` and `aborted` have no entry at all. In every case
       * the key is omitted rather than set to `{}`, which identifies a real
       * variant (see this file's overview).
       */
      vary?: undefined;
      /** No stored entry was served, so no age. Absent, never 0. */
      age?: undefined;
    }
  | {
      /**
       * The caller passed `onlyIfCached`, and nothing it could use was stored
       * or awaiting its store write, so the wrapper returned `undefined`
       * without contacting the producer. "Nothing it could use" includes an
       * entry usable only while revalidating, when the caller chose
       * `onUsableWhileRevalidate: "treat-as-miss"`, and any entry at all when
       * the directives requested a bypass: so this disposition does not mean
       * the store held nothing for the id.
       */
      disposition: "missed-on-only-if-cached";
      /**
       * True iff the consumer's directives requested a bypass (`maxAge: 0`),
       * which only the producer could satisfy: such a request misses without
       * a cache read. Lets dashboards separate "nothing usable was cached"
       * from "the directives ruled the cache out".
       */
      directivesImpliedBypass: boolean;
      /** No entry was served, so no variant. Absent, never `{}`. */
      vary?: undefined;
      /** No stored entry was served, so no age. Absent, never 0. */
      age?: undefined;
    };

/**
 * The message type published to the fetch diagnostics channel.
 */
export type CacheFetchMessage = Attribution & {
  /** Logical public-call duration, including all slots in a known set. */
  durationMs: number;
  resourceId: string;
  /**
   * The directives this caller sent, or `{}` when it sent none. An absent
   * `maxAge` means the caller set no age limit.
   */
  directives: ReadonlyDeep<ConsumerDirectives>;
  /**
   * True if this request's own SETTLEMENT rode an already-in-flight producer
   * call -- it was answered (or errored/aborted) via an invocation that
   * another request initiated. Each `collapsed: true` fetch is one of the
   * rides that the produce channel's `collapsedRequestCount` counts.
   *
   * A cache-served settlement reports false: no producer call served it. That
   * holds even when the fetch also started a background revalidation that
   * rode an in-flight invocation. The revalidation is a separate request with
   * no fetch message of its own, so its ride appears only in
   * `collapsedRequestCount`.
   *
   * In the base (not the union) because it doesn't co-vary with the bypass
   * flag: e.g. `served-stale-after-error` can be collapsed (a rider on a
   * failed shared invocation falling back to its own if-error entry) but
   * never bypassed.
   */
  collapsed: boolean;
} & CacheFetchDisposition;

/**
 * The diagnostics channel for fetch events. Subscribe with
 * `cacheFetchChannel.subscribe((message) => …)` for an inferred
 * `CacheFetchMessage`, or by name via `CACHE_FETCH_CHANNEL_NAME`.
 */
export const cacheFetchChannel = typedChannel<CacheFetchMessage>()(
  CACHE_FETCH_CHANNEL_NAME,
);

/**
 * Publishes a fetch event to the diagnostics channel.
 * @internal
 */
export function publishCacheFetch(message: CacheFetchMessage): void {
  cacheFetchChannel.publish(message);
}

/**
 * Name of the diagnostics channel that fires once per actual producer
 * invocation, when the invocation settles -- foreground misses AND
 * background revalidations (whose outcome is invisible on the fetch channel,
 * arriving after the triggering fetch event already shipped).
 */
export const CACHE_PRODUCE_CHANNEL_NAME = "@zingage/cache:produce";

/**
 * The message type published to the produce diagnostics channel.
 */
export type CacheProduceMessage = {
  cache: string;
  /**
   * True when at least one request of this invocation came from the
   * automatic queue, including the flush that `close()` starts. False for
   * every single `produce` call, and for a `produceMany` call whose requests
   * all skipped the accumulation wait with `autoBatch: { producer: false }`.
   * One invocation can mix both kinds of request, and then reports true.
   */
  autoBatched: boolean;
  /** Requests in this invocation. */
  requestCount: number;
  /** Failed result slots, or every request when the invocation rejects. */
  failedRequestCount: number;
  /**
   * Time the requests waited before the producer was invoked, summed over
   * requests: in the automatic queue, and for a slot under
   * `maxConcurrentProducerCalls`. It is measured, so it is close to zero,
   * not exactly zero, for an invocation that nothing held back.
   */
  queueWaitTotalMs: number;
  /**
   * Why the producer was contacted. Compatible requests keep their initiating
   * cause when callers join them. A bulk invocation reports `mixed` when its
   * distinct requests have different initiating causes.
   *
   * Bypass never shares a request with the other two causes: the collapse key
   * includes the request's directives, so a `maxAge: 0` caller and a
   * plain-miss caller never share one. Miss and revalidation callers use
   * identical directives and CAN share one: a same-key miss arriving while a
   * revalidation is in flight rides it (and vice versa) without re-labeling
   * the trigger.
   */
  trigger: "miss" | "revalidation" | "bypass" | "mixed";
  /**
   * The requests this invocation covered, in the order the producer received
   * them. Length 1 except for bulk producers, whose batches MAY span resource
   * types -- so read each element's own `resourceType`; do not treat
   * `requests[0].resourceType` as the invocation's type.
   *
   * `directives` are the ones the producer received for that element, or `{}`
   * when the initiator sent none. Riders sent the same directives, because the
   * collapse key includes them; each rider also reports its own on `fetch`.
   * Elements of one bulk batch can have different directives.
   */
  requests: readonly {
    resourceType: string;
    resourceId: string;
    directives: ReadonlyDeep<ConsumerDirectives>;
  }[];
  /**
   * The requests that rode this invocation's tasks instead of starting their
   * own producer work, summed over the invocation's requests (≥ 0). Each one
   * is a producer request that collapsing saved. A request that starts a task
   * does not count, so a lone single-request call reports 0.
   *
   * It counts requests, not callers. So it counts:
   * - a duplicate request in one wrapped call, which rides the task that the
   *   call's first copy started;
   * - a call with `autoBatch: { producer: false }` that rides tasks still
   *   waiting in the automatic queue;
   * - a rider that later cancels.
   *
   * Requests that automatic batching merges into one invocation do not count,
   * because each of them starts its own task.
   *
   * Every `collapsed: true` fetch is one of these rides. A background
   * revalidation that rides a task counts too, but it has no fetch message of
   * its own. So the sum of `collapsedRequestCount` is at least the number of
   * `collapsed: true` fetches.
   *
   * May undercount by riders that attach in the settlement's microtask window:
   * the just-settled invocation serves them, but this count was already read.
   */
  collapsedRequestCount: number;
  outcome: "success" | "error";
  durationMs: number;
};

/**
 * The diagnostics channel for produce events. Subscribe with
 * `cacheProduceChannel.subscribe((message) => …)` for an inferred
 * `CacheProduceMessage`, or by name via `CACHE_PRODUCE_CHANNEL_NAME`.
 */
export const cacheProduceChannel = typedChannel<CacheProduceMessage>()(
  CACHE_PRODUCE_CHANNEL_NAME,
);

/**
 * Publishes a produce event to the diagnostics channel.
 * @internal
 */
export function publishCacheProduce(message: CacheProduceMessage): void {
  cacheProduceChannel.publish(message);
}

/**
 * Name of the diagnostics channel that fires once per entry that
 * `Cache.store()` passes to its backing store, reporting how the entry's value
 * relates to what was already stored for the same `(id, vary)` variant (see
 * {@link StoreEntryRelationship}) -- or `undefined` when the store didn't
 * report a relationship for the entry. An entry with no retention time (for
 * example, `storeFor: 0`; see `Cache.store`) is not passed to the store, so it
 * fires nothing.
 *
 * Attribution comes from classifying the entry's own id -- which is what
 * makes supplemental writes and direct `Cache.store()` calls correctly
 * attributed with no name threading.
 *
 * Subscribers can use these events to, e.g., observe how often cached data is
 * actually changing at the origin, and at what age (see
 * {@link CacheStoreEntryComparison}).
 */
export const CACHE_STORE_ENTRY_CHANNEL_NAME = "@zingage/cache:store-entry";

/**
 * How a stored entry compared with what its variant previously held. A union,
 * so that only a message that reports a comparison can carry the age of the
 * data it compared with.
 */
export type CacheStoreEntryComparison =
  | {
      /**
       * `"is-new"`, or `undefined` when the store didn't report a relationship
       * for this entry (it didn't perform the check, the entry had empty
       * validators so there was nothing to compare on, or the entry was an
       * in-call duplicate that lost to a newer entry for the same variant and
       * so was never persisted). See {@link StoreEntryRelationship}.
       */
      relationshipToExistingStoredData: "is-new" | undefined;
      /** Nothing was compared, so no age. Absent, never 0. */
      ageOfExistingStoredData?: undefined;
    }
  | {
      /** See {@link StoreEntryRelationship}. */
      relationshipToExistingStoredData: Exclude<
        StoreEntryRelationship,
        "is-new"
      >;
      /**
       * How old the compared stored data was, in seconds, when the new data was
       * generated: the time between the two birth dates. With
       * `relationshipToExistingStoredData`, it answers how often data changes
       * within a given age, i.e. how often a `maxAge` of that age would have
       * served outdated content.
       *
       * Measured to the new entry's birth date rather than to the time of the
       * write, so that a slow store or a producer that is itself a cache doesn't
       * inflate it. NEGATIVE when the write put older data over newer data.
       *
       * OMITTED when it isn't known: the store didn't report the birth date (see
       * `StoreEntryResult.existingStoredDataBirthDate`), or a producer gave a
       * non-finite `initialAge` or an invalid `date`.
       */
      ageOfExistingStoredData?: number;
    };

/**
 * The message type published to the store-entry diagnostics channel.
 */
export type CacheStoreEntryMessage = Attribution & {
  /** The stored entry's resource id */
  resourceId: string;
  /**
   * The stored entry's (normalized) vary object -- the second half of the
   * `(resourceId, vary)` pair identifying the variant this write targeted,
   * and the join key `read`/`fetch` report for the serves out of that
   * variant (see this file's overview).
   */
  vary: Vary<AnyParams>;
  /** The stored entry's validators, on which the comparison was keyed */
  validators: Partial<AnyValidators>;
} & CacheStoreEntryComparison;

/**
 * The diagnostics channel for store-entry events. Subscribe with
 * `cacheStoreEntryChannel.subscribe((message) => …)` for an inferred
 * `CacheStoreEntryMessage`, or by name via `CACHE_STORE_ENTRY_CHANNEL_NAME`.
 */
export const cacheStoreEntryChannel = typedChannel<CacheStoreEntryMessage>()(
  CACHE_STORE_ENTRY_CHANNEL_NAME,
);

/**
 * Publishes a store-entry event to the diagnostics channel.
 * @internal
 */
export function publishCacheStoreEntry(message: CacheStoreEntryMessage): void {
  cacheStoreEntryChannel.publish(message);
}

/**
 * One physical Store read by a `Cache`: one `getMany` call for a batch of
 * reads, or one `get` call to a Store that has no `getMany`.
 * Empty calls and entirely cancelled automatic batches emit nothing. Requests
 * cancelled before dispatch do not count. No resource IDs, payloads, or error
 * values are included.
 */
export type CacheReadStoreMessage = {
  /** Cache instance name (constructor `options.name`). */
  cache: string;
  /** The Store method the Cache called. */
  operation: "get" | "getMany";
  /**
   * True when at least one request of this Store call came from automatic
   * accumulation. False when every request skipped the accumulation wait
   * with `autoBatch: false`, and for every call to a Store that has no
   * `getMany`. One Store call can mix both kinds of request, and then
   * reports true.
   */
  autoBatched: boolean;
  /**
   * `failure` when any slot holds an Error or the whole call failed.
   * `cancelled` when a Store call rejects after every caller of its requests
   * cancelled. The signal of a Store call aborts only when the signals of
   * all its requests have aborted, automatic or not. A Store call with a
   * request that has no signal gets no signal. A Store call that some caller
   * still waits for keeps the Store's eventual outcome after a cancellation.
   */
  outcome: "success" | "failure" | "cancelled";
  /** Dispatched request slots, including duplicate requests. */
  requestCount: number;
  /**
   * Error slots, or every dispatched request when the whole call fails.
   * Zero for a `cancelled` call.
   */
  failedRequestCount: number;
  /**
   * Entries returned in successful slots, even when another slot fails.
   * Zero when the whole call fails.
   */
  entryCount: number;
  /**
   * Time spent in the Store call and the Cache's result-shape check, without
   * Cache classification. Not database execution time or a query count: a
   * Store can run several queries or use no database.
   */
  durationMs: number;
  /**
   * Time the dispatched requests waited before the Store call, summed over
   * requests: in the automatic queue, and for a slot under
   * `maxConcurrentStoreReads`. Divide by `requestCount` for the mean. It is
   * measured, so it is close to zero, not exactly zero, for a read that
   * nothing held back.
   */
  queueWaitTotalMs: number;
};
export const CACHE_READ_STORE_CHANNEL_NAME = "@zingage/cache:read-store";
export const cacheReadStoreChannel = typedChannel<CacheReadStoreMessage>()(
  CACHE_READ_STORE_CHANNEL_NAME,
);
