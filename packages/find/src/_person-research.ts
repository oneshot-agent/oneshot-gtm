/**
 * Research the current role and company, then re-judge the person gate.
 * Runs after the finder within the trigger's `maxCostUsd` budget; consumers
 * read the stored result instead of waiting for research on a click.
 *
 * Unsent rows store `payload.personResearch` and corrected title/company,
 * retaining finder originals. Existing prospects store the person half of
 * `dossier_json`, corrected title/company columns, and the new ICP verdict.
 */
import {
  boundPersonResearch,
  canonicalLinkedInProfileKey,
  countriesOf,
  countryFromLocation,
  describeSkippedCountry,
  getLedger,
  hasDossierSignal,
  isCountrySkipped,
  isFreemailDomain,
  isPersonResearchDossier,
  loadConfig,
  logEvent,
  mergeCountry,
  mergePersonResearchDossier,
  parallelMap,
  parseCountryEntry,
  readPersonHalf,
  renderCompanyFacts,
  renderCurrentRole,
  renderFormerRoles,
  resolveCountryFromPayload,
  resolveCountryFromRecord,
  type CountrySource,
  type PersonResearchCompany,
  type PersonResearchDossier,
  type PersonResearchOrganization,
  type QueueRow,
  sliceText,
} from "@oneshot-gtm/core";
import type { FitReasonSource } from "@oneshot-gtm/shared-types";
import { qualifyPerson, resolveIcp, type PersonVerdict } from "./_filter.ts";
import { isDudDomain } from "./_findemail-prescreen.ts";
import {
  cleanCompanyName,
  isPlaceholderCompanyName,
  isTenureLine,
  stripTenure,
} from "./_linkedin-positions.ts";
import { stampFitReason } from "./_fit-reason.ts";
import { researchQueueRowProduct } from "./_product-research.ts";
import { isLinkedInProfileUrl } from "./_linkedin.ts";
import {
  LINKEDIN_READ_COST_ESTIMATE_USD,
  liveReadConfigured,
  readLinkedInProfile,
  type LiveProfileRead,
  type LiveProfileSkip,
} from "./_linkedin-profile.ts";
import { isResearchableUrl } from "./_profile-url.ts";
import { safeScorePriority } from "./_priority-adapters.ts";
import { hasCachedResearch, safeDeepResearchPerson, safeEnrichCompany } from "./_sdk-safe.ts";
import type { FinderResult } from "./_types.ts";

export const PERSON_RESEARCH_COST_ESTIMATE_USD = 0.05;
export const COMPANY_RESEARCH_COST_ESTIMATE_USD = 0.005;
/** Reserved per in-flight call against the trigger cap (research + company); released on completion. */
const RESERVE_USD = PERSON_RESEARCH_COST_ESTIMATE_USD + COMPANY_RESEARCH_COST_ESTIMATE_USD + 0.005;

/** The live read is reserved only for a row that can take one: a LinkedIn seed with the tier on and an account or session to read with. */
function liveReadPossible(
  seed: { url?: string | null } | null,
  liveProfile: boolean | undefined,
): boolean {
  return (
    liveProfile !== false &&
    Boolean(seed?.url && isLinkedInProfileUrl(seed.url)) &&
    liveReadConfigured()
  );
}

function reserveFor(
  seed: { url?: string | null } | null,
  liveProfile: boolean | undefined,
): number {
  return RESERVE_USD + (liveReadPossible(seed, liveProfile) ? LINKEDIN_READ_COST_ESTIMATE_USD : 0);
}
/** Soft wall budget for one post-finder pass; leftover rows wait for the backfill or the next run. */
const RUN_BUDGET_MS = 20 * 60 * 1000;
const COMPANY_ENRICH_TIMEOUT_MS = 30_000;
const MAX_ORGANIZATIONS = 8;

type JsonRecord = Record<string, unknown>;
type LedgerLike = ReturnType<typeof getLedger>;

export type ResearchableQueueRow = Pick<
  QueueRow,
  "id" | "play_name" | "source" | "notes" | "payload_json" | "status" | "prospect_id"
>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function str(body: JsonRecord, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function normalizeProfileUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.startsWith("http") ? value : `https://${value}`);
    url.hash = "";
    url.search = "";
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}
// Seed: what to hand the research call
export interface PersonSeed {
  url: string | null;
  email: string | null;
  name: string | null;
  company: string | null;
  title: string | null;
  domain: string | null;
}

/**
 * Return null without a researchable profile URL or email plus name.
 * A name alone cannot identify a person for `deepResearchPerson`.
 */
export function personSeedFor(payload: JsonRecord): PersonSeed | null {
  // LinkedIn first (the live tier reads it), then whatever profile the finder
  // surfaced: an X handle from x-reposters / x-amplify-dm, a GitHub or
  // author page. The provider builds a dossier from any of them.
  // One candidate per field: each is normalised and validated on its own, so
  // a malformed value in one never hides a valid URL in the next.
  const candidates = [
    str(payload, "linkedinUrl"),
    str(payload, "sourceProfileUrl"),
    str(payload, "profileUrl"),
    str(payload, "authorUrl"),
    str(payload, "twitterUrl"),
    str(payload, "xUrl"),
    str(payload, "githubUrl"),
  ];
  const url =
    candidates
      .map(normalizeProfileUrl)
      .find((u): u is string => Boolean(u) && isResearchableUrl(u)) ?? null;
  const email = str(payload, "email", "founderEmail", "guestEmail")?.toLowerCase() ?? null;
  const name = str(payload, "name", "founderName", "guestName", "hostName");
  const company = str(payload, "company", "newCompany", "guestCompany");
  const title = str(payload, "title");
  const domain = str(payload, "companyDomain", "newCompanyDomain", "guestCompanyDomain");
  if (!url && !(email && name)) return null;
  return { url, email, name, company, title, domain };
}
// Is the record about the person on the row?
function nameTokens(value: string): string[] {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((t) => t.length >= 3);
}

/**
 * Whether a researched record can be about the person the row names. A
 * profile URL is the finder's guess, and a wrong guess hands research a
 * stranger: the row then gets the stranger's title, and the gate judges the
 * stranger (prospect #704: Filip Kozera's row carried Wordware's chief of
 * staff's URL and came back "Chief of Staff"). Conservative on purpose: it
 * only says no when the row names a person (two or more name tokens) and the
 * record's name shares no token with it, after folding accents, so "Matúš
 * Pavliščák" and "Matus Pavliscak" agree and a company-named row is never
 * compared (tokens under three letters, "ai" or "Bo", do not count, so a
 * one-token row like "Bo Nam" is not judged either). Transliterations and
 * short forms pass on a shared 4-letter prefix ("Mohammed" / "Mohammad",
 * "Alex" / "Alexander").
 */
export function namesAgree(
  rowName: string | null | undefined,
  recordName: string | null | undefined,
): boolean {
  if (!rowName || !recordName) return true;
  const a = nameTokens(rowName);
  const b = nameTokens(recordName);
  if (a.length < 2 || b.length === 0) return true;
  return a.some((x) =>
    b.some(
      (y) =>
        x === y ||
        (x.length >= 4 &&
          y.length >= 4 &&
          (x.startsWith(y.slice(0, 4)) || y.startsWith(x.slice(0, 4)))),
    ),
  );
}

/**
 * Stricter than `namesAgree`, for keeping an identifier rather than reading a
 * record: the row's first AND last name tokens must each match a token of the
 * record's name (same accent folding and 4-letter prefix tolerance). A shared
 * surname alone ("Julia Smith" vs "Marcus Smith") does not attach Marcus's
 * profile to Julia. No row name, a one-token row name, or no record name: the
 * URL cannot be tied to the person, so it is not kept.
 */
export function namesIdentify(
  rowName: string | null | undefined,
  recordName: string | null | undefined,
): boolean {
  if (!rowName || !recordName) return false;
  const a = nameTokens(rowName);
  const b = nameTokens(recordName);
  if (a.length < 2 || b.length === 0) return false;
  const matches = (x: string): boolean =>
    b.some(
      (y) =>
        x === y ||
        (x.length >= 4 &&
          y.length >= 4 &&
          (x.startsWith(y.slice(0, 4)) || y.startsWith(x.slice(0, 4)))),
    );
  return matches(a[0]!) && matches(a[a.length - 1]!);
}

/**
 * A seed whose "name" is the business, not a person (local-business rows put
 * the company in both fields): the provider's person name has nothing to
 * agree with, so the guard stays out of the way.
 */
export function seedNamesABusiness(seed: Pick<PersonSeed, "name" | "company">): boolean {
  if (!seed.name || !seed.company) return false;
  const a = nameTokens(seed.name);
  const b = nameTokens(seed.company);
  return a.length > 0 && a.length === b.length && a.every((t, i) => t === b[i]);
}

/** The person's name as the provider reports it, when it does. */
function providerPersonName(result: unknown): string | null {
  if (!isRecord(result)) return null;
  const inner = isRecord(result["result"]) ? (result["result"] as JsonRecord) : {};
  const enrichment = isRecord(inner["enrichment"]) ? (inner["enrichment"] as JsonRecord) : {};
  const full = str(inner, "full_name") ?? str(enrichment, "full_name");
  if (full) return full;
  const first = str(inner, "first_name") ?? str(enrichment, "first_name");
  const last = str(inner, "last_name") ?? str(enrichment, "last_name");
  return [first, last].filter(Boolean).join(" ") || null;
}

const LINKEDIN_KEY_PREFIX = "linkedin.com/in/";

/**
 * The provider's LinkedIn profile for the person, as a canonical
 * `https://www.linkedin.com/in/<slug>` URL. Every `deepResearchPerson` result
 * carries `linkedin_url`, and for a GitHub, X or email seed it is often the
 * only LinkedIn profile the row will ever get. Null when it is not a `/in/`
 * profile, when the record names someone other than the row, or when the
 * seed names a business (nobody to agree with).
 */
export function providerLinkedInUrl(
  result: unknown,
  seed: Pick<PersonSeed, "name" | "company"> | null,
): string | null {
  if (!isRecord(result) || result["status"] === "failed") return null;
  const inner = isRecord(result["result"]) ? (result["result"] as JsonRecord) : {};
  const enrichment = isRecord(inner["enrichment"]) ? (inner["enrichment"] as JsonRecord) : {};
  const raw = str(inner, "linkedin_url") ?? str(enrichment, "linkedin_url");
  if (!raw) return null;
  const key = canonicalLinkedInProfileKey(raw.startsWith("http") ? raw : `https://${raw}`);
  if (!key?.startsWith(LINKEDIN_KEY_PREFIX)) return null;
  if (seed && seedNamesABusiness(seed)) return null;
  if (!namesIdentify(seed?.name, providerPersonName(result))) return null;
  return `https://www.linkedin.com/in/${encodeURIComponent(key.slice(LINKEDIN_KEY_PREFIX.length))}`;
}
// Organisations → current role
/** "Mar 2026" / "2026-03" / "2026" → a sortable number, or null. */
function dateKey(value: string | undefined): number | null {
  if (!value) return null;
  const iso = /^(\d{4})(?:-(\d{1,2}))?/.exec(value.trim());
  if (iso) return Number(iso[1]) * 12 + (iso[2] ? Number(iso[2]) - 1 : 0);
  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed)) {
    const d = new Date(parsed);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  }
  const year = /(\d{4})/.exec(value);
  return year ? Number(year[1]) * 12 : null;
}

/**
 * "Nov 2024 - Present" / "2019 - 2021" / "Mar 2026 -" → start, end, current.
 * The tenure LinkedIn appends ("Apr 2026 - Present · 7 mos", "Jun 2023 -
 * Oct 2023 · 4 mos") is dropped first: it is derived from the dates.
 */
export function parsePeriod(period: string | null | undefined): {
  startDate?: string;
  endDate?: string;
  current: boolean;
} | null {
  if (!period) return null;
  // Collapse whitespace first so the split below has no `\s*` on both sides
  // of an alternative (CodeQL: polynomial regex on provider text).
  const parts = stripTenure(period.replace(/\s+/g, " "))
    .split(/ ?[-–—] ?| to /i)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  const start = parts[0];
  const endRaw = parts[1] ?? "";
  const current = endRaw === "" || /^(?:present|current|now|today)\b/i.test(endRaw);
  return {
    ...(start ? { startDate: start } : {}),
    ...(current || !endRaw ? {} : { endDate: endRaw }),
    current,
  };
}

/**
 * A grouped company's header as a provider passes it on: the company in
 * `title`, the employment type and total tenure in `company` ("Full-time ·
 * 1 yr 9 mos"). See `_linkedin-positions.ts`.
 */
export function isGroupHeader(raw: JsonRecord): boolean {
  return (
    typeof raw["company"] === "string" &&
    isTenureLine(raw["company"]) &&
    cleanCompanyName(str(raw, "title")) !== null
  );
}

/**
 * The header as an organisation: the company, no title (the header has
 * none; the roles under it do), and its own period when it has one. Without
 * a period it is current only at the top of the list, where LinkedIn shows
 * the latest position; further down, an undated header is history.
 */
function headerOrg(raw: JsonRecord, first: boolean): PersonResearchOrganization | null {
  const name = cleanCompanyName(str(raw, "title"));
  if (!name) return null;
  const period = parsePeriod(str(raw, "period"));
  return {
    name,
    ...(period?.startDate ? { startDate: period.startDate } : {}),
    ...(period?.endDate ? { endDate: period.endDate } : {}),
    current: period ? period.current : first,
    grouped: true,
  };
}

/** `group`: the company of the grouped header this entry sits under, for an entry that names none of its own. */
function orgFrom(raw: JsonRecord, group?: string): PersonResearchOrganization | null {
  const rawName = isRecord(raw["company"])
    ? str(raw["company"] as JsonRecord, "name")
    : (str(raw, "company") ?? str(raw, "name"));
  const cleaned = cleanCompanyName(rawName);
  const name = cleaned && !isPlaceholderCompanyName(cleaned) ? cleaned : group;
  if (!name) return null;
  const title = isRecord(raw["title"])
    ? str(raw["title"] as JsonRecord, "name")
    : str(raw, "title");
  const period = parsePeriod(str(raw, "period"));
  const formatted = isRecord(raw["endDate_formatted"])
    ? (raw["endDate_formatted"] as JsonRecord)
    : null;
  const rawEnd = str(raw, "endDate", "end_date");
  const startDate = period?.startDate ?? str(raw, "startDate", "start_date") ?? undefined;
  const endDate = period?.endDate ?? (rawEnd ? stripTenure(rawEnd) || undefined : undefined);
  const current =
    typeof formatted?.["is_current"] === "boolean"
      ? (formatted["is_current"] as boolean)
      : period
        ? period.current
        : raw["is_primary"] === true || !endDate;
  return {
    name,
    ...(title ? { title } : {}),
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
    current,
  };
}

const dated = (o: PersonResearchOrganization): boolean => Boolean(o.startDate || o.endDate);

/**
 * Read the organisation history out of a `deepResearchPerson` result. Two
 * shapes arrive: the typed `enrichment.organizations[]` (`endDate_formatted.
 * is_current`), and the enrich-style `experience[]` with a `period` string
 * ("Nov 2024 - Present") at the top level and again under `enrichment`.
 * Entries keep the provider's order, which is LinkedIn's: latest first.
 *
 * - Company names lose the employment type LinkedIn shows beside them
 *   ("Acme · Full-time" → "Acme").
 * - A grouped company's header (`isGroupHeader`) becomes the company with no
 *   title. The roles that follow it at the same company, or that name no
 *   company of their own, belong to it and replace it when there are any.
 * - The provider also emits a dateless entry built from the headline. A
 *   dated entry for the same company wins over a dateless one, because the
 *   dates are what a current-role judgment turns on. A current grouped
 *   header gives way only to a dated entry there that is current too.
 */
export function organizationsFromResearch(result: unknown): PersonResearchOrganization[] {
  if (!isRecord(result)) return [];
  const inner = isRecord(result["result"]) ? (result["result"] as JsonRecord) : result;
  const scopes: JsonRecord[] = [inner];
  if (isRecord(inner["enrichment"])) scopes.push(inner["enrichment"] as JsonRecord);
  const out: PersonResearchOrganization[] = [];
  const seen = new Set<string>();
  const add = (org: PersonResearchOrganization): void => {
    // The cleaned name: "Acme · Full-time" and "Acme" are one company.
    const id = `${normalizeCompany(org.name)}|${normalizeTitle(org.title)}|${org.startDate ?? ""}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push(org);
  };
  for (const scope of scopes) {
    for (const key of ["experience", "organizations"] as const) {
      const list: unknown[] = Array.isArray(scope[key]) ? (scope[key] as unknown[]) : [];
      // The grouped company the entries are under, and its header while no role has replaced it.
      let groupName: string | undefined;
      let header: PersonResearchOrganization | null = null;
      for (let index = 0; index < list.length; index++) {
        const raw = list[index];
        if (!isRecord(raw)) continue;
        if (isGroupHeader(raw)) {
          if (header) add(header);
          header = headerOrg(raw, index === 0);
          groupName = header?.name;
          continue;
        }
        const org = orgFrom(raw, groupName);
        if (groupName !== undefined) {
          if (org && normalizeCompany(org.name) === normalizeCompany(groupName)) {
            // A current header gives way only to a current role under it, not an ended one.
            if (!header?.current || (dated(org) && org.current)) header = null;
          } else {
            if (header) add(header);
            header = null;
            groupName = undefined;
          }
        }
        if (org) add(org);
      }
      if (header) add(header);
    }
  }
  const datedCompanies = new Set(out.filter(dated).map((o) => normalizeCompany(o.name)));
  const currentDated = new Set(
    out.filter((o) => dated(o) && o.current).map((o) => normalizeCompany(o.name)),
  );
  // A dateless entry for a company that already has a dated one adds nothing,
  // except a current grouped header over an old stint at the same company.
  return out.filter((o) => {
    if (dated(o)) return true;
    const company = normalizeCompany(o.name);
    return o.grouped && o.current ? !currentDated.has(company) : !datedCompanies.has(company);
  });
}

const byRecency = (
  a: { start: number | null; i: number },
  b: { start: number | null; i: number },
): number => {
  if (a.start != null && b.start != null && a.start !== b.start) return b.start - a.start;
  if (a.start != null && b.start == null) return -1;
  if (a.start == null && b.start != null) return 1;
  return a.i - b.i;
};

/**
 * The domain of a work email: the part after "@", lowercased. Null for a
 * free mailbox (gmail, outlook, ...), which says nothing about an employer.
 */
export function workEmailDomain(email: string | null | undefined): string | null {
  const domain = email?.split("@")[1]?.trim().toLowerCase();
  if (!domain || !domain.includes(".") || isFreemailDomain(domain)) return null;
  return domain;
}

/**
 * True when a company name and an email domain name the same firm: the
 * domain's first label ("northbeam" in northbeam.com)
 * and the name with case, punctuation and legal suffixes removed contain one
 * another. Labels and names under three characters never match.
 */
export function companyMatchesDomain(name: string | null | undefined, domain: string): boolean {
  const label =
    domain
      .replace(/^www\./, "")
      .split(".")[0]
      ?.replace(/[^a-z0-9]+/g, "") ?? "";
  const company = normalizeCompany(name);
  if (label.length < 3 || company.length < 3) return false;
  return company.includes(label) || label.includes(company);
}

/**
 * The current role and the history ordered for storage: current first, then
 * most recent start. Among several current entries, the one at the company
 * the person's work email belongs to wins (`emailDomain`): someone can hold a
 * board seat or a side project alongside their job, and the email says where
 * the message lands. Otherwise the latest start wins; unparseable dates keep
 * the provider's order. A grouped company's header has no dates to compare:
 * it wins over the latest-starting role when the provider lists it first.
 * An entry whose name is only an employment type or a tenure line ("Full-time
 * · 1 yr") names no company and is left out. No current entry → no role: the
 * most recently ended job is not where someone works now.
 */
export function deriveCurrentRole(
  orgs: PersonResearchOrganization[],
  opts: { emailDomain?: string | null } = {},
): {
  current: PersonResearchOrganization | null;
  organizations: PersonResearchOrganization[];
} {
  const indexed = orgs
    .map((o, i) => ({ o, i, start: dateKey(o.startDate) }))
    .filter((x) => !isPlaceholderCompanyName(x.o.name));
  const sorted = indexed.filter((x) => x.o.current).toSorted(byRecency);
  // The grouped header listed before the role the dates picked leads instead.
  const lead = sorted[0];
  const header = lead
    ? sorted
        .filter((x) => x.o.grouped && x.i < lead.i)
        .reduce<(typeof sorted)[number] | undefined>((a, x) => (a && a.i < x.i ? a : x), undefined)
    : undefined;
  const byDate = header ? [header, ...sorted.filter((x) => x !== header)] : sorted;
  const domain = opts.emailDomain;
  const atEmail = domain ? byDate.find((x) => companyMatchesDomain(x.o.name, domain)) : undefined;
  const current = atEmail ? [atEmail, ...byDate.filter((x) => x !== atEmail)] : byDate;
  const former = indexed.filter((x) => !x.o.current).toSorted(byRecency);
  const organizations = [...current, ...former].map((x) => x.o).slice(0, MAX_ORGANIZATIONS);
  return { current: current[0]?.o ?? null, organizations };
}

const WRONG_PERSON_WARNING = "profile URL belongs to a different person";
const NO_HISTORY_WARNING = "person research returned no organisation history";
const OWN_LIVE_SKIP_RX = /^live profile skipped: (?:different-person|failed)$/;

/**
 * A dossier's `warning` says the attempt came to nothing because of the
 * person's own record: the profile or the page belongs to someone else, the
 * read was refused, or nobody has any history for them. Trying again at once
 * gives the same answer. A skip for the session, the daily cap or the cost
 * cap, a read that did not finish, and a provider that failed, say nothing
 * about the person.
 */
export function researchFailedOnItsOwn(warning: unknown): boolean {
  return (
    typeof warning === "string" &&
    (OWN_LIVE_SKIP_RX.test(warning) ||
      warning.startsWith(WRONG_PERSON_WARNING) ||
      warning === NO_HISTORY_WARNING)
  );
}

function unavailable(seed: PersonSeed | null, warning: string): PersonResearchDossier {
  return {
    version: 1,
    status: "unavailable",
    researchedAt: new Date().toISOString(),
    seed: {
      ...(seed?.url ? { url: seed.url } : {}),
      ...(seed?.email ? { email: seed.email } : {}),
      ...(seed?.name ? { name: seed.name } : {}),
      ...(seed?.company ? { company: seed.company } : {}),
    },
    organizations: [],
    costUsd: 0,
    cached: false,
    warning,
  };
}

function companyFromRecord(record: JsonRecord): PersonResearchCompany | null {
  const c: PersonResearchCompany = {};
  const name = str(record, "name");
  if (name) c.name = name;
  const domain = str(record, "domain");
  if (domain) c.domain = domain.toLowerCase();
  const industry = str(record, "industry");
  if (industry) c.industry = industry;
  const location = str(record, "location");
  if (location) c.location = location;
  const businessAddress = isRecord(record["business_address"])
    ? (record["business_address"] as JsonRecord)
    : null;
  const companyCountry =
    parseCountryEntry(businessAddress?.["address_country"]) ??
    parseCountryEntry(record["country"]) ??
    countryFromLocation(location);
  if (companyCountry) c.country = companyCountry;
  const size = str(record, "size");
  if (size) c.size = size;
  if (typeof record["employee_count"] === "number") c.employeeCount = record["employee_count"];
  const founded = record["founded"] ?? record["founded_year"] ?? record["year_founded"];
  if (typeof founded === "number" || (typeof founded === "string" && founded.trim()))
    c.founded = founded;
  const stage = str(record, "funding_stage", "latest_funding_stage");
  if (stage) c.fundingStage = stage;
  const description = str(record, "description");
  if (description) c.description = description.replace(/\s+/g, " ").slice(0, 400);
  return Object.keys(c).length > 0 ? c : null;
}
// Research one person
export interface ResearchPersonInput {
  seed: PersonSeed | null;
  playName: string;
  /** For the receipt's decision context. */
  subject: { queueId?: number; prospectId?: number };
  remainingUsd: number;
  /** Buy the current company's record (default true). */
  enrichCompany?: boolean;
  /** Read the live LinkedIn profile when the seed is one and an account or session can read it (default true). */
  liveProfile?: boolean;
  /** A cached live read older than this is read again (default: the read cache's 30 days). */
  liveMaxAgeMs?: number;
  /** The founder opened the row: the live read may use the day's whole cap. */
  liveReadOpened?: boolean;
  /**
   * Re-derive from the shared research cache only: no paid call of any kind
   * (no provider call, no retry by email, no live read or company lookup
   * outside their caches). A seed with nothing cached comes back `notCached`.
   */
  cacheOnly?: boolean;
  /** Buy the person research and company lookup again even when cached (`--rebuy`); the live read keeps `liveMaxAgeMs`. */
  fresh?: boolean;
}

/**
 * The live page's Experience list wins on currency: for every company the
 * page lists, the provider's entries for that company are dropped (they are
 * the ones that go stale); provider-only history is kept behind it, and
 * never as a current job. A provider's "current" role at a company the page
 * does not list at all is a job the person left or never had; kept current,
 * it could outrank the page's own current role on start date.
 */
export function reconcileOrganizations(
  live: PersonResearchOrganization[],
  provider: PersonResearchOrganization[],
): PersonResearchOrganization[] {
  if (live.length === 0) return provider;
  const liveCompanies = new Set(live.map((o) => normalizeCompany(o.name)));
  const history: PersonResearchOrganization[] = [];
  for (const o of provider) {
    if (liveCompanies.has(normalizeCompany(o.name))) continue;
    history.push(o.current ? { ...o, current: false } : o);
  }
  return [...live, ...history];
}

export async function researchPerson(input: ResearchPersonInput): Promise<{
  dossier: PersonResearchDossier;
  costUsd: number;
  cached: boolean;
  /** Why the live LinkedIn tier did not produce a profile, when it ran and did not. Structured, for callers that stop on it. */
  liveSkipped?: LiveProfileSkip;
  /** `cacheOnly` and nothing cached for the seed: nothing was researched; do not write the dossier. */
  notCached?: boolean;
}> {
  const { seed } = input;
  if (!seed) {
    return {
      dossier: unavailable(null, "no researchable profile URL and no email with a name"),
      costUsd: 0,
      cached: false,
    };
  }
  const providerInput = {
    ...(seed.url ? { socialMediaUrl: seed.url } : {}),
    ...(seed.email ? { email: seed.email } : {}),
    ...(seed.name ? { name: seed.name } : {}),
    ...(seed.company && seed.company !== "(unknown)" ? { company: seed.company } : {}),
  };
  if (input.cacheOnly && !hasCachedResearch(providerInput)) {
    return {
      dossier: unavailable(seed, "not in the research cache"),
      costUsd: 0,
      cached: true,
      notCached: true,
    };
  }
  if (!input.cacheOnly && input.remainingUsd < PERSON_RESEARCH_COST_ESTIMATE_USD) {
    return {
      dossier: unavailable(seed, "person research skipped: cost cap reached"),
      costUsd: 0,
      cached: false,
    };
  }
  const ctx = {
    playName: input.playName,
    memo: "person research: current role and company before review",
    decisionContext: { source: "person-research", ...input.subject },
  };
  const cacheOpts = input.cacheOnly ? { cacheOnly: true } : input.fresh ? { fresh: true } : {};
  let res = await safeDeepResearchPerson(providerInput, ctx, cacheOpts);
  if (input.cacheOnly && (!res.result || res.result.status === "failed")) {
    return {
      dossier: unavailable(seed, "not in the research cache"),
      costUsd: 0,
      cached: true,
      notCached: true,
    };
  }
  let billed = res.receiptId !== 0;
  let costUsd = billed ? (res.result?.cost ?? 0) : 0;
  // The URL was the finder's guess. When the provider's record names someone
  // else, the guess was wrong: research the address instead when there is
  // one (the identifier the row actually owns), otherwise stop here rather
  // than patch a stranger's title onto the row and judge the stranger.
  let wrongPerson: string | null = null;
  const urlName = seed.url && !seedNamesABusiness(seed) ? providerPersonName(res.result) : null;
  if (seed.url && urlName && !namesAgree(seed.name, urlName)) {
    logEvent(
      "person_research.wrong_person",
      {
        ...input.subject,
        url_80: seed.url.slice(0, 80),
        record_name_60: urlName.slice(0, 60),
        retry_by_email: Boolean(seed.email),
      },
      "warn",
    );
    // The retry is a second paid call; it needs the same headroom the first one had.
    const retryInput = {
      ...(seed.email ? { email: seed.email } : {}),
      ...(seed.name ? { name: seed.name } : {}),
      ...(seed.company && seed.company !== "(unknown)" ? { company: seed.company } : {}),
    };
    const canRetry =
      Boolean(seed.email) &&
      (input.cacheOnly
        ? hasCachedResearch(retryInput)
        : input.remainingUsd - costUsd >= PERSON_RESEARCH_COST_ESTIMATE_USD);
    if (canRetry) {
      const retry = await safeDeepResearchPerson(
        retryInput,
        { ...ctx, memo: "person research: by email after the profile URL named someone else" },
        cacheOpts,
      );
      if (retry.receiptId !== 0) costUsd += retry.result?.cost ?? 0;
      const retryName = providerPersonName(retry.result);
      if (retry.result && retry.result.status !== "failed" && namesAgree(seed.name, retryName)) {
        res = retry;
        billed = billed || retry.receiptId !== 0;
      } else {
        wrongPerson = urlName;
      }
    } else {
      wrongPerson = urlName;
    }
  }
  if (wrongPerson) {
    return {
      dossier: unavailable(
        seed,
        `${WRONG_PERSON_WARNING} (${wrongPerson}); title and verdict left as they were`,
      ),
      costUsd,
      cached: false,
    };
  }
  const providerFailed = !res.result || res.result.status === "failed";
  const providerOrgs = providerFailed ? [] : organizationsFromResearch(res.result);
  const inner =
    !providerFailed && isRecord(res.result.result) ? (res.result.result as JsonRecord) : {};
  const enrichment = isRecord(inner["enrichment"]) ? (inner["enrichment"] as JsonRecord) : {};

  // Live tier: the profile page itself, when the seed is a LinkedIn profile
  // and the founder's session is configured. Its Experience list wins on
  // currency over the provider's (see reconcileOrganizations). Under
  // `cacheOnly` a stored read still counts, so a re-derive keeps what the
  // page said; nothing is read.
  let live: LiveProfileRead | null = null;
  if (input.liveProfile !== false && seed.url && isLinkedInProfileUrl(seed.url)) {
    // A stored read needs no account or session to be used again.
    if (input.cacheOnly || liveReadConfigured()) {
      live = await readLinkedInProfile(
        seed.url,
        {
          playName: input.playName,
          memo: "person research: live LinkedIn profile read",
          decisionContext: { source: "person-research", ...input.subject },
        },
        {
          remainingUsd: Math.max(0, input.remainingUsd - costUsd),
          ...(input.liveMaxAgeMs !== undefined ? { maxAgeMs: input.liveMaxAgeMs } : {}),
          ...(input.liveReadOpened ? { opened: true } : {}),
          ...(input.cacheOnly ? { cacheOnly: true } : {}),
        },
      );
      costUsd += live.costUsd;
      if (
        live.profile?.name &&
        !seedNamesABusiness(seed) &&
        !namesAgree(seed.name, live.profile.name)
      ) {
        logEvent(
          "person_research.wrong_person",
          {
            ...input.subject,
            url_80: seed.url.slice(0, 80),
            record_name_60: live.profile.name.slice(0, 60),
            tier: "live",
          },
          "warn",
        );
        live = {
          profile: null,
          skipped: "different-person",
          costUsd: live.costUsd,
          cached: live.cached,
        };
      }
    }
  }
  const liveOrgs = live?.profile
    ? organizationsFromResearch({ experience: live.profile.experience })
    : [];
  const orgs = reconcileOrganizations(liveOrgs, providerOrgs);
  const { current, organizations } = deriveCurrentRole(orgs, {
    emailDomain: workEmailDomain(seed.email),
  });
  const bio = str(enrichment, "bio", "summary", "headline") ?? live?.profile?.headline ?? undefined;
  const location = str(enrichment, "location") ?? live?.profile?.location ?? undefined;
  const workEmail = str(enrichment, "best_work_email", "email")?.toLowerCase() ?? undefined;
  const linkedinUrl = providerFailed
    ? undefined
    : (providerLinkedInUrl(res.result, seed) ?? undefined);
  const liveWarning =
    live && !live.profile && live.skipped && live.skipped !== "not-linkedin"
      ? `live profile skipped: ${live.skipped}`
      : undefined;
  if (providerFailed && liveOrgs.length === 0 && !bio) {
    return {
      dossier: unavailable(seed, "person research failed"),
      costUsd,
      cached: false,
      ...(live?.skipped ? { liveSkipped: live.skipped } : {}),
    };
  }
  if (!current && organizations.length === 0 && !bio) {
    return {
      // A live read that was skipped is the reason on record: the page may
      // well hold the history the provider lacks, and a skip for the session
      // or a cap is not the person's own failure (researchFailedOnItsOwn).
      dossier: unavailable(seed, liveWarning ?? NO_HISTORY_WARNING),
      costUsd,
      cached: !billed,
      ...(live?.skipped ? { liveSkipped: live.skipped } : {}),
    };
  }

  let company: PersonResearchCompany | undefined;
  // A name that is only an employment type or a tenure line names no company to look up.
  if (current && input.enrichCompany !== false && !isPlaceholderCompanyName(current.name)) {
    const sameCompany =
      seed.company != null && normalizeCompany(seed.company) === normalizeCompany(current.name);
    // Past the budget (or under cacheOnly) the paid cache may still answer; it never buys.
    const cacheOnly =
      input.cacheOnly || costUsd + COMPANY_RESEARCH_COST_ESTIMATE_USD > input.remainingUsd;
    const enriched = await safeEnrichCompany(
      {
        ...(sameCompany && seed.domain ? { domain: seed.domain } : { name: current.name }),
        timeoutMs: COMPANY_ENRICH_TIMEOUT_MS,
      },
      {
        playName: input.playName,
        memo: "company facts for the person's current employer",
        decisionContext: { source: "person-research", ...input.subject },
      },
      cacheOnly ? { cacheOnly: true } : input.fresh ? { fresh: true } : undefined,
    );
    // A cache hit has no receipt and costs nothing; an error sentinel carries a
    // cost only when the lookup ran past its deadline and may still be charged.
    if (enriched.receiptId !== 0 || enriched.result.status === "error") {
      costUsd += enriched.result.cost ?? 0;
    }
    if (enriched.result.status !== "error" && isRecord(enriched.result.company)) {
      company = companyFromRecord(enriched.result.company as JsonRecord) ?? undefined;
    }
  }

  const enrichmentCompanyAddress = isRecord(enrichment["company_address"])
    ? (enrichment["company_address"] as JsonRecord)
    : null;
  const providerCompanyName =
    str(enrichment, "company", "company_name") ?? providerOrgs.find((o) => o.current)?.name ?? null;
  const addressMatchesCurrent =
    !current ||
    (providerCompanyName !== null &&
      normalizeCompany(providerCompanyName) === normalizeCompany(current.name));
  const profileCountry =
    countryFromLocation(live?.profile?.location) ??
    countryFromLocation(str(enrichment, "location"));
  const resolvedGeo = resolveCountryFromRecord({
    profileCountry,
    companyCountry:
      company?.country ??
      (addressMatchesCurrent
        ? parseCountryEntry(enrichmentCompanyAddress?.["address_country"])
        : null),
    companyLocation: company?.location,
  });

  const dossier: PersonResearchDossier = boundPersonResearch({
    version: 1,
    // A current role read off the live page is the record a draft needs,
    // with or without the employer's company facts.
    status: company || liveOrgs.some((o) => o.current) ? "complete" : "partial",
    researchedAt: new Date().toISOString(),
    seed: {
      ...(seed.url ? { url: seed.url } : {}),
      ...(seed.email ? { email: seed.email } : {}),
      ...(seed.name ? { name: seed.name } : {}),
      ...(seed.company ? { company: seed.company } : {}),
    },
    ...(current
      ? {
          currentRole: {
            ...(current.title ? { title: current.title } : {}),
            company: current.name,
            ...(current.startDate ? { since: current.startDate } : {}),
          },
        }
      : {}),
    organizations,
    ...(bio ? { bio: sliceText(bio.replace(/\s+/g, " "), 600) } : {}),
    ...(location ? { location } : {}),
    ...(resolvedGeo.country ? { country: resolvedGeo.country } : {}),
    ...(resolvedGeo.country && resolvedGeo.source ? { countrySource: resolvedGeo.source } : {}),
    ...(workEmail ? { workEmail } : {}),
    ...(linkedinUrl ? { linkedinUrl } : {}),
    ...(company ? { company } : {}),
    ...(live?.profile
      ? { liveProfile: { url: live.profile.url, readAt: live.profile.readAt } }
      : {}),
    ...(liveWarning ? { warning: liveWarning } : {}),
    costUsd,
    cached: !billed && !(live?.profile && !live.cached),
  });
  return {
    dossier,
    costUsd,
    cached: !billed && !(live?.profile && !live.cached),
    ...(live?.skipped ? { liveSkipped: live.skipped } : {}),
  };
}

/**
 * The provider half of a dossier from a `deepResearchPerson` result a finder
 * already paid for (x-reposters, the repo pipeline's last resort), so the row
 * carries `personResearch` from the start and the batch step skips it. No
 * company or live tier here; null when the result holds no history or bio.
 */
export function dossierFromProviderResult(
  seed: Pick<PersonSeed, "url" | "email" | "name" | "company">,
  result: unknown,
  opts: { costUsd: number; billed: boolean },
): PersonResearchDossier | null {
  if (!isRecord(result) || result["status"] === "failed") return null;
  const { current, organizations } = deriveCurrentRole(organizationsFromResearch(result), {
    emailDomain: workEmailDomain(seed.email),
  });
  const inner = isRecord(result["result"]) ? (result["result"] as JsonRecord) : {};
  const enrichment = isRecord(inner["enrichment"]) ? (inner["enrichment"] as JsonRecord) : {};
  const bio = str(enrichment, "bio", "summary", "headline") ?? undefined;
  const location = str(enrichment, "location") ?? undefined;
  const enrichmentCompanyAddress = isRecord(enrichment["company_address"])
    ? (enrichment["company_address"] as JsonRecord)
    : null;
  const resolvedGeo = resolveCountryFromRecord({
    profileLocation: location,
    companyCountry: parseCountryEntry(enrichmentCompanyAddress?.["address_country"]),
  });
  const workEmail = str(enrichment, "best_work_email", "email")?.toLowerCase() ?? undefined;
  const linkedinUrl = providerLinkedInUrl(result, seed) ?? undefined;
  if (!current && organizations.length === 0 && !bio) return null;
  return boundPersonResearch({
    version: 1,
    status: "partial",
    researchedAt: new Date().toISOString(),
    seed: {
      ...(seed.url ? { url: seed.url } : {}),
      ...(seed.email ? { email: seed.email } : {}),
      ...(seed.name ? { name: seed.name } : {}),
      ...(seed.company ? { company: seed.company } : {}),
    },
    ...(current
      ? {
          currentRole: {
            ...(current.title ? { title: current.title } : {}),
            company: current.name,
            ...(current.startDate ? { since: current.startDate } : {}),
          },
        }
      : {}),
    organizations,
    ...(bio ? { bio: sliceText(bio.replace(/\s+/g, " "), 600) } : {}),
    ...(location ? { location } : {}),
    ...(resolvedGeo.country ? { country: resolvedGeo.country } : {}),
    ...(resolvedGeo.country && resolvedGeo.source ? { countrySource: resolvedGeo.source } : {}),
    ...(workEmail ? { workEmail } : {}),
    ...(linkedinUrl ? { linkedinUrl } : {}),
    costUsd: opts.billed ? opts.costUsd : 0,
    cached: !opts.billed,
  });
}
// From research to the row: title/company overrides and rendered evidence
const COMPANY_SUFFIX =
  /\b(?:group|inc|incorporated|llc|ltd|limited|co|corp|corporation|gmbh|sas|srl|plc|ag|the)\b/g;

/** "D'oro Group" ≡ "D'ORO Group" ≡ "D'ORO": case, punctuation and legal suffixes never count as a change. */
export function normalizeCompany(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(COMPANY_SUFFIX, " ")
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

function normalizeTitle(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export interface PersonPayloadPatch extends JsonRecord {
  personResearch: PersonResearchDossier;
  title?: string;
  company?: string;
  companyDomain?: string;
  titleAtFinder?: string;
  companyAtFinder?: string;
  companyDomainAtFinder?: string;
  currentRole?: string;
  companyFacts?: string;
  formerRoles?: string;
  productResearch?: null;
  /** Filled from research only when the row had none; never replaces a finder's URL. */
  linkedinUrl?: string;
  /** Canonical ISO-2 country resolved from profile first, else company. */
  country?: string | null;
  countrySource?: CountrySource | null;
  /**
   * The work email lands at none of the companies research says this person
   * works at now (`emailMismatchOf`); null clears one from an earlier read.
   * The row's send is held until the founder fixes the address or company, or
   * approves sending to it anyway.
   */
  emailMismatch?: EmailMismatch | null;
}

export interface EmailMismatch {
  emailDomain: string;
  /** The current companies research found, most likely first. */
  companies: string[];
}

const bareDomain = (d: string): string =>
  d
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");

function sameDomain(a: string | null | undefined, b: string): boolean {
  return !!a && bareDomain(a) === bareDomain(b);
}

/**
 * The email domain against where research says the person works now. Null
 * (no mismatch) when the email is a free mailbox, research names no current
 * role, a current company matches the domain by name or by the employer's
 * own domain from enrichment, the row's company is at the domain (a stale
 * profile: the row keeps it) and they have not left it, or the domain is a company they left (the
 * `email-at-former-employer` flag covers that).
 */
export function emailMismatchOf(
  payload: JsonRecord,
  dossier: PersonResearchDossier,
): EmailMismatch | null {
  if (dossier.status === "unavailable") return null;
  const emailDomain = workEmailDomain(str(payload, "email"));
  if (!emailDomain) return null;
  const current = dossier.organizations.filter((o) => o.current && o.name?.trim());
  if (current.length === 0) return null;
  if (current.some((o) => companyMatchesDomain(o.name, emailDomain))) return null;
  if (sameDomain(dossier.company?.domain, emailDomain)) return null;
  if (companyMatchesDomain(str(payload, "company"), emailDomain)) return null;
  // A listing adds its location to the name: "Harbor View Dental - Austin".
  const business = (name: string | null) => normalizeCompany(name?.split(/ [-–—|] |\(/)[0] ?? null);
  const company = business(str(payload, "company"));
  const at = (current: boolean) =>
    dossier.organizations.some((o) => o.current === current && business(o.name) === company);
  const left = at(false) && !at(true);
  if (!left && sameDomain(str(payload, "companyDomain"), emailDomain)) return null;
  if (dossier.organizations.some((o) => !o.current && companyMatchesDomain(o.name, emailDomain))) {
    return null;
  }
  return { emailDomain, companies: current.map((o) => o.name).slice(0, 5) };
}

function dossierCountry(dossier: PersonResearchDossier) {
  return resolveCountryFromRecord({
    profileCountry: dossier.countrySource === "profile" ? dossier.country : undefined,
    profileLocation: dossier.location,
    companyCountry:
      dossier.company?.country ??
      (dossier.countrySource === "company" ? dossier.country : undefined),
    companyLocation: dossier.company?.location,
  });
}

/**
 * Pure: the patch that puts research on a row. Overrides `title` / `company`
 * only when the research says something different, keeping the finder's
 * originals (set once, never overwritten on refresh). A domain change clears
 * `productResearch` so it is re-run for the right company.
 */
export function personPayloadPatch(
  payload: JsonRecord,
  dossier: PersonResearchDossier,
): PersonPayloadPatch {
  const patch: PersonPayloadPatch = { personResearch: dossier };
  if (dossier.status === "unavailable") return patch;
  const mismatch = emailMismatchOf(payload, dossier);
  if (mismatch) patch.emailMismatch = mismatch;
  else if (payload["emailMismatch"] != null) patch.emailMismatch = null;
  const role = dossier.currentRole;
  const existingTitle = str(payload, "title");
  const existingCompany = str(payload, "company");
  const existingDomain = str(payload, "companyDomain");
  // The row's company is where the work email lands, the researched role is
  // somewhere else, and the history shows no ended role there (a profile never
  // updated after a launch, still saying "Stealth Startup"): the row keeps its
  // company, title, domain and role line, which the person gate re-judges on.
  // An ended role at the email's company is a job change: research wins.
  const emailDomain = workEmailDomain(str(payload, "email"));
  const keepRow =
    emailDomain !== null &&
    !!role?.company &&
    !companyMatchesDomain(role.company, emailDomain) &&
    companyMatchesDomain(existingCompany, emailDomain) &&
    !dossier.organizations.some((o) => !o.current && companyMatchesDomain(o.name, emailDomain));
  if (keepRow) {
    patch.personResearch = { ...dossier, companyCountryIgnored: true } as PersonResearchDossier;
    const formerRoles = renderFormerRoles(dossier);
    if (formerRoles) patch.formerRoles = formerRoles;
    if (dossier.linkedinUrl && !str(payload, "linkedinUrl")) {
      patch.linkedinUrl = dossier.linkedinUrl;
    }
    const geo = dossierCountry(dossier);
    if (geo.country && geo.source === "profile") {
      patch.country = geo.country;
      patch.countrySource = geo.source;
    }
    return patch;
  }
  if (role?.title && normalizeTitle(role.title) !== normalizeTitle(existingTitle)) {
    patch.title = role.title;
    if (existingTitle && !str(payload, "titleAtFinder")) patch.titleAtFinder = existingTitle;
  }
  if (role?.company && normalizeCompany(role.company) !== normalizeCompany(existingCompany)) {
    patch.company = role.company;
    if (existingCompany && !str(payload, "companyAtFinder"))
      patch.companyAtFinder = existingCompany;
  }
  const domain = dossier.company?.domain?.toLowerCase();
  if (
    domain &&
    !isDudDomain(domain) &&
    (!existingDomain || existingDomain.toLowerCase() !== domain) &&
    // Only move the domain when the research also moved the company; a
    // provider's guess at a domain for the same company is not a correction.
    (patch.company !== undefined || !existingDomain)
  ) {
    patch.companyDomain = domain;
    if (existingDomain && !str(payload, "companyDomainAtFinder")) {
      patch.companyDomainAtFinder = existingDomain;
    }
    if (existingDomain) patch.productResearch = null;
  }
  const currentRole = renderCurrentRole(dossier);
  if (currentRole) patch.currentRole = currentRole;
  const companyFacts = renderCompanyFacts(dossier.company);
  if (companyFacts) patch.companyFacts = companyFacts;
  const formerRoles = renderFormerRoles(dossier);
  if (formerRoles) patch.formerRoles = formerRoles;
  if (dossier.linkedinUrl && !str(payload, "linkedinUrl")) patch.linkedinUrl = dossier.linkedinUrl;
  const existingGeo = resolveCountryFromPayload(payload);
  const mergedGeo = mergeCountry(existingGeo, dossierCountry(dossier), {
    companyChanged: patch.company !== undefined,
  });
  if (patch.company !== undefined) {
    if (payload["companyLocation"] !== undefined) patch.companyLocation = null;
    if (payload["companyCountry"] !== undefined) patch.companyCountry = null;
    if (payload["businessAddress"] !== undefined) patch.businessAddress = null;
  }
  if (mergedGeo.country !== existingGeo.country || mergedGeo.source !== existingGeo.source) {
    patch.country = mergedGeo.country;
    patch.countrySource = mergedGeo.source;
  }
  return patch;
}

/** True when the researched role differs from what the payload had. */
export function roleChanged(patch: PersonPayloadPatch): boolean {
  return patch.title !== undefined || patch.company !== undefined;
}
// Re-judge the person gate on real facts
export interface RejudgeResult {
  verdict: PersonVerdict | null;
  reason: string | null;
  patch: JsonRecord;
}

/**
 * Re-run the person gate with the current role, the company facts and the
 * bio as role text. Runs when the verdict was missing or `unclear`, or when
 * the role changed. `pass` also refreshes the fit line; `reject` leaves it
 * alone (a reject reason is not a fit reason); `unclear` / `transient` change
 * nothing.
 */
export async function rejudgePerson(input: {
  playName: string;
  payload: JsonRecord;
  patch: PersonPayloadPatch;
  icp: string | null;
  evidence?: string | null;
}): Promise<RejudgeResult> {
  const { payload, patch } = input;
  const dossier = patch.personResearch;
  const verdictBefore = str(payload, "icpVerdict");
  const should =
    dossier.status !== "unavailable" &&
    (!verdictBefore || verdictBefore === "unclear" || roleChanged(patch));
  if (!should) return { verdict: null, reason: null, patch: {} };
  const roleText = [
    patch.currentRole ?? str(payload, "currentRole"),
    patch.companyFacts ?? str(payload, "companyFacts"),
    dossier.bio && sliceText(dossier.bio, 300),
  ]
    .filter((s): s is string => Boolean(s))
    .join(" — ");
  const decision = await qualifyPerson({
    icp: input.icp,
    person: {
      name: str(payload, "name", "founderName", "guestName", "hostName"),
      company: patch.company ?? str(payload, "company"),
      roleText,
      evidence: input.evidence ?? str(payload, "fitReason"),
      ...(payload["icpAffinity"] === true ? { affinity: true } : {}),
    },
  });
  if (decision.verdict === "unclear" || decision.verdict === "transient") {
    return { verdict: decision.verdict, reason: decision.reason, patch: {} };
  }
  const out: JsonRecord = { icpVerdict: decision.verdict, icpVerdictReason: decision.reason };
  if (decision.verdict === "pass") {
    const stamped = stampFitReason(
      input.playName,
      { ...payload, ...patch, fitReason: undefined, icpVerdict: "pass" },
      decision.reason,
      "person-gate" satisfies FitReasonSource,
    ) as JsonRecord;
    if (typeof stamped["fitReason"] === "string") {
      out["fitReason"] = stamped["fitReason"];
      out["fitReasonSource"] = stamped["fitReasonSource"];
    }
  }
  return { verdict: decision.verdict, reason: decision.reason, patch: out };
}
// Apply to a queue row
export type ApplyOutcome = "patched" | "rejected" | "skipped" | "unavailable";

export interface ApplyPersonResearchOpts {
  rejudge: boolean;
  icp?: string | null;
  remainingUsd: number;
  /** Cost accumulator for the surrounding run. */
  result?: { costUsd: number };
}

/**
 * The dossier as a merge patch for a live row. `patchLiveQueuePayload` is a
 * JSON merge patch (nested objects merge, keys absent from the patch stay),
 * so the optional keys a refresh may have dropped are written as null,
 * which the merge removes: a stale `warning` from a failed live read, or a
 * `liveProfile` marker from before a session expired, must not outlive the
 * research that produced it.
 */
export function researchMergePatch(dossier: PersonResearchDossier): JsonRecord {
  return {
    ...dossier,
    warning: dossier.warning ?? null,
    liveProfile: dossier.liveProfile ?? null,
    currentRole: dossier.currentRole ?? null,
    company: dossier.company ?? null,
    linkedinUrl: dossier.linkedinUrl ?? null,
    ...(dossier.status !== "unavailable"
      ? {
          country: dossier.country ?? null,
          countrySource: dossier.countrySource ?? null,
          companyCountryIgnored: (dossier as { companyCountryIgnored?: boolean })
            .companyCountryIgnored
            ? true
            : null,
        }
      : {}),
  };
}

/**
 * Write research onto a live queue row. Guarded: `patchLiveQueuePayload`
 * refuses sent and mid-send rows. A pending row the re-judge rejects is
 * rejected as the finder would have (`auto: role — …`, machine); an approved
 * row only gets the verdict stamped and a note. The founder approved it, and
 * the step-0 off-ICP gate holds the send with the reason visible. Never
 * touches `last_draft_json`.
 */
export async function applyPersonResearch(
  ledger: LedgerLike,
  row: ResearchableQueueRow,
  dossier: PersonResearchDossier,
  opts: ApplyPersonResearchOpts,
): Promise<{ outcome: ApplyOutcome; verdict: PersonVerdict | null; patch: JsonRecord }> {
  let payload: JsonRecord;
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    payload = isRecord(parsed) ? parsed : {};
  } catch {
    return { outcome: "skipped", verdict: null, patch: {} };
  }
  if (dossier.status === "unavailable") {
    const ok = ledger.patchLiveQueuePayload({
      id: row.id,
      patch: { personResearch: researchMergePatch(dossier) },
    });
    if (ok) {
      ledger.setQueueNotes({
        id: row.id,
        notes: [row.notes, `person research unavailable: ${dossier.warning ?? "unknown"}`]
          .filter(Boolean)
          .join(" — "),
      });
    }
    return { outcome: ok ? "unavailable" : "skipped", verdict: null, patch: {} };
  }
  const patch = personPayloadPatch(payload, dossier);
  let verdict: PersonVerdict | null = null;
  let reason: string | null = null;
  if (opts.rejudge) {
    const judged = await rejudgePerson({
      playName: row.play_name,
      payload,
      patch,
      icp: opts.icp === undefined ? resolveIcp(undefined, payload) : opts.icp,
      evidence: row.notes,
    });
    verdict = judged.verdict;
    reason = judged.reason;
    Object.assign(patch, judged.patch);
  }
  const ok = ledger.patchLiveQueuePayload({
    id: row.id,
    patch: { ...patch, personResearch: researchMergePatch(patch.personResearch) },
  });
  if (!ok) {
    logEvent("person_research.row_not_live", { queue_id: row.id, play: row.play_name });
    return { outcome: "skipped", verdict, patch };
  }
  const merged = { ...payload, ...patch };
  const keptRowCompany =
    (patch.personResearch as { companyCountryIgnored?: boolean }).companyCountryIgnored === true;
  const rowColCode = parseCountryEntry((row as { country?: string | null }).country);
  const rowColSource = (row as { country_source?: CountrySource | null }).country_source;
  const beforeGeo = rowColCode
    ? mergeCountry(resolveCountryFromPayload(payload), {
        country: rowColCode,
        source: rowColSource === "company" ? "company" : "profile",
      })
    : resolveCountryFromPayload(payload);
  const rawDossierGeo = dossierCountry(dossier);
  const incomingGeo =
    patch.country !== undefined
      ? { country: patch.country, source: patch.countrySource ?? null }
      : keptRowCompany
        ? rawDossierGeo.source === "profile"
          ? rawDossierGeo
          : { country: null, source: null }
        : rawDossierGeo;
  const companyChanged = patch.company !== undefined;
  const nextGeo = mergeCountry(beforeGeo, incomingGeo, { companyChanged });
  if (incomingGeo.country || patch.country !== undefined || companyChanged) {
    try {
      ledger.setQueueCountry(row.id, incomingGeo.country, incomingGeo.source, {
        companyChanged,
      });
    } catch {
      // test doubles without setQueueCountry still keep payload.country
    }
  }
  const retainedCountry = (() => {
    try {
      const freshRow = (
        ledger as { getQueueRow?: (id: number) => { country?: string | null } | null }
      ).getQueueRow?.(row.id);
      if (freshRow) return parseCountryEntry(freshRow.country);
    } catch {
      // test doubles without getQueueRow use merged nextGeo
    }
    return nextGeo.country;
  })();
  try {
    ledger.setQueuePriority(row.id, safeScorePriority(row.play_name, merged));
  } catch {
    // priority is decoration; never let it fail the research write
  }
  if (patch.productResearch === null) {
    const researched = await researchQueueRowProduct(
      { ...row, payload_json: JSON.stringify(merged) },
      { remainingUsd: opts.remainingUsd },
    );
    if (opts.result) opts.result.costUsd += researched.costUsd;
    ledger.patchLiveQueuePayload({ id: row.id, patch: { productResearch: researched.dossier } });
  }
  const isStillPending = (): boolean => {
    try {
      const freshRow = (
        ledger as { getQueueRow?: (id: number) => { status?: string } | null }
      ).getQueueRow?.(row.id);
      if (freshRow) return freshRow.status === "pending";
    } catch {
      // test doubles without getQueueRow fall back to initial row.status
    }
    return row.status === "pending";
  };
  if (verdict === "reject") {
    const note = `auto: role — ${(reason ?? "does not fit the ICP").slice(0, 280)}`;
    if (isStillPending()) {
      ledger.setQueueStatus({ id: row.id, status: "rejected", notes: note });
      return { outcome: "rejected", verdict, patch };
    }
    ledger.setQueueNotes({
      id: row.id,
      notes: [row.notes, `re-judged after research: ${reason ?? "does not fit the ICP"}`]
        .filter(Boolean)
        .join(" — "),
    });
  } else if (isStillPending() && isCountrySkipped(retainedCountry, countriesOf(loadConfig()))) {
    const note = `auto: country — ${describeSkippedCountry(retainedCountry!)}`;
    ledger.setQueueStatus({ id: row.id, status: "rejected", notes: note });
    return { outcome: "rejected", verdict, patch };
  }
  return { outcome: "patched", verdict, patch };
}

/** The research a row already carries, if any. */
export function personResearchOf(payload: unknown): PersonResearchDossier | null {
  if (!isRecord(payload)) return null;
  const value = payload["personResearch"];
  return isPersonResearchDossier(value) ? value : null;
}

/**
 * Research the people behind the rows a finder just created. Mirror of
 * `researchNewQueueRows`: same own-source filter; skips rows that already
 * carry research, rows whose linked prospect already has a dossier with
 * signal, and rows with nothing to research. Three in flight, a reservation
 * per call against the trigger cap, and a soft wall budget so one slow
 * backend cannot make a finder run look stuck.
 */
export async function researchNewQueueRowPeople(input: {
  afterId: number;
  result: FinderResult;
  maxCostUsd?: number;
  enabled: boolean;
  priorSdkCostUsd?: number;
  /** Live LinkedIn reads for this run (default true; needs a connected account or session). */
  liveProfile?: boolean;
}): Promise<void> {
  if (!input.enabled) return;
  const ledger = getLedger();
  const ownsSource = (source: string): boolean =>
    source === input.result.source ||
    source.startsWith(`${input.result.source}:`) ||
    input.result.source.startsWith(`${source}:`);
  const rows = ledger
    .listPendingQueueAfterId(input.afterId)
    .filter((row) => ownsSource(row.source));
  const startedAt = Date.now();
  const initialResultCostUsd = input.result.costUsd;
  let reserved = 0;
  let timedOut = false;
  await parallelMap(rows, 3, async (row) => {
    if (timedOut || Date.now() - startedAt > RUN_BUDGET_MS) {
      if (!timedOut) {
        timedOut = true;
        logEvent("person_research.time_budget_exhausted", { play: row.play_name });
      }
      return;
    }
    let payload: JsonRecord;
    try {
      const parsed = JSON.parse(row.payload_json) as unknown;
      payload = isRecord(parsed) ? parsed : {};
    } catch {
      return;
    }
    const seed = personSeedFor(payload);
    if (!seed) return;
    // A row that already carries research is done, unless it is provider
    // history only (a finder paid for it before any live tier) and this row
    // can take a live read now: then research re-runs, the provider call is
    // a free cache hit, and the live Experience merges in on top.
    const liveDue = liveReadPossible(seed, input.liveProfile);
    const existing = personResearchOf(payload);
    if (existing && (existing.liveProfile || !liveDue)) return;
    if (row.prospect_id != null) {
      const prospect = ledger.getProspectById(row.prospect_id);
      const half = prospect ? readPersonHalf(prospect.dossier_json) : null;
      if (half && hasDossierSignal(half) && (!liveDue || hasLiveProfile(half))) return;
    }
    const spent =
      (input.priorSdkCostUsd ?? initialResultCostUsd) +
      (input.result.costUsd - initialResultCostUsd);
    const remainingUsd = Math.max(
      0,
      (input.maxCostUsd ?? Number.POSITIVE_INFINITY) - spent - reserved,
    );
    const reserve = reserveFor(seed, input.liveProfile);
    if (input.maxCostUsd !== undefined && remainingUsd < reserve) return;
    reserved += reserve;
    try {
      const researched = await researchPerson({
        seed,
        playName: row.play_name,
        subject: { queueId: row.id },
        remainingUsd,
        ...(input.liveProfile !== undefined ? { liveProfile: input.liveProfile } : {}),
      });
      input.result.costUsd += researched.costUsd;
      const applied = await applyPersonResearch(ledger, row, researched.dossier, {
        rejudge: true,
        remainingUsd: Math.max(0, remainingUsd - researched.costUsd),
        result: input.result,
      });
      logEvent("person_research.row_done", {
        queue_id: row.id,
        play: row.play_name,
        status: researched.dossier.status,
        cached: researched.cached,
        outcome: applied.outcome,
        title_changed: applied.patch["title"] !== undefined,
        company_changed: applied.patch["company"] !== undefined,
        verdict: applied.verdict,
      });
    } finally {
      reserved -= reserve;
    }
  });
  // Recent posts are not captured here: most new rows are rejected, so the
  // capture waits for approval (`scheduleNewsfeedOnApproval`) and the
  // in-flight sweep (`sweepInFlightNewsfeeds`).
}

/**
 * The person half carries a live LinkedIn read. A prospect half stores it
 * flattened as `liveProfileReadAt` (`personRecordFromResearch`); a
 * `liveProfile` object, the queue payload's shape, counts too.
 */
export function hasLiveProfile(half: unknown): boolean {
  if (!isRecord(half)) return false;
  const readAt = half["liveProfileReadAt"];
  return (typeof readAt === "string" && readAt.trim() !== "") || isRecord(half["liveProfile"]);
}
// Apply to an existing prospect
export interface ProspectForResearch {
  id: number;
  name: string | null;
  company: string | null;
  email: string | null;
  source: string | null;
  source_profile_url: string | null;
  linkedin_url: string | null;
  dossier_json: string | null;
  title?: string | null;
  icp_verdict?: string | null;
}

/** The seed for a prospect row: profile URL first, else email + name. */
export function personSeedForProspect(p: ProspectForResearch): PersonSeed | null {
  const candidates = [p.source_profile_url, p.linkedin_url];
  const url =
    candidates
      .map(normalizeProfileUrl)
      .find((u): u is string => Boolean(u) && isResearchableUrl(u)) ?? null;
  const email = p.email?.trim().toLowerCase() || null;
  const name = p.name?.trim() || null;
  if (!url && !(email && name)) return null;
  return {
    url,
    email,
    name,
    company: p.company && p.company !== "(unknown)" ? p.company : null,
    title: p.title?.trim() || null,
    domain: null,
  };
}

/**
 * Write research onto a prospect: the person half of `dossier_json` (product
 * half kept, prior enrich record kept under `enrichment`), the `title` /
 * `company` columns corrected, and the ICP verdict re-judged. A `reject` on a
 * prospect with an active cadence stops its follow-ups through the existing
 * off-ICP gate. That is the point.
 */
export async function applyPersonResearchToProspect(
  ledger: LedgerLike,
  prospect: ProspectForResearch,
  dossier: PersonResearchDossier,
  opts: { rejudge: boolean; icp?: string | null; dossierSlice?: number; playName?: string },
): Promise<{
  outcome: "written" | "unavailable";
  verdict: PersonVerdict | null;
  roleChanged: boolean;
}> {
  if (dossier.status === "unavailable")
    return { outcome: "unavailable", verdict: null, roleChanged: false };
  // Research takes minutes; re-read the row so the role and verdict decisions
  // are made against what is stored now, not the snapshot the backlog took.
  const fresh = ledger.getProspectById(prospect.id);
  const current: ProspectForResearch = fresh
    ? {
        ...prospect,
        name: fresh.name,
        company: fresh.company,
        title: fresh.title,
        icp_verdict: fresh.icp_verdict,
        dossier_json: fresh.dossier_json,
      }
    : prospect;
  const payload: JsonRecord = {
    ...(current.name ? { name: current.name } : {}),
    ...(current.company ? { company: current.company } : {}),
    ...(current.title ? { title: current.title } : {}),
    ...(current.icp_verdict ? { icpVerdict: current.icp_verdict } : {}),
  };
  const patch = personPayloadPatch(payload, dossier);
  const merged = mergePersonResearchDossier(current.dossier_json, dossier);
  const half = readPersonHalf(merged);
  ledger.mergeProspectDossierHalf(prospect.id, "person", half, opts.dossierSlice);
  // Write-once: a prospect that already has a URL in `linkedin_url` (a
  // LinkedIn profile, or the X/GitHub URL some plays keep there) keeps it.
  if (dossier.linkedinUrl) {
    ledger.updateProspectIdentity(prospect.id, { linkedin_url: dossier.linkedinUrl });
  }
  if (patch.title !== undefined || patch.company !== undefined) {
    ledger.setProspectCurrentRole(prospect.id, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.company !== undefined ? { company: patch.company } : {}),
    });
  }
  const prospectGeo = dossierCountry(dossier);
  if (prospectGeo.country || patch.company !== undefined) {
    try {
      ledger.setProspectCountry(prospect.id, prospectGeo.country, prospectGeo.source, {
        companyChanged: patch.company !== undefined,
      });
    } catch {
      // test doubles without setProspectCountry still keep the dossier
    }
  }
  let verdict: PersonVerdict | null = null;
  if (opts.rejudge) {
    const judged = await rejudgePerson({
      playName: opts.playName ?? prospect.source ?? "research-prospects",
      payload,
      patch,
      icp:
        opts.icp === undefined
          ? resolveIcp(undefined, { audience: ledger.prospectAudience(prospect.id) })
          : opts.icp,
    });
    verdict = judged.verdict;
    if (judged.verdict === "pass" || judged.verdict === "reject") {
      ledger.setProspectIcpVerdict(prospect.id, judged.verdict, judged.reason);
    }
  }
  return { outcome: "written", verdict, roleChanged: roleChanged(patch) };
}
