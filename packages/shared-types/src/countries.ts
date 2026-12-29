/** Where a saved country came from: the person's own profile, or the company they work at. */
export type CountrySource = "profile" | "company";

export interface CountriesConfig {
  /** LinkedIn requests go to people in these countries first. */
  first?: string[];
  /** People in these countries are not queued and get no first touch. */
  skip?: string[];
}

const CODES = new Set(
  (
    "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS " +
    "BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE " +
    "EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM " +
    "HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC " +
    "LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA " +
    "NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
    "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO " +
    "TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW"
  ).split(" "),
);

/** Common spellings `Intl.DisplayNames` does not use, folded as `fold` does. */
const ALIASES: Record<string, string> = {
  us: "US",
  usa: "US",
  "united states of america": "US",
  uk: "GB",
  "great britain": "GB",
  england: "GB",
  scotland: "GB",
  wales: "GB",
  "northern ireland": "GB",
  uae: "AE",
  "czech republic": "CZ",
  turkey: "TR",
  turkiye: "TR",
  "russian federation": "RU",
  "republic of korea": "KR",
  "viet nam": "VN",
  "hong kong": "HK",
  "hong kong sar": "HK",
  macau: "MO",
  macao: "MO",
  "ivory coast": "CI",
  "cote d'ivoire": "CI",
  myanmar: "MM",
  burma: "MM",
  palestine: "PS",
  "democratic republic of the congo": "CD",
  "republic of the congo": "CG",
};

const US_STATES = new Set(
  (
    "al,ak,az,ar,ca,co,ct,de,dc,fl,ga,hi,id,il,in,ia,ks,ky,la,me,md,ma,mi,mn,ms,mo,mt,ne,nv,nh,nj,nm," +
    "ny,nc,nd,oh,ok,or,pa,ri,sc,sd,tn,tx,ut,vt,va,wa,wv,wi,wy,alabama,alaska,arizona,arkansas," +
    "california,colorado,connecticut,delaware,district of columbia,florida,georgia,hawaii,idaho," +
    "illinois,indiana,iowa,kansas,kentucky,louisiana,maine,maryland,massachusetts,michigan,minnesota," +
    "mississippi,missouri,montana,nebraska,nevada,new hampshire,new jersey,new mexico,new york," +
    "north carolina,north dakota,ohio,oklahoma,oregon,pennsylvania,rhode island,south carolina," +
    "south dakota,tennessee,texas,utah,vermont,virginia,washington,west virginia,wisconsin,wyoming"
  ).split(","),
);

const fold = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/\p{M}|\./gu, "")
    .replace(/’/g, "'")
    .replace(/&/g, " and ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/^the /, "")
    .replace(/^saint /, "st ");

let namesMemo: Map<string, string> | null = null;

let regionNames: Intl.DisplayNames | null = null;
const displayNames = (): Intl.DisplayNames =>
  (regionNames ??= new Intl.DisplayNames(["en"], { type: "region" }));

function names(): Map<string, string> {
  if (namesMemo) return namesMemo;
  const display = displayNames();
  namesMemo = new Map(Object.entries(ALIASES));
  for (const code of CODES) namesMemo.set(fold(display.of(code) ?? code), code);
  return namesMemo;
}

/** The ISO code of an explicit country value: a whole English name or a two-letter code. */
export function countryCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) {
    const code = trimmed.toUpperCase();
    if (CODES.has(code)) return code;
  }
  return names().get(fold(trimmed)) ?? null;
}

/**
 * The country a location names: its last comma-separated part, compared as a whole. A US state there
 * means the United States. A part that is both a state and a country ("Georgia", "CA") is unknown.
 */
export function countryOfLocation(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const last = value.slice(value.lastIndexOf(",") + 1).trim();
  const key = fold(last);
  // "in", "me" and "us" are words before they are codes.
  if (key.length === 2 && last !== last.toUpperCase()) return null;
  const country = countryCode(last);
  if (!US_STATES.has(key)) return country;
  return !country && value.includes(",") ? "US" : null;
}

/** The country's English name, or "unknown". */
export function countryName(code: string | null | undefined): string {
  if (!code) return "unknown";
  try {
    return displayNames().of(code) ?? code;
  } catch {
    return code;
  }
}

/** What a refused first touch says, with the saved country the check used. */
export function describeSkippedCountry(code: string): string {
  return `${countryName(code)} is on this workspace's list of skipped countries`;
}

/** Where a LinkedIn request goes in the order: `first` countries, other countries, unknown. */
export function countryRank(country: string | null, first: readonly string[]): number {
  return country === null ? 2 : first.includes(country) ? 0 : 1;
}

/**
 * Oldest-first items with the LinkedIn requests among them reordered by rank, in the places requests
 * already hold. `rankOf` is undefined for anything that is not a request, which keeps its place.
 */
export function requestsByRank<T>(
  items: readonly T[],
  rankOf: (item: T) => number | undefined,
): T[] {
  const ranks = items.map(rankOf);
  const requests = items
    .map((item, i) => ({ item, rank: ranks[i] }))
    .filter((r): r is { item: T; rank: number } => r.rank !== undefined)
    .toSorted((a, b) => a.rank - b.rank);
  let next = 0;
  return items.map((item, i) => (ranks[i] === undefined ? item : requests[next++]!.item));
}
