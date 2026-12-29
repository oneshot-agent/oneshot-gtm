import { PendingPaidOperationError } from "./_pending-paid.ts";
import { createHash } from "node:crypto";
import {
  countryFromLocation,
  getLedger,
  isSettlementAmbiguous,
  logEvent,
  mergeCountry,
  resolveCountryFromRecord,
  type CompanyResult,
  type CountrySource,
  type LocalResult,
  type PeopleSearchInput,
  type PersonResult,
} from "@oneshot-gtm/core";
import { isCircuitOpen } from "./_breaker.ts";
import {
  icpFields,
  pickNamedPerson,
  pickNamedPersonRow,
  type QualifiedContact,
  resolveVerifyEnrichQualify,
} from "./_contact.ts";
import {
  heldDecision,
  heldStopMessage,
  holdBudget,
  stampHeld,
  wasHeld,
  withHoldBudget,
} from "./_held.ts";
import {
  findTeamPageContact,
  gatePerson,
  isInferredPick,
  type NameSource,
  nameSourceFields,
} from "./_team-page.ts";
import { isOperatingTitle, isSupportingTitle, titleMatches } from "./_titles.ts";
import { enqueueScoredTarget } from "./_priority-adapters.ts";
import { persistRoleRejection, qualifyPostEnrich } from "./_qualify.ts";
import { isDuplicate } from "./_dedupe.ts";
import { finderChannels } from "./_channels-context.ts";
import { icpFilter, resolveIcp } from "./_filter.ts";
import { safeCompanySearch, safeLocalSearch, safePeopleSearch } from "./_sdk-safe.ts";
import { canonicalIndustries } from "./linkedin-industries.ts";
import { buildDesignPartnerLoiPayload, dedupePlayNames, resolvePlayRoute } from "./_play-route.ts";
import type { FinderResult, RunOpts } from "./_types.ts";

const PLAY_NAME = "free-pilot";
const SOURCE = "find:local-business";

/**
 * Rows asked of `research/people` per page. Each row asked is paid for, found
 * or not, and the platform ends the job at 120s with a time per row that
 * swings: ~2.2s per row on 2026-09-27 (50 → 107s, 100 and 500 → "timed out
 * after 120s", an empty run), 0.1 to 1s per row on 2026-10-11. A page of 40
 * finishes at the slow end too; more people come from the next page
 * (`offset`), not a bigger one.
 */
const PEOPLE_SEARCH_LIMIT = 40;
/**
 * Rows asked on the first page a run reads of each search. An empty search
 * costs the rows asked, so it is found out on a small page before a full one
 * is bought: 12 empty searches cost $7.20 at 40 rows on 2026-11-14.
 */
const PROBE_LIMIT = 10;
/** Full pages of one search read in one run, after its probe; a later run carries on from there. */
const MAX_PAGES_PER_QUERY = 6;
/**
 * Full-page people searches one run may make, across every query; probes are
 * not counted. `maxSearchesPerRun` in the config replaces it.
 */
const MAX_SEARCHES_PER_RUN = 12;
/**
 * Probes one run may make: a list of empty searches costs at most this many
 * small pages. `maxProbesPerRun` in the config replaces it.
 */
const MAX_PROBES_PER_RUN = 12;
/** Upper bound on either per-run count a config may set. */
const MAX_PER_RUN_SETTING = 1_000;
/**
 * Industries one people search may carry. A long list comes back empty for
 * some titles: 49 names found no CTO or CIO, while 1 to 3 names always worked
 * (measured 2026-11-15), and about 54 names fails outright. A longer list is
 * searched in groups of this many. `industriesPerSearch` replaces it.
 */
const INDUSTRIES_PER_SEARCH = 3;
/**
 * Failed searches in a row that end the run. One failure is skipped and the
 * next search is tried; this many in a row is an outage, which later
 * searches would hit too.
 */
const MAX_FAILURES_IN_A_ROW = 3;
/**
 * Titles one people search may carry. Three or more failed upstream with
 * "Upstream service temporarily unavailable" in every industry tried
 * (measured 2026-11-11); one or two work.
 */
const MAX_TITLES_PER_SEARCH = 2;
/**
 * How long a search's progress is kept: a search read to its end is left
 * alone that long, and one stopped at the page cap resumes from where it
 * stopped. After that it is read from the top again, which is where the
 * database puts people it has added since.
 */
const SEARCH_PROGRESS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Server cap on `research/company`. */
const COMPANY_SEARCH_LIMIT = 100;
/** Server cap on `local/search`: flat price per search, so always ask for the max. */
const LOCAL_SEARCH_LIMIT = 500;

/**
 * Which SDK tool discovers candidates. `b2b` (default, the original finder) is
 * `peopleSearch`/`companySearch` against the B2B people database; `local` is
 * the SDK's `localSearch`: category × location over the places index, which
 * is where a main-street business with no LinkedIn footprint actually lives.
 * Opt-in: no existing trigger or pack changes engine by itself.
 */
export type LocalBusinessEngine = "b2b" | "local";

export interface LocalBusinessFinderOpts extends RunOpts {
  /** Keep scheduler headroom reserved while a deadline-abandoned purchase settles. */
  spendReservation?: import("./_newsfeed.ts").FinderSpendReservation;
  /** Roles to search for (e.g. "Owner", "Office Manager"). */
  jobTitles?: string[];
  /** Industries to search for (e.g. "Dental Practices", "HVAC Contractors"). */
  industries?: string[];
  /** Metro/city/state filters, fed to both peopleSearch and companySearch. */
  locations?: string[];
  /** Company-size band, e.g. "1-10", "11-50": fed to both search calls. */
  employeeRange?: string;
  /** Free-text keywords, fed to peopleSearch only. */
  keywords?: string[];
  /** The free-pilot pitch: what you set up for them free. REQUIRED via readiness. */
  yourEdge: string;
  /** Discovery engine. Default `b2b`. See `LocalBusinessEngine`. */
  engine?: LocalBusinessEngine;
  /**
   * Route this finder's rows to `design-partner-loi` (the enterprise
   * register) instead of `free-pilot`. `"design-partner-loi"` opts in;
   * absent = today's behaviour, unchanged. Requires `buyerType`. See #705.
   */
  play?: string;
  /** Required when `play` is `"design-partner-loi"`. See `DesignPartnerLoiTarget.buyerType`. */
  buyerType?: string;
  /** Full pages of people search one run may read (default 12). */
  maxSearchesPerRun?: number;
  /** 10-row probe pages one run may read (default 12). */
  maxProbesPerRun?: number;
  /** Industries per people search; a longer list is searched in groups (default 3). */
  industriesPerSearch?: number;
  /**
   * `local` engine only: locations searched per run, one search each, walking
   * `locations` across runs and wrapping at the end. Unset: one search over
   * every location, as before.
   */
  locationsPerRun?: number;
  /**
   * `local` engine only: keep only domains seen at this many distinct
   * addresses, one candidate per domain. Unset: every business is its own
   * candidate, as before.
   */
  minSites?: number;
  /**
   * `local` engine only: the most title-scoped people searches (two titles
   * each, in `jobTitles` order) one domain may get; `0` makes none. Unset:
   * every title is searched, as before.
   */
  titleSearchesPerDomain?: number;
}

/** A per-run count from the config, or the default when missing or out of range. */
export function perRunSetting(value: unknown, fallback: number): number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_PER_RUN_SETTING
    ? value
    : fallback;
}

function nonEmptyStrings(vals: string[] | undefined): string[] {
  return (vals ?? []).map((v) => v.trim()).filter((v) => v.length > 0);
}

/**
 * Stable dedupe key for a `PersonResult`. LinkedIn URL is the strongest
 * disambiguator (present on most rows); email next; a name+domain composite
 * is the last resort so a row with neither still gets a workable key instead
 * of colliding with every other nameless/domainless candidate.
 */
function candidateDedupeKey(person: PersonResult): string {
  const linkedin = person.linkedin_url?.trim().toLowerCase();
  if (linkedin) return `${PLAY_NAME}:li:${linkedin}`;
  const email = (person.best_work_email ?? person.email ?? person.best_personal_email)
    ?.trim()
    .toLowerCase();
  if (email) return `${PLAY_NAME}:em:${email}`;
  const domain = person.company_domain?.trim().toLowerCase() ?? "";
  const name = (person.full_name ?? `${person.first_name ?? ""} ${person.last_name ?? ""}`)
    .trim()
    .toLowerCase();
  return `${PLAY_NAME}:nd:${name}@${domain}`;
}

function personFullName(person: PersonResult): string {
  return (person.full_name ?? `${person.first_name ?? ""} ${person.last_name ?? ""}`).trim();
}

/**
 * A search row the contact steps can use: a first and a last name, and
 * something that places the person (company domain, profile or email). The
 * people database also returns name-only rows (`full_name: "David"`, every
 * other field null: measured 2026-10-11, all 100 rows for one title), which
 * no later step can turn into a contact.
 */
export function isContactable(person: PersonResult): boolean {
  const hasLastName =
    Boolean(person.last_name?.trim()) || personFullName(person).split(/\s+/).length >= 2;
  if (!hasLastName) return false;
  return Boolean(
    person.company_domain?.trim() ||
    person.linkedin_url?.trim() ||
    person.best_work_email?.trim() ||
    person.email?.trim() ||
    person.best_personal_email?.trim(),
  );
}

/** Why named industries find no one, for the run summary and the trigger editor. */
export function unknownIndustriesNote(unknown: readonly string[]): string {
  return `not LinkedIn industry names, so they match no one: ${unknown.join(", ")} (use LinkedIn's names, e.g. "Truck Transportation", "Hospitals and Health Care")`;
}

/**
 * The searches one run walks, in order. Business-shaped targeting has one
 * (the resolved company domains). Title-shaped targeting has the combined
 * search, then one per title when there are several: each title alone
 * returns people the combined search's first pages never reach.
 */
export function peopleQueries(args: {
  businessShaped: boolean;
  companyDomains: string[];
  jobTitles: string[];
  industries: string[];
  shared: Pick<PeopleSearchInput, "location" | "keywords" | "companySize">;
  /** Industries per search (default 3): a longer list is searched in groups. */
  industriesPerSearch?: number;
}): PeopleSearchInput[] {
  if (args.businessShaped) return [{ companyDomains: args.companyDomains, ...args.shared }];
  const groupSize = perRunSetting(args.industriesPerSearch, INDUSTRIES_PER_SEARCH);
  const groups: string[][] = [];
  for (let i = 0; i < args.industries.length; i += groupSize) {
    groups.push(args.industries.slice(i, i + groupSize));
  }
  // Each title set is searched in every industry group, title by title, so
  // the most wanted title is worked across every industry first.
  const across = (titles: string[]): PeopleSearchInput[] =>
    (groups.length > 0 ? groups : [null]).map((group) => {
      const query: PeopleSearchInput = {};
      if (titles.length > 0) query.jobTitles = titles;
      if (group) query.industry = group;
      return Object.assign(query, args.shared);
    });
  if (args.jobTitles.length < 2) return across(args.jobTitles);
  const perTitle = args.jobTitles.flatMap((title) => across([title]));
  // The platform fails a search that carries more titles than this, so a
  // longer list searches each title alone.
  if (args.jobTitles.length > MAX_TITLES_PER_SEARCH) return perTitle;
  return [...across(args.jobTitles), ...perTitle];
}

/**
 * Pages each search may read this run: the run's searches shared across
 * every query, so with many titles the first one cannot use them all. Never
 * fewer than two, so a server that ignores `offset` is caught within the run
 * (the same page twice). Each keeps its place for the next run, and the next
 * run starts at the first query this one did not get to.
 */
export function pagesPerQuery(
  queryCount: number,
  maxSearches: number = MAX_SEARCHES_PER_RUN,
): number {
  if (queryCount <= 1) return MAX_PAGES_PER_QUERY;
  return Math.min(MAX_PAGES_PER_QUERY, Math.max(2, Math.floor(maxSearches / queryCount)));
}

/** Where the next run starts in a list of searches, so each gets its turn. */
function searchTurnKey(queries: PeopleSearchInput[]): string {
  const hash = createHash("sha256").update(JSON.stringify(queries)).digest("hex").slice(0, 16);
  return `people-search-turn:${hash}`;
}

export function parseSearchTurn(raw: string | null, queryCount: number): number {
  if (!raw || queryCount <= 1) return 0;
  try {
    const v = JSON.parse(raw) as { start?: unknown };
    if (typeof v.start === "number" && Number.isInteger(v.start) && v.start > 0) {
      return v.start % queryCount;
    }
  } catch {
    // unreadable entry: start at the first search
  }
  return 0;
}

function searchProgressKey(query: PeopleSearchInput): string {
  const hash = createHash("sha256").update(JSON.stringify(query)).digest("hex").slice(0, 16);
  return `people-search-progress:${hash}`;
}

/** Where an earlier run left a search: read to its end, or stopped at an offset. */
export type SearchProgress = { done: true } | { done: false; offset: number };

export function parseSearchProgress(raw: string | null): SearchProgress | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { done?: unknown; offset?: unknown };
    if (v.done === true) return { done: true };
    if (typeof v.offset === "number" && Number.isInteger(v.offset) && v.offset > 0) {
      return { done: false, offset: v.offset };
    }
  } catch {
    // unreadable entry: start from the top
  }
  return null;
}

/** `phone` first, else the first `fullphone` entry. Both are optional on `PersonResult`. */
function readPhone(person: PersonResult): string | null {
  const direct = person.phone?.trim();
  if (direct) return direct;
  const first = person.fullphone?.[0]?.fullphone?.trim();
  return first && first.length > 0 ? first : null;
}

/**
 * local-business finder: `peopleSearch` (and, for business-shaped targeting,
 * a `companySearch` pass first) against the OneShot B2B database, routed to
 * the `free-pilot` play. This is the only finder that reaches a business with
 * no GitHub repo, no Show HN post, no funding round and no accelerator batch:
 * see issue #457.
 *
 * Two lanes off one search, because the cost profile differs sharply:
 * a `PersonResult` carrying `best_work_email` skips `findEmail`/`verifyEmail`
 * entirely and goes straight to the person-level ICP gate; one without it
 * runs the normal `resolveVerifyEnrichQualify` spine. `FinderResult` doesn't
 * distinguish the lanes in its shape. Both funnel into the same enqueue:
 * but the cost each accrues is very different, which is the whole point of
 * this finder over the per-candidate spine every other finder uses.
 *
 * The search is read a page at a time (`peopleQueries` lists the searches,
 * `offset` pages each) until `limit` people the queue has not seen are
 * worked. People already there are skipped free and do not count: the
 * database returns the same people in the same order every day, so counting
 * them stopped the finder on its first page.
 */
export async function runLocalBusinessFinder(opts: LocalBusinessFinderOpts): Promise<FinderResult> {
  // Called directly too (CLI, tests): the run owns its hold budget then.
  if (opts.engine === "local")
    return withHoldBudget(async () => stampHeld(await runLocalEngine(opts)));
  const limit = opts.limit ?? 25;
  const icp = resolveIcp(opts.icpOverride);
  const ledger = getLedger();

  const jobTitles = nonEmptyStrings(opts.jobTitles);
  // The people database matches LinkedIn's industry names exactly, so they
  // are sent in its spelling. Names it does not have are kept and reported.
  const { industries, unknown: unknownIndustries } = canonicalIndustries(
    nonEmptyStrings(opts.industries),
  );
  const locations = nonEmptyStrings(opts.locations);
  const keywords = nonEmptyStrings(opts.keywords);
  const employeeRange = opts.employeeRange?.trim() || undefined;
  const yourEdge = (opts.yourEdge ?? "").trim();
  const route = resolvePlayRoute(opts);
  const dedupeScope = dedupePlayNames(PLAY_NAME);

  const result: FinderResult = {
    source: SOURCE,
    candidates: 0,
    droppedIcp: 0,
    droppedDuplicate: 0,
    droppedEnrichment: 0,
    droppedRole: 0,
    enqueued: 0,
    costUsd: 0,
  };

  // Business-shaped targeting (industries set, no job titles): resolve the
  // company slate first via companySearch, then feed its domains into
  // peopleSearch instead of searching on industry directly. Title-shaped
  // targeting (jobTitles set) skips straight to peopleSearch.
  const businessShaped = jobTitles.length === 0 && industries.length > 0;

  logEvent("finder.start", {
    name: PLAY_NAME,
    business_shaped: businessShaped,
    job_titles: jobTitles.length,
    industries: industries.length,
    ...(unknownIndustries.length > 0 ? { unknown_industries: unknownIndustries } : {}),
    limit,
  });

  let companyDomains: string[] = [];
  const domainIndustry = new Map<string, string>();
  if (businessShaped) {
    const companyRes = await safeCompanySearch(
      {
        industry: industries,
        ...(locations.length > 0 ? { location: locations } : {}),
        ...(employeeRange ? { size: employeeRange } : {}),
        limit: COMPANY_SEARCH_LIMIT,
      },
      { playName: PLAY_NAME },
    );
    result.costUsd += companyRes.result.cost ?? 0;
    // `status === "error"` means safeCompanySearch caught a throw (backend
    // outage/transport failure). The sentinel's `results: []` is not a
    // genuine "no companies for this industry" answer. Treating it as one
    // reported misleading targeting guidance for what was really a platform
    // failure (finding PRRT_kwDOSKzrBs6fCBdS).
    if (companyRes.result.status === "error") {
      result.halted = "companySearch failed (platform error) — see logs";
      logEvent("finder.done", { name: PLAY_NAME, candidates: 0, halted: result.halted });
      return result;
    }
    const seenDomains = new Set<string>();
    for (const c of companyRes.result.results as CompanyResult[]) {
      const domain = c.domain?.trim().toLowerCase();
      if (!domain || seenDomains.has(domain)) continue;
      seenDomains.add(domain);
      companyDomains.push(domain);
      if (c.industry) domainIndustry.set(domain, c.industry);
    }

    if (companyDomains.length === 0) {
      result.halted =
        unknownIndustries.length > 0
          ? `companySearch returned no companies — ${unknownIndustriesNote(unknownIndustries)}`
          : "companySearch returned no companies for the given industries — widen locations/employeeRange or set jobTitles";
      logEvent("finder.done", { name: PLAY_NAME, candidates: 0, halted: result.halted });
      return result;
    }
  }

  if (opts.maxCostUsd != null && result.costUsd >= opts.maxCostUsd) {
    result.halted = `max-cost cap (${opts.maxCostUsd})`;
    logEvent("finder.done", { name: PLAY_NAME, candidates: 0, halted: result.halted });
    return result;
  }

  const fallbackBusinessType = industries.length > 0 ? industries.join(" / ") : "local business";

  /**
   * One new person through the gates and into the queue. Resolves to
   * "retry" when a passing failure (the classifier or the platform was
   * unavailable) left the person undecided, so the search's saved progress
   * must not move past them; "settled" for every other outcome.
   */
  const workCandidate = async (
    person: PersonResult,
    fullName: string,
    dedupeKey: string,
  ): Promise<"settled" | "retry"> => {
    const company = person.company?.trim() || "(unknown)";
    const title = person.title?.trim() || null;
    const businessType =
      (person.company_domain && domainIndustry.get(person.company_domain.trim().toLowerCase())) ||
      fallbackBusinessType;

    // ICP gate BEFORE any per-candidate paid call. The spend discipline every
    // sibling finder follows (peopleSearch/companySearch above is a single
    // flat-rate call per RUN, not per candidate, so it isn't gated here).
    const filter = await icpFilter({
      icp,
      candidate: {
        title: title || businessType,
        url: person.linkedin_url ?? undefined,
        summary: [company, title, businessType].filter(Boolean).join(" · "),
      },
    });
    if (filter.match === null) {
      // Transient classifier failure: drop without persisting (same
      // rationale as every other finder: a persisted rejection would burn
      // the dedupeKey for every future watch tick).
      result.droppedEnrichment++;
      return "retry";
    }
    if (!filter.match) {
      result.droppedIcp++;
      if (!opts.dryRun) {
        ledger.enqueueTarget({
          playName: PLAY_NAME,
          payload: { name: fullName, company, title, businessType },
          dedupeKey,
          source: SOURCE,
          initialStatus: "rejected",
          notes: `auto: ICP — ${filter.reason}`,
        });
      }
      return "settled";
    }

    if (opts.dryRun) {
      result.enqueued++;
      return "settled";
    }

    const bestWorkEmail = person.best_work_email?.trim() || null;

    let email: string;
    let channel: "email" | "linkedin" | "x" = "email";
    let phone: string | null;
    let linkedinUrl: string | null;
    let finalTitle: string | null;
    // ICP verdict fields for the routed (design-partner-loi) payload only:
    // never spread onto `target` below, which must keep matching its
    // pre-#705 shape (finding PRRT_kwDOSKzrBs6mB74J, issue #705 round 1).
    let routedIcp: Record<string, unknown> = {};
    let rowCountry = resolveCountryFromRecord({
      profileLocation: person.location,
      companyCountry: person.company_address?.address_country,
    });

    // Lane 1 only when email leads the run's channel order; otherwise the
    // shared spine walks the order, reusing the search's email if it gets there.
    if (bestWorkEmail && finderChannels()[0] === "email") {
      // Lane 1. The search already carries a usable email: skip
      // findEmail/verifyEmail entirely and go straight to the person gate.
      const gate = await qualifyPostEnrich({
        icp,
        person: { name: fullName, company, roleText: title, evidence: "peopleSearch match" },
        enrichedTitle: title,
        enrichedSummary: person.summary ?? null,
        linkedinUrl: person.linkedin_url ?? null,
        fillGaps: opts.qualifyFillGaps ?? true,
        playName: PLAY_NAME,
        errKindPrefix: PLAY_NAME,
      });
      result.costUsd += gate.costUsd;
      if (gate.action === "reject") {
        result.droppedRole = (result.droppedRole ?? 0) + 1;
        persistRoleRejection({
          playName: PLAY_NAME,
          dedupeKey,
          payload: { name: fullName, company, title, businessType },
          source: SOURCE,
          reason: gate.reason,
          dryRun: opts.dryRun,
        });
        return "settled";
      }
      if (gate.action === "defer") {
        result.droppedEnrichment++;
        return "retry";
      }
      if (isDuplicate({ playName: dedupeScope, dedupeKey, prospectEmail: bestWorkEmail })) {
        result.droppedDuplicate++;
        return "settled";
      }
      email = bestWorkEmail;
      phone = readPhone(person);
      linkedinUrl = person.linkedin_url ?? null;
      finalTitle = gate.roleText ?? title;
      // `gate` is a `QualifyOutcome`, not a `QualifiedContact`: build the
      // same `icpVerdict`/`icpVerdictReason` shape `icpFields` produces for
      // the other lane, by hand.
      routedIcp = {
        icpVerdict: gate.verdict,
        ...(gate.reason ? { icpVerdictReason: gate.reason } : {}),
      };
      if (gate.country) {
        rowCountry = mergeCountry(rowCountry, {
          country: gate.country,
          source: gate.countrySource ?? "profile",
        });
      }
    } else {
      // Lane 2: no email on the search result (or email isn't first): the normal
      // resolve → verify → enrich → qualify spine every other finder uses.
      const contact = await resolveVerifyEnrichQualify({
        playName: PLAY_NAME,
        fullName,
        companyDomain: person.company_domain ?? null,
        knownEmail: bestWorkEmail,
        isDuplicate: (candEmail) =>
          isDuplicate({ playName: dedupeScope, dedupeKey, prospectEmail: candEmail }),
        icp,
        person: { name: fullName, company, roleText: title, evidence: "peopleSearch match" },
        linkedinUrlHint: person.linkedin_url ?? null,
        fillGaps: opts.qualifyFillGaps ?? true,
        errKindPrefix: PLAY_NAME,
      });
      result.costUsd += contact.costUsd;
      if (!contact.ok) {
        if (contact.reason === "duplicate") result.droppedDuplicate++;
        else if (contact.reason === "role") {
          result.droppedRole = (result.droppedRole ?? 0) + 1;
          persistRoleRejection({
            playName: PLAY_NAME,
            dedupeKey,
            payload: { name: fullName, company, title, businessType },
            source: SOURCE,
            reason: contact.detail ?? "off-ICP role",
            dryRun: opts.dryRun,
          });
        } else result.droppedEnrichment++;
        // No address found is an answer; a platform failure or a hold is not.
        return contact.reason === "platform-error" || contact.reason === "held"
          ? "retry"
          : "settled";
      }
      // "" on a LinkedIn-channel contact: the row's channel decides how it is sent.
      email = contact.email ?? "";
      channel = contact.channel;
      phone = contact.phone;
      linkedinUrl = contact.linkedinUrl;
      finalTitle = contact.title ?? title;
      routedIcp = icpFields(contact);
      if (contact.country) {
        rowCountry = mergeCountry(rowCountry, {
          country: contact.country,
          source: contact.countrySource ?? "profile",
        });
      }
    }

    // Payload mirrors the (issue #462) free-pilot play's `FreePilotTarget`
    // shape structurally: `enqueueTarget`'s payload is untyped `unknown`, so
    // this finder doesn't need to import that type to stay in sync with it.
    const target = {
      name: fullName,
      email,
      company,
      businessType,
      yourEdge,
      ...(linkedinUrl ? { linkedinUrl } : {}),
      ...(phone ? { phone } : {}),
      ...(linkedinUrl ? { sourceProfileUrl: linkedinUrl } : {}),
      ...(finalTitle ? { title: finalTitle } : {}),
      ...(rowCountry.country
        ? { country: rowCountry.country, countrySource: rowCountry.source as CountrySource | null }
        : {}),
    };

    const id = enqueueScoredTarget(ledger, {
      playName: route ? route.playName : PLAY_NAME,
      payload: route
        ? {
            ...buildDesignPartnerLoiPayload({
              name: fullName,
              email,
              company,
              buyerType: route.buyerType,
              yourEdge,
              title: finalTitle,
              linkedinUrl,
              phone,
              icp: routedIcp,
            }),
            ...(rowCountry.country
              ? {
                  country: rowCountry.country,
                  countrySource: rowCountry.source as CountrySource | null,
                }
              : {}),
          }
        : target,
      dedupeKey,
      source: SOURCE,
      fitReason: filter.reason,
      notes: filter.reason,
      channel,
      ...(rowCountry.country
        ? { country: rowCountry.country, countrySource: rowCountry.source as CountrySource | null }
        : {}),
    });
    if (id != null) result.enqueued++;
    else result.droppedDuplicate++;
    return "settled";
  };

  const queries = peopleQueries({
    businessShaped,
    companyDomains,
    jobTitles,
    industries,
    shared: {
      ...(locations.length > 0 ? { location: locations } : {}),
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(employeeRange ? { companySize: employeeRange } : {}),
    },
    ...(opts.industriesPerSearch !== undefined
      ? { industriesPerSearch: opts.industriesPerSearch }
      : {}),
  });
  const maxSearches = perRunSetting(opts.maxSearchesPerRun, MAX_SEARCHES_PER_RUN);
  const maxProbes = perRunSetting(opts.maxProbesPerRun, MAX_PROBES_PER_RUN);
  const pageCap = pagesPerQuery(queries.length, maxSearches);
  const turnKey = searchTurnKey(queries);
  const turn = parseSearchTurn(
    ledger.getProductResearchCache(turnKey, SEARCH_PROGRESS_TTL_MS),
    queries.length,
  );
  const ordered = [...queries.slice(turn), ...queries.slice(0, turn)];
  const seenThisRun = new Set<string>();
  let worked = 0;
  let searches = 0;
  let probes = 0;
  let unusable = 0;
  let finishedQueries = 0;
  let failedSearches = 0;
  let failuresInARow = 0;
  /** Searches that returned at least one page this run. */
  let readQueries = 0;
  let stop = false;
  /** Position in `ordered` of the search the run stopped in, if it stopped early. */
  let stoppedAt: number | null = null;

  for (const [position, query] of ordered.entries()) {
    if (stop) break;
    const progressKey = searchProgressKey(query);
    const progress = parseSearchProgress(
      ledger.getProductResearchCache(progressKey, SEARCH_PROGRESS_TTL_MS),
    );
    if (progress?.done) {
      finishedQueries++;
      continue;
    }
    const startOffset = progress?.offset ?? 0;
    let offset = startOffset;
    let fresh = 0;
    let known = 0;
    let ended = false;
    let capped = false;
    /** Offset of the first page holding someone left undecided by a passing failure. */
    let retryOffset: number | null = null;
    let previousFirstKey: string | null = null;
    let failed = false;
    for (let page = 0; !stop && !ended; page++) {
      // Page 0 is the probe; `pageCap` full pages follow it.
      const probe = page === 0;
      const pageLimit = probe ? PROBE_LIMIT : PEOPLE_SEARCH_LIMIT;
      if (page > pageCap) {
        capped = true;
        break;
      }
      if (worked >= limit || searches >= maxSearches || (probe && probes >= maxProbes)) {
        stop = true;
        break;
      }
      if (opts.maxCostUsd != null && result.costUsd >= opts.maxCostUsd) {
        result.halted = `max-cost cap (${opts.maxCostUsd})`;
        stop = true;
        break;
      }
      const peopleRes = await safePeopleSearch(
        { ...query, limit: pageLimit, ...(offset > 0 ? { offset } : {}) },
        { playName: PLAY_NAME },
      );
      if (probe) probes++;
      else searches++;
      result.costUsd += peopleRes.result.cost ?? 0;
      if (peopleRes.result.status === "error") {
        // Same distinction as companySearch above: an empty `results` from a
        // caught throw is a platform failure, not "no matches" (finding
        // PRRT_kwDOSKzrBs6fCBdS). One failure skips this search, keeping its
        // place for the next run; several in a row is an outage that the
        // later searches would hit too.
        failedSearches++;
        failuresInARow++;
        if (failuresInARow >= MAX_FAILURES_IN_A_ROW) {
          if (result.candidates === 0) {
            result.halted = "peopleSearch failed (platform error) — see logs";
          }
          stop = true;
        }
        failed = true;
        break;
      }
      failuresInARow = 0;
      if (page === 0) readQueries++;
      const rows = peopleRes.result.results as PersonResult[];
      result.candidates += rows.length;
      const firstKey = rows[0] ? candidateDedupeKey(rows[0]) : null;
      // An empty page is the end.
      if (rows.length === 0) {
        ended = true;
        break;
      }
      // The same first person as the last page: a server that ignores
      // `offset` would otherwise be walked to the page cap. This page can
      // still hold people the last, smaller one did not (a probe repeated by
      // a full page), so its unseen rows are worked before the search ends.
      const repeated = page > 0 && firstKey === previousFirstKey;
      previousFirstKey = firstKey;

      const contactable = rows.filter(isContactable);
      unusable += rows.length - contactable.length;
      result.droppedEnrichment += rows.length - contactable.length;
      // A page with no one to contact: the search has run past its complete
      // rows into name-only ones, and later pages hold more of the same.
      if (contactable.length === 0) {
        ended = true;
        break;
      }

      for (const person of contactable) {
        if (worked >= limit) {
          stop = true;
          break;
        }
        if (opts.maxCostUsd != null && result.costUsd >= opts.maxCostUsd) {
          result.halted = `max-cost cap (${opts.maxCostUsd})`;
          stop = true;
          break;
        }
        const dedupeKey = candidateDedupeKey(person);
        // The per-title searches return people the combined one already did.
        if (seenThisRun.has(dedupeKey)) continue;
        seenThisRun.add(dedupeKey);
        if (dedupeScope.some((p) => ledger.isQueueDuplicate(p, dedupeKey))) {
          result.droppedDuplicate++;
          known++;
          continue;
        }
        // Only a new person counts toward the limit: people already in the
        // queue cost nothing to skip, and counting them stalled the finder
        // on its first page.
        worked++;
        fresh++;
        const outcome = await workCandidate(person, personFullName(person), dedupeKey);
        if (outcome === "retry") retryOffset ??= offset;
      }
      // Stopped part-way through the page: the search is not walked.
      if (stop) break;
      if (repeated) {
        ended = true;
        break;
      }
      // A short page is the last one.
      if (rows.length < pageLimit) ended = true;
      offset += rows.length;
    }
    if (stop) stoppedAt ??= position;
    // A failed search is not marked either way: the next run reads it again.
    if (opts.dryRun || failed) continue;
    if (ended && retryOffset == null && (fresh > 0 || known > 0 || startOffset > 0)) {
      // Read to its end: the new people on it were worked this run and the
      // rest are already in the queue, so leave it alone for a while instead
      // of paying to re-read the same people every run. A search that
      // returned no one usable from the top is not marked: that is what a
      // platform outage looks like too, and it should be retried the next run.
      ledger.setProductResearchCache(progressKey, JSON.stringify({ done: true }));
      // Resumed past its last person: nothing was read, as for a search
      // already marked finished.
      if (offset === startOffset) finishedQueries++;
    } else if (capped || stop || (ended && retryOffset != null)) {
      // Everyone before `offset` has been looked at: it only moves past a
      // page once every person on it was worked. So whether the page cap,
      // the run's search budget, the limit or the cost cap stopped it, the
      // next run starts there instead of re-reading the same pages and never
      // getting past them. Someone a passing failure left undecided holds the
      // mark at their page, so the next run meets them again, even on a
      // search read to its end.
      const resumeAt = Math.min(offset, retryOffset ?? offset);
      if (resumeAt > 0) {
        ledger.setProductResearchCache(
          progressKey,
          JSON.stringify({ done: false, offset: resumeAt }),
        );
      }
    }
  }

  // The searches this run did not get to go first next run.
  if (!opts.dryRun && queries.length > 1) {
    const next = stoppedAt == null ? 0 : (turn + stoppedAt) % queries.length;
    if (next !== turn) ledger.setProductResearchCache(turnKey, JSON.stringify({ start: next }));
  }

  result.peopleSearches = { queries: queries.length, read: readQueries, failed: failedSearches };
  if (!result.halted && failedSearches > 0 && readQueries === 0) {
    result.halted = "peopleSearch failed (platform error) — see logs";
  } else if (!result.halted && result.candidates === 0) {
    result.halted =
      finishedQueries === queries.length
        ? "every search was walked to its end in the last 7 days: no one new to look at"
        : unknownIndustries.length > 0
          ? `peopleSearch returned no matches — ${unknownIndustriesNote(unknownIndustries)}`
          : businessShaped
            ? "peopleSearch returned no matches for the resolved company domains"
            : "peopleSearch returned no matches — widen jobTitles/industries/locations";
  } else if (!result.halted && result.enqueued === 0 && unusable > 0) {
    result.halted = `${unusable} of ${result.candidates} search results had no last name or no company domain, profile or email, so there was no one to contact`;
  }

  logEvent("finder.done", {
    name: PLAY_NAME,
    candidates: result.candidates,
    enqueued: result.enqueued,
    dropped_icp: result.droppedIcp,
    dropped_dup: result.droppedDuplicate,
    dropped_enrich: result.droppedEnrichment,
    dropped_role: result.droppedRole,
    cost_usd: result.costUsd,
    queries: queries.length,
    queries_read: readQueries,
    searches_failed: failedSearches,
    halted: result.halted ?? null,
  });
  return result;
}

/**
 * How long the local engine's place in its `locations` list is kept. A
 * rotation that has not run for this long starts again at the first location.
 */
const LOCAL_CURSOR_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Later runs that try a "retry" candidate again before it is dropped. A held
 * people search can stay unresolved for days; the candidate's remembered sites
 * still qualify it when the rotation comes back round.
 */
const MAX_LOCAL_RETRY_ATTEMPTS = 5;
/** Retry candidates kept per rotation; the oldest go first past this. */
const MAX_LOCAL_RETRIES = 50;
/** How long the sites a domain was seen at are remembered, for `minSites` across runs. */
const LOCAL_SITES_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/**
 * Sites remembered per domain, newest first: the largest `minSites` readiness
 * accepts, because triggers with different thresholds share one entry.
 */
const MAX_REMEMBERED_SITES = 1000;
/** Cities a group's evidence names before the rest are only counted. */
const MAX_EVIDENCE_CITIES = 3;
/** Rows asked per title-scoped people search at a business's domain. */
const DOMAIN_TITLE_SEARCH_LIMIT = 5;
/**
 * Rows the first domain-wide people search asks for. It is paid per row
 * asked; a short answer still need not cover the domain's whole index.
 */
const DOMAIN_PROBE_LIMIT = 3;
/** Rows a domain-wide search reads in all: the probe, then one page after it. */
const DOMAIN_SEARCH_LIMIT = 10;

/** A whole number from 1 to the per-run bound, or null when unset or out of range. */
function optionalCount(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_PER_RUN_SETTING
    ? value
    : null;
}

/** `titleSearchesPerDomain` from 0 to the per-run maximum, else null (no cap). */
function optionalSearchCap(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_PER_RUN_SETTING
    ? value
    : null;
}

function localRotationHash(industries: string[], locations: string[]): string {
  return createHash("sha256")
    .update(JSON.stringify({ engine: "local", industries, locations }))
    .digest("hex")
    .slice(0, 16);
}

/** Where the local engine's rotation through `locations` stands. */
export function localSearchProgressKey(industries: string[], locations: string[]): string {
  return `local-search-progress:${localRotationHash(industries, locations)}`;
}

/** The rotation's candidates to try again at the start of later runs. */
export function localSearchRetryKey(industries: string[], locations: string[]): string {
  return `local-search-retry:${localRotationHash(industries, locations)}`;
}

/** A candidate whose work asked for a retry, and how many later runs have retried it. */
export interface LocalRetry {
  candidate: LocalCandidate;
  attempts: number;
}

const nullableString = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The saved retry list; an entry without a name, domain or dedupe key is dropped. */
export function parseLocalRetries(raw: string | null): LocalRetry[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as { candidates?: unknown };
    if (!Array.isArray(v.candidates)) return [];
    return v.candidates.flatMap((e): LocalRetry[] => {
      if (!e || typeof e !== "object") return [];
      const { candidate: c, attempts } = e as { candidate?: unknown; attempts?: unknown };
      if (!c || typeof c !== "object") return [];
      const { name, domain, dedupeKey, businessType, group } = c as Record<string, unknown>;
      if (typeof name !== "string" || !name) return [];
      if (typeof domain !== "string" || !domain) return [];
      if (typeof dedupeKey !== "string" || !dedupeKey) return [];
      const rec = c as Record<string, unknown>;
      const g = group as { siteCount?: unknown; signal?: unknown } | undefined;
      return [
        {
          candidate: {
            name,
            domain,
            dedupeKey,
            businessType: typeof businessType === "string" ? businessType : "",
            city: nullableString(rec["city"]),
            address: nullableString(rec["address"]),
            phone: nullableString(rec["phone"]),
            website: nullableString(rec["website"]),
            ...(g && typeof g.siteCount === "number" && typeof g.signal === "string"
              ? { group: { siteCount: g.siteCount, signal: g.signal } }
              : {}),
          },
          attempts:
            typeof attempts === "number" && Number.isInteger(attempts) && attempts > 0
              ? attempts
              : 0,
        },
      ];
    });
  } catch {
    return [];
  }
}

/** The index of the next location to search, from the saved cursor. */
export function parseLocalCursor(raw: string | null, locationCount: number): number {
  if (!raw || locationCount <= 0) return 0;
  try {
    const v = JSON.parse(raw) as { next?: unknown };
    if (typeof v.next === "number" && Number.isInteger(v.next) && v.next > 0) {
      return v.next % locationCount;
    }
  } catch {
    // unreadable entry: start at the first location
  }
  return 0;
}

/** `count` locations from `start`, wrapping at the end of the list; never one twice. */
export function rotationSlice(locations: string[], start: number, count: number): string[] {
  const n = Math.min(count, locations.length);
  return Array.from({ length: n }, (_, i) => locations[(start + i) % locations.length]!);
}

/** A places domain as a group key: lowercase, no `www.`, no trailing dot. */
export function siteDomain(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.$/, "");
}

/**
 * One site of a business: its address with case, spacing and punctuation
 * folded, else the SDK's `id` (a hash of name + address), else null.
 */
export function siteKey(biz: Pick<LocalResult, "address" | "id">): string | null {
  const address = typeof biz.address === "string" ? biz.address : "";
  const folded = address.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (folded) return `addr:${folded}`;
  return typeof biz.id === "string" && biz.id ? `id:${biz.id}` : null;
}

/** `N locations (A; B; C +2 more)`: cities are the searched locations, which carry commas. */
export function sitesEvidence(siteCount: number, cities: string[]): string {
  const named = cities.slice(0, MAX_EVIDENCE_CITIES);
  const more = cities.length - named.length;
  const list = named.length > 0 ? ` (${named.join("; ")}${more > 0 ? ` +${more} more` : ""})` : "";
  return `${siteCount} location${siteCount === 1 ? "" : "s"}${list}`;
}

interface RememberedSite {
  key: string;
  location: string | null;
  /** When the site was last seen (epoch ms): each site expires on its own. */
  seenAt: number;
}

function sitesMemoryKey(domain: string): string {
  return `local-sites:${domain}`;
}

/** The remembered sites still inside the TTL at `now`; one without a time is dropped. */
export function parseRememberedSites(raw: string | null, now: number): RememberedSite[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as { sites?: unknown };
    if (!Array.isArray(v.sites)) return [];
    return v.sites.flatMap((s): RememberedSite[] => {
      if (!s || typeof s !== "object") return [];
      const { key, location, seenAt } = s as {
        key?: unknown;
        location?: unknown;
        seenAt?: unknown;
      };
      if (typeof key !== "string" || !key) return [];
      if (typeof seenAt !== "number" || !(now - seenAt < LOCAL_SITES_TTL_MS)) return [];
      return [{ key, location: typeof location === "string" ? location : null, seenAt }];
    });
  } catch {
    return [];
  }
}

/** A place worked by the local engine: one business, or with `minSites`, one group. */
export interface LocalCandidate {
  name: string;
  domain: string;
  dedupeKey: string;
  businessType: string;
  city: string | null;
  address: string | null;
  phone: string | null;
  website: string | null;
  /** Set on a group: the number of sites, and `N locations (…)`. */
  group?: { siteCount: number; signal: string };
}

/** A domain's sites as the places index returned them this run. */
interface SiteGroup {
  domain: string;
  first: LocalResult;
  location: string | null;
  /** Site key → the location searched when it was seen. */
  sites: Map<string, string | null>;
  /** The last position in the run's plan whose search returned this domain. */
  lastPosition: number;
}

/**
 * The `local` engine: `localSearch` (category × location, flat price per
 * search), then per business the person who runs it from the people index
 * at its domain (`personAtDomain`), then the contact spine. Rows enqueue with
 * the `businessType` payload the free-pilot play, the ranking adapter and
 * the queue evidence renderer already branch on, so a local-engine row is
 * indistinguishable downstream from a B2B one.
 *
 * With neither option set, a run is one search over every location.
 * `locationsPerRun` is never a default: it turns one flat-priced search per
 * run into N. `minSites` drops the chain filter, because the index calls a
 * name at 3+ addresses a chain, which is what a group is. See docs/finders.md.
 */
class InactiveLocalRunError extends Error {}
class LocalCostCapError extends Error {}

async function runLocalEngine(opts: LocalBusinessFinderOpts): Promise<FinderResult> {
  const limit = opts.limit ?? 25;
  const icp = resolveIcp(opts.icpOverride);
  const ledger = getLedger();
  const industries = nonEmptyStrings(opts.industries);
  const locations = nonEmptyStrings(opts.locations);
  const jobTitles = nonEmptyStrings(opts.jobTitles);
  const yourEdge = (opts.yourEdge ?? "").trim();
  const route = resolvePlayRoute(opts);
  const dedupeScope = dedupePlayNames(PLAY_NAME);
  const locationsPerRun = optionalCount(opts.locationsPerRun);
  const minSites = optionalCount(opts.minSites);
  const titleSearches = optionalSearchCap(opts.titleSearchesPerDomain);

  const result: FinderResult = {
    source: SOURCE,
    candidates: 0,
    droppedIcp: 0,
    droppedDuplicate: 0,
    droppedEnrichment: 0,
    droppedRole: 0,
    enqueued: 0,
    costUsd: 0,
  };

  if (industries.length === 0 || locations.length === 0) {
    result.halted =
      'engine `local` needs `industries` (the category) and `locations` (city or "City, ST")';
    return result;
  }
  if (opts.maxCostUsd != null && opts.maxCostUsd <= 0) {
    result.halted = `max-cost cap (${opts.maxCostUsd})`;
    return result;
  }

  const cursorKey = localSearchProgressKey(industries, locations);
  const start =
    locationsPerRun == null
      ? 0
      : parseLocalCursor(
          ledger.getProductResearchCache(cursorKey, LOCAL_CURSOR_TTL_MS),
          locations.length,
        );
  // Each entry is one search's locations: all of them, or one per search.
  const plan: string[][] =
    locationsPerRun == null
      ? [locations]
      : rotationSlice(locations, start, locationsPerRun).map((l) => [l]);
  // Candidates an earlier run left to retry. They never hold the cursor back:
  // one held people search used to rewind every run to the same window.
  const retryKey = localSearchRetryKey(industries, locations);
  const savedRetries =
    locationsPerRun == null
      ? []
      : parseLocalRetries(ledger.getProductResearchCache(retryKey, LOCAL_CURSOR_TTL_MS));
  /** What is saved at the end of the run, by dedupe key. */
  const retries = new Map(savedRetries.map((r) => [r.candidate.dedupeKey, r]));

  logEvent("finder.start", {
    name: PLAY_NAME,
    engine: "local",
    industries: industries.length,
    locations: locations.length,
    ...(locationsPerRun != null
      ? { locations_per_run: locationsPerRun, cursor: start, retries: savedRetries.length }
      : {}),
    ...(minSites != null ? { min_sites: minSites } : {}),
    ...(titleSearches != null ? { title_searches_per_domain: titleSearches } : {}),
    limit,
  });

  const fallbackBusinessType = industries.join(" / ");
  const capReached = () => opts.maxCostUsd != null && result.costUsd >= opts.maxCostUsd;

  const addCost = (cost: number) => {
    result.costUsd += cost;
  };
  let retryUnfinished = false;
  const active = () => {
    if (!opts.spendReservation || opts.spendReservation.isActive()) return true;
    result.stopPaid = true;
    result.halted = "run spend reservation is no longer active";
    return false;
  };
  const assertActive = () => {
    if (!active()) throw new InactiveLocalRunError(result.halted);
  };
  const assertCanPurchase = () => {
    assertActive();
    if (capReached()) {
      result.halted = `max-cost cap (${opts.maxCostUsd})`;
      throw new LocalCostCapError(result.halted);
    }
  };
  // Places rows with different ids can share a domain: the cap is per domain, not per row.
  const titleSearchesUsed = new Map<string, number>();
  let domainFailures = 0;
  const domainOutcome = (failed: boolean) => {
    domainFailures = failed ? domainFailures + 1 : 0;
    if (domainFailures >= MAX_FAILURES_IN_A_ROW)
      result.halted = "peopleSearch failed repeatedly — see logs";
  };

  /**
   * One business (or group) through the gates and into the queue. "retry" is
   * a failure worth trying again; "cut" means the cost cap stopped it part-way.
   */
  const work = async (c: LocalCandidate): Promise<"retry" | "cut" | void> => {
    const { name, domain, dedupeKey, businessType, city } = c;
    if (dedupeScope.some((p) => ledger.isQueueDuplicate(p, dedupeKey))) {
      result.droppedDuplicate++;
      return;
    }

    // ICP gate BEFORE any per-candidate paid call, as every finder does; the
    // search above was one flat call per location, so it isn't gated here.
    assertActive();
    const filter = await icpFilter({
      icp,
      candidate: {
        title: businessType,
        url: c.website ?? undefined,
        summary: [name, businessType, c.group ? c.group.signal : c.address]
          .filter(Boolean)
          .join(" · "),
      },
    });
    if (filter.match === null) {
      result.droppedEnrichment++;
      return "retry";
    }
    if (!filter.match) {
      result.droppedIcp++;
      if (!opts.dryRun) {
        ledger.enqueueTarget({
          playName: PLAY_NAME,
          payload: { name, company: name, title: null, businessType },
          dedupeKey,
          source: SOURCE,
          initialStatus: "rejected",
          notes: `auto: ICP — ${filter.reason}`,
        });
      }
      return;
    }

    if (opts.dryRun) {
      result.enqueued++;
      return;
    }

    const evidence = c.group
      ? `localSearch ${businessType}: ${c.group.signal}`
      : `localSearch ${businessType}${city ? `, ${city}` : ""}`;
    const spine = {
      playName: PLAY_NAME,
      companyDomain: domain,
      isDuplicate: (candEmail: string) =>
        isDuplicate({ playName: dedupeScope, dedupeKey, prospectEmail: candEmail }),
      icp,
      fillGaps: opts.qualifyFillGaps ?? true,
      errKindPrefix: PLAY_NAME,
    };

    // No owner name on a places result: the person comes from the people
    // index at the business's domain, and only someone who runs it.
    // An open breaker is an outage: no paid search into it.
    if (isCircuitOpen()) {
      result.droppedEnrichment++;
      return "retry";
    }
    const found = await personAtDomain(
      domain,
      // A routed row is written to a named role: the wanted titles first.
      route ? jobTitles : [],
      titleSearches == null
        ? null
        : Math.max(0, titleSearches - (titleSearchesUsed.get(domain) ?? 0)),
      opts.maxCostUsd != null ? opts.maxCostUsd - result.costUsd : null,
      addCost,
      assertActive,
    );
    if (found.titleSearchesRun)
      titleSearchesUsed.set(domain, (titleSearchesUsed.get(domain) ?? 0) + found.titleSearchesRun);
    if (!found.held) domainOutcome(found.failed);
    if (found.failed) {
      result.droppedEnrichment++;
      return "retry";
    }
    // The cap may have cut the searches short: no verdict, and no contact lookup.
    if (capReached()) {
      result.halted = `max-cost cap (${opts.maxCostUsd})`;
      return "cut";
    }
    let person = found.person;
    let nameSource: NameSource | null = null;
    if (!person) {
      if (found.named > 0) {
        // Search pages are samples, not proof that no operator exists.
        result.droppedRole = (result.droppedRole ?? 0) + 1;
        return;
      }
      // The index names no one at this domain: its own team pages may.
      const site = await findTeamPageContact({
        playName: PLAY_NAME,
        domain,
        options: {
          jobTitles: route ? jobTitles : [],
          paths: opts.teamPagePaths,
          firstListed: opts.teamPageFirstListed,
          budgetUsd: opts.maxCostUsd != null ? opts.maxCostUsd - result.costUsd : null,
        },
        onCost: addCost,
        assertActive,
      });
      if (site.held) {
        result.droppedEnrichment++;
        return "retry";
      }
      if (!site.person) {
        if (capReached()) {
          result.halted = `max-cost cap (${opts.maxCostUsd})`;
          return "cut";
        }
        result.droppedEnrichment++;
        logEvent(
          "finder.skipped_findemail",
          { name: PLAY_NAME, reason: "no-named-contact", domain },
          "info",
        );
        return;
      }
      const { fullName, title, source } = site.person;
      person = { fullName, title, bestWorkEmail: null, linkedinUrl: null };
      nameSource = source;
    }
    assertActive();
    const contact: QualifiedContact = await resolveVerifyEnrichQualify({
      assertActive: assertCanPurchase,
      ...spine,
      onCost: addCost,
      propagatePaymentHolds: true,
      fullName: person.fullName,
      knownEmail: person.bestWorkEmail,
      linkedinUrlHint: person.linkedinUrl,
      titleHint: person.title,
      person: gatePerson(
        { name: person.fullName, company: name, roleText: person.title, evidence },
        nameSource,
      ),
    });
    if (!active()) return;
    if (!contact.ok) {
      if (contact.reason === "duplicate") result.droppedDuplicate++;
      else if (contact.reason === "role") {
        result.droppedRole = (result.droppedRole ?? 0) + 1;
        // An inferred pick's rejection is about that person, not the business; so is
        // a fallback's when the cap left wanted titles unsearched.
        if (!isInferredPick(nameSource) && !found.titlesCut)
          persistRoleRejection({
            playName: PLAY_NAME,
            dedupeKey,
            payload: { name, company: name, title: null, businessType },
            source: SOURCE,
            reason: contact.detail ?? "off-ICP role",
            dryRun: opts.dryRun,
          });
      } else result.droppedEnrichment++;
      // A hold may be reconciled by the next run: retried, as an outage is.
      return contact.reason === "platform-error" || contact.reason === "held" ? "retry" : undefined;
    }

    const phone = contact.phone ?? c.phone ?? null;
    const addrCountry = countryFromLocation(c.address);
    const rowCountry = mergeCountry(
      contact.country
        ? { country: contact.country, source: contact.countrySource ?? "profile" }
        : null,
      addrCountry ? { country: addrCountry, source: "company" } : null,
    );
    const groupFields = c.group ? { siteCount: c.group.siteCount, signal: c.group.signal } : {};
    const target = {
      name: contact.fullName ?? name,
      email: contact.email ?? "",
      company: name,
      businessType,
      yourEdge,
      ...(c.address ? { address: c.address } : {}),
      ...(city ? { city } : {}),
      ...(contact.linkedinUrl ? { linkedinUrl: contact.linkedinUrl } : {}),
      ...(phone ? { phone } : {}),
      ...(contact.title ? { title: contact.title } : {}),
      ...(rowCountry.country
        ? { country: rowCountry.country, countrySource: rowCountry.source }
        : {}),
      ...groupFields,
      ...nameSourceFields(nameSource),
    };
    const id = enqueueScoredTarget(ledger, {
      playName: route ? route.playName : PLAY_NAME,
      payload: route
        ? {
            ...buildDesignPartnerLoiPayload({
              name: target.name,
              email: target.email,
              company: name,
              buyerType: route.buyerType,
              yourEdge,
              title: contact.title,
              linkedinUrl: contact.linkedinUrl,
              phone,
              icp: icpFields(contact),
            }),
            companyDomain: domain,
            ...(rowCountry.country
              ? { country: rowCountry.country, countrySource: rowCountry.source }
              : {}),
            ...groupFields,
            ...nameSourceFields(nameSource),
          }
        : { ...target, companyDomain: domain },
      dedupeKey,
      source: SOURCE,
      fitReason: filter.reason,
      notes: filter.reason,
      channel: contact.channel,
      ...(rowCountry.country
        ? { country: rowCountry.country, countrySource: rowCountry.source }
        : {}),
    });
    if (id != null) result.enqueued++;
    else result.droppedDuplicate++;
  };

  /**
   * `work`, where a held paid lookup drops only this candidate (onto the
   * retry list), so the cursor still moves past the locations read. The run's
   * hold budget (`_held.ts`) decides when a new hold ends the run instead: the
   * third in a run, an ambiguous settlement, or one during an outage. Unrelated
   * successful calls cannot prove that the stage which left an unresolved
   * purchase has recovered. `goOn` is false when the run should stop.
   *
   * `outcome`: "retry" goes on the retry list; "unfinished" (stopped part-way
   * by the cap, an expired reservation or an unresolved call) is replayed
   * from its location.
   */
  type Worked = { goOn: boolean; outcome: "done" | "retry" | "unfinished" };
  const workIsolated = async (c: LocalCandidate): Promise<Worked> => {
    try {
      const worked = await work(c);
      const outcome = worked === "retry" ? "retry" : worked === "cut" ? "unfinished" : "done";
      try {
        assertActive();
      } catch (err) {
        if (!(err instanceof InactiveLocalRunError)) throw err;
        retryUnfinished = true;
        return { goOn: false, outcome: outcome === "retry" ? "retry" : "unfinished" };
      }
      return { goOn: !result.halted, outcome };
    } catch (err) {
      if (err instanceof LocalCostCapError) return { goOn: false, outcome: "unfinished" };
      if (err instanceof InactiveLocalRunError) {
        retryUnfinished = true;
        return { goOn: false, outcome: "unfinished" };
      }
      if (err instanceof PendingPaidOperationError) {
        retryUnfinished = true;
        opts.spendReservation?.hold(err.live);
        result.stopPaid = true;
        result.droppedEnrichment++;
        result.halted = `${err.operation} still outstanding: stop purchases until it settles; reported cost excludes the pending receipt`;
        return { goOn: false, outcome: "unfinished" };
      }
      const decision = heldDecision({ playName: PLAY_NAME }, "candidate", err);
      if (!decision) throw err;
      result.droppedEnrichment++;
      if (decision === "skip") return { goOn: true, outcome: "retry" };
      const budget = holdBudget();
      retryUnfinished = true;
      result.stopPaid = true;
      result.halted = heldStopMessage(budget?.stopped ?? "hold_limit", budget?.fresh ?? 1);
      return { goOn: false, outcome: "unfinished" };
    }
  };

  /** A places row as a single-business candidate, or null when it has no name or domain. */
  const toCandidate = (biz: LocalResult, city: string | null): LocalCandidate | null => {
    const name = typeof biz.name === "string" ? biz.name.trim() : "";
    const domain = typeof biz.domain === "string" ? biz.domain.trim().toLowerCase() : "";
    if (!name || !domain) return null;
    return {
      name,
      domain,
      // The SDK's `id` is a stable hash of normalized name + address. The
      // dedupe key it documents for exactly this cross-run purpose.
      dedupeKey:
        typeof biz.id === "string" && biz.id
          ? `${PLAY_NAME}:local:${biz.id}`
          : `${PLAY_NAME}:local:${domain}`,
      businessType: biz.category?.trim() || fallbackBusinessType,
      city,
      address: biz.address ?? null,
      phone: biz.phone ?? null,
      website: biz.website ?? null,
    };
  };

  const groups = minSites != null ? new Map<string, SiteGroup>() : null;
  let read = 0;
  let failed = 0;
  let failuresInARow = 0;
  /** Position in `plan` of the last search that answered. */
  let lastRead = -1;
  /** Position in `plan` the next run starts from, when candidates were left unworked. */
  let resumeAt: number | null = null;
  let stop = false;

  /** A candidate that asked for a retry joins the list; never holds the cursor back. */
  const remember = (c: LocalCandidate) => {
    retries.delete(c.dedupeKey);
    retries.set(c.dedupeKey, { candidate: c, attempts: 0 });
  };

  // Earlier runs' retry candidates first. Each is tried once per run; one
  // still failing after MAX_LOCAL_RETRY_ATTEMPTS later runs is dropped.
  const retried = new Set<string>();
  for (const entry of savedRetries) {
    if (result.enqueued >= limit || !active()) break;
    if (capReached()) {
      result.halted = `max-cost cap (${opts.maxCostUsd})`;
      stop = true;
      break;
    }
    const key = entry.candidate.dedupeKey;
    // Retry data is only a work hint: today's mode and unexpired evidence
    // must still qualify it before we spend on enrichment.
    if (!!entry.candidate.group !== (minSites != null)) {
      retries.delete(key);
      continue;
    }
    if (minSites != null) {
      const sites = parseRememberedSites(
        ledger.getProductResearchCache(sitesMemoryKey(entry.candidate.domain), LOCAL_SITES_TTL_MS),
        Date.now(),
      );
      if (sites.length < minSites) {
        retries.delete(key);
        continue;
      }
      const cities = [...new Set(sites.map((s) => s.location).filter((l): l is string => !!l))];
      entry.candidate.group = {
        siteCount: sites.length,
        signal: sitesEvidence(sites.length, cities),
      };
    }
    retried.add(key);
    const { goOn, outcome } = await workIsolated(entry.candidate);
    if (outcome === "done") retries.delete(key);
    else if (outcome === "retry") {
      const attempts = entry.attempts + 1;
      if (attempts < MAX_LOCAL_RETRY_ATTEMPTS) retries.set(key, { ...entry, attempts });
      else {
        retries.delete(key);
        logEvent(
          "finder.retry_dropped",
          { name: PLAY_NAME, domain: entry.candidate.domain, attempts },
          "warn",
        );
      }
    }
    if (!goOn) {
      stop = true;
      break;
    }
  }

  for (const [position, searchLocations] of plan.entries()) {
    if (stop || result.enqueued >= limit || !active()) break;
    // Retries can also exhaust the budget before the first location search.
    if (capReached()) {
      result.halted = `max-cost cap (${opts.maxCostUsd})`;
      break;
    }
    let search: Awaited<ReturnType<typeof safeLocalSearch>>;
    try {
      search = await safeLocalSearch(
        {
          category: industries,
          location: searchLocations,
          // A row has to be contactable to be worth a candidate slot. Without
          // `minSites` a chain is never an owner-operator buying a free pilot;
          // with it, a name at several addresses is the target.
          hasDomain: true,
          ...(groups ? {} : { isChain: false }),
          operatingStatus: "open",
          limit: LOCAL_SEARCH_LIMIT,
        },
        { playName: PLAY_NAME },
      );
    } catch (err) {
      if (!isSettlementAmbiguous(err)) throw err;
      result.stopPaid = true;
      retryUnfinished = true;
      result.halted = "localSearch payment outcome unresolved; reconcile before retrying";
      stop = true;
      break;
    }
    result.costUsd += search.result.cost ?? 0;
    if (!active()) break;
    if (search.result.status === "error") {
      // One failure skips the location; several in a row is an outage.
      failed++;
      failuresInARow++;
      if (failuresInARow >= MAX_FAILURES_IN_A_ROW) break;
      continue;
    }
    failuresInARow = 0;
    read++;
    lastRead = position;
    const businesses = search.result.results as LocalResult[];
    result.candidates += businesses.length;
    const city = locationsPerRun == null ? (locations[0] ?? null) : (searchLocations[0] ?? null);

    for (const biz of businesses) {
      if (!groups && result.enqueued >= limit) {
        stop = true;
        break;
      }
      if (!groups && capReached()) {
        result.halted = `max-cost cap (${opts.maxCostUsd})`;
        stop = true;
        break;
      }
      if (!biz || typeof biz !== "object") continue;
      if (groups) {
        const name = typeof biz.name === "string" ? biz.name.trim() : "";
        const domain = siteDomain(biz.domain);
        const key = siteKey(biz);
        if (!name || !domain || !key) {
          result.droppedEnrichment++;
          continue;
        }
        let group = groups.get(domain);
        if (!group) {
          group = { domain, first: biz, location: city, sites: new Map(), lastPosition: position };
          groups.set(domain, group);
        }
        group.lastPosition = position;
        if (!group.sites.has(key)) group.sites.set(key, city);
        continue;
      }
      const candidate = toCandidate(biz, city);
      if (!candidate) {
        result.droppedEnrichment++;
        continue;
      }
      // Already tried this run from the retry list.
      if (retried.has(candidate.dedupeKey)) continue;
      const { goOn, outcome } = await workIsolated(candidate);
      if (outcome === "retry" && locationsPerRun != null) remember(candidate);
      if (!goOn) {
        // An outage, interrupted payment or expired reservation replays the
        // rest of this location; an ordinary cost cap moves on.
        if (retryUnfinished || outcome === "retry") resumeAt ??= position;
        stop = true;
        break;
      }
    }
  }

  const progress: Array<readonly [string, string]> = [];
  if (groups) {
    // A group may show one site per metro, so the sites remembered from
    // earlier runs' locations count too.
    const now = Date.now();
    const ranked = [...groups.values()].map((g) => {
      const remembered = parseRememberedSites(
        ledger.getProductResearchCache(sitesMemoryKey(g.domain), LOCAL_SITES_TTL_MS),
        now,
      );
      const sites = new Map<string, RememberedSite>();
      for (const [key, location] of g.sites) sites.set(key, { key, location, seenAt: now });
      for (const s of remembered) if (!sites.has(s.key)) sites.set(s.key, s);
      if (!opts.dryRun) {
        const newest = [...sites.values()].toSorted((a, b) => b.seenAt - a.seenAt);
        progress.push([
          sitesMemoryKey(g.domain),
          JSON.stringify({ sites: newest.slice(0, MAX_REMEMBERED_SITES) }),
        ]);
      }
      return { group: g, sites, dedupeKey: `${PLAY_NAME}:local:${g.domain}` };
    });
    // Biggest groups first: the limit is spent on them.
    ranked.sort((a, b) => b.sites.size - a.sites.size);
    /** Index in `ranked` of the first group a stopped run left unworked. */
    let unworkedFrom: number | null = null;
    for (const [i, { group, sites, dedupeKey }] of ranked.entries()) {
      if (stop) {
        unworkedFrom = i;
        break;
      }
      if (sites.size < minSites!) {
        // Off-ICP by size, so counted with the ICP drops, but never stored
        // as rejected: a site seen later can still qualify the domain.
        result.droppedIcp++;
        continue;
      }
      if (result.enqueued >= limit) {
        unworkedFrom = i;
        break;
      }
      if (retried.has(dedupeKey)) continue;
      if (capReached()) {
        result.halted = `max-cost cap (${opts.maxCostUsd})`;
        unworkedFrom = i;
        break;
      }
      const cities = [
        ...new Set([...sites.values()].map((s) => s.location).filter((l): l is string => !!l)),
      ];
      const candidate: LocalCandidate = {
        name: (group.first.name ?? "").trim(),
        domain: group.domain,
        // One candidate per group, whichever site the index returned first.
        dedupeKey,
        businessType: group.first.category?.trim() || fallbackBusinessType,
        city: group.location,
        address: null,
        phone: group.first.phone ?? null,
        website: group.first.website ?? null,
        group: { siteCount: sites.size, signal: sitesEvidence(sites.size, cities) },
      };
      const { goOn, outcome } = await workIsolated(candidate);
      if (outcome === "retry" && locationsPerRun != null) remember(candidate);
      if (!goOn) {
        unworkedFrom = outcome === "unfinished" ? i : i + 1;
        break;
      }
    }
    // A run stopped before the end of the groups (cost cap, halt) resumes at
    // the earliest location the next run must read again to rebuild every
    // unworked qualifying group. Its sites were saved above, so reading any
    // one location the group was seen at this run rebuilds it.
    if (unworkedFrom != null) {
      for (const { group, sites, dedupeKey } of ranked.slice(unworkedFrom)) {
        if (sites.size < minSites! || retried.has(dedupeKey)) continue;
        resumeAt = Math.min(resumeAt ?? group.lastPosition, group.lastPosition);
      }
    }
  }

  // Resume at the earliest location with unworked candidates, else advance
  // past the last answered location; a failed search at the end is retried.
  if (locationsPerRun != null && !opts.dryRun && lastRead >= 0) {
    const next = (start + (resumeAt ?? lastRead + 1)) % locations.length;
    progress.push([cursorKey, JSON.stringify({ next })]);
  }
  if (locationsPerRun != null && !opts.dryRun && (savedRetries.length > 0 || retries.size > 0)) {
    // Newest last in the map: keep the newest MAX_LOCAL_RETRIES.
    const kept = [...retries.values()].slice(-MAX_LOCAL_RETRIES);
    progress.push([retryKey, JSON.stringify({ candidates: kept })]);
  }
  // The synchronous ownership check runs inside the same immediate SQLite
  // transaction as these writes, so an expired run cannot clobber its successor.
  if (progress.length > 0) ledger.setProductResearchCacheBatch(progress, active);

  if (!result.halted && read === 0 && failed > 0) {
    result.halted = "localSearch failed (platform error) — see logs";
  } else if (!result.halted && read > 0 && result.candidates === 0 && result.enqueued === 0) {
    result.halted = "localSearch returned no businesses — widen locations or try another category";
  }

  logEvent("finder.done", {
    name: PLAY_NAME,
    engine: "local",
    candidates: result.candidates,
    enqueued: result.enqueued,
    dropped_icp: result.droppedIcp,
    dropped_dup: result.droppedDuplicate,
    dropped_enrich: result.droppedEnrichment,
    dropped_role: result.droppedRole,
    cost_usd: result.costUsd,
    local_searches: plan.length,
    local_searches_read: read,
    local_searches_failed: failed,
    ...(groups ? { groups: groups.size } : {}),
    ...(locationsPerRun != null ? { retries: retries.size } : {}),
    halted: result.halted ?? null,
  });
  return result;
}

/** A person picked at a business's domain to write to. */
interface DomainPerson {
  fullName: string;
  title: string | null;
  bestWorkEmail: string | null;
  linkedinUrl: string | null;
}

/** A row as a person to write to, or null when it carries no usable name. */
function domainPerson(row: PersonResult): DomainPerson | null {
  const picked = pickNamedPerson([row]);
  return picked ? { ...picked, linkedinUrl: row.linkedin_url?.trim() || null } : null;
}

/** The first named row matching a wanted title: most wanted title first, then row order. */
function wantedTitleMatch(rows: PersonResult[], titles: string[]): DomainPerson | null {
  for (const wanted of titles) {
    for (const row of rows) {
      if (isSupportingTitle(row.title) || !titleMatches(row.title, wanted)) continue;
      const person = domainPerson(row);
      if (person) return person;
    }
  }
  return null;
}

/** A people-index row's identity, to fold a page that repeats the probe. */
function rowKey(row: PersonResult): string | null {
  const profile = row.linkedin_url?.trim().toLowerCase();
  if (profile) return `profile:${profile}`;
  const email = row.best_work_email?.trim().toLowerCase();
  // A name/title pair is not an identity: two operators can share both.
  return email ? `email:${email}` : null;
}

/**
 * The person to write to at a business's domain: a `wanted` title from one
 * domain-wide read, then title searches unless the response proves the index
 * exhausted; else someone who runs the business, never anyone else.
 * `named` tells an empty domain from one with no operator. Outcomes skip the
 * breaker, which counts contact calls only. No search starts past `budgetUsd`.
 * `titleSearches` caps the title searches; null runs one per pair of titles.
 * `titlesCut`: the cap, not the index, left titles unsearched before the fallback.
 */
async function personAtDomain(
  domain: string,
  wanted: string[],
  titleSearches: number | null,
  budgetUsd: number | null,
  onCost: (cost: number) => void,
  assertActive: () => void,
): Promise<{
  person: DomainPerson | null;
  named: number;
  costUsd: number;
  failed: boolean;
  held?: boolean;
  titleSearchesRun?: number;
  titlesCut?: boolean;
}> {
  const spent = (costUsd: number) => budgetUsd != null && costUsd >= budgetUsd;
  assertActive();
  const probe = await safePeopleSearch(
    { companyDomains: [domain], limit: DOMAIN_PROBE_LIMIT },
    { playName: PLAY_NAME },
    undefined,
    { stopOnDeadline: true, scope: "candidate" },
  );
  let costUsd = probe.result.cost ?? 0;
  onCost(costUsd);
  if (probe.result.status === "error")
    return { person: null, named: 0, costUsd, failed: true, held: wasHeld(probe) };
  const rows = [...((probe.result.results ?? []) as PersonResult[])];
  const first = wanted.length ? wantedTitleMatch(rows, wanted.slice(0, 1)) : null;
  if (first)
    return {
      person: first,
      named: rows.filter((r) => domainPerson(r) !== null).length,
      costUsd,
      failed: false,
    };
  let returned = rows.length;
  const coverageKeys = rows.map((row) => rowKey(row) ?? JSON.stringify(row));
  let lastResult = probe.result;
  let lastLimit = DOMAIN_PROBE_LIMIT;
  if (rows.length >= DOMAIN_PROBE_LIMIT && !spent(costUsd)) {
    assertActive();
    const rest = await safePeopleSearch(
      {
        companyDomains: [domain],
        limit: DOMAIN_SEARCH_LIMIT - DOMAIN_PROBE_LIMIT,
        offset: DOMAIN_PROBE_LIMIT,
      },
      { playName: PLAY_NAME },
      undefined,
      { stopOnDeadline: true, scope: "candidate" },
    );
    costUsd += rest.result.cost ?? 0;
    onCost(rest.result.cost ?? 0);
    if (rest.result.status === "error")
      return { person: null, named: 0, costUsd, failed: true, held: wasHeld(rest) };
    lastResult = rest.result;
    lastLimit = DOMAIN_SEARCH_LIMIT - DOMAIN_PROBE_LIMIT;
    const more = (rest.result.results ?? []) as PersonResult[];
    returned = rows.length + more.length;
    coverageKeys.push(...more.map((row) => rowKey(row) ?? JSON.stringify(row)));
    // A server that ignores `offset` repeats the probe: keep each person once.
    const seen = new Set(rows.map(rowKey));
    for (const row of more) {
      const key = rowKey(row);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      rows.push(row);
    }
  }
  const named = rows.filter((r) => domainPerson(r) !== null).length;

  const titled = wantedTitleMatch(rows, wanted);
  if (titled) return { person: titled, named, costUsd, failed: false };
  const exhausted =
    new Set(coverageKeys).size === returned && domainReadExhausted(lastResult, lastLimit, returned);
  const searchedTitles =
    titleSearches == null ? wanted : wanted.slice(0, titleSearches * MAX_TITLES_PER_SEARCH);
  let titleSearchesRun = 0;
  if (searchedTitles.length > 0 && !exhausted && !spent(costUsd)) {
    const more = await titledPersonAtDomain(
      domain,
      searchedTitles,
      budgetUsd == null ? null : budgetUsd - costUsd,
      onCost,
      assertActive,
    );
    costUsd += more.costUsd;
    titleSearchesRun = more.searches;
    if (more.failed)
      return { person: null, named, costUsd, failed: true, held: more.held, titleSearchesRun };
    if (more.person)
      return { person: more.person, named, costUsd, failed: false, titleSearchesRun };
  }
  const operating = rows.filter((r) => isOperatingTitle(r.title));
  const row = pickNamedPersonRow(operating);
  return {
    person: row ? domainPerson(row) : null,
    named,
    costUsd,
    failed: false,
    titleSearchesRun,
    titlesCut: !exhausted && searchedTitles.length < wanted.length,
  };
}

// The live response has no `truncated` and counts only the page in `total_found`, so a short
// last page ends the read, though a timed-out search is short too (the sweep that covered it
// found no one in 222 of 223 live calls). Either field still wins when it says more exist.
function domainReadExhausted(
  last: { results?: unknown[]; total_found?: unknown; truncated?: unknown },
  limit: number,
  returned: number,
): boolean {
  if (last.truncated === true) return false;
  if (typeof last.total_found === "number" && last.total_found > returned) return false;
  if ((last.results ?? []).length < limit) return true;
  return last.truncated === false && typeof last.total_found === "number";
}

/**
 * The first person at `domain` whose title matches a wanted one, from
 * title-scoped people searches of at most two titles each (more fail
 * upstream). The search's own title filter is loose, so its rows are checked
 * against the titles too. `failed` is a platform error, not a miss. No
 * search starts once `budgetUsd` (what is left under the cap) is spent.
 */
async function titledPersonAtDomain(
  domain: string,
  jobTitles: string[],
  budgetUsd: number | null,
  onCost: (cost: number) => void,
  assertActive: () => void,
): Promise<{
  person: DomainPerson | null;
  costUsd: number;
  failed: boolean;
  held?: boolean;
  searches: number;
}> {
  let costUsd = 0;
  let searches = 0;
  for (let i = 0; i < jobTitles.length; i += MAX_TITLES_PER_SEARCH) {
    if (budgetUsd != null && costUsd >= budgetUsd) break;
    const titles = jobTitles.slice(i, i + MAX_TITLES_PER_SEARCH);
    assertActive();
    const search = await safePeopleSearch(
      { companyDomains: [domain], jobTitles: titles, limit: DOMAIN_TITLE_SEARCH_LIMIT },
      { playName: PLAY_NAME },
      undefined,
      { stopOnDeadline: true, scope: "candidate" },
    );
    searches++;
    costUsd += search.result.cost ?? 0;
    onCost(search.result.cost ?? 0);
    if (search.result.status === "error")
      return { person: null, costUsd, failed: true, held: wasHeld(search), searches };
    const person = wantedTitleMatch((search.result.results ?? []) as PersonResult[], titles);
    if (person) return { person, costUsd, failed: false, searches };
  }
  return { person: null, costUsd, failed: false, searches };
}
