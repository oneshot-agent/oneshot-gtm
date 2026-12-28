import { createHash } from "node:crypto";
import {
  audiencesOf,
  getLedger,
  loadConfig,
  logEvent,
  type PersonResult,
  platformPauseReason,
  webRead,
} from "@oneshot-gtm/core";
import { complete, LlmTruncatedError, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import { sanitizeCompanyDomain } from "./_accelerator-search-adapter.ts";
import { routeFirm } from "./_audience-route.ts";
import { icpFields, type QualifiedContact, resolveVerifyEnrichQualify } from "./_contact.ts";
import { isDuplicate } from "./_dedupe.ts";
import { resolveIcp } from "./_filter.ts";
import { looksLikeUserHandle } from "./_findemail-prescreen.ts";
import { buildDesignPartnerLoiPayload, dedupePlayNames, resolvePlayRoute } from "./_play-route.ts";
import { enqueueScoredTarget } from "./_priority-adapters.ts";
import { persistRoleRejection } from "./_qualify.ts";
import { roundRobin } from "./_rank.ts";
import { safeCompanySearch, safePeopleSearch } from "./_sdk-safe.ts";
import { type SignalVerifyConfig, verifySignal } from "./_signal-verify.ts";
import type { Audience } from "@oneshot-gtm/shared-types";
import type { FinderResult, ListPageCompany, RunOpts } from "./_types.ts";
import { titleMatches } from "./_titles.ts";
import { findTeamPageContact, gatePerson, isInferredPick, nameSourceFields } from "./_team-page.ts";

export { titleMatches, titleWords } from "./_titles.ts";

/**
 * list-page: any public page that lists companies (an open-source project's
 * ADOPTERS file, a sponsor page, a customers page) becomes a source. Each
 * source carries the `signal` that being on the list means ("runs
 * Backstage"); every row is stamped with it and with the page's own line for
 * that company, so an angle can key on it and the writer can say how the
 * company was found. The person is the company's decision owner, found by
 * the shared domain-only contact spine. Names the page gives (often the
 * engineers who set the tool up) are kept as context, never emailed.
 *
 * A source can instead write its companies inline (`companies`), for a list
 * the founder keeps by hand such as named target accounts: no read, no
 * extraction and no verify, and everything after that the same.
 *
 * Enterprise routing only for now: rows go to `design-partner-loi` with a
 * `buyerType`, and a run without that route enqueues nothing.
 */

const PLAY_NAME = "design-partner-loi";
const SOURCE = "find:list-page";
const FETCH_TIMEOUT_MS = 30_000;
const UA = "Mozilla/5.0 (compatible; oneshot-gtm list-page)";
/** Characters per extraction call: small enough that a dense table's JSON fits the output budget. */
const CHUNK_CHARS = 6_000;
/**
 * Lines per extraction call. A bare `1. [Name](url)` list fits 130 companies
 * in 6,000 characters, and their JSON overran the output budget (measured
 * 2026-10-10 on two such lists: the whole source was lost).
 */
const CHUNK_LINES = 60;
/** A page longer than this is cut: a list that long is not a list of buyers. */
const MAX_PAGE_CHARS = 400_000;
/** Re-extract an unchanged page at most this often (the cache key also carries a content hash). */
const EXTRACT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Waits before the second and third attempt at reading a source. */
const READ_RETRY_WAITS_MS = [2_000, 8_000];
/**
 * How long a company where no one matched `jobTitles` is left alone. A miss
 * is a fact about that day's search, not about the company: the person may
 * be added to the database, or the search may have been degraded.
 */
const TITLE_MISS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Rows the per-company people search asks for. It is priced per row asked,
 * found or not, and the title match comes early: across 1,520 company searches
 * (2026-11-09 to 11-16) the first matching person was in the first 5 rows in
 * 941 of 943 and in the first 10 in all of them, while 36% of searches came
 * back empty and paid for all 25 rows anyway.
 */
const DEFAULT_PEOPLE_SEARCH_LIMIT = 10;
const MAX_PEOPLE_SEARCH_LIMIT = 25;
/**
 * Contact outcomes that are a fact about the company's people today, so
 * searching it again tomorrow would buy the same answer: no address found,
 * one that bounces, or a person someone is already working.
 */
const DEAD_END_REASONS = new Set(["not-found", "prescreen", "undeliverable", "duplicate"]);
const CONTEXT_CHARS = 240;

/** A company written into the trigger config: no page, no extraction. */
export interface ListPageInlineCompany {
  name: string;
  /** Bare host, normalised when the config is read (`alpha.example`). */
  domain: string;
  /** This company's own signal, in place of the source's ("named target account"). */
  signal?: string;
}

/** A public page whose companies are extracted. */
export interface ListPageUrlSource {
  url: string;
  /** What being on this list means, in a few words ("runs Backstage"). */
  signal: string;
  /**
   * Check each company's own evidence before the paid contact step: for a
   * list someone else compiled. Unset for a list companies add themselves
   * to (an ADOPTERS file). A clear miss is dropped; no evidence either way
   * is kept and labelled unconfirmed.
   */
  verify?: SignalVerifyConfig;
  companies?: undefined;
}

/**
 * Companies listed in the config itself (a founder's named target accounts):
 * nothing fetched, nothing extracted, nothing verified. The founder wrote
 * the list, so it is taken as given.
 */
export interface ListPageInlineSource {
  companies: ListPageInlineCompany[];
  /** What being on this list means; a company's own `signal` wins. */
  signal: string;
  url?: undefined;
  verify?: undefined;
}

/** Exactly one of `url` (a page to read) or `companies` (written inline). */
export type ListPageSource = ListPageUrlSource | ListPageInlineSource;

/** Where a source's companies came from, for the run's per-source report. */
export function listPageSourceLabel(source: ListPageSource): string {
  return source.url ?? `inline:${slugify(source.signal)}`;
}

/** An inline source's companies in the shape extraction returns, one per domain. */
export function inlineCompanies(source: ListPageInlineSource): ListPageCompany[] {
  return dedupeCompanies(
    source.companies.map((c) => ({
      name: c.name,
      domain: c.domain,
      context: null,
      contacts: [],
      ...(c.signal ? { signal: c.signal } : {}),
    })),
  );
}

export interface ListPageOpts extends RunOpts {
  sources: ListPageSource[];
  /** The angles for design-partner-loi (`//`-separated). */
  yourEdge?: string;
  /**
   * Titles to look for at each company, most wanted first (e.g. "VP Platform
   * Engineering", "Director of Patient Access", "CISO"). Set: one people search per company
   * scoped to these titles, candidates tried in this order. Empty: the
   * domain-only pick of any senior title (which at a large company can land
   * on PR or recruiting).
   */
  jobTitles?: string[];
  /** Rows the per-company people search asks for (1 to 25, default 10). */
  peopleSearchLimit?: number;
  /** Must be `design-partner-loi` in this version. */
  play?: string;
  buyerType?: string;
}

export function slugify(text: string): string {
  const dashed = text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  // Trim edge dashes by index: an anchored `-+$` backtracks on long dash runs.
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === "-") start++;
  while (end > start && dashed[end - 1] === "-") end--;
  return dashed.slice(start, end).slice(0, 60) || "list";
}

/** A GitHub file page (`/blob/`) read as its raw text, which is free and exact. */
export function rawGitHubUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.hostname !== "github.com") return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.length < 5 || parts[2] !== "blob") return null;
  const [owner, repo, , ref, ...path] = parts;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path.join("/")}`;
}

const PLAIN_TEXT_PATH = /\.(json|ya?ml|md|markdown|txt|csv)$/i;

/**
 * A source that is already plain text, read with one free fetch: a GitHub
 * file page (as its raw file), a raw GitHub URL, or a data file (JSON, YAML,
 * Markdown, text). Null for a web page, which needs rendering.
 */
export function directTextUrl(url: string): string | null {
  const raw = rawGitHubUrl(url);
  if (raw) return raw;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.hostname === "raw.githubusercontent.com") return u.toString();
  return PLAIN_TEXT_PATH.test(u.pathname) ? u.toString() : null;
}

/**
 * JSON as lines the chunker can cut between: one array item per line. A
 * members file is often a single line, which would otherwise be cut off at
 * the first chunk. Anything that is not JSON is returned as it came.
 */
export function jsonAsLines(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return text;
  }
  if (Array.isArray(parsed)) return parsed.map((item) => JSON.stringify(item)).join("\n");
  return JSON.stringify(parsed, null, 1);
}

/** Split a page into chunks on line boundaries, each at most `max` characters and `maxLines` lines. */
export function chunkLines(
  text: string,
  max: number = CHUNK_CHARS,
  maxLines: number = CHUNK_LINES,
): string[] {
  const chunks: string[] = [];
  let cur = "";
  let lines = 0;
  for (const line of text.split("\n")) {
    const piece = line.length > max ? line.slice(0, max) : line;
    if (cur && (cur.length + piece.length + 1 > max || lines >= maxLines)) {
      chunks.push(cur);
      cur = "";
      lines = 0;
    }
    cur = cur ? `${cur}\n${piece}` : piece;
    lines++;
  }
  if (cur.trim()) chunks.push(cur);
  return chunks;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** A list's own tag on an entry: its membership tier, in parentheses after the name. */
const LIST_TAGS = new Set(
  [
    "member",
    "supporter",
    "contributor",
    "adopter",
    "end user",
    "sponsor",
    "partner",
    "user",
  ].flatMap((tag) => [tag, `${tag}s`]),
);

/**
 * The company's name without the list's tag on it. A members file writes
 * "Adobe (member)" and an adopters table "Bloomberg*"; the tag would
 * otherwise be the company name the email is written with. Trimmed by index,
 * not by an end-anchored pattern, which backtracks on a long run of marks.
 */
export function listedName(name: string): string {
  let out = name.trim();
  for (;;) {
    let end = out.length;
    while (end > 0 && out[end - 1] === "*") end--;
    let next = out.slice(0, end).trimEnd();
    if (next.endsWith(")")) {
      const open = next.lastIndexOf("(");
      const tag =
        open === -1
          ? ""
          : next
              .slice(open + 1, -1)
              .trim()
              .toLowerCase();
      if (LIST_TAGS.has(tag.replaceAll("-", " "))) next = next.slice(0, open).trimEnd();
    }
    if (next === out) return out;
    out = next;
  }
}

/** The companies one extraction call returned, coerced; nameless rows dropped. */
export function parseListPageExtract(raw: string): ListPageCompany[] {
  const parsed = tryParseJsonObject<{ companies?: unknown }>(raw, { companies: [] });
  const list = Array.isArray(parsed.companies) ? parsed.companies : [];
  const out: ListPageCompany[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const name = listedName(str(r["name"]) ?? "");
    if (!name) continue;
    const contacts: ListPageCompany["contacts"] = [];
    for (const c of Array.isArray(r["contacts"]) ? r["contacts"] : []) {
      const rc = c && typeof c === "object" ? (c as Record<string, unknown>) : {};
      const contact: ListPageCompany["contacts"][number] = {};
      const cname = str(rc["name"]);
      const github = str(rc["github"]);
      const linkedin = str(rc["linkedin"]);
      if (cname) contact.name = cname;
      if (github) contact.github = github.replace(/^@/, "");
      if (linkedin) contact.linkedin = linkedin;
      if (Object.keys(contact).length > 0) contacts.push(contact);
    }
    out.push({
      name,
      domain: sanitizeCompanyDomain(str(r["website"]) ?? str(r["domain"])),
      context: str(r["context"])?.slice(0, CONTEXT_CHARS) ?? null,
      contacts,
    });
  }
  return out;
}

/** One company per domain (else per name), first mention wins. */
export function dedupeCompanies(companies: ListPageCompany[]): ListPageCompany[] {
  const seen = new Set<string>();
  return companies.filter((c) => {
    const key = c.domain ?? `name:${c.name.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** An HTTP status worth a second try: the server's trouble, not the URL's. */
function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * Fetch a text file, trying again after a network failure or a server error.
 * A run that fires as a laptop wakes finds no network for a few seconds; one
 * failed read would otherwise cost the source its whole interval.
 */
async function fetchText(url: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const wait = READ_RETRY_WAITS_MS[attempt];
    let res: Response;
    try {
      res = await fetch(url, {
        headers: {
          "user-agent": UA,
          accept: "text/plain,text/markdown,application/json,text/html,*/*",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      if (wait === undefined) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
      continue;
    }
    if (res.ok) return res.text();
    if (wait === undefined || !retryableStatus(res.status)) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** The page's text: a plain-text source with one free fetch, anything else through webRead. */
async function readPage(url: string): Promise<{ text: string; costUsd: number }> {
  const direct = directTextUrl(url);
  if (direct) return { text: jsonAsLines(await fetchText(direct)), costUsd: 0 };
  const read = await webRead({ url }, { playName: PLAY_NAME, memo: "list-page source" });
  return { text: read.result.markdown ?? "", costUsd: read.result.cost ?? 0 };
}

/** How many times one chunk is halved before a cut-off reply fails the source. */
const MAX_CHUNK_SPLITS = 3;

/**
 * The companies in one chunk. A reply cut off at the token limit means the
 * chunk named more companies than fit: halve it and ask for each half.
 */
async function extractChunk(
  source: ListPageUrlSource,
  system: string,
  chunk: string,
  part: string,
  depth: number,
): Promise<ListPageCompany[]> {
  try {
    const llm = await complete({
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: JSON.stringify({
            url: source.url,
            signal: source.signal,
            part,
            markdown: chunk,
          }),
        },
      ],
      temperature: 0.1,
      maxTokens: 4000,
    });
    return parseListPageExtract(llm.content);
  } catch (err) {
    const lines = chunk.split("\n");
    if (!(err instanceof LlmTruncatedError) || depth >= MAX_CHUNK_SPLITS || lines.length < 2) {
      throw err;
    }
    const mid = Math.ceil(lines.length / 2);
    const halves = [lines.slice(0, mid).join("\n"), lines.slice(mid).join("\n")];
    const out: ListPageCompany[] = [];
    for (const half of halves) {
      out.push(...(await extractChunk(source, system, half, part, depth + 1)));
    }
    return out;
  }
}

/**
 * Every company on the page. Cached by URL and content hash, so an
 * unchanged list costs no extraction calls on the next run.
 */
export async function extractListPage(
  source: ListPageUrlSource,
  text: string,
): Promise<ListPageCompany[]> {
  const page = text.slice(0, MAX_PAGE_CHARS);
  const hash = createHash("sha256").update(page).digest("hex").slice(0, 16);
  const cacheKey = `list-page:${source.url}:${hash}`;
  const ledger = getLedger();
  const cached = ledger.getProductResearchCache(cacheKey, EXTRACT_CACHE_TTL_MS);
  if (cached) {
    try {
      // Names cleaned on the way out too: a page extracted before the tag
      // was stripped is still cached with it.
      const companies = JSON.parse(cached) as ListPageCompany[];
      for (const company of companies) company.name = listedName(company.name);
      // Same rules as a fresh extraction: no nameless rows, one per company.
      return dedupeCompanies(companies.filter((company) => company.name));
    } catch {
      // corrupt entry: re-extract and overwrite
    }
  }
  const system = loadPrompt("list-page-extract");
  const chunks = chunkLines(page);
  const companies: ListPageCompany[] = [];
  for (const [i, chunk] of chunks.entries()) {
    companies.push(
      ...(await extractChunk(source, system, chunk, `${i + 1} of ${chunks.length}`, 0)),
    );
  }
  const unique = dedupeCompanies(companies);
  ledger.setProductResearchCache(cacheKey, JSON.stringify(unique));
  return unique;
}

/** Candidates tried per company before the company is recorded as a miss. */
const MAX_OWNER_ATTEMPTS = 3;

function personName(p: PersonResult): string | null {
  const full = p.full_name?.trim() || `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim();
  return full || null;
}

/**
 * People search results ordered by `jobTitles`: a title matching an earlier
 * entry first (every word of the entry in the title), unmatched last, and a
 * database work email breaking ties. Nameless results are dropped.
 */
export function rankByTitles(people: PersonResult[], jobTitles: string[]): PersonResult[] {
  const rank = (p: PersonResult): number => {
    const i = jobTitles.findIndex((wanted) => titleMatches(p.title, wanted));
    return i === -1 ? jobTitles.length : i;
  };
  return people
    .filter((p) => personName(p) !== null)
    .map((p, i) => ({ p, i, r: rank(p), e: p.best_work_email ? 0 : 1 }))
    .toSorted((a, b) => a.r - b.r || a.e - b.e || a.i - b.i)
    .map((x) => x.p);
}

/**
 * The company's decision owner. With `jobTitles`, one title-scoped people
 * search (priced per row asked, `peopleSearchLimit` rows, after a one-row
 * search that skips a company with no one in the database) and up to three
 * candidates through the contact spine until one passes the person gate;
 * without, the spine's own domain-only pick.
 *
 * Only people whose title matches a wanted one are tried. The search's own
 * title filter is loose (measured 2026-10-11: five AI titles at a bank's
 * domain returned 25 senior people, none in AI), and paying to qualify a
 * Head of Communications ends in a role rejection every time.
 */
async function findOwner(args: {
  opts: ListPageOpts;
  domain: string;
  companyName: string;
  evidence: string;
  icp: string | null;
  isDup: (email: string) => boolean;
  /** Dollars left under the run's cap, for the website fallback's reads. */
  budgetUsd: number | null;
}): Promise<{ contact: QualifiedContact | null; costUsd: number; noMatch: boolean }> {
  const { opts, domain, companyName, evidence, icp } = args;
  const jobTitles = (opts.jobTitles ?? []).map((t) => t.trim()).filter(Boolean);
  const base = {
    playName: PLAY_NAME,
    companyDomain: domain,
    isDuplicate: args.isDup,
    icp,
    fillGaps: opts.qualifyFillGaps ?? true,
    errKindPrefix: "list-page",
  };
  if (jobTitles.length === 0) {
    const contact = await resolveVerifyEnrichQualify({
      ...base,
      fullName: null,
      allowMissingFullName: true,
      teamPage: {
        paths: opts.teamPagePaths,
        firstListed: opts.teamPageFirstListed,
        budgetUsd: args.budgetUsd,
      },
      person: { name: null, company: companyName, roleText: null, evidence },
    });
    return { contact, costUsd: contact.costUsd, noMatch: false };
  }
  const rows = peopleSearchLimit(opts.peopleSearchLimit);
  let costUsd = 0;
  /**
   * No one with a wanted title in the people index: the company's own team
   * pages may name one. Only a wanted title is taken, as from the index.
   */
  const viaWebsite = async () => {
    const site = await findTeamPageContact({
      playName: PLAY_NAME,
      domain,
      options: {
        jobTitles,
        strictTitles: true,
        paths: opts.teamPagePaths,
        firstListed: opts.teamPageFirstListed,
        budgetUsd: args.budgetUsd == null ? null : args.budgetUsd - costUsd,
      },
    });
    costUsd += site.costUsd;
    // A held, failed or budget-cut read is no verdict: not remembered as a miss.
    if (site.held || (!site.person && site.incomplete))
      return { contact: null, costUsd, noMatch: false };
    if (!site.person) return { contact: null, costUsd, noMatch: true };
    if (args.budgetUsd != null && costUsd >= args.budgetUsd)
      return { contact: null, costUsd, noMatch: false };
    const { fullName, title, source } = site.person;
    const contact = await resolveVerifyEnrichQualify({
      ...base,
      fullName,
      titleHint: title,
      person: gatePerson(
        { name: fullName, company: companyName, roleText: title, evidence },
        source,
      ),
    });
    costUsd += contact.costUsd;
    return {
      contact: { ...contact, nameSource: source },
      costUsd,
      noMatch: false,
    };
  };
  if (rows > 1) {
    // Most companies on a list are not in the people database at all (59% of
    // 824 company searches on 2026-11-16 came back empty), and an empty search
    // costs every row asked. One row answers whether there is anyone first.
    const probe = await safePeopleSearch(
      { companyDomains: [domain], jobTitles, limit: 1 },
      { playName: PLAY_NAME },
      undefined,
      { scope: "candidate" },
    );
    costUsd += probe.result.cost ?? 0;
    if (probe.result.status === "error") return { contact: null, costUsd, noMatch: false };
    if ((probe.result.results ?? []).length === 0) return viaWebsite();
  }
  const search = await safePeopleSearch(
    { companyDomains: [domain], jobTitles, limit: rows },
    { playName: PLAY_NAME },
    undefined,
    { scope: "candidate" },
  );
  costUsd += search.result.cost ?? 0;
  if (search.result.status === "error") return { contact: null, costUsd, noMatch: false };
  const titled = rankByTitles((search.result.results ?? []) as PersonResult[], jobTitles).filter(
    (p) => jobTitles.some((wanted) => titleMatches(p.title, wanted)),
  );
  // People search often returns a first name only, with no profile or email.
  // findEmail refuses those, and the loop below stops at that refusal, so a
  // full name further down would never be tried: those go first. A known work
  // email needs no lookup, so it keeps its place whatever the name.
  const reachable = (p: PersonResult) =>
    Boolean(p.best_work_email?.trim()) || !looksLikeUserHandle(personName(p));
  const ranked = [...titled.filter(reachable), ...titled.filter((p) => !reachable(p))];
  if (!ranked.some(reachable)) return viaWebsite();
  let last: QualifiedContact | null = null;
  for (const person of ranked.slice(0, MAX_OWNER_ATTEMPTS)) {
    const name = personName(person)!;
    const contact = await resolveVerifyEnrichQualify({
      ...base,
      fullName: name,
      knownEmail: person.best_work_email?.trim() || null,
      linkedinUrlHint: person.linkedin_url ?? null,
      titleHint: person.title ?? null,
      person: { name, company: companyName, roleText: person.title ?? null, evidence },
    });
    costUsd += contact.costUsd;
    last = contact;
    // Only a role verdict is worth another candidate; a duplicate or a
    // platform error would repeat for the next one too.
    if (contact.ok || contact.reason !== "role") break;
  }
  return { contact: last, costUsd, noMatch: false };
}

/** The configured row count, or the default when it is missing or out of range. */
export function peopleSearchLimit(value: unknown): number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_PEOPLE_SEARCH_LIMIT
    ? value
    : DEFAULT_PEOPLE_SEARCH_LIMIT;
}

export async function runListPageFinder(opts: ListPageOpts): Promise<FinderResult> {
  const limit = opts.limit ?? 25;
  const route = resolvePlayRoute(opts);
  const result: FinderResult = {
    source: SOURCE,
    candidates: 0,
    droppedIcp: 0,
    droppedDuplicate: 0,
    droppedEnrichment: 0,
    enqueued: 0,
    costUsd: 0,
    perSource: [],
  };
  if (!route) {
    result.halted = "list-page routes to design-partner-loi only: set `play` and `buyerType`";
    return result;
  }
  const icp = resolveIcp(opts.icpOverride);
  const ledger = getLedger();
  const dedupeScope = dedupePlayNames(PLAY_NAME);
  const yourEdge = (opts.yourEdge ?? "").trim();
  const runTitles = (opts.jobTitles ?? []).map((t) => t.trim()).filter(Boolean);
  const audiences = audiencesOf(loadConfig());
  // Order ranks candidates but does not change who matches: sort for the key.
  const hashOf = (value: unknown): string =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
  const titlesHash = (titles: readonly string[]): string =>
    hashOf(titles.map((t) => t.toLowerCase()).toSorted());
  /**
   * Where a company that came to nothing for these titles is remembered for a
   * while. Turning `teamPageFirstListed` on widens who counts, so its misses are kept apart.
   */
  const missKey = (
    dedupeKey: string,
    titles: readonly string[],
    audience: Audience | null = null,
  ): string =>
    `list-page-miss:${dedupeKey}${audience ? `:${audience.id}` : ""}:${titlesHash(titles)}${opts.teamPageFirstListed ? ":first-listed" : ""}`;
  /** Where a company that fits no audience is remembered, while their rules stay as they are. */
  const noAudienceKey = (dedupeKey: string): string =>
    `list-page-miss:${dedupeKey}:audiences:${hashOf(audiences.map((a) => a.firm ?? null))}`;
  /**
   * The audiences a company was rejected in, or `taken`. With audiences, a
   * company only ever rejected may be looked at again for one it was not
   * rejected in. Any other row of it is someone being worked, or already
   * contacted, whichever audience they are in; so is a row from before
   * audiences, which was judged for the company as a whole.
   */
  const rejectedAudiences = (dedupeKey: string): Set<string> | "taken" => {
    const seen = new Set<string>();
    for (const row of ledger.companyQueueRows(dedupeScope, dedupeKey)) {
      if (audiences.length === 0 || row.status !== "rejected" || row.taken || !row.audience)
        return "taken";
      seen.add(row.audience);
    }
    return seen;
  };

  // Read every list first, keeping the companies still to work: not queued
  // already, not named by an earlier list, and not a recent title miss. All
  // of that is free, so none of it counts toward the limit.
  interface Pending {
    source: ListPageSource;
    rowSource: string;
    company: ListPageCompany;
    dedupeKey: string;
  }
  const bySource = new Map<string, Pending[]>();
  const claimed = new Set<string>();
  for (const [index, source] of opts.sources.entries()) {
    // A page that needs rendering is a paid read: the cap holds here too.
    if (opts.maxCostUsd != null && result.costUsd >= opts.maxCostUsd) {
      result.halted = `max-cost cap (${opts.maxCostUsd})`;
      break;
    }
    // OneShot is failing: every read left would fail too. The run is tried
    // again soon (registry.ts), and these pages are read then.
    const pausedSources = platformPauseReason();
    if (pausedSources) {
      result.halted = pausedSources;
      break;
    }
    const rowSource = `${SOURCE}:${slugify(source.signal)}`;
    const sourceLabel = listPageSourceLabel(source);
    let companies: ListPageCompany[];
    try {
      if (source.companies) {
        companies = inlineCompanies(source);
      } else {
        const page = await readPage(source.url);
        result.costUsd += page.costUsd;
        companies = await extractListPage(source, page.text);
      }
      result.perSource!.push({
        source: sourceLabel,
        label: source.signal,
        records: companies.length,
      });
    } catch (err) {
      const message = ((err as Error).message ?? "").slice(0, 120);
      logEvent(
        "error.swallowed",
        { kind: "list-page.read_or_extract", message_120: message },
        "warn",
      );
      result.perSource!.push({
        source: sourceLabel,
        label: source.signal,
        records: 0,
        error: message,
      });
      continue;
    }
    result.candidates += companies.length;

    const pending: Pending[] = [];
    for (const company of companies) {
      const dedupeKey = `list-page:${company.domain ?? `name:${slugify(company.name)}`}`;
      if (claimed.has(dedupeKey) || rejectedAudiences(dedupeKey) === "taken") {
        result.droppedDuplicate++;
        continue;
      }
      claimed.add(dedupeKey);
      if (
        audiences.length > 0
          ? ledger.getProductResearchCache(noAudienceKey(dedupeKey), TITLE_MISS_TTL_MS)
          : (runTitles.length > 0 || opts.teamPageFirstListed) &&
            ledger.getProductResearchCache(missKey(dedupeKey, runTitles), TITLE_MISS_TTL_MS)
      ) {
        result.droppedDuplicate++;
        continue;
      }
      pending.push({ source, rowSource, company, dedupeKey });
    }
    bySource.set(`${index}:${sourceLabel}`, pending);
  }

  // One company from each list in turn, so a run draws from every list
  // instead of finishing the first before the second starts.
  const total = [...bySource.values()].reduce((n, list) => n + list.length, 0);
  let worked = 0;
  for (const { source, rowSource, company, dedupeKey: companyKey } of roundRobin(bySource, total)) {
    if (worked >= limit) {
      result.halted = `limit (${limit})`;
      return result;
    }
    if (opts.maxCostUsd != null && result.costUsd >= opts.maxCostUsd) {
      result.halted = `max-cost cap (${opts.maxCostUsd})`;
      return result;
    }
    const paused = platformPauseReason();
    if (paused) {
      result.halted = paused;
      return result;
    }
    worked++;
    if (opts.dryRun) {
      result.enqueued++;
      continue;
    }

    let domain = company.domain;
    if (!domain) {
      // One company's domain: a hold skips the company, not the list.
      const found = await safeCompanySearch(
        { name: company.name, limit: 1 },
        { playName: PLAY_NAME },
        undefined,
        { scope: "candidate" },
      );
      result.costUsd += found.result.cost ?? 0;
      domain = sanitizeCompanyDomain(found.result.results?.[0]?.domain ?? null);
    }
    if (!domain) {
      result.droppedEnrichment++;
      continue;
    }

    let dedupeKey = companyKey;
    let audience: Audience | null = null;
    let audienceEvidence: string | null = null;
    if (audiences.length > 0) {
      const routed = await routeFirm({
        audiences,
        domain,
        playName: PLAY_NAME,
        budgetUsd: opts.maxCostUsd == null ? null : opts.maxCostUsd - result.costUsd,
      });
      result.costUsd += routed.costUsd;
      if (routed.outcome === "unknown") {
        result.droppedEnrichment++;
        continue;
      }
      if (!routed.audience) {
        result.droppedLowSignal = (result.droppedLowSignal ?? 0) + 1;
        ledger.setProductResearchCache(
          noAudienceKey(companyKey),
          JSON.stringify({ domain, reason: "no-audience", at: new Date().toISOString() }),
        );
        continue;
      }
      audience = routed.audience;
      audienceEvidence = routed.evidence;
      const rejected = rejectedAudiences(companyKey);
      if (rejected === "taken" || rejected.has(audience.id)) {
        result.droppedDuplicate++;
        continue;
      }
      // The company's own key until a rejected row holds it, so an older build
      // still sees the company as worked (`companyQueueRows` reads them together).
      if (rejected.size > 0) dedupeKey = `${companyKey}@${audience.id}`;
      if (opts.maxCostUsd != null && result.costUsd >= opts.maxCostUsd) {
        result.halted = `max-cost cap (${opts.maxCostUsd})`;
        return result;
      }
    }
    const audienceFields = {
      ...(audience ? { audience: audience.id } : {}),
      ...(audienceEvidence ? { audienceEvidence } : {}),
    };
    const jobTitles = audience?.jobTitles ?? runTitles;
    if (
      audience &&
      (jobTitles.length > 0 || opts.teamPageFirstListed) &&
      ledger.getProductResearchCache(missKey(companyKey, jobTitles, audience), TITLE_MISS_TTL_MS)
    ) {
      result.droppedDuplicate++;
      continue;
    }

    // A company's own signal (an inline list's "named target account") wins.
    const signal = company.signal ?? source.signal;
    let verified: { status: "confirmed" | "unconfirmed"; url?: string } | null = null;
    if (source.verify) {
      const check = await verifySignal({ company: company.name, domain, verify: source.verify });
      result.costUsd += check.costUsd;
      if (check.verdict === "absent") {
        // The company's own subprocessor list leaves the vendor out: a
        // verdict on the company, recorded once like a role miss.
        result.droppedLowSignal = (result.droppedLowSignal ?? 0) + 1;
        persistRoleRejection({
          playName: PLAY_NAME,
          dedupeKey,
          payload: { company: company.name, signal, ...audienceFields },
          source: rowSource,
          kind: "signal",
          reason: `${check.url} lists subprocessors without ${source.verify.names.join(" / ")}`,
          dryRun: opts.dryRun,
        });
        continue;
      }
      verified =
        check.verdict === "confirmed"
          ? { status: "confirmed", ...(check.url ? { url: check.url } : {}) }
          : { status: "unconfirmed" };
    }

    const evidence = company.context ? `${signal}: ${company.context}` : signal;
    const found = await findOwner({
      opts: { ...opts, jobTitles },
      domain,
      companyName: company.name,
      evidence,
      icp: audience?.who ?? icp,
      isDup: (email) => isDuplicate({ playName: dedupeScope, dedupeKey, prospectEmail: email }),
      budgetUsd: opts.maxCostUsd == null ? null : opts.maxCostUsd - result.costUsd,
    });
    result.costUsd += found.costUsd;
    const contact = found.contact;
    if (!contact || !contact.ok) {
      const reason = contact ? contact.reason : found.noMatch ? "no-match" : "platform-error";
      if (jobTitles.length > 0 && DEAD_END_REASONS.has(reason)) {
        // Not a verdict on the company, so no rejected row, but the same
        // search would buy the same dead end: left alone like a title miss.
        ledger.setProductResearchCache(
          missKey(companyKey, jobTitles, audience),
          JSON.stringify({ domain, reason, at: new Date().toISOString() }),
        );
      }
      if (reason === "duplicate") result.droppedDuplicate++;
      else if (reason === "no-match") {
        // No one with a wanted title at this company today. Remembered for a
        // while, not rejected: a rejected row would keep the company out for
        // good on the strength of one search.
        result.droppedRole = (result.droppedRole ?? 0) + 1;
        ledger.setProductResearchCache(
          missKey(companyKey, jobTitles, audience),
          JSON.stringify({ domain, at: new Date().toISOString() }),
        );
      } else if (reason === "role" && isInferredPick(contact?.nameSource)) {
        // An inferred pick's rejection is about that person: left alone like a miss.
        result.droppedRole = (result.droppedRole ?? 0) + 1;
        ledger.setProductResearchCache(
          missKey(companyKey, jobTitles, audience),
          JSON.stringify({ domain, reason, at: new Date().toISOString() }),
        );
      } else if (reason === "role") {
        // A verdict on the company's best match, not a hiccup: record it once
        // so later runs move on down the list instead of paying for it again.
        result.droppedRole = (result.droppedRole ?? 0) + 1;
        persistRoleRejection({
          playName: PLAY_NAME,
          dedupeKey,
          payload: { company: company.name, signal, ...audienceFields },
          source: rowSource,
          reason: (contact && !contact.ok ? contact.detail : null) ?? "off-ICP role",
          dryRun: opts.dryRun,
        });
      } else result.droppedEnrichment++;
      continue;
    }

    const listContact = company.contacts
      .map((c) => c.name ?? (c.github ? `@${c.github}` : null))
      .filter((c): c is string => c !== null)
      .join(", ");
    const payload = {
      ...buildDesignPartnerLoiPayload({
        name: contact.fullName ?? company.name,
        email: contact.email ?? "",
        company: company.name,
        buyerType: route.buyerType,
        yourEdge,
        title: contact.title,
        linkedinUrl: contact.linkedinUrl,
        phone: contact.phone,
        icp: icpFields(contact),
      }),
      signal,
      ...(company.context ? { signalContext: company.context } : {}),
      ...(verified ? { signalVerified: verified.status } : {}),
      ...(verified?.url ? { signalEvidenceUrl: verified.url } : {}),
      ...(listContact ? { listContact: listContact.slice(0, CONTEXT_CHARS) } : {}),
      ...nameSourceFields(contact.nameSource),
      ...audienceFields,
      companyDomain: domain,
      launchUrl: `https://${domain}`,
      ...(source.url ? { sourceUrl: source.url } : {}),
    };
    const enqueue = (): number | null =>
      enqueueScoredTarget(ledger, {
        playName: route.playName,
        payload,
        dedupeKey,
        source: rowSource,
        notes: evidence.slice(0, 300),
        channel: contact.channel,
      });
    // Read again with the write: another run may have put the company in an
    // audience of its own while this one looked for the person.
    const id =
      dedupeKey === companyKey
        ? enqueue()
        : ledger.inTransaction(() => {
            const now = rejectedAudiences(companyKey);
            return now === "taken" || now.has(audience!.id) ? null : enqueue();
          });
    if (id != null) result.enqueued++;
    else result.droppedDuplicate++;
  }
  return result;
}
