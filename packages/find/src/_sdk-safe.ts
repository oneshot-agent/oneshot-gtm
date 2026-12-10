import {
  type CompanySearchInput,
  companySearch,
  deepResearchPerson,
  type EnrichCompanyInput,
  enrichCompany,
  findEmail,
  type GovSolicitationsInput,
  hasCached,
  isCachedPaidFailure,
  isPaidCacheMiss,
  govSolicitations,
  type LocalResolveInput,
  localResolve,
  type LocalSearchInput,
  localSearch,
  logEvent,
  type PaidCacheOptions,
  peopleSearch,
  type PeopleSearchInput,
  RESEARCH_DEADLINE_MS,
  verifyEmail,
  withDeadline,
} from "@oneshot-gtm/core";
import type {
  CallContext,
  DeepResearchPersonInput,
  FindEmailInput,
  VerifyEmailInput,
} from "@oneshot-gtm/core";
import { rethrowPendingPaid } from "./_pending-paid.ts";
import { assertHoldsAllowSpend, type HeldScope, markHeld, skippedHeld } from "./_held.ts";

/**
 * Isolate failures from job-based contact-resolution SDK calls.
 * Log thrown errors as `error.swallowed` and return failure sentinels so
 * callers handle one candidate without aborting the parallel or sequential
 * batch. Forward CallContext unchanged to preserve audit metadata.
 */

/**
 * Log a caught failure. True when it was a held call this candidate skips;
 * a hold that ends the run throws (see `heldDecision`).
 */
function swallow(
  ctx: CallContext,
  call: string,
  err: unknown,
  scope: HeldScope = "candidate",
): boolean {
  if (skippedHeld(ctx, call, err, scope)) return true;
  // The paid cache's own answers (a miss under cacheOnly, a remembered
  // failure) are not new errors.
  if (isPaidCacheMiss(err) || isCachedPaidFailure(err)) return false;
  logEvent(
    "error.swallowed",
    {
      kind: `${ctx.playName}.${call}`,
      message_120: ((err as Error).message ?? "").slice(0, 120),
    },
    "warn",
  );
  return false;
}

/** findEmail that never throws. A failure resolves to `found: false` (drop). */
export async function safeFindEmail(
  input: FindEmailInput,
  ctx: CallContext,
  cache?: PaidCacheOptions,
): Promise<Awaited<ReturnType<typeof findEmail>>> {
  assertHoldsAllowSpend();
  try {
    return await findEmail(input, ctx, cache);
  } catch (err) {
    const isHeld = swallow(ctx, "find_email", err);
    // cost 0 / receiptId 0 mirror a cache hit: nothing was spent on this row.
    // A ValidationError is the SDK refusing the CALL (nothing was sent, nothing
    // billed): SDK 0.32 rejects findEmail without a person name. That is a
    // verdict about our input, not a backend outage: reported as "invalid" so
    // the spine drops the candidate instead of feeding the circuit breaker
    // five times and blacking out contact resolution for every finder. A
    // failure the paid cache remembers is a verdict too, never an outage, and
    // so is a held call: it stays held until someone reconciles it.
    const status =
      isHeld || isValidationError(err) || isCachedPaidFailure(err) ? "invalid" : "error";
    return markHeld(isHeld, {
      result: { status, email: null, found: false, cost: 0 },
      receiptId: 0,
    });
  }
}

function isValidationError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    ((err as { name?: unknown }).name === "ValidationError" ||
      /\brequired\b/i.test(String((err as { message?: unknown }).message ?? "")))
  );
}

/** verifyEmail that never throws. A failure resolves to `deliverable: false` (drop). */
export async function safeVerifyEmail(
  input: VerifyEmailInput,
  ctx: CallContext,
  cache?: PaidCacheOptions,
): Promise<Awaited<ReturnType<typeof verifyEmail>>> {
  assertHoldsAllowSpend();
  try {
    return await verifyEmail(input, ctx, cache);
  } catch (err) {
    const isHeld = swallow(ctx, "verify_email", err);
    return markHeld(isHeld, {
      result: {
        // A remembered failure or a held call is a drop, not an outage (defer).
        status: isHeld || isCachedPaidFailure(err) ? "invalid" : "error",
        email: input.email,
        valid: false,
        deliverable: false,
        catch_all: false,
        disposable: false,
        cost: 0,
      },
      receiptId: 0,
    });
  }
}

/**
 * Hard ceiling on one peopleSearch. The SDK polls a job with no end-to-end
 * deadline of its own; a wedged job otherwise blocks the finder forever
 * (measured 2026-09-07: a sequential run sat 10+ minutes on one domain
 * lookup with no receipt and no error). Past the deadline the call is a
 * platform error (deferred, breaker-fed) not a stall.
 */
const PEOPLE_SEARCH_DEADLINE_MS = 120_000;

/**
 * peopleSearch that never throws. A failure resolves to an empty result set
 * (no candidates found) instead of aborting the whole finder run. A new hold
 * ends the run unless `policy.scope` says this search is one candidate's
 * lookup (at its domain), not the run's source.
 */
export async function safePeopleSearch(
  input: PeopleSearchInput,
  ctx: CallContext,
  cache?: PaidCacheOptions,
  policy?: { stopOnDeadline?: boolean; scope?: HeldScope },
): Promise<Awaited<ReturnType<typeof peopleSearch>>> {
  let live: ReturnType<typeof peopleSearch> | undefined;
  assertHoldsAllowSpend();
  try {
    live = peopleSearch(input, ctx, cache);
    return await withDeadline(live, PEOPLE_SEARCH_DEADLINE_MS, "peopleSearch");
  } catch (err) {
    if (policy?.stopOnDeadline) rethrowPendingPaid(err, "peopleSearch", live);
    const isHeld = swallow(ctx, "people_search", err, policy?.scope ?? "search");
    return markHeld(isHeld, {
      result: { status: "error", results: [], total_found: 0, cost: 0 },
      receiptId: 0,
    });
  }
}

/**
 * Hard ceiling on one companySearch or enrichCompany, for the same reason as
 * peopleSearch: the SDK's request has no end-to-end deadline of its own
 * (measured 2026-10-29: an sdk list-page run sat 57 minutes after its last
 * event, during an afternoon of company_search authentication failures, until
 * a restart killed it).
 */
const COMPANY_LOOKUP_DEADLINE_MS = 120_000;

/**
 * A lookup past its deadline keeps running and may still be charged, so the
 * sentinel carries the call's list price: a run's `maxCostUsd` must not read
 * a timeout as free.
 */
function chargedOnDeadline(err: unknown, label: string, priceUsd: number): number {
  return String((err as Error)?.message ?? "").startsWith(`${label} deadline exceeded`)
    ? priceUsd
    : 0;
}

/**
 * companySearch that never throws. A failure resolves to an empty result
 * set instead of aborting the whole finder run. `scope` as for safePeopleSearch.
 */
export async function safeCompanySearch(
  input: CompanySearchInput,
  ctx: CallContext,
  cache?: PaidCacheOptions,
  policy?: { scope?: HeldScope },
): Promise<Awaited<ReturnType<typeof companySearch>>> {
  assertHoldsAllowSpend();
  try {
    return await withDeadline(
      companySearch(input, ctx, cache),
      COMPANY_LOOKUP_DEADLINE_MS,
      "companySearch",
    );
  } catch (err) {
    const isHeld = swallow(ctx, "company_search", err, policy?.scope ?? "search");
    const cost = chargedOnDeadline(err, "companySearch", 0.01);
    return markHeld(isHeld, {
      result: { status: "error", results: [], total_found: 0, cost },
      receiptId: 0,
    });
  }
}

/**
 * enrichCompany that never throws. A failure resolves to an empty company
 * record (drop) instead of aborting the whole finder run.
 */
export async function safeEnrichCompany(
  input: EnrichCompanyInput,
  ctx: CallContext,
  cache?: PaidCacheOptions,
): Promise<Awaited<ReturnType<typeof enrichCompany>>> {
  assertHoldsAllowSpend();
  try {
    return await withDeadline(
      enrichCompany(input, ctx, cache),
      COMPANY_LOOKUP_DEADLINE_MS,
      "enrichCompany",
    );
  } catch (err) {
    swallow(ctx, "enrich_company", err);
    const cost = chargedOnDeadline(err, "enrichCompany", 0.005);
    return { result: { status: "error", company: {}, cost }, receiptId: 0 };
  }
}

/**
 * govSolicitations that never throws. A failure resolves to an empty,
 * `status: "error"` result so the finder halts with a named platform
 * error instead of reading "no notices for these NAICS codes".
 */
export async function safeGovSolicitations(
  input: GovSolicitationsInput,
  ctx: CallContext,
  cache?: PaidCacheOptions,
): Promise<Awaited<ReturnType<typeof govSolicitations>>> {
  assertHoldsAllowSpend();
  try {
    return await govSolicitations(input, ctx, cache);
  } catch (err) {
    swallow(ctx, "gov_solicitations", err, "search");
    return {
      result: {
        status: "error",
        results: [],
        total_found: 0,
        truncated: false,
        description_fetches: 0,
        cost: 0,
      },
      receiptId: 0,
    };
  }
}

/** localSearch that never throws: same `status: "error"` sentinel as safeCompanySearch. */
export async function safeLocalSearch(
  input: LocalSearchInput,
  ctx: CallContext,
  cache?: PaidCacheOptions,
): Promise<Awaited<ReturnType<typeof localSearch>>> {
  assertHoldsAllowSpend();
  try {
    return await localSearch(input, ctx, cache);
  } catch (err) {
    swallow(ctx, "local_search", err, "search");
    return {
      result: {
        status: "error",
        results: [],
        total_found: 0,
        truncated: false,
        cost: 0,
      },
      receiptId: 0,
    };
  }
}

/**
 * localResolve that never throws. A failure resolves to `found: false`
 * (drop), the same shape a genuine miss already has.
 */
export async function safeLocalResolve(
  input: LocalResolveInput,
  ctx: CallContext,
  cache?: PaidCacheOptions,
): Promise<Awaited<ReturnType<typeof localResolve>>> {
  assertHoldsAllowSpend();
  try {
    return await localResolve(input, ctx, cache);
  } catch (err) {
    swallow(ctx, "local_resolve", err);
    return {
      result: {
        status: "error",
        found: false,
        confidence: 0,
        result: null,
        candidates_considered: 0,
        cost: 0,
      },
      receiptId: 0,
    };
  }
}

/**
 * True when `safeDeepResearchPerson` would answer this input from the paid
 * cache for free: a fresh, successful entry. A negative entry does not count.
 * It returns the failed sentinel, which is not research.
 */
export function hasCachedResearch(input: DeepResearchPersonInput): boolean {
  if (!input.socialMediaUrl?.trim() && !input.email?.trim()) return false;
  return hasCached("research.person", input);
}

/** Graceful sentinel: the same `receiptId: 0` / `cost: 0` shape as a cache hit,
 *  so callers spend nothing and drop just this row. */
const FAILED_RESEARCH = {
  status: "failed",
  result: { enrichment: {} },
  request_id: "",
  cost: 0,
} as unknown as Awaited<ReturnType<typeof deepResearchPerson>>["result"];

/**
 * deepResearchPerson that never throws and cannot hang forever. The paid
 * cache under the wrapper answers repeats (and remembers genuine failures);
 * this adds the deadline, because the call is the slowest in the toolbox (2-5
 * min by its own doc comment). A purchase that outlives the deadline is still
 * stored by the cache when it settles.
 */
export async function safeDeepResearchPerson(
  input: DeepResearchPersonInput,
  ctx: CallContext,
  opts: PaidCacheOptions = {},
): Promise<Awaited<ReturnType<typeof deepResearchPerson>>> {
  // Cache only: a miss is never a paid call. Without a URL or an email there
  // is no person to look up, cached or not.
  if (opts.cacheOnly && !input.socialMediaUrl?.trim() && !input.email?.trim())
    return { result: FAILED_RESEARCH, receiptId: 0 };
  assertHoldsAllowSpend();
  try {
    const live = deepResearchPerson(input, ctx, opts);
    // A deadline-abandoned promise must not surface as an unhandled rejection.
    live.catch(() => undefined);
    return await withDeadline(live, RESEARCH_DEADLINE_MS, "deepResearchPerson");
  } catch (err) {
    swallow(ctx, "deep_research_person", err);
    return { result: FAILED_RESEARCH, receiptId: 0 };
  }
}
