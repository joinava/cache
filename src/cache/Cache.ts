import { sumBy } from "es-toolkit";
import { isNonEmptyArray, mapNonEmpty } from "type-party/runtime/nonempty.js";
import type { ReadonlyDeep } from "type-fest";
import type { PickEach } from "type-party";
import {
  type CacheReadMessage,
  cacheReadStoreChannel,
  cacheStoreEntryChannel,
  publishCacheRead,
  readOutcomeOf,
  publishCacheStoreEntry,
  type CacheStoreEntryComparison,
} from "../diagnostics.js";
import type { ReadonlyConsumerRequest } from "../types/03_ConsumerRequest.js";
import {
  type Entry,
  type NormalizeParamName,
  type NormalizeParamValue,
} from "../types/06_Normalization.js";
import {
  type AnyParams,
  type AnyParamValue,
  type AnyValidators,
  type CacheSpec,
  type ConsumerDirectives,
  type Logger,
  type ProducerResultResource,
  type ResourceTypeName,
  type ResourceTypes,
  type SpecForId,
  type SpecOf,
  type Store,
  type StoreEntryResult,
  type StoreGetManyRequest,
  type Vary,
} from "../types/index.js";
import {
  AmbiguousResourceTypeError,
  classifyIdAgainst,
  resourceTypesEntries,
  UnclassifiableIdError,
  type ResourceTypesEntries,
} from "../resourceTypeClassification.js";
import { type Bind1 } from "../types/utils.js";
import {
  normalizeParams,
  normalizeProducerResultResource,
  normalizeVary,
} from "../utils/normalization.js";
import * as entryUtils from "../utils/normalizedProducerResultResourceHelpers.js";
import {
  classifyCacheEntries,
  mergeCacheLookups,
  type CacheLookupResult,
} from "../utils/cacheHelpers.js";
import { allAborted } from "../utils/allAborted.js";
import type { CacheOptions } from "./CacheOptions.js";
import { PendingResources } from "./pendingResources.js";
import pLimit from "p-limit";
import {
  ConcurrencyLimit,
  createDispatcher,
  fifoBatches,
  PendingPromisesTracker,
  TimeSliceBudget,
  type Dispatcher,
  type Item,
} from "@zingage/scheduling";
import {
  readStoreObserved,
  raceWithSignal,
  asError,
  assertUnreachable,
  isContractError,
  queueWaitMs,
  defaultLoggersByComponent,
  SINGLE_STORE_READS_PER_SET,
  timeSlicedMapNonEmpty,
} from "../utils/utils.js";
import {
  msSince,
  performanceNow,
  type PerformanceNow,
} from "../utils/performanceNow.js";

/**
 * The default `readBatching.maxBatchSize`. It is larger than the producer
 * default (`DEFAULT_MAX_BATCH_SIZE`, 20), because a wrapped `getMany` sends one `Cache.get` per item,
 * and every batch is its own concurrent Store call: a 1,000-item
 * set makes 10 Store calls at 100, and 50 at 20. It stays well below a full
 * Postgres chunk (1,000 requests), because stored entries can be large and
 * one call returns every matching payload.
 */
const DEFAULT_READ_BATCH_SIZE = 100;

/** Options for {@link Cache.get} and {@link Cache.getMany}. */
export type ReadOptions = {
  signal?: AbortSignal | undefined;
  /**
   * `false` skips the wait that accumulates an automatic batch: the call's
   * reads are ready for a Store call at once. It changes only the wait. The
   * reads still go to the Store in calls of at most
   * `readBatching.maxBatchSize`, so a large call can be several Store calls,
   * and a Store call with room also takes other callers' waiting reads
   * along, before their own schedule runs. The reads still wait for a slot under
   * `maxConcurrentStoreReads`. A Store without `getMany` never accumulates,
   * so the option changes nothing there. `true` is not accepted, because
   * accumulation is already the default.
   */
  autoBatch?: false | undefined;
};

/**
 * This class implements a cache using a generalized version of HTTP's
 * underlying caching model, but w/o encoding HTTP-specific details (like header
 * parsing), so that it can be useful in more contexts. As part of this
 * generalization, this class talks about a cached value's "id and request
 * params" rather than its "URI and request headers", and cache directives are
 * provided as explicit arguments (not header strings). Similarly, it refers to
 * the "producer and consumer" of cached values, rather than the "server and the
 * client". Beyond renaming, it leaves open the set of available validators for
 * users to define (e.g., db row version numbers), rather than hard-coding HTTP
 * validators like etags and last-modified dates, and it supports a set of
 * directives somewhat more general than their HTTP equivalents.
 *
 * For (critical) background details on the HTTP caching model, see the docs.
 *
 * The cache is parameterized over a {@link ResourceTypes} registry, which names
 * each kind of resource the cache can hold and pairs it with a runtime
 * classifier for its id sub-space plus a (phantom) content type. The cache's
 * {@link CacheSpec} union is derived from the registry via {@link SpecOf}: the
 * get/getMany/store methods narrow the content type based on the id of
 * each request, and reject mismatched (id, content) pairs at compile time. At
 * runtime, every id the cache sees (requests, stored entries -- primary and
 * supplemental -- and deletes) is classified against the registry, and ids that
 * match zero or multiple resource types are loudly rejected.
 *
 * TODO: support the concept of warnings. See
 * https://tools.ietf.org/html/rfc7234#section-5.5
 */
export default class Cache<
  const RT extends ResourceTypes = ResourceTypes,
  Validators extends AnyValidators = AnyValidators,
  in out Params extends AnyParams = AnyParams,
  StoreSupportedTypes extends CacheSpec = SpecOf<RT>,
> {
  readonly #logger: Bind1<Logger, "cache">;
  /**
   * The Store, typed over this cache's own spec. See the constructor for why
   * that view of a wider Store is sound.
   */
  readonly #dataStore: Store<SpecOf<RT>, Validators, Params>;
  /**
   * Runs every Store read. For a Store with `getMany`, reads accumulate into
   * batches, and each batch is one `getMany` call. For a Store without it,
   * each read is its own `get` call, ready at once. With
   * `maxConcurrentStoreReads`, a call waits for a slot. Reads never share
   * work, because a shared read would replay a freshness decision that was
   * made at another time (see the comment before the read is submitted in
   * `#getWithoutPending`). So the dispatcher has no `Sharing` in front of it.
   */
  readonly #readDispatcher: Dispatcher<
    StoreRead<RT, Params>,
    Entry<SpecOf<RT>, Validators, Params>[]
  >;
  /**
   * True for a Store without `getMany` when the cache has no
   * `maxConcurrentStoreReads`. Nothing else then bounds the `get` calls of a
   * known-set read, so `getMany` starts at most
   * {@link SINGLE_STORE_READS_PER_SET} of its own reads at one time.
   * Computed once in the constructor, because the cache does not keep the
   * option.
   */
  readonly #capsEachKnownSet: boolean;
  #closed = false;
  #closePromise: Promise<void> | undefined;
  /**
   * Accepted operations that can still reach the Store. close() waits for
   * them, then closes the Store. So one tracked operation must cover
   * every step of a public call that ends in a Store call, including steps
   * such as normalization that run before the call starts. Each public call
   * tracks itself, except `get`: it submits its read synchronously, and the
   * read dispatcher tracks every Store call. close() closes the dispatcher
   * first.
   */
  readonly #operations = new PendingPromisesTracker();
  /**
   * The resources of each `store` call whose write has not settled. The
   * public `get` and `getMany` merge them with the Store's candidates.
   * See {@link PendingResources} for why the overlay exists and for its rules.
   *
   * ## Read order
   *
   * Each read takes its pending snapshot synchronously, BEFORE it starts the
   * Store read. A write can land, and leave the overlay, while the Store read
   * is running. If the snapshot came after the read, a call could then miss
   * in both places and run the producer again. The snapshot is classified at
   * snapshot time, like the Store's candidates are classified at read time.
   *
   * ## Every read also reaches the Store
   *
   * The overlay adds candidates; it never answers a request alone. `get` and
   * `getMany` read the Store for every request, also when a pending
   * entry already matches, because the Store can hold a better candidate:
   *
   * - a newer persisted entry, from another client or process, which wins
   *   under the canonical selection rules;
   * - a fresh `usable` entry where the pending one is only usable while
   *   revalidating or on error;
   * - more `validatable` entries.
   *
   * Each read also emits its `read` diagnostics message. Skipping the read
   * when the pending lookup has a fresh `usable` entry would be correct for
   * the caller's directives, but a newer persisted entry would then lose.
   * That saves a round trip only while a write is in flight, so the cache
   * does not do it.
   *
   * ## Duplicate `validatable` entries
   *
   * A write can land while a read runs, after the read took its snapshot (see
   * "Read order"). The Store then returns the persisted copy, and the
   * snapshot still holds the pending copy. The other result keys each select
   * one entry, so only `validatable` can list the resource twice.
   *
   * TODO: Deduplicate `validatable` by validators. Two entries with the same
   * id, normalized `vary`, and validators describe the same resource state,
   * because that is what a validator identifies. Duplicates come only from
   * the pending snapshot, which is small, so comparing each pending entry
   * against the stored ones is cheap. Validators are user-defined objects, so
   * the comparison must be structural.
   */
  readonly #pending: PendingResources<SpecOf<RT>, Validators, Params>;
  /**
   * The write behind each pending entry that a read returned. Filled at
   * snapshot time, because the overlay drops an entry once its write settles,
   * and a caller may ask after that. Weak, so an entry that nobody holds any
   * longer drops out on its own.
   */
  readonly #writeByEntry = new WeakMap<object, Promise<void>>();
  readonly #onGetAfterClose: "throw" | "act-empty";
  readonly #onStoreAfterClose: "throw" | "no-op";
  readonly #resourceTypeEntries: ResourceTypesEntries<RT>;
  readonly #staleCeiling: ((id: string) => number | undefined) | undefined;

  /**
   * Names this cache instance (≈ the backing table) in every diagnostics
   * message. Instance-unique per process by convention; uniqueness is not
   * enforced.
   */
  public readonly name: string;

  /**
   * The cache's resource-type registry (constructor `options.resourceTypes`).
   *
   * Note: beyond letting callers introspect the registry, this public
   * property is what lets the producer wrappers *infer* `RT` from a cache
   * value: the other RT-mentioning members (`classify`'s
   * `ResourceTypeName<RT>`, the `SpecOf<RT>`-derived method types) are
   * keyof-/conditional-shaped and unusable as inference sources, so without
   * a bare-`RT` member, wrapping a cache built over a narrowed one-entry
   * registry would collapse `RT` to its constraint (producer `req.id` would
   * become plain `string`).
   */
  public readonly resourceTypes: RT;

  public readonly normalizeParamName: NormalizeParamName<Params>;
  public readonly normalizeParamValue: NormalizeParamValue<Params>;

  constructor(
    options: CacheOptions<RT, Validators, Params, StoreSupportedTypes>,
  ) {
    const unboundLogger = options.logger ?? defaultLoggersByComponent.cache;
    this.#logger = unboundLogger.bind(null, "cache");
    // SAFETY: `CoveringStore` already checked that the Store supports at least
    // `SpecOf<RT>`. The Store's spec may be wider, and `Store` is invariant in
    // it, so TS cannot see the narrower view as assignable. The view is sound
    // because the cache only ever sends the Store ids and entries of its own
    // spec, and a Store returns only entries for the ids it was asked for.
    this.#dataStore = options.store as unknown as Store<
      SpecOf<RT>,
      Validators,
      Params
    >;
    const storeReadLimit =
      options.maxConcurrentStoreReads === undefined ||
      options.maxConcurrentStoreReads === Infinity
        ? undefined
        : new ConcurrencyLimit(options.maxConcurrentStoreReads);
    const hasGetMany = this.#dataStore.getMany !== undefined;
    this.#readDispatcher = createDispatcher({
      waiting: hasGetMany
        ? fifoBatches({
            maxBatchSize: DEFAULT_READ_BATCH_SIZE,
            ...options.readBatching,
            // `batchScheduleFn` decides when accumulated reads leave, also
            // when they already fill a call.
            eligibleWhenFull: false,
          })
        : undefined,
      admitter: storeReadLimit,
      invoke: (reads) => this.#readStore(reads),
    });
    this.#capsEachKnownSet = !hasGetMany && storeReadLimit === undefined;
    this.#onGetAfterClose = options.onGetAfterClose ?? "throw";
    this.#onStoreAfterClose = options.onStoreAfterClose ?? "throw";
    this.name = options.name;
    this.resourceTypes = options.resourceTypes;
    this.#resourceTypeEntries = resourceTypesEntries(options.resourceTypes);
    this.#staleCeiling = options.staleCeiling;
    this.normalizeParamName = options.normalizeParamName ?? ((it) => it);
    this.normalizeParamValue =
      options.normalizeParamValue ??
      (<K extends keyof Params>(_name: K, v: AnyParamValue) =>
        v as Params[K] & AnyParamValue);
    this.#pending = new PendingResources(this.normalizeVary);
  }

  /** The checked `staleCeiling` of one resource; undefined means no cap. */
  #staleCeilingFor(id: string): number | undefined {
    const ceiling = this.#staleCeiling?.(id);
    if (ceiling !== undefined && !(Number.isFinite(ceiling) && ceiling >= 0)) {
      throw new RangeError(
        "staleCeiling must return a finite nonnegative number or undefined",
      );
    }
    return ceiling;
  }

  // Create this as an instance member to get `this` binding
  public readonly normalizeParams = (params: ReadonlyDeep<Partial<Params>>) =>
    normalizeParams(this.normalizeParamName, this.normalizeParamValue, params);

  // Create this as an instance member to get `this` binding
  public readonly normalizeVary = (vary: Vary<Params>) =>
    normalizeVary(this.normalizeParamName, this.normalizeParamValue, vary);

  /**
   * Total classification of an id against the cache's registry: evaluates
   * EVERY registry entry's `matches` guard, and returns the name of the one
   * resource type that matched.
   *
   * Throws {@link UnclassifiableIdError} (0 matches) or
   * {@link AmbiguousResourceTypeError} (>1 match); every guard is evaluated
   * (rather than first-match-wins) so registry overlaps are caught the first
   * time an id hits them.
   *
   * Classification runs on every get/getMany request id, every stored entry
   * id (primary and supplemental), and every delete id -- classification
   * failures reject the operation BEFORE touching the store.
   *
   * A guard that THROWS is treated as not matching: guards routinely reject
   * foreign ids by failing to parse them (e.g. a `JSON.parse`-based guard
   * fed a non-JSON id), so a throw is a "no" -- and when no type ends up
   * matching, the guard error(s) surface as the
   * {@link UnclassifiableIdError}'s `cause` rather than leaking as a raw
   * parse error with no cache/id attribution.
   */
  public classify(id: string): ResourceTypeName<RT> {
    const classification = classifyIdAgainst(this.#resourceTypeEntries, id);
    switch (classification.matched) {
      case "one": {
        return classification.name;
      }
      case "none": {
        throw new UnclassifiableIdError({
          cacheName: this.name,
          id,
          cause: classification.cause,
        });
      }
      case "many": {
        throw new AmbiguousResourceTypeError({
          cacheName: this.name,
          id,
          matchedResourceTypes: classification.names,
        });
      }
      default: {
        return assertUnreachable(classification);
      }
    }
  }

  /**
   * Gets relevant items from the cache, always returning a promise for an
   * object with four possible keys:
   *
   * - `usable`: this is the cached value (if any) that satisfies the consumer's
   *   request, given its cache directives, without requiring even background
   *   revalidation. **If this key holds a value, all other keys in this object
   *   will be undefined/empty.** This value will almost always be fresh, since
   *   stale values aren't usable by defualt; the exception is if the consumer
   *   allowed stale responses (sans revalidation) through the `maxStale`
   *   directive. If multiple cached values would've have been suitable, this
   *   holds the preferred one (which currently means the newest).
   *
   * - `usableWhileRevalidate`: this holds the preferred response (if any)
   *   that's usable to satisfy the client's request, but that must be
   *   (re-)validated in the background.
   *
   * - `usableIfError`: holds an entry (if any) that's usable only in case of an
   *   error reaching the producer while trying to fetch/revalidate the cached
   *   value. If there's a `usableWhileRevalidate` response, this key will
   *   always be empty [because the usableWhileRevalidate response should be
   *   returned before calling the producer, so there's no chance on an error.]
   *
   * - `validatable`: when validation is necessary (either because no usable
   *    response is held by the cache, or the usable response requires
   *    background re-validation), this array holds all entries in the cache
   *    that have validation info -- including, possibly, responses present in
   *    the other returned keys -- and that would be usable were the producer to
   *    confirm (revalidate) that the resource's current state matches the state
   *    identified by the validation info. Otherwise, this array is empty. These
   *    are returned so that the user can make a conditional request for the
   *    latest content that takes into account the validation info (e.g., the
   *    etags w/ `If-None-Match`) of these saved responses. These responses are
   *    probably stale, but it's possible they're not (e.g., if consumer used a
   *    maxAge directive shorter than the producer's freshness lifetime).
   *
   * The result's content type is narrowed to the spec variants whose id is
   * compatible with `req.id`. So, e.g., if the cache's `Spec` is a union and
   * `req.id` is a literal that only matches one variant, callers don't have to
   * narrow the returned content themselves.
   *
   * Emits one `read` diagnostics message (see `CACHE_READ_CHANNEL_NAME`) per
   * call: the lookup result on success, or `found: "read-failed"` with the
   * error if the store threw (and then the error still propagates). An
   * *aborted* read emits nothing, matching the `throwIfAborted` fast path.
   *
   * A bulk-capable Store accumulates reads from many `get` and
   * {@link Cache.getMany} calls into shared Store calls. With
   * `autoBatch: false`, the read skips the accumulation wait.
   *
   * This is a hot path. A wrapped client's `get` calls it once, and a wrapped
   * `getMany` calls it once per item, and lets the read dispatcher group the
   * Store calls. So `get` keeps per-call work small: one request, no per-call
   * arrays, and no time slicing or awaits beyond the Store read. That is why
   * it does not share `getMany`'s pipeline. The two share their per-request
   * steps instead: the closed-cache check, the `read` messages, and the
   * lookup.
   *
   * If Store.getMany returns an Error in this request's slot, only this caller
   * rejects. Other callers in the batch retain their hits or misses.
   * A rejected store promise rejects every non-cancelled caller in the batch.
   *
   * The result also considers the entries of every `store` call whose write has
   * not settled. The Store is read even when a pending entry matches (see
   * `#pending`). While a write is in flight, `validatable` can list one
   * resource twice: once from the Store and once from the pending write.
   */
  public async get<Id extends SpecOf<RT>["id"]>(
    req: ReadonlyConsumerRequest<Params, Id>,
    options?: ReadOptions,
  ): Promise<CacheLookupResult<SpecForId<SpecOf<RT>, Id>, Validators, Params>> {
    options?.signal?.throwIfAborted();
    // Synchronous, so it runs before the Store read starts (see "Read order"
    // on `#pending`).
    const pending = this.#pendingLookup(req);
    const stored = await this.#getWithoutPending(req, options);
    // Stored candidates precede pending candidates. The canonical selector
    // chooses the later pending candidate when birth dates are equal.
    return pending === undefined
      ? stored
      : mergeCacheLookups([stored, pending]);
  }

  /** {@link Cache.get} without the pending writes: the Store read alone. */
  async #getWithoutPending<Id extends SpecOf<RT>["id"]>(
    req: ReadonlyConsumerRequest<Params, Id>,
    options?: ReadOptions,
  ): Promise<CacheLookupResult<SpecForId<SpecOf<RT>, Id>, Validators, Params>> {
    options?.signal?.throwIfAborted();
    // Classify up front: a classification failure rejects before we touch the
    // store.
    const resourceType = this.classify(req.id);

    const target: ReadTarget = { resourceType, id: req.id, requestIndex: 0 };
    const readStartedAt = performanceNow();

    if (this.#actEmptyBecauseClosed("get")) {
      this.#publishRead(target, readStartedAt, { found: "none" });
      return { validatable: [] };
    }

    const now = new Date();
    this.#logger("trace", "received get request", {
      id: req.id,
      params: req.params,
    });

    const storeRequest = {
      id: req.id,
      params: this.normalizeParams(req.params),
    };

    // Unlike producer invocations, store reads are NOT collapsed: N concurrent
    // identical requests get N separate lookup results. A point read is cheap
    // next to the producer calls collapsing exists to protect.
    //
    // Read batching does not change that. It batches the QUERY only: the
    // accumulated reads share one `store.getMany()` call, but each request
    // still gets its own slot of that call's result, and the code below still
    // classifies it against this call's own `now`. Requests share one query,
    // never one result.
    //
    // Worth knowing if that ever changes: reads must not reuse results across
    // a time window the way producer invocations do. A lookup result is a
    // freshness decision evaluated at a specific `now`, so replaying one
    // serves decisions computed against a stale clock. Only a PENDING-only
    // promise share is sound, which bounds the skew to the read's own
    // duration.
    //
    // Submitted synchronously, so a close() that starts later waits for the
    // read: the dispatcher tracks it.
    //
    // The dispatcher takes a read that still waits out of its queue when the
    // signal aborts. A read whose Store call has started keeps running, and
    // `raceWithSignal` rejects this caller at once.
    const signal = options?.signal;
    const read = this.#readDispatcher.submit(
      { request: storeRequest, signal, budget: undefined },
      { signal, expedite: options?.autoBatch === false },
    );

    let cacheEntries: Entry<SpecOf<RT>, Validators, Params>[];
    try {
      cacheEntries = await raceWithSignal(read.result, signal);
    } catch (error) {
      // An *aborted* read is not a failed read: the caller cancelled, and
      // aborts already emit nothing (the `throwIfAborted` at the top of this
      // method rejects before any message), so staying silent keeps that
      // consistent instead of inflating read-failure rates with client
      // cancellations.
      if (signal?.aborted !== true) {
        this.#publishRead(target, readStartedAt, {
          found: "read-failed",
          error,
        });
      }

      throw error;
    }

    this.#logger("trace", "received entries from the store", {
      resultCount: cacheEntries.length,
    });

    // The dispatcher is not typed per id, so the entries are narrowed here.
    // The Store returns only entries for the requested id.
    return this.#lookup(
      cacheEntries as Entry<SpecForId<SpecOf<RT>, Id>, Validators, Params>[],
      req.directives,
      now,
      target,
      readStartedAt,
    );
  }

  /**
   * Reads a known set of requests. Returns one lookup or Error per request,
   * in request order.
   *
   * Each request is its own read, as if each were its own {@link Cache.get}
   * call, so the set can share Store calls with other callers, and the batch
   * limit can split it. By default the reads join the automatic
   * accumulation. With `autoBatch: false` they skip that wait, and are
   * ready for a Store call at once; the batch limit still splits them. A
   * Store without `getMany` never accumulates. It reads each request with
   * its own `get` call in both modes. Without `maxConcurrentStoreReads`,
   * one call then runs at most 10 of its `get` calls at one time.
   *
   * Preserves positional successes and operational errors. Cancellation and
   * invalid contracts reject the complete public call. Classification and
   * parameter normalization run for the whole set before any Store read, so
   * such a failure rejects the call and reads nothing.
   *
   * The result is a tuple typed per-request: each output slot's content type
   * is narrowed to the spec variants compatible with the corresponding input
   * request's id. A slot holds an Error when the read failed for that request.
   *
   * Emits one `read` diagnostics message PER request: the lookup result on
   * success, or `found: "read-failed"` with the error for a failed request. An
   * *aborted* read emits nothing.
   *
   * Like {@link Cache.get}, each result also considers the pending writes.
   * Every request is read from the Store, also when a pending entry matches.
   * As in `get`, a slot's `validatable` can list one
   * resource twice while its write is in flight.
   *
   * @param requests Array of consumer requests to process
   * @returns Promise that resolves to one CacheLookupResult or Error per
   * request, in the same order as the input requests
   */
  public async getMany<
    const Reqs extends readonly ReadonlyConsumerRequest<
      Params,
      SpecOf<RT>["id"]
    >[],
  >(
    requests: Reqs,
    options?: ReadOptions,
  ): Promise<GetManyResults<Reqs, RT, Validators, Params>> {
    options?.signal?.throwIfAborted();
    // All snapshots precede the Store reads (see "Read order" on `#pending`).
    const pending = requests.map((request) => this.#pendingLookup(request));
    const stored = await this.#getManyWithoutPending(requests, options);

    // SAFETY: slot i holds request i's lookup, or an Error. The mapped type
    // narrows each slot by its own request's id, which a `map` cannot express.
    return stored.map((storedLookup, index) => {
      const lookup = pending[index];
      return storedLookup instanceof Error || lookup === undefined
        ? storedLookup
        : mergeCacheLookups([storedLookup, lookup]);
    }) as GetManyResults<Reqs, RT, Validators, Params>;
  }

  /**
   * {@link Cache.getMany} without the pending writes.
   */
  async #getManyWithoutPending<
    const Reqs extends readonly ReadonlyConsumerRequest<
      Params,
      SpecOf<RT>["id"]
    >[],
  >(
    requests: Reqs,
    options?: ReadOptions,
  ): Promise<GetManyResults<Reqs, RT, Validators, Params>> {
    options?.signal?.throwIfAborted();
    if (!isNonEmptyArray(requests)) {
      return [] as GetManyResults<Reqs, RT, Validators, Params>;
    }

    // Classify every request id up front: a classification failure rejects
    // the whole operation before we touch the store.
    const targets: readonly ReadTarget[] = mapNonEmpty(
      requests,
      (req, requestIndex) => ({
        resourceType: this.classify(req.id),
        id: req.id,
        requestIndex,
      }),
    );
    const readStartedAt = performanceNow();

    if (this.#actEmptyBecauseClosed("getMany")) {
      return mapNonEmpty(requests, (_req, i) => {
        this.#publishRead(targets[i]!, readStartedAt, { found: "none" });
        return { validatable: [] };
      }) as GetManyResults<Reqs, RT, Validators, Params>;
    }

    const now = new Date();
    this.#logger("trace", "received getMany request", {
      requestCount: requests.length,
      requests: requests.map((r) => ({ id: r.id, params: r.params })),
    });
    this.#logger("trace", "requested entries from the store");

    // Store requests retain separate slots, even when their IDs are equal.
    // Freshness belongs to each logical read, never to shared physical work.
    //
    // The call is accepted, so close() must wait for its read. Normalization
    // can yield to the event loop before the read starts, so one tracked
    // operation covers normalization and the read.
    const storeRead = this.#operations.run(async () => {
      const storeRequests = await timeSlicedMapNonEmpty(requests, (req) => ({
        id: req.id,
        params: this.normalizeParams(req.params),
      }));
      return this.#readEach(storeRequests, options);
    });

    const cacheEntriesForRequests = await raceWithSignal(
      storeRead,
      options?.signal,
    ).catch((error: unknown) => {
      // One message PER REQUEST, not one per call, before the error
      // propagates: the channel is one-message-per-lookup, so subscribers can
      // use it as a total denominator. A failed known-set read is N lookups
      // that all failed together. One message for the set would make a
      // subscriber's per-id read counts disagree with the successful path.
      // An *aborted* read is not a failed read: the caller cancelled, and
      // aborts already emit nothing (the `throwIfAborted` at the top of this
      // method rejects before any message), so staying silent keeps that
      // consistent instead of inflating read-failure rates with client
      // cancellations.
      if (options?.signal?.aborted !== true) {
        targets.forEach((target) => {
          this.#publishRead(target, readStartedAt, {
            found: "read-failed",
            error,
          });
        });
      }

      throw error;
    });

    this.#logger("trace", "received entries from the store", {
      resultCount: sumBy(cacheEntriesForRequests, (it) =>
        it instanceof Error ? 0 : it.length,
      ),
    });

    // Classifying entries is synchronous, so yield between requests to keep a
    // large known set from blocking the event loop.
    return await timeSlicedMapNonEmpty(requests, (req, i) => {
      const cacheEntries = cacheEntriesForRequests[i]!;
      const target = targets[i]!;
      if (cacheEntries instanceof Error) {
        this.#publishRead(target, readStartedAt, {
          found: "read-failed",
          error: cacheEntries,
        });
        return cacheEntries;
      }

      return this.#lookup(
        cacheEntries,
        req.directives,
        now,
        target,
        readStartedAt,
      );
    });
  }

  /**
   * Reads each request of a known set as its own read of the dispatcher.
   * Returns one entry array or Error per request, like a Store's `getMany`,
   * once every read has settled. A read's operational failure becomes its
   * slot's Error, and the other reads keep their results. Cancellation and
   * contract errors reject the whole read.
   *
   * It waits for every read that it submitted, also after the signal aborts,
   * so that the operation that tracks it covers every Store call that it
   * caused. The caller races the signal itself.
   */
  async #readEach(
    storeRequests: readonly StoreGetManyRequest<SpecOf<RT>, Params>[],
    options: ReadOptions | undefined,
  ): Promise<(Entry<SpecOf<RT>, Validators, Params>[] | Error)[]> {
    const signal = options?.signal;
    signal?.throwIfAborted();

    // A Store without `getMany` gets one `get` call per read. The calls of
    // one set share a time-slice budget, so a large set on a synchronous
    // Store still yields to the event loop.
    const budget = this.#dataStore.getMany ? undefined : new TimeSliceBudget();
    const inputs = storeRequests.map(
      (request): StoreRead<RT, Params> => ({ request, signal, budget }),
    );

    const results = this.#capsEachKnownSet
      ? (() => {
          // These reads never wait in the dispatcher, so they need no
          // cancellation there. A read that the limit still holds when the
          // signal aborts fails before it reaches the Store: each read is
          // its own Store call, which gets the signal (see `#readStore`).
          const limit = pLimit(SINGLE_STORE_READS_PER_SET);
          return inputs.map(async (input) =>
            limit(async () => this.#readDispatcher.submit(input).result),
          );
        })()
      : this.#readDispatcher
          // With the signal, the dispatcher takes the reads that still wait
          // out of its queue when the signal aborts.
          .submitMany(inputs, {
            signal,
            expedite: options?.autoBatch === false,
          })
          .map(({ result }) => result);

    // allSettled waits for every read, so a failure in one Store call does
    // not hide the results of the others.
    const settled = await Promise.allSettled(results);
    signal?.throwIfAborted();

    return settled.map((read) => {
      if (read.status === "fulfilled") return read.value;
      if (isContractError(read.reason)) throw read.reason;
      return asError(read.reason);
    });
  }

  /**
   * Stores ProducerResultResources that it assumes were _just now_ retrieved
   * from the producer. If the result wasn't retrieved just now, its retrieval
   * time can be specified.
   *
   * The (id, content) pairs in `data` are checked against the cache's derived
   * spec at compile time, so a `Story[]` cannot be stored under a `story:...`
   * id, etc.
   *
   * Every entry's id -- primary and supplemental callers alike pass a flat
   * list here -- is classified against the registry up front; any
   * classification failure rejects the call before persisting anything (so a
   * producer minting a malformed id can't write a permanently unreadable
   * row).
   *
   * An entry whose retention time (`calculateStoreFor`) is 0 is not passed to
   * the backing store. Such an entry can never be served. There are two cases:
   * - its `initialAge` has reached the producer's `storeFor` (for example,
   *   `storeFor: 0`). This check does not count the time since `date`;
   * - its producer set `maxStale`, it has no validators, and its age is past
   *   `freshUntilAge + maxStale.ifError`. The cache limits every consumer's
   *   `maxStale` to the producer's, so no request can accept the entry.
   * A stale entry that some `maxStale` request could still accept has a
   * retention time above 0, and the store gets it as before. Passing a
   * never-servable entry on would let a store that keeps one entry per
   * `(id, vary)` slot replace a usable stored entry with it. Its result slot
   * is `{}`, like a duplicate that a store drops.
   *
   * Emits one `store-entry` diagnostics message PER entry passed to the
   * backing store (see `CACHE_STORE_ENTRY_CHANNEL_NAME`).
   *
   * Until the write settles, `get` and `getMany` also find `data` (see
   * `#pending`). A resource without a `date` gets one write time, which both
   * the Store and the pending lookup use, so the two agree on its age.
   */
  public store(
    data: readonly ProducerResultResource<SpecOf<RT>, Validators, Params>[],
  ): Promise<readonly StoreEntryResult[]> {
    const now = new Date();
    const stored = this.#operations.run(() => this.#store(data, now));
    const write = stored.then(() => {});
    this.#pending.track(data, write, now);
    // Settle only after the overlay drops `data`. A caller that awaits this
    // call and then reads must find the entries once, in the Store, and not
    // a second time in the overlay.
    return write.then(() => stored);
  }

  /**
   * The unfinished write behind an entry that `get` or `getMany`
   * returned from the pending writes. `undefined` for an entry that came from
   * the Store, which is already persisted.
   *
   * @internal
   */
  public writeFor(entry: object): Promise<void> | undefined {
    return this.#writeByEntry.get(entry);
  }

  async #store(
    data: readonly ProducerResultResource<SpecOf<RT>, Validators, Params>[],
    now: Date,
  ): Promise<readonly StoreEntryResult[]> {
    // Classify all entry ids up front -- any failure rejects before we
    // normalize, emit events, or persist anything.
    const resourceTypes = data.map((it) => this.classify(it.id));

    if (this.#actEmptyBecauseClosed("store")) return [];

    const entriesWithTimes = data.map((it) => {
      const entry = normalizeProducerResultResource(
        this.normalizeVary,
        it,
        now,
      );
      return {
        entry,
        maxStoreForSeconds: entryUtils.calculateStoreFor(entry, now),
      };
    });

    this.#logger(
      "trace",
      "storing the following entries with (possibly inferred) storeFor times",
      entriesWithTimes,
    );

    // The indexes, into `data`, of the entries the backing store receives.
    const retainedIndexes = entriesWithTimes.flatMap(
      ({ maxStoreForSeconds }, i) => (maxStoreForSeconds > 0 ? [i] : []),
    );
    const retained = retainedIndexes.map((i) => entriesWithTimes[i]!);

    // `store()` already tracks this whole method, so close() waits for it.
    const retainedResults =
      retained.length === 0 ? [] : await this.#dataStore.store(retained);

    // The store's results array is parallel to `retained` (see Store.store).
    // One message PER RETAINED ENTRY -- primary plus every supplemental -- so
    // this is the package's other O(entries) diagnostics payload, and
    // `publish` would discard each message without preventing its
    // construction. Hence the subscriber test around the whole loop rather
    // than inside it.
    if (cacheStoreEntryChannel.hasSubscribers) {
      retainedResults.forEach((result, j) => {
        const i = retainedIndexes[j]!;
        const { entry } = entriesWithTimes[i]!;
        publishCacheStoreEntry({
          cache: this.name,
          resourceType: resourceTypes[i]!,
          resourceId: entry.id,
          vary: entry.vary,
          validators: entry.validators,
          ...storeEntryComparison(result, entryUtils.birthDate(entry)),
        });
      });
    }

    // The returned array is parallel to `data`. A skipped entry gets `{}`.
    const resultByIndex = new Map(
      retainedResults.map((result, j) => [retainedIndexes[j], result]),
    );
    return data.map((_, i) => resultByIndex.get(i) ?? {});
  }

  /**
   * Deletes all stored entries for resources with the given id (regardless of
   * variant). The id is classified against the registry first; a
   * classification failure rejects the call before touching the store.
   *
   * After `close()`, behaves like {@link Cache.store} (deletes are writes):
   * throws or silently no-ops per the `onStoreAfterClose` option.
   */
  public async delete(id: SpecOf<RT>["id"]): Promise<void> {
    this.classify(id);

    if (this.#actEmptyBecauseClosed("delete")) return;

    return this.#operations.run(() => this.#dataStore.delete(id));
  }

  /**
   * Applies the after-close policy to one operation. Returns false while the
   * cache is open. After close, it throws under the `"throw"` policy, and
   * otherwise returns true: the caller then acts empty, so a read finds
   * nothing and a write does nothing. Reads follow `onGetAfterClose`; stores
   * and deletes follow `onStoreAfterClose`.
   */
  #actEmptyBecauseClosed(
    operation: "get" | "getMany" | "store" | "delete",
  ): boolean {
    if (!this.#closed) return false;

    const isRead = operation === "get" || operation === "getMany";
    const policy = isRead ? this.#onGetAfterClose : this.#onStoreAfterClose;
    if (policy === "throw") {
      this.#logger(
        "trace",
        `received ${operation} request when closed and throwing`,
      );
      throw new Error("Store has been closed...");
    }

    this.#logger(
      "trace",
      `received ${operation} request when closed, so ${isRead ? "returning no entries" : "doing nothing"}`,
    );
    return true;
  }

  /** Whether close has started. */
  public get closed(): boolean {
    return this.#closed;
  }

  public close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;

    this.#closed = true;
    // A read that `get()` submitted before this call still runs. Make the
    // waiting reads ready now, so that no accepted call waits for a schedule
    // that may never fire.
    this.#readDispatcher.flush();
    this.#closePromise = (async () => {
      // An accepted `getMany` can still submit reads, after it normalized
      // its requests. So the dispatcher closes only after the accepted
      // operations finish: its close resolves once, and would not wait for
      // reads that are submitted later. No call is accepted after this
      // point, so nothing submits a read after the drain.
      await this.#operations.drain();
      await this.#readDispatcher.close();
      await this.#dataStore.close();
    })();

    return this.#closePromise;
  }

  public async [Symbol.asyncDispose]() {
    return this.close();
  }

  /**
   * The pending candidates for one request, classified now, or `undefined`
   * when no pending entry matches. Records each candidate's write for
   * {@link Cache.writeFor}.
   *
   * A request whose parameters cannot be normalized also gets `undefined`.
   * The Store read normalizes them again and fails the same way it does when
   * nothing is pending: after classification, as a rejection of the whole
   * call, with the same `read` messages.
   */
  #pendingLookup<Id extends SpecOf<RT>["id"]>(
    request: ReadonlyConsumerRequest<Params, Id>,
  ):
    | CacheLookupResult<SpecForId<SpecOf<RT>, Id>, Validators, Params>
    | undefined {
    if (this.#closed || !this.#pending.has(request.id)) {
      return undefined;
    }

    // The raw store reads will fail on normalization errors, so we don't fail
    // here. (We don't want to have different errors thrown depending on whether
    // writes for an id are pending, which is the only time this runs -- see the
    // `#pending.has() check above.
    const normalizedParams = (() => {
      try {
        return this.normalizeParams(request.params);
      } catch {
        return undefined;
      }
    })();
    if (normalizedParams === undefined) {
      return undefined;
    }

    const pending = this.#pending.matching(request.id, normalizedParams);
    if (pending.length === 0) {
      return undefined;
    }

    pending.forEach(({ entry, stored }) => {
      this.#writeByEntry.set(entry, stored);
    });

    return classifyCacheEntries(
      // SAFETY: the overlay holds entries by id, so these are entries for
      // `request.id`.
      pending.map(({ entry }) => entry) as Entry<
        SpecForId<SpecOf<RT>, Id>,
        Validators,
        Params
      >[],
      request.directives,
      new Date(),
      this.#staleCeilingFor(request.id),
    ).result;
  }

  /**
   * Runs one Store call for the reads that the dispatcher took, and
   * publishes its `read-store` message.
   *
   * A call is automatic unless every read in it was expedited. Only a Store
   * with `getMany` accumulates reads, so no call to a Store without it is
   * automatic.
   *
   * The Store gets a signal that aborts when the signal of every read in the
   * call has aborted (see {@link allAborted}). So a call stops only when no
   * caller wants its result any more, and each caller races its own signal.
   * When every read carries the same signal, the Store gets that signal
   * itself. A call with a read that has no signal gets no signal, and always
   * completes. Whether the call is automatic does not matter.
   */
  async #readStore(
    reads: readonly Item<
      StoreRead<RT, Params>,
      Entry<SpecOf<RT>, Validators, Params>[]
    >[],
  ): Promise<(Entry<SpecOf<RT>, Validators, Params>[] | Error)[]> {
    const autoBatched =
      this.#dataStore.getMany !== undefined &&
      reads.some((read) => !read.expedited);
    const signals = reads.map(({ input }) => input.signal);
    // A read without a signal can never be cancelled, so neither can a call
    // that it is in.
    const cancellation =
      signals.every((signal) => signal !== undefined) &&
      isNonEmptyArray(signals)
        ? allAborted(signals)
        : undefined;

    try {
      return await readStoreObserved(
        this.#dataStore,
        reads.map(({ input }) => input.request),
        // Only the reads of a Store without `getMany` have a budget, and each
        // of them is its own call.
        { signal: cancellation?.signal, budget: reads[0]?.input.budget },
        cacheReadStoreChannel.hasSubscribers
          ? (event) => {
              cacheReadStoreChannel.publish({
                cache: this.name,
                operation: event.operation,
                autoBatched,
                outcome: event.outcome,
                requestCount: event.requestCount,
                failedRequestCount: event.failedRequestCount,
                entryCount: event.entryCount,
                durationMs: event.durationMs,
                queueWaitTotalMs: sumBy(reads, queueWaitMs),
              });
            }
          : undefined,
      );
    } finally {
      cancellation?.stop();
    }
  }

  /**
   * Turns one request's stored entries into its CacheLookupResult, and
   * publishes the request's `read` message. Shared entry helpers own
   * classification and selection, including the selected entry. This method
   * adds request-scoped logging for get() and getMany(). Pending-write
   * lookups use the same helpers, so they cannot drift from the cache's
   * selection rules.
   */
  #lookup<Spec extends CacheSpec>(
    entries: readonly Entry<Spec, Validators, Params>[],
    directives: ReadonlyDeep<ConsumerDirectives>,
    now: Date,
    target: ReadTarget,
    readStartedAt: PerformanceNow,
  ): CacheLookupResult<Spec, Validators, Params> {
    const { result, classifiedEntries } = classifyCacheEntries(
      entries,
      directives,
      now,
      this.#staleCeilingFor(target.id),
    );
    this.#logger("trace", "classified stored entries for request", {
      requestIndex: target.requestIndex,
      classifiedEntries,
    });
    this.#logger("trace", "chose/returned this data for request", {
      requestIndex: target.requestIndex,
      res: result,
    });
    this.#publishRead(target, readStartedAt, readOutcomeOf(result));
    return result;
  }

  /** Publishes one request's `read` message. */
  #publishRead(
    target: { readonly resourceType: string; readonly id: string },
    readStartedAt: PerformanceNow,
    outcome: PickEach<CacheReadMessage, "found" | "vary" | "error">,
  ): void {
    publishCacheRead({
      cache: this.name,
      resourceType: target.resourceType,
      resourceId: target.id,
      durationMs: msSince(readStartedAt),
      ...outcome,
    });
  }
}

/** One Store read, as the read dispatcher holds it. */
type StoreRead<RT extends ResourceTypes, Params extends AnyParams> = {
  readonly request: StoreGetManyRequest<SpecOf<RT>, Params>;
  /**
   * The signal of the call that made the read. The dispatcher gets the same
   * signal when the read is submitted, to cancel the read while it waits.
   * It is repeated here because `Cache.#readStore` makes the signal of one
   * Store call from the signals of its reads.
   */
  readonly signal: AbortSignal | undefined;
  /**
   * The time-slice budget of the known-set read that made this read, for a
   * Store without `getMany`. Undefined for any other read.
   */
  readonly budget: TimeSliceBudget | undefined;
};

/** One request of a read, as its `read` message and trace logs name it. */
type ReadTarget = {
  readonly resourceType: string;
  readonly id: string;
  readonly requestIndex: number;
};

/**
 * {@link Cache.getMany}'s return type: one {@link CacheLookupResult} per
 * request, each narrowed to the spec variants its own request's id selects.
 * Named because the signature and both early returns (empty input, closed
 * cache) spell it.
 */
export type GetManyResults<
  Reqs extends readonly { id: string }[],
  RT extends ResourceTypes,
  Validators extends AnyValidators,
  Params extends AnyParams,
> = {
  -readonly [K in keyof Reqs]:
    | Error
    | CacheLookupResult<
        SpecForId<SpecOf<RT>, Extract<Reqs[K]["id"], SpecOf<RT>["id"]>>,
        Validators,
        Params
      >;
};

/** The comparison fields of an entry's `store-entry` message. */
function storeEntryComparison(
  result: StoreEntryResult,
  newDataBirthDate: Date,
): CacheStoreEntryComparison {
  if (result.existingStoredDataBirthDate === undefined) {
    return {
      relationshipToExistingStoredData: result.relationshipToExistingStoredData,
    };
  }
  const age = entryUtils.age(
    { date: result.existingStoredDataBirthDate, initialAge: 0 },
    newDataBirthDate,
  );
  return {
    relationshipToExistingStoredData: result.relationshipToExistingStoredData,
    // Producers supply `date` and `initialAge` unchecked, so the new entry's
    // birth date can be an invalid Date. NaN would pass a subscriber's range
    // checks.
    ...(Number.isFinite(age) && { ageOfExistingStoredData: age }),
  };
}
