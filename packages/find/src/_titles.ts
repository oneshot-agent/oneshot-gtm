/**
 * Matching a person's job title against a wanted `jobTitles` entry, shared
 * by the finders that pick a person at a company domain by title.
 */

/** Long forms and rank prefixes written as the short word people put in a `jobTitles` entry. */
const TITLE_ALIASES: Array<[RegExp, string]> = [
  [/\b(?:senior|executive|assistant|associate) vice president\b/g, "vp"],
  [/\bvice president\b/g, "vp"],
  [/\b(?:svp|evp|avp)\b/g, "vp"],
  [/\bartificial intelligence\b/g, "ai"],
  [/\bmachine learning\b/g, "ml"],
  [/\bchief technology officer\b/g, "cto"],
  [/\bchief information officer\b/g, "cio"],
  [/\bchief executive officer\b/g, "ceo"],
];
const TITLE_FILLER = new Set(["of", "the", "and", "for", "at", "in"]);

/** A title as whole lowercase words, aliases folded in and filler words dropped. */
export function titleWords(title: string): string[] {
  let text = title.toLowerCase();
  for (const [pattern, short] of TITLE_ALIASES) text = text.replace(pattern, short);
  return text.split(/[^a-z0-9]+/).filter((w) => w && !TITLE_FILLER.has(w));
}

/**
 * Does `title` carry every word of the wanted title, as whole words? Whole
 * words because a substring test calls a Director a CTO (dire-cto-r) and a
 * Head of Retail a Head of AI (ret-ai-l).
 */
export function titleMatches(title: string | null | undefined, wanted: string): boolean {
  const want = titleWords(wanted);
  if (want.length === 0) return false;
  const have = new Set(titleWords(title ?? ""));
  return want.every((w) => have.has(w));
}

/**
 * Titles that run a business, in any trade: owners, founders, partners,
 * C-level, presidents, directors, heads, VPs, managers, administrators and
 * operations roles. The local engine writes only to someone with one of
 * these or a configured `jobTitles` match, never to whoever else the domain
 * lists, because the person gate rejects those after a paid email lookup.
 */
const OPERATING_TITLE =
  /\b(owner|co-?owner|proprietor|founder|co-?founder|partner|principal|president|chief|ceo|coo|cfo|cto|cio|cmo|cro|managing director|general manager|manager|director|head of|vp|vice president|administrator|operations)\b/i;

/** Does `title` name someone who runs the business (see `OPERATING_TITLE`)? */
export function isOperatingTitle(title: string | null | undefined): boolean {
  if (typeof title !== "string") return false;
  if (isSupportingTitle(title)) return false;
  let normalized = title.toLowerCase();
  for (const [pattern, short] of TITLE_ALIASES) normalized = normalized.replace(pattern, short);
  return OPERATING_TITLE.test(normalized);
}

/** A support role referring to a leader is not the leader's own title. */
export function isSupportingTitle(title: string | null | undefined): boolean {
  if (typeof title !== "string") return false;
  if (/\b(?:executive|personal)\s+assistant\b/i.test(title)) return true;
  if (/\b(?:assistant|advisor|adviser|secretary)\s+(?:to|for)\b/i.test(title)) return true;
  const reference = /\bsupport\s+(?:to|for)\s+(?:the\s+)?(.+)/i.exec(title)?.[1];
  if (!reference) return false;
  // "Support for Enterprise Accounts" describes a function, not a leader.
  return /^(?:(?:senior|executive|assistant|associate)\s+)?(?:owner|founder|president|chief|ceo|coo|cfo|cto|cio|cmo|cro|director|head|[sea]?vp|vice president|general manager|managing director)\b/i.test(
    reference,
  );
}
