/**
 * Whether a job title names another employer than the company on the row
 * ("Controller at Cedar Craft" for someone found at Lumo). The title may be
 * stale or the person may have moved: the founder decides. Unsure is never a
 * conflict.
 */
import { bareDomain } from "./config.ts";
import {
  companyTokens,
  type ContactIdentity,
  identityValues,
  mergeContactIdentities,
  queuePayloadIdentity,
} from "./do-not-contact.ts";
import { isFreemailDomain } from "./freemail.ts";
import { safeParseJsonRecord } from "./json.ts";

/** Words many unrelated companies share: they neither prove nor rule out a match. */
const GENERIC_WORDS = new Set(
  (
    "and of for group holding holdings partners associates enterprises industries international " +
    "global worldwide national american america us usa united first new north south east west " +
    "northern southern eastern western regional community " +
    "sa sas srl ag bv ab oy pty nv kg pte fcu cu credit union bank banking financial finance " +
    "capital investments insurance trust services service solutions systems technology " +
    "technologies tech software labs digital media consulting management resources supply " +
    "products manufacturing machinery equipment construction building contractors heating cooling " +
    "plumbing hvac electric electrical roofing mechanical energy foods food logistics transport " +
    "transportation health healthcare medical dental care clinic hospital pharmacy school " +
    "university college foundation center centre properties realty hotel hotels restaurant " +
    "restaurants"
  ).split(" "),
);

/** What follows "at" without naming an employer. */
const NOT_AN_EMPLOYER =
  /^(?:(?:law|large|scale|heart|home|night|work|corporate|headquarters|hq)$|(?:stealth|self|freelance|various|multiple|several|confidential|undisclosed|store|location|branch|plant)\b)/i;
/** A role held beside a job, or one that ended: its company says nothing about where they work now. */
const NOT_THE_JOB =
  /\b(?:ex|former|formerly|previously|past|retired|advis[eo]r|board|trustee|mentor|volunteer|investor|angel|fellow|speaker|adjunct|lecturer|student|alum(?:ni|na|nus)?)\b/i;

/** "(former)" after a name: the job there has ended. */
const ENDED = /[([]\s?(?:ex|former|formerly|previous|previously|past|retired|until)\b/i;

const SCRIPTS = ["Latin", "Cyrillic", "Greek", "Han", "Hiragana", "Katakana", "Hangul"]
  .concat("Arabic", "Hebrew", "Devanagari", "Bengali", "Thai", "Armenian", "Georgian")
  .map((script) => new RegExp(`\\p{Script=${script}}`, "u"));

/** The names are written in no common script (one this list lacks counts as none). */
const noSharedScript = (a: string, b: string): boolean =>
  !SCRIPTS.some((script) => script.test(a) && script.test(b));

/** `text` without the punctuation it ends on. */
function trimPunctuation(text: string): string {
  let end = text.length;
  while (end > 0 && " ,.:".includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

const fold = (value: string): string =>
  value
    // Before NFKD, which spells ™ out as "TM".
    .replace(/[®™©℠'’]/g, "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "");

const tokensOf = (name: string): string[] => companyTokens(fold(name));

/** The words that tell one company from another; all of them when every word is generic. */
function distinctive(tokens: string[]): string[] {
  const own = tokens.filter((t) => !GENERIC_WORDS.has(t));
  return own.length > 0 ? own : tokens;
}

/** The name's one distinctive word when it is written as an acronym. */
function acronymOf(name: string, own: string[]): string | null {
  const [word] = own;
  if (own.length !== 1 || !word || word.length < 2 || word.length > 8) return null;
  return fold(name).includes(word.toUpperCase()) ? word : null;
}

/** An acronym could stand for a name that starts with its letter and has the rest in order. */
function couldAbbreviate(acronym: string | null, compact: string): boolean {
  if (!acronym || compact[0] !== acronym[0]) return false;
  let at = 0;
  for (const letter of acronym) {
    at = compact.indexOf(letter, at) + 1;
    if (at === 0) return false;
  }
  return true;
}

/** `word` is a visible part of the joined name: anywhere when long, at the start when short. */
const partOf = (word: string, compact: string): boolean =>
  word.length >= 5 ? compact.includes(word) : word.length >= 3 && compact.startsWith(word);

/** False only when the two names clearly name different companies. */
function maySameCompany(a: string, b: string): boolean {
  const ta = tokensOf(a);
  const tb = tokensOf(b);
  if (ta.length === 0 || tb.length === 0) return true;
  // Another script is a translation or a transliteration as often as another firm.
  const ca = ta.join("");
  const cb = tb.join("");
  if (noSharedScript(ca, cb)) return true;
  const oa = distinctive(ta);
  const ob = distinctive(tb);
  return (
    ca === cb ||
    oa.some((t) => tb.includes(t) || partOf(t, cb)) ||
    ob.some((t) => ta.includes(t) || partOf(t, ca)) ||
    partOf(oa.join(""), ob.join("")) ||
    partOf(ob.join(""), oa.join("")) ||
    couldAbbreviate(acronymOf(a, oa), cb) ||
    couldAbbreviate(acronymOf(b, ob), ca)
  );
}

/**
 * The employers a title names after " at " or " @ ", in order. A tagline
 * after "|" is not part of the name, and side roles and past jobs are left
 * out, as is anything that does not start like a name ("at scale").
 */
export function titleEmployers(title: string | null | undefined): string[] {
  const out: string[] = [];
  for (const segment of (title ?? "").split(/[|·•;\n]|\s[-–—/]\s/)) {
    const [role = "", ...rest] = segment.replace(/\s+/g, " ").split(/\sat\s|(?:^|\s)@\s?/i);
    // "CFO, Advisor at X": the last role is the one held there.
    if (NOT_THE_JOB.test(role.slice(role.lastIndexOf(",") + 1))) continue;
    for (const part of rest) {
      if (ENDED.test(part)) continue;
      const name = trimPunctuation(
        part
          .split(/[([]/)[0]!
          .trim()
          .replace(/^the\s/i, ""),
      );
      if (/^[\p{Lu}\p{Lo}\p{N}]/u.test(name) && !NOT_AN_EMPLOYER.test(name)) out.push(name);
    }
  }
  return out;
}

export interface TitleCompanyConflict {
  /** The employer the title names. */
  employer: string;
  /** The company on the row. */
  company: string;
}

/**
 * The conflict between a title and the company it is stored with, or null.
 * Every employer the title names must clearly be another company than every
 * name known for this one: `companies`, and the label of each of `domains`
 * (a site or work email). A title that mentions the company anywhere is none.
 */
export function titleCompanyConflict(
  title: string | null | undefined,
  companies: string | null | undefined | readonly string[],
  domains: readonly string[] = [],
): TitleCompanyConflict | null {
  const names = (typeof companies === "string" ? [companies] : (companies ?? [])).filter(
    (name) => tokensOf(name).length > 0 && !NOT_AN_EMPLOYER.test(name.trim()),
  );
  const [company] = names;
  const employers = titleEmployers(title);
  const [employer] = employers;
  if (!company || !employer) return null;
  const said = new Set(tokensOf(title ?? ""));
  if (names.some((name) => distinctive(tokensOf(name)).every((t) => said.has(t)))) return null;
  const labels = domains
    .map(bareDomain)
    .filter((host): host is string => !!host && !isFreemailDomain(host))
    .flatMap((host) => host.split(".").slice(0, -1))
    .filter((label) => label.length >= 3 && !/^(?:com|org|net|mail)$/.test(label))
    // A short label is read as an acronym.
    .map((label) => (label.length <= 6 ? label.toUpperCase() : label));
  const known = [...names, ...labels];
  if (employers.some((e) => known.some((name) => maySameCompany(e, name)))) return null;
  return { employer, company: company.trim() };
}

/** What the founder approved: this title at this company. Either changing is checked again. */
export function titleCompanyKey(title: string, company: string): string {
  return `${title} @ ${company}`.toLowerCase().replace(/\s+/g, " ").trim();
}

/** A prospect in a cadence, as `titleCompanyHold` judges them. */
export interface TitleHoldPerson {
  title?: string | null;
  company?: string | null;
  email?: string | null;
  dossier_json?: string | null;
}

const recordOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** When a person-research record was made, in ms; 0 when there is none. */
const researchedAt = (research: unknown): number =>
  Date.parse(String(recordOf(research)["researchedAt"])) || 0;

const sameName = (a: string, b: string): boolean => tokensOf(a).join("") === tokensOf(b).join("");

/**
 * The conflict holding a payload's sends, unless `titleCompanyApproved`.
 * With `person` (a prospect in a cadence) the later source is judged: the
 * prospect when its research is newer than the row's, else the row, since a
 * first touch never overwrites a prospect stored before it. The row's names and
 * domains count only for the row's company, the prospect's address only when it
 * is the prospect's too: neither vouches for an employer they left.
 */
export function titleCompanyHold(
  payload: unknown,
  person?: TitleHoldPerson,
): (TitleCompanyConflict & { key: string }) | null {
  const p = recordOf(payload);
  const row = queuePayloadIdentity(p);
  const [rowCompany] = identityValues(row.company);
  const prospectIsNewer =
    researchedAt(safeParseJsonRecord(person?.dossier_json ?? "")?.["person"]) >
    researchedAt(p["personResearch"]);
  const pick = (stored: unknown, sent: unknown): unknown =>
    prospectIsNewer ? stored || sent : sent || stored;
  const title = pick(person?.title, p["title"]);
  const company = pick(person?.company, rowCompany);
  if (typeof title !== "string" || typeof company !== "string") return null;
  const own = person?.company && sameName(company, person.company) ? person.email : null;
  const known: ContactIdentity =
    !rowCompany || sameName(company, rowCompany)
      ? mergeContactIdentities({ company, email: own }, row)
      : { company };
  const conflict = titleCompanyConflict(title, identityValues(known.company), [
    ...identityValues(known.email),
    ...identityValues(known.domain),
    ...identityValues(known.website),
  ]);
  if (!conflict) return null;
  const key = titleCompanyKey(title, conflict.company);
  return p["titleCompanyApproved"] === key ? null : { ...conflict, key };
}

/** Both employers in one sentence, for notes, holds and refusals. */
export function describeTitleConflict(conflict: TitleCompanyConflict): string {
  return `the title names ${conflict.employer}, but the company is ${conflict.company}`;
}

const NOTE_PREFIX = "check employer: ";

/** The queue note of a row held for its title, on its own line after the finder's. */
export function withTitleConflictNote(
  notes: string | null | undefined,
  conflict: TitleCompanyConflict | null,
): string | null {
  if (!conflict) return notes ?? null;
  return [notes, `${NOTE_PREFIX}${describeTitleConflict(conflict)}`].filter(Boolean).join("\n");
}

/** The notes without that line: it is for the founder, never for a draft. */
export function withoutTitleConflictNote(notes: string): string {
  return notes
    .split("\n")
    .filter((line) => !line.startsWith(NOTE_PREFIX))
    .join("\n");
}
