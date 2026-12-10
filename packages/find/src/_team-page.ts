import { createHash } from "node:crypto";
import { getLedger, logEvent, webRead, type CallContext } from "@oneshot-gtm/core";
import { complete, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import { isCircuitOpen } from "./_breaker.ts";
import { skippedHeld } from "./_held.ts";
import { isOperatingTitle, isSupportingTitle, titleMatches } from "./_titles.ts";
import type { PersonCandidate } from "./_filter.ts";

/**
 * Website team-page fallback for a domain where the people index names no
 * one: small firms list their owner and managers on their own site. Only a
 * name and title written on the page is kept (docs/finders.md).
 */

/** Path segments (or link texts, as slugs) that mark a team page, most likely first. */
export const DEFAULT_TEAM_PAGE_PATHS = [
  "about",
  "about-us",
  "our-team",
  "team",
  "meet-the-team",
  "meet-the-doctors",
  "our-doctors",
  "leadership",
  "staff",
];

/** Team pages read per company, after the homepage. */
export const MAX_TEAM_PAGES = 2;
/** Page text sent to extraction: a team page that long is mostly something else. */
const MAX_PAGE_CHARS = 20_000;
/** Re-extract an unchanged page at most this often (the key also carries a content hash). */
const EXTRACT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Where a contact's name came from, when not from the people index. */
export interface NameSource {
  /** `-first-listed`: no title on the page says they run it; picked as its first practitioner. */
  kind: "website-team-page" | "website-team-page-first-listed";
  /** The page that names the person. */
  url: string;
  /** For the reviewer and writer: what about the person's role is inferred. */
  note?: string;
}

export interface TeamPagePerson {
  fullName: string;
  title: string;
  source: NameSource;
}

/**
 * `held`: a read's payment is unresolved. `incomplete`: a read was cut by the
 * budget or failed, or an extraction failed, so no person is not a verdict.
 */
export interface TeamPageLookup {
  person: TeamPagePerson | null;
  costUsd: number;
  held: boolean;
  incomplete: boolean;
}

export interface TeamPageOptions {
  /** Wanted titles, most wanted first: the person picked matches the earliest. */
  jobTitles?: string[];
  /** Only a `jobTitles` match is picked, never another title that runs the business. */
  strictTitles?: boolean;
  /**
   * The trigger's `teamPageFirstListed`: when no one matches, take the first
   * practitioner the page names (a dentist, an attorney), the role inferred.
   */
  firstListed?: boolean;
  /** The trigger's `teamPagePaths`; unset uses the defaults, `[]` turns the fallback off. */
  paths?: string[];
  /** Dollars left under the run's cap: no read starts once it is spent. */
  budgetUsd?: number | null;
}

/** The configured paths as slugs, the defaults when unset or not a list. */
export function teamPagePaths(value: unknown): string[] {
  if (!Array.isArray(value)) return DEFAULT_TEAM_PAGE_PATHS;
  return [
    ...new Set(
      value
        .filter((v): v is string => typeof v === "string")
        .map(slug)
        .filter(Boolean),
    ),
  ];
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .split("-")
    .filter(Boolean)
    .join("-");
}

function bareHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

const MARKDOWN_LINK = /\[([^\]]{0,200})\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

/**
 * Links on the homepage to the company's own team pages, best first: a link
 * whose last path segment or text is one of `paths`, ranked by that entry's
 * place in `paths`. Other hosts, the homepage itself and repeats are dropped.
 */
export function teamPageLinks(
  markdown: string,
  domain: string,
  paths: string[],
  max: number = MAX_TEAM_PAGES,
): string[] {
  const home = new URL(`https://${domain}/`);
  const found: Array<{ url: string; rank: number; order: number }> = [];
  const seen = new Set<string>();
  for (const match of markdown.matchAll(MARKDOWN_LINK)) {
    let url: URL;
    try {
      url = new URL(match[2]!, home);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || bareHost(url.hostname) !== bareHost(home.hostname))
      continue;
    url.hash = "";
    // A query can be what selects the page (`/?page=team`): kept. The homepage is not a team page.
    if (url.pathname === "/" && !url.search) continue;
    const segments = url.pathname.split("/").filter(Boolean);
    const last = slug((segments.at(-1) ?? "").replace(/\.(html?|php|aspx?)$/i, ""));
    const text = slug(match[1]!.replace(/!\[[^\]]*\]/g, ""));
    const rank = paths.findIndex((p) => (last !== "" && p === last) || p === text);
    const key = `${url.origin}${url.pathname.replace(/\/$/, "")}${url.search}`;
    if (rank === -1 || seen.has(key)) continue;
    seen.add(key);
    found.push({ url: url.toString(), rank, order: found.length });
  }
  return found
    .toSorted((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, max)
    .map((f) => f.url);
}

function normalize(text: string): string {
  return text
    .replace(/[*_`\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * The people one extraction returned, kept only when both the name and the
 * title are written on the page: the model may list, never compose.
 */
export function parseTeamPageExtract(
  raw: string,
  pageText: string,
): Array<{ name: string; title: string }> {
  const parsed = tryParseJsonObject<{ people?: unknown }>(raw, { people: [] });
  const list = Array.isArray(parsed.people) ? parsed.people : [];
  const page = normalize(pageText);
  const out: Array<{ name: string; title: string }> = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const name = typeof r["name"] === "string" ? r["name"].replace(/\s+/g, " ").trim() : "";
    const title = typeof r["title"] === "string" ? r["title"].replace(/\s+/g, " ").trim() : "";
    if (!name || !title) continue;
    if (!page.includes(normalize(name)) || !page.includes(normalize(title))) continue;
    out.push({ name, title });
  }
  return out;
}

const HONORIFIC = /^(?:dr|doctor|mr|mrs|ms|mx|prof)\.?\s+/i;
const CREDENTIAL = /^(?:[A-Z]{2,6}|Ph\.?D\.?|(?:[A-Z]\.){2,4})$/;

/**
 * The name to look an email up by: no honorific, no credentials after it
 * ("Dr. Jane Roe, DDS" is "Jane Roe"). Null unless a first and last name remain.
 */
export function lookupName(name: string): string | null {
  const head = name.replace(HONORIFIC, "").split(",")[0]!.trim();
  const words = head.split(/\s+/).filter(Boolean);
  while (words.length > 2 && CREDENTIAL.test(words.at(-1)!)) words.pop();
  return words.length >= 2 ? words.join(" ") : null;
}

/**
 * The people worth writing to, best first: a title matching an earlier
 * `jobTitles` entry, then (unless `strict`) anyone whose title says they run
 * the business. Everyone else (a hygienist, an assistant to the owner) is dropped.
 */
export function rankTeamPeople<T extends { title: string }>(
  people: T[],
  jobTitles: string[],
  strict = false,
): T[] {
  const rank = (p: T): number => {
    if (isSupportingTitle(p.title)) return -1;
    const i = jobTitles.findIndex((wanted) => titleMatches(p.title, wanted));
    if (i !== -1) return i;
    return !strict && isOperatingTitle(p.title) ? jobTitles.length : -1;
  };
  return people
    .map((p, i) => ({ p, i, r: rank(p) }))
    .filter((x) => x.r !== -1)
    .toSorted((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.p);
}

/** A licensed practitioner or principal: the people who usually own a small practice. */
const PRACTITIONER_TITLE =
  /\b(?:doctor|dentist|\w+odontist|physician|surgeon|veterinarian|optometrist|ophthalmologist|chiropractor|podiatrist|pharmacist|psychologist|audiologist|attorney|lawyer|solicitor|accountant|cpa|architect|principal)\b/i;
// Case-sensitive, so a surname such as "Do" is not read as a credential.
const PRACTITIONER_CREDENTIAL =
  /(?:^|[,\s])\s*(?:D\.?D\.?S|D\.?M\.?D|M\.?D|D\.?O|DVM|VMD|O\.?D|D\.?C|DPM|PharmD|PsyD|AuD|J\.?D|Esq|CPA)\.?(?=[,\s]|$)/;

/** A practitioner by the page's title for them, their credentials, or a "Dr." before the name. */
export function isPractitioner(name: string, title: string): boolean {
  if (isSupportingTitle(title) || /\b(?:assistant|hygienist|technician|coordinator)\b/i.test(title))
    return false;
  return (
    PRACTITIONER_TITLE.test(title) ||
    PRACTITIONER_CREDENTIAL.test(title) ||
    /^dr\.?\s/i.test(name) ||
    PRACTITIONER_CREDENTIAL.test(name)
  );
}

/** A first-listed pick: its role is inferred, so a role rejection is about the pick, not the business. */
export function isInferredPick(source: NameSource | null | undefined): boolean {
  return source?.kind === "website-team-page-first-listed";
}

/**
 * The person as the person gate should judge them: a first-listed pick passes
 * on the trigger's say-so (affinity), with the inference in the evidence.
 */
export function gatePerson(person: PersonCandidate, source: NameSource | null): PersonCandidate {
  if (!source || !isInferredPick(source)) return person;
  return {
    ...person,
    affinity: true,
    evidence: [person.evidence, source.note].filter(Boolean).join(" — "),
  };
}

/** The people one team page names, cached by URL and content hash. */
async function extractTeamPeople(
  url: string,
  markdown: string,
): Promise<Array<{ name: string; title: string }>> {
  const page = markdown.slice(0, MAX_PAGE_CHARS);
  const hash = createHash("sha256").update(page).digest("hex").slice(0, 16);
  const cacheKey = `team-page:${url}:${hash}`;
  const ledger = getLedger();
  const cached = ledger.getProductResearchCache(cacheKey, EXTRACT_CACHE_TTL_MS);
  if (cached) return parseTeamPageExtract(cached, page);
  const llm = await complete({
    messages: [
      { role: "system", content: loadPrompt("team-page-extract") },
      { role: "user", content: JSON.stringify({ url, markdown: page }) },
    ],
    temperature: 0,
    maxTokens: 2000,
  });
  // Unreadable output is a failed extraction (not "no one named"): never cached.
  const parsed = tryParseJsonObject<{ people?: unknown }>(llm.content, {});
  if (!Array.isArray(parsed.people)) throw new Error("team-page extraction: malformed reply");
  const people = parseTeamPageExtract(llm.content, page);
  ledger.setProductResearchCache(cacheKey, JSON.stringify({ people }));
  return people;
}

/**
 * The best-ranked person a company's own team pages name, for a domain where
 * the people index named no one. `held`: a read's payment is unresolved, so
 * this candidate is skipped (`skippedHeld` decides, and throws to stop the
 * run when the hold rules say so). Any other failure is logged and comes back
 * as no person, which leaves the caller's skip as it was.
 */
export async function findTeamPageContact(args: {
  playName: string;
  domain: string;
  options?: TeamPageOptions;
  onCost?: (costUsd: number) => void;
  assertActive?: () => void;
}): Promise<TeamPageLookup> {
  const { playName, domain } = args;
  const paths = teamPagePaths(args.options?.paths);
  const jobTitles = (args.options?.jobTitles ?? []).map((t) => t.trim()).filter(Boolean);
  const budgetUsd = args.options?.budgetUsd ?? null;
  const ctx: CallContext = { playName, memo: "website team page" };
  let costUsd = 0;
  let pagesRead = 0;
  let incomplete = false;
  const none = (held = false): TeamPageLookup => ({ person: null, costUsd, held, incomplete });
  const report = (outcome: string, extra: Record<string, unknown> = {}) =>
    logEvent(
      "finder.team_page",
      { name: playName, domain, outcome, pages: pagesRead, costUsd, ...extra },
      "info",
    );
  if (paths.length === 0) return none();
  if (isCircuitOpen()) {
    incomplete = true;
    report("breaker-open");
    return none();
  }

  /** One page's markdown; "held" for an unresolved payment, null on a failed or skipped read. */
  const read = async (url: string): Promise<string | "held" | null> => {
    if (budgetUsd != null && costUsd >= budgetUsd) {
      incomplete = true;
      return null;
    }
    args.assertActive?.();
    try {
      const page = await webRead({ url }, ctx);
      const cost = page.result.cost ?? 0;
      costUsd += cost;
      args.onCost?.(cost);
      pagesRead++;
      return page.result.markdown ?? "";
    } catch (err) {
      if (skippedHeld(ctx, "team_page_read", err)) return "held";
      incomplete = true;
      logEvent(
        "error.swallowed",
        {
          kind: `${playName}.team_page_read`,
          message_120: ((err as Error)?.message ?? "").slice(0, 120),
        },
        "warn",
      );
      return null;
    }
  };

  const home = await read(`https://${domain}/`);
  if (home === "held") {
    report("held");
    return none(true);
  }
  if (home === null) {
    report("no-homepage");
    return none();
  }
  const links = teamPageLinks(home, domain, paths);
  if (links.length === 0) {
    report("no-team-page");
    return none();
  }

  const people: Array<{ name: string; title: string; url: string }> = [];
  for (const url of links) {
    const page = await read(url);
    if (page === "held") {
      report("held");
      return none(true);
    }
    if (!page) continue;
    try {
      for (const p of await extractTeamPeople(url, page)) people.push({ ...p, url });
    } catch (err) {
      incomplete = true;
      logEvent(
        "error.swallowed",
        {
          kind: `${playName}.team_page_extract`,
          message_120: ((err as Error)?.message ?? "").slice(0, 120),
        },
        "warn",
      );
    }
  }
  const named = people.flatMap((p) => {
    const fullName = lookupName(p.name);
    return fullName ? [{ ...p, fullName }] : [];
  });
  const best = rankTeamPeople(named, jobTitles, args.options?.strictTitles === true)[0];
  const firstListed = args.options?.firstListed === true;
  // An owner the page names outranks an inferred pick, strict titles or not.
  const owner = !best && firstListed ? rankTeamPeople(named, jobTitles)[0] : undefined;
  // A page left unread may name the owner: no inferred pick from part of the site.
  const first =
    best || owner || !firstListed || incomplete
      ? undefined
      : named.find((p) => isPractitioner(p.name, p.title));
  const ranked = best ?? owner;
  if (!ranked && !first) {
    report("no-person", { named: people.length });
    return none();
  }
  const pick = (ranked ?? first)!;
  report(ranked ? "found" : "first-listed", { named: people.length });
  return {
    person: {
      fullName: pick.fullName,
      title: pick.title,
      source: ranked
        ? { kind: "website-team-page", url: pick.url }
        : {
            kind: "website-team-page-first-listed",
            url: pick.url,
            // The title is page text: kept short and quoted, as data.
            note: `Listed first among the practitioners on their own team page as "${pick.title.slice(0, 60)}". The page does not say they own or run the business: that is inferred.`,
          },
    },
    costUsd,
    held: false,
    incomplete: false,
  };
}

/** The payload fields saying where the row's name came from; empty when from the people index. */
export function nameSourceFields(source: NameSource | null | undefined): {
  nameSource?: NameSource["kind"];
  nameSourceUrl?: string;
  nameSourceNote?: string;
  icpAffinity?: true;
} {
  if (!source) return {};
  return {
    nameSource: source.kind,
    nameSourceUrl: source.url,
    ...(source.note ? { nameSourceNote: source.note } : {}),
    // Later re-judging (person research) keeps the gate's affinity reading.
    ...(source.kind === "website-team-page-first-listed" ? { icpAffinity: true as const } : {}),
  };
}
