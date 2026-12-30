import type { CacheSpec, ContentForId } from "./00_CacheSpec.js";
import type { AnyParams } from "./01_Params.js";
import type { AnyValidators } from "./02_Validators.js";
import type { ReadonlyConsumerRequest } from "./03_ConsumerRequest.js";
import type {
  ProducerResultResource,
  ProducerResultResourceObject,
} from "./04_ProducerResult.js";

/** The options of one producer call, which follow the request(s). */
export type ProducerCallOptions = {
  /**
   * Tells the producer to stop: when it aborts, nobody will use the result.
   * Abort the work then, or pass the signal on to what does the work (for
   * example, `fetch`). A producer that ignores it is still correct, but its
   * work continues for nothing.
   *
   * Code that calls a producer directly decides when to abort. The wrappers
   * abort it only if a `close()` deadline cuts the call off, never because one
   * of their callers aborted.
   */
  readonly signal: AbortSignal;
};

/**
 * A producer paired with a consumer request: invoked with the full request,
 * the producer is expected to return a {@link RequestPairedProducerResult}
 * for that request's `id`.
 *
 * Generic over the request's specific id, so the return type's content is
 * required to match the spec variant that id selects. Implementing this shape
 * directly is awkward -- TypeScript can't narrow the function's free type
 * parameter based on runtime checks on `req.id` -- so a producer that must
 * handle several resource types is better written as a per-resource-type record
 * handed to `producerByIdType` / `bulkProducerByIdType`, whose sub-producers
 * each see one branch's ids.
 *
 * This type describes that shape for callers who want to name it; the wrappers
 * themselves take a `CoveringProducer` and dispatch through their own erased
 * internal shape, so nothing in the package consumes this type.
 *
 * No caller's `AbortSignal` reaches it. Every producer invocation goes through
 * the wrappers' collapsed-invocation task, which is shared between logical
 * callers, so there is no single signal it could forward without letting one
 * caller cancel another's work. Callers' aborts are honored one level up, where
 * each caller's *wait* is raced against its own signal. The signal that it does
 * receive reports only a cut-off shutdown; see {@link ProducerCallOptions}.
 *
 * Implementations of this type MUST NOT be `instanceof Error`, as instanceof
 * Error is used elsewhere to detect if the result could not be returned.
 */
export type RequestPairedProducer<
  Spec extends CacheSpec,
  Validators extends AnyValidators = AnyValidators,
  Params extends AnyParams = AnyParams,
> = <Id extends Spec["id"]>(
  req: ReadonlyConsumerRequest<Params, Id>,
  options: ProducerCallOptions,
) => Promise<
  | RequestPairedProducerResult<Spec, Validators, Params, Id>
  | FailedPrimaryProducerResult<Spec, Validators, Params>
>;

/**
 * A producer result that will be processed along with a corresponding request.
 * Because the request will have indicated the id, the producer can leave that
 * out (and `wrapProducer` will use the request's `id` to fill it in). However,
 * it must still set `vary`, if the result varied on any request params.
 *
 * The shape is a discriminated union over `Spec`: each variant pairs an `id`
 * (now made optional) with the matching `content`. So a producer for a cache
 * with `Spec = (story:..., Story) | (collection:..., Story[])` must return
 * either a Story-shaped or Collection-shaped result, but cannot return a
 * Story-content paired with a `collection:` id.
 *
 * Supplemental resources may correspond to any spec variant (so a fetch for a
 * collection can attach the individual stories as supplementals).
 *
 * Implementations of this type MUST NOT be `instanceof Error`, as instanceof
 * Error is used elsewhere to detect if the result could not be returned.
 */
export type RequestPairedProducerResult<
  Spec extends CacheSpec,
  Validators extends AnyValidators,
  Params extends AnyParams,
  Id extends Spec["id"] = Spec["id"],
> = Id extends unknown
  ? // For each valid id type, make a paired { id?, content } object,
    // but where supplementalResources can have ids from any spec variant.
    Omit<
      ProducerResultResourceObject<
        Id,
        ContentForId<Spec, Id>,
        Params,
        Validators
      >,
      "id"
    > & {
      id?: Id;
      supplementalResources?: ProducerResultResource<
        Spec,
        Validators,
        Params
      >[];
      /**
       * Always `undefined` on a successful result. It lets a producer build
       * successful and failed answers with the same keys in the same order
       * (see {@link FailedPrimaryProducerResult}).
       */
      error?: undefined;
    }
  : never;

/**
 * A producer's answer when the requested (primary) resource failed, but some
 * supplemental resources loaded. A producer returns it instead of throwing so
 * that the supplementals are not lost with the primary.
 *
 * Every wrapper handles it in two steps:
 *
 * 1. It stores `supplementalResources`, each with its own directives, exactly
 *    as it stores the supplementals of a successful result.
 * 2. It handles the primary exactly as if the producer had thrown `error`
 *    (or, for a bulk producer, as if the request's slot held `error`). The
 *    caller gets a stored entry that is usable if error, or else `error`. The
 *    `fetch` diagnostics message reports `served-stale-after-error` or
 *    `producer-error`, and the `produce` message counts the request as failed.
 *
 * Use it when the producer read the supplementals from the origin but the
 * primary is not a valid answer. For example: a day's visit list whose read
 * failed for some visits is not a valid list, but each visit that loaded is a
 * complete answer for its own id. To return a value that the caller should
 * use but that the cache must not store, return a normal result with
 * `storeFor: 0` instead.
 *
 * The wrappers tell it apart from a successful result by its `error` value:
 * it must be an `Error`. A successful result's `error` is missing or
 * `undefined`. Its `content` is
 * missing or `undefined`. So a producer can build both kinds of answer with
 * `content` and `error` keys in the same order, which gives them the same
 * V8 hidden class.
 */
export type FailedPrimaryProducerResult<
  Spec extends CacheSpec,
  Validators extends AnyValidators,
  Params extends AnyParams,
  ErrorType extends Error = Error,
> = {
  error: ErrorType;
  content?: undefined;
  supplementalResources: ProducerResultResource<Spec, Validators, Params>[];
};
