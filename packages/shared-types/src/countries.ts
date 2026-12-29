export type CountrySource = "profile" | "company";

export interface CountriesConfig {
  first?: string[];
  skip?: string[];
}

export interface ResolvedCountry {
  country: string | null;
  source: CountrySource | null;
}

const EXCLUDED_REGION_CODES = new Set([
  "AC",
  "AN",
  "BU",
  "CP",
  "CQ",
  "CS",
  "DD",
  "DG",
  "EA",
  "EU",
  "EZ",
  "FX",
  "IC",
  "NT",
  "QO",
  "SU",
  "TA",
  "TP",
  "UK",
  "UN",
  "XA",
  "XB",
  "YD",
  "YU",
  "ZR",
  "ZZ",
]);

const COUNTRY_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["us", "US"],
  ["u.s.", "US"],
  ["u.s", "US"],
  ["usa", "US"],
  ["u.s.a.", "US"],
  ["u.s.a", "US"],
  ["united states", "US"],
  ["united states of america", "US"],
  ["uk", "GB"],
  ["u.k.", "GB"],
  ["u.k", "GB"],
  ["united kingdom", "GB"],
  ["great britain", "GB"],
  ["britain", "GB"],
  ["england", "GB"],
  ["scotland", "GB"],
  ["wales", "GB"],
  ["northern ireland", "GB"],
  ["uae", "AE"],
  ["u.a.e.", "AE"],
  ["u.a.e", "AE"],
  ["the netherlands", "NL"],
  ["holland", "NL"],
  ["czech republic", "CZ"],
  ["czechia", "CZ"],
  ["turkey", "TR"],
  ["turkiye", "TR"],
  ["russia", "RU"],
  ["russian federation", "RU"],
  ["south korea", "KR"],
  ["republic of korea", "KR"],
  ["korea, republic of", "KR"],
  ["north korea", "KP"],
  ["vietnam", "VN"],
  ["viet nam", "VN"],
  ["taiwan", "TW"],
  ["hong kong", "HK"],
  ["macau", "MO"],
  ["macao", "MO"],
  ["ivory coast", "CI"],
  ["cote d'ivoire", "CI"],
  ["burma", "MM"],
  ["myanmar", "MM"],
  ["macedonia", "MK"],
  ["north macedonia", "MK"],
  ["swaziland", "SZ"],
  ["eswatini", "SZ"],
  ["cape verde", "CV"],
  ["cabo verde", "CV"],
  ["east timor", "TL"],
  ["timor-leste", "TL"],
  ["palestine", "PS"],
  ["state of palestine", "PS"],
  ["democratic republic of the congo", "CD"],
  ["dr congo", "CD"],
  ["drc", "CD"],
  ["republic of the congo", "CG"],
  ["the bahamas", "BS"],
  ["the gambia", "GM"],
  ["the philippines", "PH"],
  ["republic of ireland", "IE"],
  ["republic of south africa", "ZA"],
  ["kingdom of saudi arabia", "SA"],
  ["syria", "SY"],
  ["iran", "IR"],
  ["laos", "LA"],
  ["brunei", "BN"],
  ["bolivia", "BO"],
  ["venezuela", "VE"],
  ["tanzania", "TZ"],
  ["moldova", "MD"],
  ["micronesia", "FM"],
  ["bosnia and herzegovina", "BA"],
  ["trinidad and tobago", "TT"],
  ["antigua and barbuda", "AG"],
  ["saint kitts and nevis", "KN"],
  ["saint lucia", "LC"],
  ["saint vincent and the grenadines", "VC"],
  ["sao tome and principe", "ST"],
  ["turks and caicos islands", "TC"],
];

// Sub-national region names that contain a country name as a whole word,
// so free-text matching does not mistake "New Mexico" for Mexico or
// "New South Wales" for Wales.
const SUBNATIONAL_EXCLUSIONS: ReadonlyArray<RegExp> = [
  /\bnew\s+mexico\b/gi,
  /\bnew\s+jersey\b/gi,
  /\bnew\s+england\b/gi,
  /\bnew\s+south\s+wales\b/gi,
  /\bwest\s+jordan\b/gi,
  /\bsouth\s+jordan\b/gi,
  /\bbritish\s+columbia\b/gi,
];

const UNAMBIGUOUS_FREE_TEXT_ABBREVS = new Map<string, string>([
  ["usa", "US"],
  ["u.s.a.", "US"],
  ["u.s.a", "US"],
  ["u.s.", "US"],
  ["u.s", "US"],
  ["uk", "GB"],
  ["u.k.", "GB"],
  ["u.k", "GB"],
  ["uae", "AE"],
  ["u.a.e.", "AE"],
  ["u.a.e", "AE"],
]);

function foldKey(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CountryTables {
  codes: Set<string>;
  displayNames: Map<string, string>;
  byName: Map<string, string>;
  freeTextPatterns: Array<{ code: string; rx: RegExp }>;
}

let tablesCache: CountryTables | null = null;

function buildTables(): CountryTables {
  if (tablesCache) return tablesCache;
  const display = new Intl.DisplayNames(["en"], { type: "region" });
  const codes = new Set<string>();
  const displayNames = new Map<string, string>();
  const byName = new Map<string, string>();

  const registerName = (name: string, code: string) => {
    const key = foldKey(name);
    if (!key) return;
    if (!byName.has(key)) byName.set(key, code);
  };

  for (let a = 65; a <= 90; a++) {
    for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      if (EXCLUDED_REGION_CODES.has(code)) continue;
      const label = display.of(code);
      if (!label || label === code || /^unknown region$/i.test(label)) continue;
      codes.add(code);
      displayNames.set(code, label);
      registerName(label, code);
      if (label.includes("&")) registerName(label.replace(/&/g, "and"), code);
      if (label.startsWith("St. ")) registerName(`Saint ${label.slice(4)}`, code);
      if (label.includes(" (")) {
        const before = label.split(" (")[0]?.trim();
        if (before) registerName(before, code);
      }
      if (label.endsWith(" SAR China")) {
        registerName(label.slice(0, -" SAR China".length), code);
      }
    }
  }

  for (const [alias, code] of COUNTRY_ALIASES) {
    if (codes.has(code)) byName.set(foldKey(alias), code);
  }

  // Whole-word fallback patterns for multi-word segments (e.g. "Austin TX United States").
  // Two-letter codes other than uppercase US and UK/USA/UAE are excluded so US state codes
  // ("CA", "DE", "IN") and substrings ("Houston" / "US") never match.
  const patternEntries: Array<{ text: string; code: string; caseSensitive?: boolean }> = [];
  for (const [name, code] of byName) {
    if (name.length <= 2 && name !== "uk") continue;
    if (name === "u.s" || name === "u.s." || name === "us") continue;
    // Constituent UK nations and "georgia" are only matched as whole segments,
    // never as embedded words in a multi-word free-text segment.
    if (
      name === "england" ||
      name === "scotland" ||
      name === "wales" ||
      name === "georgia" ||
      name === "jersey" ||
      name === "jordan" ||
      name === "guinea"
    ) {
      continue;
    }
    patternEntries.push({ text: name, code });
  }
  patternEntries.push({ text: "US", code: "US", caseSensitive: true });
  patternEntries.push({ text: "U.S.", code: "US", caseSensitive: true });
  patternEntries.push({ text: "U.S", code: "US", caseSensitive: true });

  patternEntries.sort((a, b) => b.text.length - a.text.length);
  const freeTextPatterns = patternEntries.map(({ text, code, caseSensitive }) => ({
    code,
    rx: new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(text)}(?![a-zA-Z0-9])`, caseSensitive ? "" : "i"),
  }));

  tablesCache = { codes, displayNames, byName, freeTextPatterns };
  return tablesCache;
}

/** Parse a standalone country entry (ISO-2 code or country name/alias) into a canonical ISO-2 code. */
export function parseCountryEntry(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const { codes, byName } = buildTables();
  const upper = trimmed.toUpperCase();
  if (upper === "UK") return "GB";
  if (upper.length === 2 && codes.has(upper)) return upper;
  return byName.get(foldKey(trimmed)) ?? null;
}

/** Human-readable country name for a canonical ISO-2 code, or `"unknown"` when absent. */
export function countryDisplayName(code: string | null | undefined): string {
  if (!code) return "unknown";
  const normalized = parseCountryEntry(code);
  if (!normalized) return "unknown";
  return buildTables().displayNames.get(normalized) ?? normalized;
}

/**
 * Extract a canonical ISO-2 country code from free-text location strings such as
 * `"Austin, Texas, United States"`. Matches whole country names/segments only
 * (never substrings like `"US"` inside `"Houston"`, and never ambiguous 2-letter
 * state codes like `"CA"` or `"DE"`). Returns `null` when unknown.
 */
export function countryFromLocation(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const { byName, freeTextPatterns } = buildTables();
  const segments = trimmed
    .split(/[,;|·/()]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  // Check rightmost segments first: addresses list City, State/Region, Country.
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    const cleaned = seg.replace(/^[^a-zA-Z0-9\p{L}]+|[^a-zA-Z0-9\p{L}.]+$/gu, "").trim();
    if (!cleaned) continue;
    const folded = foldKey(cleaned);
    if (!folded) continue;
    if (folded === "us" && /^[a-z]+$/.test(cleaned) && segments.length === 1) {
      // Lowercase standalone "us" in free text could be the English pronoun.
      continue;
    }
    const abbrev = UNAMBIGUOUS_FREE_TEXT_ABBREVS.get(folded);
    if (abbrev) return abbrev;
    if (folded === "us") return "US";
    const exact = byName.get(folded);
    if (exact) {
      // Guard "Atlanta, Georgia" (two-segment US state with no country) only if
      // another segment didn't already resolve; whole segment "Georgia" on its own
      // or "Tbilisi, Georgia" still resolves to GE.
      return exact;
    }
  }

  // Fallback: whole-word country match inside a multi-word segment such as
  // "Remote - United States" or "San Francisco CA USA", scanning right-to-left.
  for (let i = segments.length - 1; i >= 0; i--) {
    let seg = segments[i]!;
    for (const excl of SUBNATIONAL_EXCLUSIONS) seg = seg.replace(excl, " ");
    const foldedSeg = seg
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!foldedSeg) continue;
    for (const { code, rx } of freeTextPatterns) {
      if (rx.test(foldedSeg)) return code;
    }
  }

  return null;
}

/**
 * Resolve a person's country and its source: person profile first, then company.
 * Unknown returns `{ country: null, source: null }`.
 */
export function resolveCountryFromRecord(input: {
  profileCountry?: unknown;
  profileLocation?: unknown;
  companyCountry?: unknown;
  companyLocation?: unknown;
}): ResolvedCountry {
  const fromProfile =
    parseCountryEntry(input.profileCountry) ?? countryFromLocation(input.profileLocation);
  if (fromProfile) return { country: fromProfile, source: "profile" };
  const fromCompany =
    parseCountryEntry(input.companyCountry) ?? countryFromLocation(input.companyLocation);
  if (fromCompany) return { country: fromCompany, source: "company" };
  return { country: null, source: null };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readAddressCountry(value: unknown): string | null {
  const rec = asRecord(value);
  if (!rec) return null;
  return parseCountryEntry(rec["address_country"]) ?? parseCountryEntry(rec["country"]);
}

/**
 * Resolve country + source from any queue-row payload shape (explicit country,
 * personResearch dossier, profile location, or company location/address).
 * Person profile always takes precedence over company location.
 */
export function resolveCountryFromPayload(payload: unknown): ResolvedCountry {
  const p = asRecord(payload);
  if (!p) return { country: null, source: null };

  const explicitCountry = parseCountryEntry(p["country"]);
  const explicitSource =
    p["countrySource"] === "profile" || p["countrySource"] === "company"
      ? (p["countrySource"] as CountrySource)
      : null;

  const research = asRecord(p["personResearch"]);
  const researchCompany = asRecord(research?.["company"]);
  const researchCountry = parseCountryEntry(research?.["country"]);
  const researchSource =
    research?.["countrySource"] === "profile" || research?.["countrySource"] === "company"
      ? (research["countrySource"] as CountrySource)
      : null;

  // Profile-sourced signals first.
  if (explicitCountry && explicitSource === "profile") {
    return { country: explicitCountry, source: "profile" };
  }
  if (researchCountry && researchSource === "profile") {
    return { country: researchCountry, source: "profile" };
  }
  const fromProfileLoc =
    countryFromLocation(research?.["location"]) ??
    countryFromLocation(p["location"]) ??
    countryFromLocation(p["personLocation"]);
  if (fromProfileLoc) return { country: fromProfileLoc, source: "profile" };

  if (explicitCountry && !explicitSource) {
    return { country: explicitCountry, source: "profile" };
  }

  // Company-sourced signals next.
  if (explicitCountry && explicitSource === "company") {
    return { country: explicitCountry, source: "company" };
  }
  if (researchCountry && researchSource === "company") {
    return { country: researchCountry, source: "company" };
  }
  const fromCompany =
    parseCountryEntry(p["companyCountry"]) ??
    parseCountryEntry(researchCompany?.["country"]) ??
    countryFromLocation(researchCompany?.["location"]) ??
    countryFromLocation(p["companyLocation"]) ??
    readAddressCountry(p["businessAddress"]) ??
    readAddressCountry(p["companyAddress"]) ??
    readAddressCountry(p["company_address"]) ??
    readAddressCountry(p["business_address"]);
  if (fromCompany) return { country: fromCompany, source: "company" };

  return { country: null, source: null };
}

/**
 * Merge a newly observed country onto an existing one while preserving
 * profile-over-company precedence. A company update never overwrites a
 * profile-sourced country; when `companyChanged` is true, a stale
 * company-sourced country may be replaced by the new company's country.
 */
export function mergeCountry(
  current: { country?: string | null; source?: CountrySource | null } | null | undefined,
  incoming: ResolvedCountry | null | undefined,
  opts: { companyChanged?: boolean } = {},
): ResolvedCountry {
  const curCountry = parseCountryEntry(current?.country);
  const curSource: CountrySource | null =
    curCountry && (current?.source === "profile" || current?.source === "company")
      ? current.source
      : curCountry
        ? "profile"
        : null;

  if (incoming?.country && incoming.source === "profile") {
    return { country: incoming.country, source: "profile" };
  }
  if (curSource === "profile" && curCountry) {
    return { country: curCountry, source: "profile" };
  }
  if (incoming?.country && incoming.source === "company") {
    return { country: incoming.country, source: "company" };
  }
  if (opts.companyChanged && curSource === "company") {
    return { country: null, source: null };
  }
  return { country: curCountry, source: curSource };
}

/**
 * Ordering tier for LinkedIn requests when `first` countries are configured:
 * - `first` empty -> 0 for everyone (keeps existing oldest-first order unchanged)
 * - country in `first` -> 0
 * - any other known country -> 1
 * - unknown (`null` / empty) -> 2 (always last)
 */
export function countrySortRank(
  country: string | null | undefined,
  first: readonly string[],
): number {
  if (first.length === 0) return 0;
  const code = parseCountryEntry(country);
  if (!code) return 2;
  return first.includes(code) ? 0 : 1;
}

/**
 * Reorder only the prioritized slots (e.g. LinkedIn connection requests) by
 * country rank, then oldest due timestamp, then original index — leaving every
 * non-prioritized item in its exact original slot.
 */
export function prioritizeCountrySlots<T>(
  items: readonly T[],
  first: readonly string[],
  opts: {
    isPrioritized: (item: T) => boolean;
    countryOf: (item: T) => string | null | undefined;
    dueAtOf: (item: T) => string | null | undefined;
  },
): T[] {
  if (first.length === 0 || items.length <= 1) return [...items];
  const slotIndices: number[] = [];
  const entries: Array<{ item: T; idx: number; rank: number; dueMs: number }> = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]!;
    if (!opts.isPrioritized(item)) continue;
    const rawDue = opts.dueAtOf(item);
    const parsedDue = rawDue ? Date.parse(rawDue) : Number.NaN;
    slotIndices.push(idx);
    entries.push({
      item,
      idx,
      rank: countrySortRank(opts.countryOf(item), first),
      dueMs: Number.isFinite(parsedDue) ? parsedDue : Number.POSITIVE_INFINITY,
    });
  }
  if (entries.length <= 1) return [...items];
  entries.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.dueMs !== b.dueMs) return a.dueMs < b.dueMs ? -1 : 1;
    return a.idx - b.idx;
  });
  const out = [...items];
  for (let i = 0; i < slotIndices.length; i++) {
    out[slotIndices[i]!] = entries[i]!.item;
  }
  return out;
}

export function describeSkippedCountry(code: string): string {
  return `${countryDisplayName(code)} is on the workspace's skipped countries list`;
}
