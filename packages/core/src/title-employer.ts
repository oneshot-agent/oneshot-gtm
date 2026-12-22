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
  if (/[a-z]/.test(ta.join("")) !== /[a-z]/.test(tb.join(""))) return true;
  const oa = distinctive(ta);
  const ob = distinctive(tb);
  const ca = ta.join("");
  const cb = tb.join("");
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
    const [role = "", ...rest] = segment.split(/\sat\s|(?:^|\s)@\s?/i);
    // "CFO, Advisor at X": the last role is the one held there.
    if (NOT_THE_JOB.test(role.slice(role.lastIndexOf(",") + 1))) continue;
    for (const part of rest) {
      const name = part
        .split("(")[0]!
        .trim()
        .replace(/^the\s/i, "")
        .replace(/[\s,.:]+$/, "");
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

/**
 * The conflict holding a queue payload's sends: its title names another
 * employer than its company, and the founder has not approved the pair
 * (`titleCompanyApproved`). Read from the payload each time, so research that
 * corrects the title or the company clears it.
 *
 * `person` is a prospect already in a cadence: its stored title and company
 * are judged, with the payload (the row it came from) for the company's other
 * names and the approval.
 */
export function titleCompanyHold(
  payload: unknown,
  person?: { title?: string | null; company?: string | null; email?: string | null },
): (TitleCompanyConflict & { key: string }) | null {
  const p =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const title = person ? person.title : p["title"];
  if (typeof title !== "string") return null;
  const stored: ContactIdentity = person ? { email: person.email, company: person.company } : {};
  const known = mergeContactIdentities(stored, queuePayloadIdentity(p));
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
