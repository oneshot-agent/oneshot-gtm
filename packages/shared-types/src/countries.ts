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
  "DY",
  "EA",
  "EU",
  "EZ",
  "FX",
  "HV",
  "IC",
  "NH",
  "NT",
  "QO",
  "RH",
  "SU",
  "TA",
  "TP",
  "UK",
  "UN",
  "VD",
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

const US_STATE_NAMES = new Set([
  "alabama",
  "alaska",
  "arizona",
  "arkansas",
  "california",
  "colorado",
  "connecticut",
  "delaware",
  "district of columbia",
  "florida",
  "hawaii",
  "idaho",
  "illinois",
  "indiana",
  "iowa",
  "kansas",
  "kentucky",
  "louisiana",
  "maine",
  "maryland",
  "massachusetts",
  "michigan",
  "minnesota",
  "mississippi",
  "missouri",
  "montana",
  "nebraska",
  "nevada",
  "new hampshire",
  "new jersey",
  "new mexico",
  "new york",
  "north carolina",
  "north dakota",
  "ohio",
  "oklahoma",
  "oregon",
  "pennsylvania",
  "rhode island",
  "south carolina",
  "south dakota",
  "tennessee",
  "texas",
  "utah",
  "vermont",
  "virginia",
  "washington",
  "west virginia",
  "wisconsin",
  "wyoming",
]);

const US_STATE_CODES = new Set([
  "AL",
  "AK",
  "AZ",
  "AR",
  "CA",
  "CO",
  "CT",
  "DE",
  "DC",
  "FL",
  "GA",
  "HI",
  "ID",
  "IL",
  "IN",
  "IA",
  "KS",
  "KY",
  "LA",
  "ME",
  "MD",
  "MA",
  "MI",
  "MN",
  "MS",
  "MO",
  "MT",
  "NE",
  "NV",
  "NH",
  "NJ",
  "NM",
  "NY",
  "NC",
  "ND",
  "OH",
  "OK",
  "OR",
  "PA",
  "RI",
  "SC",
  "SD",
  "TN",
  "TX",
  "UT",
  "VT",
  "VA",
  "WA",
  "WV",
  "WI",
  "WY",
]);

const CANADIAN_PROVINCE_NAMES = new Set([
  "alberta",
  "british columbia",
  "manitoba",
  "new brunswick",
  "newfoundland and labrador",
  "northwest territories",
  "nova scotia",
  "nunavut",
  "ontario",
  "prince edward island",
  "quebec",
  "saskatchewan",
  "yukon",
]);

const GEORGIAN_CITIES = new Set([
  "tbilisi",
  "batumi",
  "kutaisi",
  "rustavi",
  "gori",
  "zugdidi",
  "poti",
  "telavi",
  "kobuleti",
  "khashuri",
  "samtredia",
  "senaki",
  "zestafoni",
  "marneuli",
  "akhaltsikhe",
  "ozurgeti",
  "kaspi",
  "chiatura",
  "tsqaltubo",
  "sagarejo",
  "gardabani",
  "borjomi",
  "mtskheta",
  "gudauri",
  "bakuriani",
  "stepantsminda",
  "sighnaghi",
  "mestia",
  "sukhumi",
]);

const NON_GEO_TRAILING = new Set(["remote", "hybrid", "on-site", "onsite"]);

function cleanSegment(seg: string): string {
  return seg.replace(/^[^a-zA-Z0-9\p{L}]+|[^a-zA-Z0-9\p{L}.]+$/gu, "").trim();
}

function isUsOrCanadianSubnationalSegment(cleaned: string): boolean {
  const withoutZip = cleaned.replace(/\s+\d{5}(?:-\d{4})?$/, "").trim();
  if (!withoutZip) return false;
  if (US_STATE_CODES.has(withoutZip)) return true;
  const folded = foldKey(withoutZip);
  if (US_STATE_NAMES.has(folded) || CANADIAN_PROVINCE_NAMES.has(folded)) return true;
  // "Georgia 30301" carries a US ZIP code, so it is the US state, not GE.
  if (folded === "georgia" && withoutZip !== cleaned) return true;
  return false;
}

function endsWithUsStatePhrase(foldedSeg: string, rawSeg: string): boolean {
  if (/\b[A-Z]{2}\s+\d{5}(?:-\d{4})?$/.test(rawSeg)) {
    const code = rawSeg.match(/\b([A-Z]{2})\s+\d{5}(?:-\d{4})?$/)?.[1];
    if (code && US_STATE_CODES.has(code)) return true;
  }
  const lower = foldKey(foldedSeg);
  for (const state of US_STATE_NAMES) {
    if (lower === state || lower.endsWith(` ${state}`)) return true;
  }
  return false;
}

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
  // Stop if the rightmost geographic segment is a US state / Canadian province
  // (or "Georgia" with no Georgian city), so US city/street segments such as
  // "Holland, Michigan", "Lebanon, New Hampshire", "Panama City, Florida",
  // "123 Main St, Holland, MI", or "Atlanta, Georgia" are never misread as
  // foreign countries.
  let checkedRightmostGeo = false;
  for (let i = segments.length - 1; i >= 0; i--) {
    const cleaned = cleanSegment(segments[i]!);
    if (!cleaned) continue;
    const folded = foldKey(cleaned);
    if (!folded) continue;
    if (!checkedRightmostGeo) {
      if (/^\d{5}(?:-\d{4})?$/.test(cleaned) || NON_GEO_TRAILING.has(folded)) {
        continue;
      }
      checkedRightmostGeo = true;
      if (segments.length >= 2 && isUsOrCanadianSubnationalSegment(cleaned)) {
        return null;
      }
    }
    if (folded === "us" && /^[a-z]+$/.test(cleaned) && segments.length === 1) {
      // Lowercase standalone "us" in free text could be the English pronoun.
      continue;
    }
    const abbrev = UNAMBIGUOUS_FREE_TEXT_ABBREVS.get(folded);
    if (abbrev) return abbrev;
    if (folded === "us") return "US";
    const exact = byName.get(folded);
    if (exact) {
      if (folded === "georgia" && segments.length >= 2) {
        const hasGeorgianCity = segments
          .slice(0, i)
          .some((s) => GEORGIAN_CITIES.has(foldKey(cleanSegment(s))));
        if (!hasGeorgianCity) return null;
      }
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
    if (endsWithUsStatePhrase(foldedSeg, seg.trim())) return null;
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
  const ignoreResearchCompany = research?.["companyCountryIgnored"] === true;
  if (!ignoreResearchCompany && researchCountry && researchSource === "company") {
    return { country: researchCountry, source: "company" };
  }
  const fromCompany =
    parseCountryEntry(p["companyCountry"]) ??
    parseCountryEntry(p["address_country"]) ??
    countryFromLocation(p["address_country"]) ??
    (!ignoreResearchCompany ? parseCountryEntry(researchCompany?.["country"]) : null) ??
    (!ignoreResearchCompany ? countryFromLocation(researchCompany?.["location"]) : null) ??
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
