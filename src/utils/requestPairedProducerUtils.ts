import type { ReadonlyDeep } from "type-fest";
import type { CacheSpec, SpecForId } from "../types/00_CacheSpec.js";
import type {
  AnyParams,
  AnyValidators,
  ConsumerDirectives,
  ReadonlyConsumerRequest,
  NormalizedVary,
  ProducerResultResource,
  FailedPrimaryProducerResult,
  RequestPairedProducerResult,
  Vary,
  PartialReadonlyConsumerRequest,
} from "../types/index.js";
import type { StoreEntryCause } from "../diagnostics.js";
import { normalizeProducerResultResource } from "./normalization.js";

/**
 * Replace undefined params + directives w/ empty objects
 */
export function completeRequest<Params extends AnyParams, Id extends string>(
  req: PartialReadonlyConsumerRequest<Params, Id>,
): ReadonlyConsumerRequest<Params, Id> {
  const {
    id,
    params = {} satisfies Partial<Params> as ReadonlyDeep<Partial<Params>>,
    directives = {} satisfies ConsumerDirectives as ReadonlyDeep<ConsumerDirectives>,
  } = req;
  return { id, params, directives };
}

/**
 * The `maxAge` field of a diagnostics message: present exactly when the
 * request's directives set one, so "no age limit" is never published as
 * `maxAge: undefined`.
 */
export function maxAgeAttribution(
  directives: ReadonlyDeep<ConsumerDirectives>,
): { maxAge?: number } {
  return directives.maxAge === undefined ? {} : { maxAge: directives.maxAge };
}

/**
 * Whether a producer's answer is a `FailedPrimaryProducerResult`: the primary
 * failed, and only the supplementals are usable. Only an `Error` in the
 * `error` key makes an answer a failed primary. A successful result's `error`
 * is missing or `undefined` (see `FailedPrimaryProducerResult`), and any other
 * value, such as `null` from an untyped producer, is ignored. An `Error` in a
 * bulk result slot is never one, even when it has an `error` property.
 */
export function isFailedPrimaryProducerResult<
  Spec extends CacheSpec,
  Validators extends AnyValidators,
  Params extends AnyParams,
  ErrorType extends Error,
  Success extends object,
>(
  result:
    | Success
    | FailedPrimaryProducerResult<Spec, Validators, Params, ErrorType>,
): result is FailedPrimaryProducerResult<Spec, Validators, Params, ErrorType> {
  return (
    !(result instanceof Error) &&
    "error" in result &&
    result.error instanceof Error
  );
}

/**
 * Splits a `RequestPairedProducerResult` into a flat list of resources to be
 * stored: the primary resource (with the request's id stamped on) followed by
 * any supplemental resources.
 *
 * The returned array contains entries for all spec variants in `Spec`, since
 * supplemental resources may correspond to any variant -- not just the one
 * matching the request's id.
 *
 * The strongest available (id, content) correlation check comes from the
 * per-type producer records the by-id-type helpers take: each sub-producer's
 * `req.id` is pinned to its own registry branch, so its result can only pair
 * that branch's content with that branch's ids. A single whole-registry producer
 * function gets a weaker guarantee -- its result type is the union over its
 * covered ids, so the compiler does not require the content it returns to match
 * the specific id it was handed, and nothing checks content shape at runtime
 * either. Reach for the by-id-type helper when that correlation matters.
 *
 * This helper's own job is just to build the runtime store input: it never
 * synthesizes id or content, only spreads what the producer returned alongside
 * the request's own id. TS can't see through the conditional/distributive types
 * involved, so the construction needs an unsafe cast.
 */
export function requestPairedProducerResultToResources<
  Spec extends CacheSpec,
  Validators extends AnyValidators,
  Params extends AnyParams,
  Id extends Spec["id"] = Spec["id"],
>(
  result: RequestPairedProducerResult<Spec, Validators, Params, Id>,
  reqId: Id,
): ProducerResultResource<Spec, Validators, Params>[] {
  // `error` is always undefined on a successful result; it is not a resource
  // field.
  const { supplementalResources, error: _error, ...rest } = result;
  return [
    {
      ...rest,
      id: reqId,
    } as unknown as ProducerResultResource<Spec, Validators, Params>,
    ...((supplementalResources ?? []) as ProducerResultResource<
      Spec,
      Validators,
      Params
    >[]),
  ];
}

/**
 * The {@link StoreEntryCause} of each resource one producer answer contributes
 * to a `cache.store()` call, index-aligned with those resources. The primary,
 * when the answer has one, comes first (see
 * {@link requestPairedProducerResultToResources}); a failed primary contributes
 * only supplementals.
 */
export function storeEntryCauses(
  trigger: StoreEntryCause["trigger"],
  directives: ReadonlyDeep<ConsumerDirectives>,
  resourceCount: number,
  hasPrimary: boolean,
): StoreEntryCause[] {
  const request = { trigger, ...maxAgeAttribution(directives) };
  // Shared across entries: an answer can carry hundreds of supplementals, and
  // this runs whether or not anyone subscribes to the channel.
  const primary: StoreEntryCause = { ...request, role: "primary" };
  const supplemental: StoreEntryCause = { ...request, role: "supplemental" };
  return Array.from({ length: resourceCount }, (_, i) =>
    hasPrimary && i === 0 ? primary : supplemental,
  );
}

/**
 * Builds a normalized `ProducerResultResource` for the primary resource of a
 * `RequestPairedProducerResult` (i.e., excluding supplemental resources). The
 * id is taken from the request, and the result's content is narrowed to the
 * spec variants compatible with that id.
 *
 * Like {@link requestPairedProducerResultToResources}, this takes `Id extends
 * Spec["id"]` so the construction can be expressed against the
 * spec-narrowed `ProducerResultResource<SpecForId<Spec, Id>, ...>`. The
 * actual cast is unsafe (TS can't follow the conditional types), but is
 * sound because the runtime data is just spread/forwarded from the
 * producer's already-correlated output.
 */
export function primaryNormalizedResultResourceFromRequestPairedProducerResult<
  Spec extends CacheSpec,
  Validators extends AnyValidators,
  Params extends AnyParams,
  Id extends Spec["id"],
>(
  normalizeVaryBound: (vary: Vary<Params>) => NormalizedVary<Params>,
  result: RequestPairedProducerResult<Spec, Validators, Params, Id>,
  reqId: Id,
) {
  const {
    supplementalResources: _,
    error: _error,
    ...primaryResource
  } = result;

  return normalizeProducerResultResource<
    SpecForId<Spec, Id>,
    Validators,
    Params
  >(normalizeVaryBound, {
    ...primaryResource,
    id: reqId,
  } as unknown as ProducerResultResource<
    SpecForId<Spec, Id>,
    Validators,
    Params
  >);
}
