import { partition } from "es-toolkit";
import stableStringify from "safe-stable-stringify";
import { rethrowUnroutableWithCacheName } from "./producer-errors.js";
import {
  cacheProduceChannel,
  publishCacheFetch,
  publishCacheProduce,
  type CacheFetchDisposition,
} from "../diagnostics.js";
import type {
  AnyParams,
  AnyValidators,
  EntryForId,
  Vary,
  IdOfResourceType,
  ResourceTypeName,
  ResourceTypes,
  SpecOf,
  PartialReadonlyConsumerRequest,
  ProducerCallOptions,
} from "../types/index.js";
import {
  collapsedInvocationTaskCreator,
  type CollapsedInvocation,
} from "./collapsedTaskCreator.js";
import { servedEntryAttribution } from "./cacheHelpers.js";
import { normalizeVary } from "./normalization.js";
import {
  ProducerShutdown,
  type WrappedProducerLifecycle,
} from "./producerShutdown.js";
import {
  completeRequest,
  isFailedPrimaryProducerResult,
  primaryNormalizedResultResourceFromRequestPairedProducerResult,
  requestPairedProducerResultToResources,
} from "./requestPairedProducerUtils.js";
import {
  assertUnreachable,
  defaultLoggersByComponent,
  raceWithSignal,
  zip2,
} from "./utils.js";
import type { BulkResourceTypeProducer } from "./bulkProducerByIdType.js";
import {
  assertResourceTypeCovered,
  coveredTypeSet,
  isRequestingCacheBypass,
  PRODUCER_ERROR_FALLBACK_WARNING,
  throwUnreachableAbort,
  type CoveredTypesCarrier,
  type LooseEntryFor,
  type LooseLookupResultFor,
  type LooseRequestFor,
  type LooseAnswerFor,
  type LooseResultFor,
  type WrapProducerOptions,
  type WrappedCallOptions,
  type MaybeOnlyIfCachedCallOptions,
  type OnlyIfCachedCallOptions,
  type OnlyIfCachedOffCallOptions,
  type ProducerAllowedCallOptions,
  notifyStore,
} from "./wrapProducer.js";

/**
 * The bulk counterpart of `wrapProducer`'s `CoveringProducer` (see it for why
 * the covered-set property carries a runtime value, and why it is optional for
 * whole-registry coverage but REQUIRED when `Covered` is a strict subset): a
 * bulk producer function that may additionally declare which resource types it
 * covers. A plain function omits the property and covers the whole registry, so
 * it sees the caller's FULL mixed batch in one call and can optimize across
 * resource types (one upstream call spanning several types, cross-type dedup, a
 * join).
 */
export type CoveringBulkProducer<
  RT extends ResourceTypes,
  Covered extends ResourceTypeName<RT>,
  Validators extends AnyValidators = AnyValidators,
  Params extends AnyParams = AnyParams,
  ErrorType extends Error = Error,
> = BulkResourceTypeProducer<RT, Covered, Validators, Params, ErrorType> &
  CoveredTypesCarrier<RT, Covered>;

/** The internal, id-erased dispatch shape; see `LooseProducer` in wrapProducer.ts. */
export type LooseBulkProducer<
  RT extends ResourceTypes,
  Validators extends AnyValidators,
  Params extends AnyParams,
  ErrorType extends Error,
> = (
  reqs: readonly LooseRequestFor<RT, Params>[],
  options: ProducerCallOptions,
) => Promise<(LooseAnswerFor<RT, Validators, Params, ErrorType> | ErrorType)[]>;

/**
 * One wrapped-bulk result per request, positionally. `Miss` is `undefined`
 * for the overloads whose caller may have passed `onlyIfCached`, else `never`.
 */
type BulkResults<
  RT extends ResourceTypes,
  Validators extends AnyValidators,
  Params extends AnyParams,
  ErrorType extends Error,
  Reqs extends readonly { readonly id: string }[],
  Miss extends undefined,
> = {
  -readonly [K in keyof Reqs]:
    | EntryForId<
        SpecOf<RT>,
        Validators,
        Params,
        Extract<Reqs[K]["id"], SpecOf<RT>["id"]>
      >
    | ErrorType
    | Miss;
};

/**
 * What {@link wrapBulkProducer} returns. Named because it is spelled both in the
 * signature and in the closing cast, far enough apart to drift, and the cast is
 * the only thing that would notice them disagreeing.
 *
 * Overloaded on `onlyIfCached`, like `wrapProducer`'s result: an element is
 * `undefined` exactly when that option was passed and nothing usable was
 * cached for that element.
 */
type WrappedBulkProducerFn<
  RT extends ResourceTypes,
  Covered extends ResourceTypeName<RT>,
  Validators extends AnyValidators,
  Params extends AnyParams,
  ErrorType extends Error,
> = {
  <
    const Reqs extends readonly PartialReadonlyConsumerRequest<
      Params,
      IdOfResourceType<RT[Covered]>
    >[],
  >(
    reqs: Reqs,
    options: OnlyIfCachedCallOptions,
  ): Promise<BulkResults<RT, Validators, Params, ErrorType, Reqs, undefined>>;
  <
    const Reqs extends readonly PartialReadonlyConsumerRequest<
      Params,
      IdOfResourceType<RT[Covered]>
    >[],
  >(
    reqs: Reqs,
    options: OnlyIfCachedOffCallOptions,
  ): Promise<BulkResults<RT, Validators, Params, ErrorType, Reqs, never>>;
  <
    const Reqs extends readonly PartialReadonlyConsumerRequest<
      Params,
      IdOfResourceType<RT[Covered]>
    >[],
  >(
    reqs: Reqs,
    options: MaybeOnlyIfCachedCallOptions,
  ): Promise<BulkResults<RT, Validators, Params, ErrorType, Reqs, undefined>>;
  <
    const Reqs extends readonly PartialReadonlyConsumerRequest<
      Params,
      IdOfResourceType<RT[Covered]>
    >[],
  >(
    reqs: Reqs,
    options?: ProducerAllowedCallOptions,
  ): Promise<BulkResults<RT, Validators, Params, ErrorType, Reqs, never>>;
} & WrappedProducerLifecycle;

/**
 * Fundamentally, this function takes a bulk producer that returns values for
 * multiple requests (likely without the help of a cache), and returns a
 * function that's a drop-in replacement for it, except that it tries to
 * lookup and reuse prior results from a cache using `Cache.getMany`, before
 * calling the underlying user-provided producer only for those requests that
 * could not be resolved from the cache (or that need revalidation later).
 *
 * Like {@link wrapProducer} (see its docs for the shared contracts: the single
 * producer function and how `Covered` is inferred, the producer purity
 * contract, and bypass requests skipping the cache read), exactly ONE producer
 * function is passed.
 *
 * That is what gives this wrapper its defining bulk capability: a bare
 * function covers the whole registry and is handed the **full** set of
 * requests it must produce, mixed resource types and all, in ONE call -- so it
 * can optimize across them (a single upstream call covering several types,
 * cross-type dedup, a join). Per-type dispatch is available as opt-in sugar via
 * {@link bulkProducerByIdType}, which splits the batch by classified type,
 * calls each sub-producer once with its own slice, and reassembles the results
 * positionally.
 *
 * A single `reqs` array passed to the wrapped function may freely mix covered
 * types; ids of uncovered types are compile errors per element (and, via casts,
 * throw `NoProducerForResourceTypeError` before any cache read -- only when
 * coverage was actually narrowed; see that error's docs in wrapProducer.ts).
 *
 * Note that this can call the underlying producer up to twice per wrapped
 * call: once for requests that had no immediately-usable cached values
 * (including bypass requests, which skip the read), and once (in the
 * background) for requests that had usableWhileRevalidate results and need to
 * be revalidated in the background.
 *
 * The `onlyIfCached` call option (see `OnlyIfCached` in wrapProducer.ts)
 * applies to every element of the call: each element is answered only from
 * the cache, and is `undefined` where nothing usable was cached. Elements with
 * bypass directives miss without being read. Unlike `wrapProducer`, this
 * wrapper has no overlay of
 * in-flight writes, so "the cache" here means the store alone.
 *
 * Note that any supplemental resources returned by a producer will be
 * cached but not returned to the caller.
 *
 * The wrapped function is generic over the specific ids of incoming requests
 * so that each output slot's content type is narrowed to the covered spec
 * variants compatible with the corresponding input request's id.
 *
 * ## AbortSignal support
 *
 * The returned function accepts an optional `{ signal }` parameter. Signal
 * propagation follows the same model as {@link wrapProducer}:
 *
 * - The signal is forwarded to `cache.getMany()`. If the signal fires before
 *   the cache read completes, the function throws without contacting any
 *   producer for the non-bypass requests.
 *
 * - Once a producer must be called (for misses and bypass requests), the
 *   caller's signal does not reach the producer (because those calls may be
 *   shared with other callers via request collapsing). The caller's wait is
 *   raced against the signal so they can bail out early, and the producers'
 *   results are always stored.
 *
 * - **Background refresh** (stale-while-revalidate): these calls are
 *   fire-and-forget and never receive a signal, since the caller has already
 *   been given a (stale) result.
 *
 * ## Shutdown
 *
 * `close()` and `[Symbol.asyncDispose]()` work as in {@link wrapProducer}. A
 * cutoff fails a call as a rejected bulk producer does: the whole call rejects,
 * without a fallback to stale entries.
 *
 * @param options - The cache to wrap, plus the wrapping behaviour; see
 *   {@link WrapProducerOptions}. `options.cache` is where values returned by
 *   the producer (see below) will actually be stored.
 *
 * @param producer - The function actually responsible for returning the
 *   results that will be sent to the user and/or stored in the cache. It is
 *   passed an array of requests (id and params) along with the callers' cache
 *   directives, and must return one result (or `ErrorType`) per request, in the
 *   same order. Pass a bare function to cover the whole registry and receive
 *   the full mixed batch, or {@link bulkProducerByIdType}'s result to dispatch
 *   per resource type.
 */
export function wrapBulkProducer<
  RT extends ResourceTypes,
  Covered extends ResourceTypeName<RT> = ResourceTypeName<RT>,
  Validators extends AnyValidators = AnyValidators,
  Params extends AnyParams = AnyParams,
  ErrorType extends Error = Error,
>(
  options: WrapProducerOptions<RT, Validators, Params>,
  producer: CoveringBulkProducer<RT, Covered, Validators, Params, ErrorType>,
): WrappedBulkProducerFn<RT, Covered, Validators, Params, ErrorType> {
  const shutdown = new ProducerShutdown(options.cache.name);
  // SAFETY: the runtime function is id-erased internally (see LooseProducer
  // in wrapProducer.ts), but every path upholds the per-id contract the
  // signature promises: cache reads narrow by id, and each producer's
  // request-paired results are stamped with their own requests' ids.
  return shutdown.guard(
    unguardedWrapBulkProducer(options, producer, shutdown),
    options.disposeTimeoutMs,
  ) as unknown as WrappedBulkProducerFn<
    RT,
    Covered,
    Validators,
    Params,
    ErrorType
  >;
}

/** The bulk counterpart of `unguardedWrapProducer`; see it. */
export function unguardedWrapBulkProducer<
  RT extends ResourceTypes,
  Covered extends ResourceTypeName<RT>,
  Validators extends AnyValidators,
  Params extends AnyParams,
  ErrorType extends Error,
>(
  options: WrapProducerOptions<RT, Validators, Params>,
  producer: CoveringBulkProducer<RT, Covered, Validators, Params, ErrorType>,
  shutdown: ProducerShutdown,
) {
  const {
    cache,
    collapseOverlappingRequestsTime = 3,
    onCacheReadFailure = "call-producer",
    logger = defaultLoggersByComponent["wrap-producer"],
  } = options;

  const covered = coveredTypeSet(producer);

  const logTrace = logger.bind(null, "wrap-producer", "trace");
  const logWarning = logger.bind(null, "wrap-producer", "warn");

  type CoveredRequest = Parameters<typeof producer>[0][number];
  type LooseRequest = LooseRequestFor<RT, Params>;
  type LooseResult = LooseResultFor<RT, Validators, Params>;
  type LooseAnswer = LooseAnswerFor<RT, Validators, Params, ErrorType>;
  type LooseEntry = LooseEntryFor<RT, Validators, Params>;
  type LooseLookupResult = LooseLookupResultFor<RT, Validators, Params>;

  const callProducerAndLog = async (
    reqs: readonly CoveredRequest[],
    producerOptions: ProducerCallOptions,
  ): Promise<(LooseAnswer | ErrorType)[]> => {
    logTrace("contacting bulk producer", { reqs });
    let responses: (LooseAnswer | ErrorType)[];
    try {
      responses = await producer(reqs, producerOptions);
    } catch (error: unknown) {
      // A by-id-type producer routes ids itself and may throw a special
      // UnroutableIdError if the id can't be classified to a covered type.
      // However, the producer has no cache to name in its errors, so this is
      // where the cache's name is attached.
      rethrowUnroutableWithCacheName(cache.name, error);
    }
    logTrace("got responses from bulk producer", { responses });
    return responses;
  };

  // One collapsed invocation per request batch. No caller's signal reaches the
  // producer -- the invocation may be shared with callers who haven't aborted,
  // so there is no one caller's signal to hand it. Unless a shutdown cuts it
  // off, the task always fires a (non-awaited)
  // cache.store() with the non-error results after the producer succeeds (so
  // its work isn't wasted even when every caller that triggered it has
  // aborted), and publishes the invocation's `produce` diagnostics message when
  // the producer settles. See wrapProducer's implementation for the full
  // collapsing rationale.
  //
  // COLLAPSE GRANULARITY. The key is the batch's full requests (ids, params,
  // directives) -- the parallel `resourceTypes` argument is derived from the
  // ids and is deliberately excluded. That means ONE invocation per trigger
  // group. Bypass, miss, and revalidation groups still stay separate -- not
  // because `trigger` is in the key (it is not), but because their request
  // arrays differ, bypass carrying `maxAge: 0` directives.
  //
  // TODO: Collapsing at this granularity isn't particularly useful -- two
  // callers identical in the whole batch seems unlikely -- so we probably want
  // to have the batch broken down and able to collapse with _multiple_ pending
  // requests, with a producer request issued only for those resources that have
  // no pending fetch.
  const collapsedCallProducerAndStore = collapsedInvocationTaskCreator(
    async (
      invocation: CollapsedInvocation,
      // Index-aligned with `reqs`; carried through so the produce message can
      // attribute each element to its own type without re-classifying.
      requestItems: readonly {
        readonly req: CoveredRequest;
        readonly resourceType: string;
      }[],
    ) =>
      // An invocation can outlive the call that started it: a background
      // refresh, or a caller that aborted. It also starts the write, so the
      // whole of it is tracked.
      shutdown.operations.run(async () => {
        shutdown.throwIfCutOff();

        const start = performance.now();

        const publishProduce = (
          outcome: "success" | "error",
          failedRequestCount?: number,
        ) => {
          // Building the arg for publishCacheProduce is O(batch-size), so it is
          // especially worth not building when nobody is listening.
          if (!cacheProduceChannel.hasSubscribers) {
            return;
          }
          publishCacheProduce({
            cache: cache.name,
            trigger: invocation.trigger,
            requests: requestItems.map((it) => ({
              resourceType: it.resourceType,
              resourceId: it.req.id,
              directives: it.req.directives,
            })),
            collapsedCallerCount: invocation.attachedCallerCount(),
            outcome,
            failedRequestCount:
              failedRequestCount ??
              requestPairedProducerResults.reduce(
                (count, result) => count + (result instanceof Error ? 1 : 0),
                0,
              ),
            durationMs: performance.now() - start,
          });
        };

        const reqs = requestItems.map((it) => it.req);
        let answers: (LooseAnswer | ErrorType)[];
        try {
          answers = await shutdown.run((producerOptions) =>
            callProducerAndLog(reqs, producerOptions),
          );
          // A producer whose results do not line up 1:1 with the requests it was
          // given violated its contract, and the positional (result, request)
          // pairing is no longer trustworthy -- a dropped middle element would
          // silently pair later results with the wrong requests. So nothing is
          // stored and the WHOLE invocation fails: this throw rejects it,
          // settling every waiting element's fetch as `producer-error` via the
          // group's rejection handler.
          //
          // The `undefined` test catches a sparse array or an explicit
          // `undefined` element hiding behind a correct `length`: `undefined` is
          // never a legal result -- every `RequestPairedProducerResult` is an
          // object and every `ErrorType` an `Error` -- so it is unambiguously a
          // contract violation, not a value a producer meant to return.
          if (
            answers.length !== reqs.length ||
            answers.some((r) => r === undefined)
          ) {
            const defined = answers.filter((r) => r !== undefined).length;
            throw new Error(
              `wrapBulkProducer: producer returned ${String(defined)} ` +
                `results for ${String(reqs.length)} requests. Every request must receive exactly ` +
                `one result or an Error element.`,
            );
          }
        } catch (error) {
          publishProduce("error", reqs.length);
          throw error;
        }
        // From here on, a failed primary's slot holds its error, so every later
        // step (the produce message's failed count, each caller's fallback or
        // error) treats it like an Error slot. Its supplementals are stored
        // with the other results' resources.
        const failedPrimarySupplementals = answers.flatMap((answer) =>
          isFailedPrimaryProducerResult(answer)
            ? answer.supplementalResources
            : [],
        );
        const requestPairedProducerResults: (LooseResult | ErrorType)[] =
          answers.map((answer) =>
            isFailedPrimaryProducerResult(answer) ? answer.error : answer,
          );
        publishProduce("success");

        // Extract all resources to store (main resources + supplemental resources),
        // but NOT requests that failed. A failed primary adds only its
        // supplementals.
        const resourcesToStore = [
          ...zip2(requestPairedProducerResults, reqs).flatMap(
            ([result, req]) =>
              result instanceof Error
                ? []
                : requestPairedProducerResultToResources<
                    SpecOf<RT>,
                    Validators,
                    Params
                  >(result, req.id),
          ),
          ...failedPrimarySupplementals,
        ];

        logTrace(`attempting to store resources from bulk producer response`, {
          resourcesToStore,
        });

        const stored = shutdown.operations.track(
          (resourcesToStore.length === 0
            ? Promise.resolve()
            : Promise.try(() => cache.store(resourcesToStore))
          ).then(() => undefined),
        );
        void stored.catch((error: unknown) => {
          logTrace(`error storing bulk producer's response`, error);
        });
        return { results: requestPairedProducerResults, stored };
      }),
    collapseOverlappingRequestsTime * 1000,
    // See the COLLAPSE GRANULARITY note above.
    ([requestItems]) => stableStringify(requestItems.map((it) => it.req)),
  );

  const normalizeVaryBound = (vary: Vary<Params>) =>
    normalizeVary(cache.normalizeParamName, cache.normalizeParamValue, vary);

  return async function (
    reqs: readonly PartialReadonlyConsumerRequest<Params, SpecOf<RT>["id"]>[],
    callOptions?: WrappedCallOptions,
  ): Promise<(LooseEntry | ErrorType | undefined)[]> {
    const signal = callOptions?.signal;
    const onlyIfCached = callOptions?.onlyIfCached || undefined;

    if (reqs.length === 0) {
      notifyStore([], callOptions?.onStore);
      return [];
    }

    // Normalize requests by replacing undefined params + directives w/ empty
    // objects, classify every id, and check coverage -- all before any cache
    // read or producer contact. Classification/coverage errors propagate
    // (contract violations, not dispositions -- no fetch messages).
    type RequestItem = {
      /**
       * This element's position in the caller's `reqs`, carried so results can
       * be written straight into their output slot.
       */
      index: number;
      req: LooseRequest;
      resourceType: string;
      directivesImpliedBypass: boolean;
      /**
       * Publish the element's fetch message exactly once (its answer and an
       * abort can race).
       */
      settleFetchOnce: (
        collapsed: boolean,
        disposition: CacheFetchDisposition,
      ) => void;
      /**
       * Mark the element's fetch settled WITHOUT publishing, for when the call
       * abandons the element mid-flight (cache-read failure with `"throw"`): no
       * disposition truthfully describes such an element, and the invocation's
       * later settlement must not publish one for an answer this call never
       * delivered.
       */
      suppressFetch: () => void;
    };

    const items: RequestItem[] = reqs.map((req, index) => {
      const finalRequest = completeRequest(req);
      const resourceType = cache.classify(finalRequest.id);
      let fetchSettled = false;

      return {
        index,
        req: finalRequest,
        resourceType,
        directivesImpliedBypass: isRequestingCacheBypass(
          finalRequest.directives,
        ),
        settleFetchOnce: (
          collapsed: boolean,
          disposition: CacheFetchDisposition,
        ) => {
          if (fetchSettled) {
            return;
          }
          fetchSettled = true;
          publishCacheFetch({
            cache: cache.name,
            resourceType: resourceType,
            resourceId: req.id,
            directives: finalRequest.directives,
            collapsed,
            ...disposition,
          });
        },
        suppressFetch: () => {
          fetchSettled = true;
        },
      };
    });

    // Skipped entirely for a bare producer, which declares no covered set
    // because it covers the whole registry (see wrapProducer's docs) -- hence
    // the hoisted test, so the common case doesn't walk the batch to make N
    // calls that each return immediately.
    if (covered !== undefined) {
      items.forEach((item) => {
        assertResourceTypeCovered(
          cache.name,
          covered,
          item.resourceType,
          item.req.id,
        );
      });
    }

    // Every abort-caused rejection settles the still-unsettled elements as
    // `aborted` (elements whose answers arrived before the signal fired keep
    // their real dispositions).
    const throwAborted = (
      waiting: readonly { item: RequestItem; rode: boolean }[],
    ): never => {
      waiting.forEach(({ item, rode }) => {
        item.settleFetchOnce(rode, {
          disposition: "aborted",
          directivesImpliedBypass: item.directivesImpliedBypass,
        });
      });
      throwUnreachableAbort(signal);
    };

    if (signal?.aborted) {
      throwAborted(items.map((item) => ({ item, rode: false })));
    }

    // Separate bypass requests (which skip the cache read entirely; see
    // wrapProducer's docs) from the rest. Under onlyIfCached, only the producer
    // could satisfy them, so they skip the producer too and settle as misses
    // with the read's other misses.
    const [bypassItems, readItems] = partition(
      items,
      (item) => item.directivesImpliedBypass,
    );
    const [producerBypassItems, missingBypassItems] = onlyIfCached
      ? [[], bypassItems]
      : [bypassItems, []];

    logTrace(`separated bypass and cache-eligible requests`, {
      totalRequests: reqs.length,
      bypassItems,
      readItems,
    });

    type AttachedGroup = {
      items: readonly RequestItem[];
      rode: boolean;
      handled: Promise<(LooseEntry | ErrorType)[]>;
      stored: Promise<void>;
    };

    /**
     * One element of an {@link attachGroups} batch: the request item plus the
     * element's own serve-stale-if-error fallback from its cache read, when it
     * had one. The fallback travels alongside the item (rather than on it)
     * because it is a property of the READ RESULT, not of the request: only the
     * miss group can carry one -- bypass elements skip the read entirely and
     * revalidation elements were already served.
     */
    type ProducerBoundItem = {
      item: RequestItem;
      usableIfError?: LooseEntry | undefined;
    };

    // Attaches a set of request items to a collapsed producer invocation:
    // `handled` settles each element's fetch message when the invocation
    // settles (unless an abort settled it first) and yields the per-item
    // results. One invocation per call at batch collapse granularity (see the
    // COLLAPSE GRANULARITY note above); it returns a list so its callers can
    // concatenate their trigger classes, and so an empty set attaches nothing.
    const attachGroups = (
      groupItems: readonly ProducerBoundItem[],
      trigger: CollapsedInvocation["trigger"],
    ): AttachedGroup[] => {
      if (groupItems.length === 0) {
        return [];
      }

      const bareItems = groupItems.map(({ item }) => item);
      const attached = collapsedCallProducerAndStore(trigger, bareItems);

      const stored = attached.promise.then(
        ({ stored }) => stored,
        () => undefined,
      );
      void stored.catch(() => {});
      const handled = attached.promise.then(
        ({ results: producerResults }): (LooseEntry | ErrorType)[] =>
          // zip is safe: the invocation task validates result completeness
          // before resolving (an under-return rejects the whole invocation,
          // handled below)
          zip2(groupItems, producerResults).map(
            ([{ item, usableIfError }, producerResult]) => {
              if (producerResult instanceof Error) {
                const fallback = usableIfError;
                if (fallback) {
                  logWarning(PRODUCER_ERROR_FALLBACK_WARNING, {
                    error: producerResult,
                    entry: fallback,
                  });
                  item.settleFetchOnce(attached.rode, {
                    disposition: "served-stale-after-error",
                    ...servedEntryAttribution(fallback),
                  });
                  return fallback;
                } else {
                  item.settleFetchOnce(attached.rode, {
                    disposition: "producer-error",
                    directivesImpliedBypass: item.directivesImpliedBypass,
                  });
                  return producerResult;
                }
              }

              item.settleFetchOnce(attached.rode, {
                disposition: "served-from-producer",
                directivesImpliedBypass: item.directivesImpliedBypass,
              });
              return primaryNormalizedResultResourceFromRequestPairedProducerResult<
                SpecOf<RT>,
                Validators,
                Params,
                SpecOf<RT>["id"]
              >(normalizeVaryBound, producerResult, item.req.id);
            },
          ),
        (error: unknown) => {
          // The bulk producer itself rejected (it's supposed to return
          // Error elements for per-request failures instead). There's no
          // way to handle this per the wrapped function's contract except
          // rethrowing (we don't know the thrown value is an `ErrorType`).
          groupItems.forEach(({ item }) => {
            item.settleFetchOnce(attached.rode, {
              disposition: "producer-error",
              directivesImpliedBypass: item.directivesImpliedBypass,
            });
          });
          throw error;
        },
      );

      return [{ items: bareItems, rode: attached.rode, handled, stored }];
    };

    // Kick off the bypass requests' producer calls immediately (in parallel
    // with the cache read below): their directives guarantee producer
    // contact, so there's nothing to read first.
    const bypassGroups = attachGroups(
      producerBypassItems.map((item) => ({ item })),
      "bypass",
    );
    // Insurance against unhandled rejections if this call throws before
    // awaiting the groups (e.g., a cache-read failure below): observing the
    // rejection here doesn't consume it for the real await.
    bypassGroups.forEach((group) => void group.handled.catch(() => {}));

    // Everything this call could still deliver: the cache-read cohort, the
    // onlyIfCached bypass elements awaiting their miss, plus the bypass
    // elements whose in-flight invocation this call will no longer wait for.
    const throwAbortedForAllPending = (): never =>
      throwAborted([
        ...readItems.map((item) => ({ item, rode: false })),
        ...missingBypassItems.map((item) => ({ item, rode: false })),
        ...bypassGroups.flatMap((group) =>
          group.items.map((item) => ({ item, rode: group.rode })),
        ),
      ]);

    // Read the cache for everything else.
    const cacheResults =
      readItems.length > 0
        ? await cache
            .getMany(
              readItems.map((item) => item.req),
              callOptions,
            )
            .catch((e: unknown) => {
              // If the error was the signal being aborted, propagate that (as
              // `aborted` settlements); don't assume a read failure. The
              // bypass elements are settled as aborted too: their answers
              // haven't arrived, and this call won't deliver them.
              if (signal?.aborted) {
                throwAbortedForAllPending();
              }

              // Under onlyIfCached, the producer fallback is off limits, and
              // misses would misreport the outage. No element reached a
              // disposition, so no fetch messages; and there are no bypass
              // groups to suppress, since onlyIfCached attaches none.
              if (onlyIfCached) {
                throw e;
              }

              switch (onCacheReadFailure) {
                case "throw":
                  // The call never reached a disposition: no fetch messages
                  // -- including for the bypass elements. Their in-flight
                  // invocation keeps running (and stores on success), but
                  // this call won't deliver its answers, so mark them
                  // settled WITHOUT publishing: a later
                  // `served-from-producer` would claim an answer the caller
                  // never received.
                  bypassGroups.forEach((group) => {
                    group.items.forEach((item) => {
                      item.suppressFetch();
                    });
                  });
                  throw e;
                case "call-producer":
                  // Pretend the cache returned no results so that we'll fall
                  // through to the producers.
                  return readItems.map(
                    (): LooseLookupResult => ({ validatable: [] }),
                  );
                default:
                  assertUnreachable(onCacheReadFailure);
              }
            })
        : [];

    // An abort that landed while the read was in flight (but didn't reject
    // it) settles everything as aborted before any miss reaches a producer.
    if (signal?.aborted) {
      throwAbortedForAllPending();
    }

    const itemsWithCacheResults = zip2(readItems, cacheResults);

    // Results are written straight into their caller-order slot via
    // `item.index`, so there is no identity map to keep consistent. Sparse by
    // design until every item has settled.
    // oxlint-disable-next-line unicorn/no-new-array -- intentional sparse preallocation; filled by index below
    const orderedResults: (LooseEntry | ErrorType | undefined)[] = new Array(
      items.length,
    );

    // Cache-served dispositions are final the moment the read resolves, so they
    // settle immediately (matching wrapProducer, where each such request
    // returns without ever touching a producer). Returns the items it settled,
    // which is what the revalidation group below needs.
    const settleFromCache = (
      field: "usable" | "usableWhileRevalidate",
      disposition: "served-from-cache" | "served-stale-while-revalidating",
    ): RequestItem[] =>
      itemsWithCacheResults.flatMap(([item, res]) => {
        const entry = res[field];
        if (!entry) {
          return [];
        }
        item.settleFetchOnce(false, {
          disposition,
          ...servedEntryAttribution(entry),
        });
        orderedResults[item.index] = entry;
        return [item];
      });

    settleFromCache("usable", "served-from-cache");
    const serveWhileRevalidate =
      onlyIfCached?.onUsableWhileRevalidate !== "treat-as-miss";
    const revalidateItems = serveWhileRevalidate
      ? settleFromCache(
          "usableWhileRevalidate",
          "served-stale-while-revalidating",
        )
      : [];

    // The requests that can't be satisfied directly from cache.
    const itemsNeedingProducerNow = itemsWithCacheResults.filter(
      ([, res]) =>
        !(res.usable ?? (serveWhileRevalidate && res.usableWhileRevalidate)),
    );

    // Under onlyIfCached, those settle as misses instead of reaching the
    // producer, as do the bypass elements. `usableIfError` is deliberately not
    // served: with no producer call there is no error to fall back from. Each
    // slot is assigned explicitly, so the returned array has no holes.
    if (onlyIfCached) {
      [
        ...itemsNeedingProducerNow.map(([item]) => item),
        ...missingBypassItems,
      ].forEach((item) => {
        item.settleFetchOnce(false, {
          disposition: "missed-on-only-if-cached",
          directivesImpliedBypass: item.directivesImpliedBypass,
        });
        orderedResults[item.index] = undefined;
      });
    }

    // Call the producers immediately for the rest.
    const missGroups = onlyIfCached
      ? []
      : attachGroups(
          itemsNeedingProducerNow.map(([item, res]) => ({
            item,
            usableIfError: res.usableIfError,
          })),
          "miss",
        );

    // Start background refreshes but don't await them; swallow any errors
    // rather than crashing. No signal here since this is fire-and-forget
    // background work. (These items' fetch messages already settled above, so
    // the shared group machinery publishes nothing for them.)
    if (revalidateItems.length > 0) {
      attachGroups(
        revalidateItems.map((item) => ({ item })),
        "revalidation",
      ).forEach((group) => {
        group.handled.catch(() => {
          logWarning(
            "error asynchronously requesting refreshed content from bulk producer",
          );
        });
      });
    }

    // Await every foreground producer group, racing the caller's wait against
    // its signal (each group's fetch messages settle from the group itself,
    // so an element whose answer arrived before an abort keeps its real
    // disposition).
    const foregroundGroups = [...missGroups, ...bypassGroups];
    let groupResults: (LooseEntry | ErrorType)[][];
    try {
      groupResults = await raceWithSignal(
        Promise.all(foregroundGroups.map(async (group) => group.handled)),
        signal,
      );
    } catch (e) {
      if (signal?.aborted) {
        throwAborted(
          foregroundGroups.flatMap((group) =>
            group.items.map((item) => ({ item, rode: group.rode })),
          ),
        );
      }
      throw e;
    }

    zip2(foregroundGroups, groupResults).forEach(([group, groupResult]) => {
      zip2(group.items, groupResult).forEach(([item, result]) => {
        orderedResults[item.index] = result;
      });
    });

    notifyStore(
      foregroundGroups.map((group) => group.stored),
      callOptions?.onStore,
    );

    return orderedResults;
  };
}
