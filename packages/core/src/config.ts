import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
  DEFAULT_SPLIT_CALL_TECHNIQUES,
  isCallScriptStyle,
  isCallTechnique,
  NAMED_OFFER_ID,
  NAMED_OFFER_LIMITS,
  parseCountryEntry,
  saysPrice,
  type CallRecordMode,
  type CallScriptStyle,
  type CallTechnique,
  type NamedOffer,
} from "@oneshot-gtm/shared-types";
import { channelAddresses } from "./channels.ts";
import { CALENDAR_READONLY_SCOPE } from "./gmail.ts";
import { safeParseJsonRecord } from "./json.ts";
import {
  LINKEDIN_TEMPLATE_SLOTS,
  LLM_REASONING_EFFORTS,
  OFFER_CHECKS,
  type LinkedInTemplates,
  type LlmReasoningEffort,
  type MessageOpening,
  type OfferAnchor,
  type OfferCheck,
  type OneShotConfig,
  type PlayPriorityPriors,
  type PriorityPriors,
  type SubjectCase,
} from "./types.ts";

// Data dir for config.json, .env, ledger.sqlite, events.jsonl, gmail-tokens.json.
// `ONESHOT_GTM_HOME` overrides the default: tests redirect data-dir I/O to a temp
// dir (see vitest.setup.ts) so they never touch the real ~/.oneshot-gtm. Read once
// at module load.
const CONFIG_DIR = process.env["ONESHOT_GTM_HOME"]?.trim() || join(homedir(), ".oneshot-gtm");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");
const SECRETS_PATH = join(CONFIG_DIR, ".env");

export const SECRET_KEYS = [
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "LLM_PROXY_API_KEY",
  "CDP_API_KEY_ID",
  "CDP_API_KEY_SECRET",
  "CDP_WALLET_SECRET",
  "AGENT_PRIVATE_KEY",
  "GMAIL_CLIENT_ID",
  "GMAIL_CLIENT_SECRET",
  "GMAIL_REFRESH_TOKEN",
  "SMARTLEAD_API_KEY",
] as const;
export type SecretKey = (typeof SECRET_KEYS)[number];

/**
 * Default `linkedinReadsPerDay`. The platform allows about 100 profile views
 * a day per connected account; the reads take 95 and leave about 5 for
 * identifying new reply senders.
 */
export const DEFAULT_LINKEDIN_READS_PER_DAY = 95;

/** Default model on the default provider (OpenRouter). */
export const DEFAULT_LLM_MODEL = "anthropic/claude-sonnet-5.5";

/**
 * Former default model ids and what replaced them. A config saved while one of
 * these was the default reads as its replacement, so an install that never
 * picked a model moves with the default instead of staying on a retired one.
 */
const RETIRED_DEFAULT_MODELS = new Map<string, string>([
  ["anthropic/claude-sonnet-4.6", DEFAULT_LLM_MODEL],
  ["claude-sonnet-4-6", "claude-sonnet-5-5"],
]);

/** Swap a retired default model id for its replacement; anything else is kept. */
export function withCurrentDefaultModel(cfg: OneShotConfig): OneShotConfig {
  const next = RETIRED_DEFAULT_MODELS.get(cfg.llmModel);
  return next ? { ...cfg, llmModel: next } : cfg;
}

/**
 * The workspace's `offerExclusions` as the writer and judge read them: each
 * entry trimmed, blanks and repeats dropped. A hand-edited lone string counts
 * as one entry; anything else reads as none.
 */
export function offerExclusionsOf(cfg: { offerExclusions?: unknown }): string[] {
  return plainEntries(cfg.offerExclusions);
}

/** The workspace's `offerRules`, read the same way as `offerExclusionsOf`. */
export function offerRulesOf(cfg: { offerRules?: unknown }): string[] {
  return plainEntries(cfg.offerRules);
}

/** The workspace's `replyAvoidTerms`, read the same way as `offerExclusionsOf`. */
export function replyAvoidTermsOf(cfg: { replyAvoidTerms?: unknown }): string[] {
  return plainEntries(cfg.replyAvoidTerms);
}

/**
 * The workspace's `offerChecks`: the known check names it lists, in the
 * order `OFFER_CHECKS` gives them. Anything else reads as none.
 */
export function offerChecksOf(cfg: { offerChecks?: unknown }): OfferCheck[] {
  const raw = cfg.offerChecks;
  const list = Array.isArray(raw) ? raw : [];
  return OFFER_CHECKS.filter((c) => list.includes(c));
}

/** Plain-language entries: each trimmed, blanks and repeats dropped, a lone string one entry. */
function plainEntries(raw: unknown): string[] {
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const text = entry.replace(/\s+/g, " ").trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/**
 * The workspace's named `offers` as every reader takes them. An entry is kept
 * when its id is slug-like and not seen before, and `problem`, `question`,
 * `work` and `verify` are non-empty text within `NAMED_OFFER_LIMITS` that
 * names no price; anything else is dropped whole, never cut short. A missing `name` reads as the id.
 */
export function namedOffersOf(cfg: { offers?: unknown }): NamedOffer[] {
  const out: NamedOffer[] = [];
  for (const raw of Array.isArray(cfg.offers) ? cfg.offers : []) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const o = raw as Record<string, unknown>;
    const text = (key: string): string => {
      const v = o[key];
      return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
    };
    const id = text("id");
    if (id.length > NAMED_OFFER_LIMITS.id || !NAMED_OFFER_ID.test(id)) continue;
    if (out.some((kept) => kept.id === id)) continue;
    const body = {
      problem: text("problem"),
      question: text("question"),
      work: text("work"),
      verify: text("verify"),
    };
    const audience = text("audience");
    const name = text("name") || id;
    if (Object.values(body).some((v) => !v)) continue;
    if ([...Object.values(body), audience].some((v) => v.length > NAMED_OFFER_LIMITS.text))
      continue;
    if (name.length > NAMED_OFFER_LIMITS.name) continue;
    // A price is an approved term, never part of an offer's body.
    if ([...Object.values(body), audience].some((v) => saysPrice(v, true))) continue;
    out.push({ id, name, ...body, ...(audience ? { audience } : {}) });
    if (out.length === NAMED_OFFER_LIMITS.offers) break;
  }
  return out;
}

/**
 * The workspace's `approvedTerms`, read the same way as `offerExclusionsOf`.
 * A term over `NAMED_OFFER_LIMITS.term` is dropped, never cut short: half a
 * term is not the term the founder approved.
 */
export function approvedTermsOf(cfg: { approvedTerms?: unknown }): string[] {
  return plainEntries(cfg.approvedTerms)
    .filter((t) => t.length <= NAMED_OFFER_LIMITS.term)
    .slice(0, NAMED_OFFER_LIMITS.terms);
}

/**
 * The workspace's `offerAnchor` as the writer and judge read it. Only the
 * exact string `prefer-product` turns the preference on; absent, misspelled
 * or any other value reads as `either`, which is the behaviour from before
 * the setting existed.
 */
export function offerAnchorOf(cfg: { offerAnchor?: unknown }): OfferAnchor {
  return cfg.offerAnchor === "prefer-product" ? "prefer-product" : "either";
}

/** Only the exact strings `problem` and `mixed` turn it on; anything else reads as `offer`. */
export function messageOpeningOf(cfg: { messageOpening?: unknown }): MessageOpening {
  return cfg.messageOpening === "problem" || cfg.messageOpening === "mixed"
    ? cfg.messageOpening
    : "offer";
}

/** The workspace's `commitment`, on one line; null when it makes none. */
export function commitmentOf(cfg: { commitment?: unknown }): string | null {
  const text = typeof cfg.commitment === "string" ? cfg.commitment.replace(/\s+/g, " ").trim() : "";
  return text || null;
}

/** One of `LLM_REASONING_EFFORTS`; anything else is undefined, the default behaviour. */
export function llmReasoningEffortOf(cfg: {
  llmReasoningEffort?: unknown;
}): LlmReasoningEffort | undefined {
  return LLM_REASONING_EFFORTS.find((e) => e === cfg.llmReasoningEffort);
}

/** Rewrite rounds after the first offer set when `offerWriter.rounds` is not set. */
export const DEFAULT_OFFER_WRITER_ROUNDS = 3;
/** Most rewrite rounds `offerWriter.rounds` may ask for. */
export const MAX_OFFER_WRITER_ROUNDS = 5;

/**
 * The workspace's `offerWriter` as the offer writer reads it: `rounds` an
 * integer clamped to 0–5 (absent or not a number reads as 3), and
 * `fallbackModel` the trimmed model id only when `fallbackOnWeak` is exactly
 * `true` and a model is named, else null. Absent reads as three rounds with
 * no fallback, the behaviour from before the setting existed.
 */
export function offerWriterOf(cfg: { offerWriter?: unknown }): {
  rounds: number;
  fallbackModel: string | null;
} {
  const raw =
    cfg.offerWriter && typeof cfg.offerWriter === "object"
      ? (cfg.offerWriter as Record<string, unknown>)
      : {};
  const r = raw["rounds"];
  const rounds =
    typeof r === "number" && Number.isFinite(r)
      ? Math.min(MAX_OFFER_WRITER_ROUNDS, Math.max(0, Math.trunc(r)))
      : DEFAULT_OFFER_WRITER_ROUNDS;
  const model = typeof raw["fallbackModel"] === "string" ? raw["fallbackModel"].trim() : "";
  return { rounds, fallbackModel: raw["fallbackOnWeak"] === true && model ? model : null };
}

/** A hand-edited play list: each name trimmed, blanks and repeats dropped; a lone string is one entry. */
function playListOf(raw: unknown): string[] {
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * The workspace's `noOfferPlays` as plays read it: each play name trimmed,
 * blanks and repeats dropped. A hand-edited lone string counts as one entry;
 * anything else reads as none.
 */
export function noOfferPlaysOf(cfg: { noOfferPlays?: unknown }): string[] {
  return playListOf(cfg.noOfferPlays);
}

/** The workspace's `followUpOfferPlays`, read as `noOfferPlaysOf` reads its list. */
export function followUpOfferPlaysOf(cfg: { followUpOfferPlays?: unknown }): string[] {
  return playListOf(cfg.followUpOfferPlays);
}

interface OfferPlayLists {
  noOffer: string[];
  followUpOffer: string[];
}

let offerPlaysMemo: { stamp: string; lists: OfferPlayLists } | null = null;

/**
 * `noOfferPlays` from the config file as it is now, for callers with no
 * config in hand (a check per row of a queue listing). The file is read again
 * only when its inode, size, modification or change time moves, so any edit
 * applies on the next call without a restart and an unchanged file costs one
 * stat.
 */
function currentOfferPlayLists(): OfferPlayLists {
  let stamp: string;
  try {
    // ctime moves on every write, even one that keeps mtime and size, and an
    // atomic save (temp file + rename) changes the inode.
    const st = statSync(CONFIG_PATH, { bigint: true });
    stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    offerPlaysMemo = null;
    return { noOffer: [], followUpOffer: [] };
  }
  if (offerPlaysMemo?.stamp === stamp) return offerPlaysMemo.lists;
  const cfg = readConfigOrDefault();
  const lists = { noOffer: noOfferPlaysOf(cfg), followUpOffer: followUpOfferPlaysOf(cfg) };
  offerPlaysMemo = { stamp, lists };
  return lists;
}

export function currentNoOfferPlays(): string[] {
  return currentOfferPlayLists().noOffer;
}

export function currentFollowUpOfferPlays(): string[] {
  return currentOfferPlayLists().followUpOffer;
}

/** The workspace's do-not-contact list as every gate reads it. */
export interface DoNotContactList {
  /** Lowercase hosts, no scheme, `www.` or path. */
  domains: string[];
  /** Company names as written, trimmed. */
  companies: string[];
}

/** A domain, URL or address as a bare lowercase host; null when there is none. */
export function bareDomain(value: string): string | null {
  let host = value.trim().toLowerCase();
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  // The path goes first, so an `@` in it is not read as an address; what is
  // left of an `@` in the authority is an address's local part or userinfo.
  host = host.split(/[/?#]/)[0]!;
  const at = host.lastIndexOf("@");
  if (at >= 0) host = host.slice(at + 1);
  host = host.split(":")[0]!;
  while (host.startsWith("www.")) host = host.slice(4);
  while (host.endsWith(".")) host = host.slice(0, -1);
  return host.includes(".") ? host : null;
}

/** A config list's string entries; a lone string counts as one. */
function stringEntries(value: unknown): string[] {
  return (typeof value === "string" ? [value] : Array.isArray(value) ? value : []).filter(
    (entry): entry is string => typeof entry === "string",
  );
}

/**
 * The workspace's `doNotContact` as every gate reads it: domains reduced to
 * bare hosts, company names trimmed, blanks and repeats dropped. A lone
 * string counts as one entry; anything else reads as none.
 */
export function doNotContactOf(cfg: { doNotContact?: unknown }): DoNotContactList {
  const raw =
    cfg.doNotContact && typeof cfg.doNotContact === "object"
      ? (cfg.doNotContact as Record<string, unknown>)
      : {};
  const domains: string[] = [];
  for (const entry of stringEntries(raw["domains"])) {
    const host = bareDomain(entry);
    if (host && !domains.includes(host)) domains.push(host);
  }
  const companies: string[] = [];
  for (const entry of stringEntries(raw["companies"])) {
    const name = entry.replace(/\s+/g, " ").trim();
    if (name && !companies.includes(name)) companies.push(name);
  }
  return { domains, companies };
}

let doNotContactMemo: { stamp: string; list: DoNotContactList } | null = null;

/**
 * `doNotContact` from the config file as it is now, for the queue insert and
 * the send gates, which have no config in hand. Re-read only when the file
 * changes, like `currentNoOfferPlays`. A file that does not parse (caught
 * mid-edit) keeps the last list read, so a blocked company is never let
 * through while the file is being saved.
 */
export function currentDoNotContact(): DoNotContactList {
  let stamp: string;
  try {
    const st = statSync(CONFIG_PATH, { bigint: true });
    stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    doNotContactMemo = null;
    return { domains: [], companies: [] };
  }
  if (doNotContactMemo?.stamp === stamp) return doNotContactMemo.list;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    // Not cached under this stamp: the next call reads the file again.
    return doNotContactMemo?.list ?? { domains: [], companies: [] };
  }
  const list = doNotContactOf(
    parsed && typeof parsed === "object" ? (parsed as { doNotContact?: unknown }) : {},
  );
  doNotContactMemo = { stamp, list };
  return list;
}

export interface CountryPreferences {
  first: string[];
  skip: string[];
}

export function countriesOf(cfg: { countries?: unknown }): CountryPreferences {
  const raw =
    cfg.countries && typeof cfg.countries === "object" && !Array.isArray(cfg.countries)
      ? (cfg.countries as Record<string, unknown>)
      : {};
  const skip: string[] = [];
  for (const entry of stringEntries(raw["skip"])) {
    const code = parseCountryEntry(entry);
    if (code && !skip.includes(code)) skip.push(code);
  }
  const skipSet = new Set(skip);
  const first: string[] = [];
  for (const entry of stringEntries(raw["first"])) {
    const code = parseCountryEntry(entry);
    // In a hand-edited config listing a country in both, skip wins so it is never prioritized.
    if (code && !skipSet.has(code) && !first.includes(code)) first.push(code);
  }
  return { first, skip };
}

export function isCountrySkipped(
  country: string | null | undefined,
  prefs: CountryPreferences = currentCountries(),
): boolean {
  if (!country || prefs.skip.length === 0) return false;
  const code = parseCountryEntry(country);
  return code !== null && prefs.skip.includes(code);
}

let countriesMemo: { stamp: string; prefs: CountryPreferences } | null = null;

/**
 * Stat-cached reader for `countries` in config.json. Keeps the last parsed
 * value if the file is caught mid-write, so skipped countries are never let through.
 */
export function currentCountries(): CountryPreferences {
  let stamp: string;
  try {
    const st = statSync(CONFIG_PATH, { bigint: true });
    stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    countriesMemo = null;
    return { first: [], skip: [] };
  }
  if (countriesMemo?.stamp === stamp) return countriesMemo.prefs;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return countriesMemo?.prefs ?? { first: [], skip: [] };
  }
  const prefs = countriesOf(
    parsed && typeof parsed === "object" ? (parsed as { countries?: unknown }) : {},
  );
  countriesMemo = { stamp, prefs };
  return prefs;
}

/**
 * The workspace's `priorityPriors` as the score adapters read them: per play,
 * only the known keys whose value is a finite number, clamped to 0-100. A
 * play with none left, and anything that is not an object, reads as unset.
 */
export function priorityPriorsOf(cfg: { priorityPriors?: unknown }): PriorityPriors {
  const raw = cfg.priorityPriors;
  const out: PriorityPriors = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [play, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const priors: PlayPriorityPriors = {};
    for (const key of ["execTitle", "host"] as const) {
      const n = (value as Record<string, unknown>)[key];
      if (typeof n === "number" && Number.isFinite(n)) priors[key] = Math.min(100, Math.max(0, n));
    }
    if (Object.keys(priors).length > 0) out[play] = priors;
  }
  return out;
}

let priorityPriorsMemo: { stamp: string; priors: PriorityPriors } | null = null;

/**
 * `priorityPriors` from the config file as it is now, for the enqueue-time
 * scorer, which has no config in hand. Re-read only when the file changes,
 * like `currentNoOfferPlays`.
 */
export function currentPriorityPriors(): PriorityPriors {
  let stamp: string;
  try {
    const st = statSync(CONFIG_PATH, { bigint: true });
    stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    priorityPriorsMemo = null;
    return {};
  }
  if (priorityPriorsMemo?.stamp === stamp) return priorityPriorsMemo.priors;
  const priors = priorityPriorsOf(readConfigOrDefault());
  priorityPriorsMemo = { stamp, priors };
  return priors;
}

/** The greeting word drafts use when `founderGreeting` is unset. */
export const DEFAULT_FOUNDER_GREETING = "Hi";

/** The subject case drafts use when `subjectCase` is unset. */
export const DEFAULT_SUBJECT_CASE: SubjectCase = "sentence";

/**
 * The workspace's `founderGreeting` as the drafters read it: the greeting
 * word, trimmed, or "none" (any case) for no greeting. Blank or not a string
 * reads as `DEFAULT_FOUNDER_GREETING`.
 */
export function founderGreetingOf(cfg: { founderGreeting?: unknown }): string {
  const raw = cfg.founderGreeting;
  if (typeof raw !== "string") return DEFAULT_FOUNDER_GREETING;
  const word = raw.replace(/\s+/g, " ").trim().replace(/,$/, "").trim();
  if (!word) return DEFAULT_FOUNDER_GREETING;
  return word.toLowerCase() === "none" ? "none" : word;
}

/**
 * The workspace's `subjectCase` as the drafters and lint read it: the exact
 * strings `lowercase`, `sentence` and `as-written`; absent, misspelled or any
 * other value reads as `DEFAULT_SUBJECT_CASE`. Only `lowercase` turns the
 * lowercase check (`subject-shouty`) on.
 */
export function subjectCaseOf(cfg: { subjectCase?: unknown }): SubjectCase {
  return cfg.subjectCase === "lowercase" ||
    cfg.subjectCase === "sentence" ||
    cfg.subjectCase === "as-written"
    ? cfg.subjectCase
    : DEFAULT_SUBJECT_CASE;
}

/**
 * The workspace's LinkedIn templates as the drafters read them: known slots
 * only, each a non-blank string. Anything else reads as unset, so that step
 * uses the shipped default.
 */
export function linkedinTemplatesOf(cfg: { linkedin?: unknown }): LinkedInTemplates {
  const raw = (cfg.linkedin as { templates?: unknown } | undefined)?.templates;
  const out: LinkedInTemplates = {};
  if (!raw || typeof raw !== "object") return out;
  for (const slot of LINKEDIN_TEMPLATE_SLOTS) {
    const value = (raw as Record<string, unknown>)[slot];
    if (typeof value === "string" && value.trim()) out[slot] = value.trim();
  }
  return out;
}

/** `volumeGoalPerDay` when it is a positive number, else null (no goal). */
export function volumeGoalPerDayOf(cfg: { volumeGoalPerDay?: unknown }): number | null {
  const raw = cfg.volumeGoalPerDay;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
}

/** `phoneOnApprove`: only the literal `true` turns the paid lookup on. */
export function phoneOnApproveOf(cfg: { phoneOnApprove?: unknown }): boolean {
  return cfg.phoneOnApprove === true;
}

/** Days a learning proposal waits for a decision before the sweep retires it. */
export const DEFAULT_LEARNING_EXPIRE_AFTER_DAYS = 7;

/** `learning.expireAfterDays` when it is a positive integer, else the default. */
export function learningExpireAfterDaysOf(cfg: { learning?: unknown }): number {
  const raw = (cfg.learning as { expireAfterDays?: unknown } | undefined)?.expireAfterDays;
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0
    ? raw
    : DEFAULT_LEARNING_EXPIRE_AFTER_DAYS;
}

/** Days an unlogged due call step waits before the sweep skips it. */
export const DEFAULT_CALL_HOLD_DAYS = 3;

/** The longest call-step delay or hold: past it a due date is no schedule at all. */
export const MAX_CALL_STEP_DAYS = 365;

/** The call window when `calls.window` is unset: the recipient's 09:00–17:00 on weekdays. */
export const DEFAULT_CALL_WINDOW = { start: "09:00", end: "17:00", weekdays: true } as const;

/** `calls` with every default filled, as the cadence, the Calls page and the CLI read it. */
export interface ResolvedCalls {
  enabled: boolean;
  cadenceStep: { position: number; delayDays: number; holdDays: number } | null;
  window: { start: string; end: string; weekdays: boolean };
  /** Null for manual dialing. OneShot requires a wallet and a verified phone. */
  bridge: {
    provider: "oneshot";
    record: CallRecordMode;
    maxMinutes: number;
  } | null;
  /** `"split"` (default) randomizes per prospect across `scriptArms`; a technique key pins one style. */
  scriptStyle: CallScriptStyle;
  /** Techniques randomized over when `scriptStyle === "split"`. */
  scriptArms: CallTechnique[];
  /** Set when a row with a phone starts on the call channel; absent, the first touch is email. */
  firstTouch?: "call";
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The workspace's `calls` as every reader takes it. Only `enabled: true`
 * turns it on. A call step needs a whole position of 2 or more and a whole
 * delay of 0 to `MAX_CALL_STEP_DAYS`, else it reads as none; `holdDays` must
 * be a whole number of 1 to that, else the default. A window needs two HH:MM times
 * with the start first, else the default. Unknown bridge providers stay off.
 */
export function callsOf(cfg: { calls?: unknown }): ResolvedCalls {
  const raw =
    cfg.calls && typeof cfg.calls === "object" ? (cfg.calls as Record<string, unknown>) : {};
  const step =
    raw["cadenceStep"] && typeof raw["cadenceStep"] === "object"
      ? (raw["cadenceStep"] as Record<string, unknown>)
      : null;
  const position = step?.["position"];
  const delayDays = step?.["delayDays"];
  const holdDays = step?.["holdDays"];
  const cadenceStep =
    step &&
    typeof position === "number" &&
    Number.isInteger(position) &&
    position >= 2 &&
    typeof delayDays === "number" &&
    Number.isInteger(delayDays) &&
    delayDays >= 0 &&
    delayDays <= MAX_CALL_STEP_DAYS
      ? {
          position,
          delayDays,
          holdDays:
            typeof holdDays === "number" &&
            Number.isInteger(holdDays) &&
            holdDays > 0 &&
            holdDays <= MAX_CALL_STEP_DAYS
              ? holdDays
              : DEFAULT_CALL_HOLD_DAYS,
        }
      : null;
  const w =
    raw["window"] && typeof raw["window"] === "object"
      ? (raw["window"] as Record<string, unknown>)
      : null;
  const start = w?.["start"];
  const end = w?.["end"];
  const window =
    typeof start === "string" && typeof end === "string" && HHMM.test(start) && HHMM.test(end)
      ? start < end
        ? { start, end, weekdays: w?.["weekdays"] !== false }
        : { ...DEFAULT_CALL_WINDOW }
      : { ...DEFAULT_CALL_WINDOW, ...(w?.["weekdays"] === false ? { weekdays: false } : {}) };
  const b =
    raw["bridge"] && typeof raw["bridge"] === "object"
      ? (raw["bridge"] as Record<string, unknown>)
      : null;
  // Legacy settings carry over. The former provider's identity and
  // transcription settings cannot be used with a OneShot wallet.
  const maxMinutes = b?.["maxMinutes"];
  const bridge =
    raw["bridge"] !== undefined && b?.["provider"] !== "twilio" && b?.["provider"] !== "oneshot"
      ? null
      : {
          provider: "oneshot" as const,
          record: callRecordModeOf(b?.["record"]),
          maxMinutes:
            typeof maxMinutes === "number" &&
            Number.isInteger(maxMinutes) &&
            maxMinutes >= 1 &&
            maxMinutes <= 60
              ? maxMinutes
              : 10,
        };
  const scriptStyle: CallScriptStyle = isCallScriptStyle(raw["scriptStyle"])
    ? raw["scriptStyle"]
    : "split";
  const rawArms = Array.isArray(raw["scriptArms"])
    ? [...new Set(raw["scriptArms"].filter((a): a is CallTechnique => isCallTechnique(a)))]
    : [];
  const scriptArms: CallTechnique[] =
    rawArms.length > 0 ? rawArms : [...DEFAULT_SPLIT_CALL_TECHNIQUES];
  return {
    enabled: raw["enabled"] === true,
    cadenceStep,
    window,
    bridge,
    scriptStyle,
    scriptArms,
    ...(raw["firstTouch"] === "call" ? { firstTouch: "call" as const } : {}),
  };
}

/**
 * Whether a row with this payload starts on the call channel by the
 * workspace's default: calls on, `calls.firstTouch` is `call`, and the row
 * has a phone and names a person (never a community thread). With no config
 * in hand (the queue insert), the file as it is now.
 */
export function callIsDefaultFirstTouch(
  payload: unknown,
  cfg: { calls?: unknown } = readConfigOrDefault(),
): boolean {
  const calls = callsOf(cfg);
  if (!calls.enabled || calls.firstTouch !== "call") return false;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  return channelAddresses(payload as Record<string, unknown>).includes("call");
}

/** `calls.bridge.record`: anything but "always" or false asks first; the legacy `true` too. */
export function callRecordModeOf(value: unknown): CallRecordMode {
  return value === false ? false : value === "always" ? "always" : "ask";
}

/**
 * Who writes this LinkedIn step: the workspace's template, or the model.
 * `model-last` leaves the invite and the first message to the templates.
 * Without a step, `model` when the model writes any of them. Absent or
 * unrecognized reads as `template`.
 */
export function linkedinWriterOf(
  cfg: { linkedin?: unknown },
  step?: "invite" | "first" | "last",
): "template" | "model" {
  const writer = (cfg.linkedin as { writer?: unknown } | undefined)?.writer;
  if (writer === "model") return "model";
  return writer === "model-last" && (!step || step === "last") ? "model" : "template";
}

const DEFAULTS: OneShotConfig = {
  walletMode: "cdp",
  llmProvider: "openrouter",
  llmModel: DEFAULT_LLM_MODEL,
  telemetryEnabled: true,
  founderName: null,
  founderEmail: null,
  productOneLiner: null,
  productDomain: null,
  sendingDomain: null,
  emailProvider: "oneshot",
  emailIdentities: null,
  icpOneLiner: null,
  cadenceOverrides: null,
  queueReviewOrder: "newest",
  founderCredentials: null,
  productPortfolio: null,
  partners: null,
  founderCohort: null,
  founderAdmission: null,
  productBrief: null,
  founderVoice: null,
  mobileSignature: false,
  slackWebhookUrl: null,
  timezone: null,
  clientId: null,
  dailySpendCeilingUsd: null,
  volumeGoalPerDay: null,
  calendarIdentityId: null,
  calendarId: "primary",
  linkedinBrowserProfileId: null,
  linkedinPendingProfileId: null,
  linkedinPendingCheckedFor: null,
  linkedinSessionCheckedAt: null,
  linkedinSessionName: null,
  linkedinSessionInvalidAt: null,
  linkedinReadsPerDay: DEFAULT_LINKEDIN_READS_PER_DAY,
  icpProposalMinDecisions: 30,
};

/**
 * Initialize a newly created home with init's defaults, without rebinding this
 * process. Returns the config.json text it wrote, so a caller can tell later
 * whether anything has saved over it.
 */
export function initializeWorkspaceHome(home: string): string {
  mkdirSync(home, { recursive: true });
  const { cfg } = bootstrapClientId({ ...DEFAULTS });
  const text = JSON.stringify(cfg, null, 2);
  writeFileSync(join(home, "config.json"), text, { flag: "wx", mode: 0o600 });
  return text;
}

export function configDir(): string {
  return CONFIG_DIR;
}

function ensureConfigDir(): void {
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
}

export function loadConfig(): OneShotConfig {
  const raw = readConfigOrDefault();
  const { cfg, minted } = bootstrapClientId(raw);
  // First-sight bootstrap of the anonymous install id. Persisted immediately
  // so subsequent reads (and any future telemetry sink) see a stable value.
  // Failures are non-fatal: returning the in-memory id still works for this
  // process, we just won't have it on disk yet: next call will retry.
  if (minted) {
    try {
      saveConfig(cfg);
    } catch {
      // ignore: read-only fs, permission denied, etc. Caller still gets the id.
    }
  }
  return cfg;
}

let cachedConfig: OneShotConfig | null = null;
let configStatCache: { key: string; cfg: OneShotConfig } | null = null;
let secretsStatCache: { key: string; data: Record<string, string> } | null = null;

function fileFingerprint(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

/**
 * Process-memoized `loadConfig` for hot read-only callers (telemetry emit).
 * Busted by `saveConfig`; a write from a SEPARATE process only propagates on
 * this process's next write or restart. The ONESHOT_GTM_TELEMETRY=0 env kill
 * switch (checked live in `shouldSendTelemetry`) is the immediate override.
 */
export function loadConfigCached(): OneShotConfig {
  return (cachedConfig ??= loadConfig());
}

/** Test-only: drop the memoized config so a case can change the file underneath it. */
export function _resetConfigCacheForTests(): void {
  cachedConfig = null;
  configStatCache = null;
  secretsStatCache = null;
}

/**
 * Mint a clientId when null/empty; `minted: true` signals the caller to
 * persist. Pure so it's testable without the real config file.
 */
export function bootstrapClientId(cfg: OneShotConfig): {
  cfg: OneShotConfig;
  minted: boolean;
} {
  if (cfg.clientId && cfg.clientId.length > 0) return { cfg, minted: false };
  return { cfg: { ...cfg, clientId: randomUUID() }, minted: true };
}

function readConfigOrDefault(): OneShotConfig {
  const fp = fileFingerprint(CONFIG_PATH);
  if (!fp) {
    configStatCache = null;
    return { ...DEFAULTS };
  }
  if (configStatCache && configStatCache.key === fp) {
    return structuredClone(configStatCache.cfg);
  }
  try {
    const raw = readFileSync(CONFIG_PATH, "utf8");
    const stored = JSON.parse(raw);
    const cfg = withCurrentDefaultModel({ ...DEFAULTS, ...stored });
    // Preserve the call window and recording preference across the upgrade.
    // The next ordinary save drops obsolete carrier configuration.
    if (stored?.calls?.bridge?.provider === "twilio" && cfg.calls)
      cfg.calls = { ...cfg.calls, bridge: callsOf(cfg).bridge };
    configStatCache = { key: fp, cfg };
    return structuredClone(cfg);
  } catch {
    return { ...DEFAULTS };
  }
}

let configLockDepth = 0;
/** Synchronous, process-shared lock. A live owner is never timed out and stolen. */
export function withConfigLock<T>(fn: () => T): T {
  if (configLockDepth) return fn();
  ensureConfigDir();
  const path = `${CONFIG_PATH}.lock`;
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      writeFileSync(path, token, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      const owner = readFileSync(path, "utf8");
      const pid = Number(owner.split(":")[0]);
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ESRCH" && readFileSync(path, "utf8") === owner)
            unlinkSync(path);
        }
      }
    } catch {
      /* owner released; retry */
    }
    if (Date.now() >= deadline)
      throw new Error("Workspace configuration is busy; retry the decision.");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  configLockDepth++;
  try {
    return fn();
  } finally {
    configLockDepth--;
    if (readFileSync(path, "utf8") === token) unlinkSync(path);
  }
}

export function saveConfig(cfg: OneShotConfig): void {
  return withConfigLock(() => saveConfigUnlocked(cfg));
}

function saveConfigUnlocked(cfg: OneShotConfig): void {
  ensureConfigDir();
  if (!existsSync(dirname(CONFIG_PATH))) mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  const temporary = `${CONFIG_PATH}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    renameSync(temporary, CONFIG_PATH);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  // config.json can carry a bearer credential (slackWebhookUrl: whoever
  // holds it can post to the operator's Slack channel), so it gets the same
  // owner-only permissions as SECRETS_PATH/GMAIL_TOKENS_PATH below (issue #71
  // round-6 review finding: config.json was world-readable at the directory's
  // default mode with no chmod call anywhere in this file). Every save
  // re-applies it, so a pre-existing looser-mode file is corrected on its
  // next write, not just at creation.
  try {
    chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // chmod may fail on Windows; the file is still in $HOME so reasonably scoped.
  }
  // Bust the read cache so loadConfigCached() reflects this write (same process).
  cachedConfig = null;
  configStatCache = null;
}

export function secretsPath(): string {
  return SECRETS_PATH;
}

function loadSecretsFile(): Record<string, string> {
  const fp = fileFingerprint(SECRETS_PATH);
  if (!fp) {
    secretsStatCache = null;
    return {};
  }
  if (secretsStatCache && secretsStatCache.key === fp) {
    return { ...secretsStatCache.data };
  }
  const out: Record<string, string> = {};
  for (const raw of readFileSync(SECRETS_PATH, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  secretsStatCache = { key: fp, data: out };
  return { ...out };
}

/**
 * Env-only credentials read directly from the environment by finders. Demo
 * mode must neutralize these too: same leak category as a real wallet key.
 */
export const ENV_ONLY_SECRET_KEYS = [
  "GITHUB_TOKEN",
  "LUMA_SESSION_COOKIE",
  "LINKEDIN_SESSION_COOKIE",
  "X_API_KEY",
  "X_API_SECRET",
  "X_ACCESS_TOKEN",
  "X_ACCESS_SECRET",
  "TWITTERAPI_IO_KEY",
] as const;
export type EnvOnlySecretKey = (typeof ENV_ONLY_SECRET_KEYS)[number];

function applySecretsToEnv(): void {
  const stored = loadSecretsFile();

  // Demo mode (checked inline: importing demo.ts would be circular): this
  // home's .env is the SOLE secret source, never a fallback for blanks. The
  // CLI parent's inherited env and Bun's auto-loaded repo-root .env would both
  // shadow demo placeholders with live keys: overwrite-or-delete closes both.
  if (process.env["ONESHOT_GTM_DEMO"] === "1") {
    for (const k of [...SECRET_KEYS, ...ENV_ONLY_SECRET_KEYS]) {
      const v = stored[k];
      if (v) process.env[k] = v;
      else delete process.env[k];
    }
    return;
  }

  for (const [k, v] of Object.entries(stored)) {
    if (process.env[k] === undefined || process.env[k] === "") {
      process.env[k] = v;
    }
  }
}

/** Test-only re-run hook: applySecretsToEnv normally fires once at import. */
export function _applySecretsToEnvForTests(): void {
  applySecretsToEnv();
}

export function saveSecrets(updates: Partial<Record<SecretKey | EnvOnlySecretKey, string>>): void {
  ensureConfigDir();
  const existing = loadSecretsFile();
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined || v === "") continue;
    existing[k] = v;
  }
  const lines = [
    "# oneshot-gtm secrets — do not commit",
    "# this file is read on every CLI invocation; values here override blank process.env",
    "",
    // Env-only keys (GITHUB_TOKEN, the X credentials, …) are writable here:
    // /setup and `config keys` store them; only `init` never asks, and demo
    // mode still neutralizes them. This rewrites the whole file, so every key
    // in either list has to survive the filter or a save silently deletes a
    // working credential.
    ...Object.entries(existing)
      .filter(
        ([k]) =>
          SECRET_KEYS.includes(k as SecretKey) ||
          ENV_ONLY_SECRET_KEYS.includes(k as EnvOnlySecretKey),
      )
      .map(([k, v]) => `${k}=${v}`),
    "",
  ];
  writeFileSync(SECRETS_PATH, lines.join("\n"));
  secretsStatCache = null;
  try {
    chmodSync(SECRETS_PATH, 0o600);
  } catch {
    // chmod may fail on Windows; the file is still in $HOME so reasonably scoped.
  }
  // reflect new values into the running process so `doctor` etc see them immediately
  for (const [k, v] of Object.entries(updates)) {
    if (v) process.env[k] = v;
  }
}

export function secretSource(key: SecretKey | EnvOnlySecretKey): "env" | "file" | null {
  // process.env was populated either by the shell (env) or by applySecretsToEnv (file).
  // We can distinguish by checking the file directly.
  const fromFile = loadSecretsFile();
  if (fromFile[key]) {
    // If the shell ALSO has it AND it differs from the file, the shell value wins (we only fill blanks).
    if (process.env[key] && process.env[key] !== fromFile[key]) return "env";
    return "file";
  }
  if (process.env[key]) return "env";
  return null;
}

// Auto-apply on first import so downstream code sees keys in process.env without ceremony.
applySecretsToEnv();

const GMAIL_TOKENS_PATH = join(CONFIG_DIR, "gmail-tokens.json");

export interface GmailTokenEntry {
  refreshToken: string;
  address: string;
  /**
   * Space-delimited scopes Google granted at consent time (issue #577).
   * `undefined`/absent means "unknown, pre-dates scope tracking" and is
   * always read as NOT having calendar access. An absent scope must never
   * be treated as "unknown, try anyway": a Gmail-only token making a
   * Calendar call just burns a 403 for nothing, and worse, the caller has
   * no way to distinguish a real revoke from a token this old.
   *
   * NOT authoritative on its own: a scope can be revoked at
   * myaccount.google.com without invalidating the refresh token, so the API
   * itself can answer 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT while this string
   * still claims the scope. Callers that see that specific error must clear
   * the scope here (see `clearGmailTokenCalendarScope`) so the reconnect
   * affordance reappears.
   */
  scope?: string | null;
}

/**
 * Per-identity Gmail refresh tokens. Lives outside the .env SECRET_KEYS
 * whitelist because the key set is dynamic (one token per authorized
 * account). Same trust level as .env: chmod 600, local-only.
 */
export function loadGmailTokens(): Record<string, GmailTokenEntry> {
  if (!existsSync(GMAIL_TOKENS_PATH)) return {};
  let raw: string;
  try {
    raw = readFileSync(GMAIL_TOKENS_PATH, "utf8");
  } catch {
    return {};
  }
  const parsed = safeParseJsonRecord(raw) ?? {};
  const out: Record<string, GmailTokenEntry> = {};
  for (const [id, entry] of Object.entries(parsed)) {
    const e = entry as Partial<GmailTokenEntry> | null;
    if (e && typeof e === "object" && typeof e.refreshToken === "string" && e.refreshToken) {
      out[id] = {
        refreshToken: e.refreshToken,
        address: typeof e.address === "string" ? e.address : "",
        scope: typeof e.scope === "string" ? e.scope : null,
      };
    }
  }
  return out;
}

export function saveGmailToken(identityId: string, entry: GmailTokenEntry): void {
  ensureConfigDir();
  const all = loadGmailTokens();
  all[identityId] = entry;
  writeFileSync(GMAIL_TOKENS_PATH, JSON.stringify(all, null, 2));
  try {
    chmodSync(GMAIL_TOKENS_PATH, 0o600);
  } catch {
    // chmod may fail on Windows; the file is still in $HOME so reasonably scoped.
  }
}

export function deleteGmailToken(identityId: string): void {
  const all = loadGmailTokens();
  if (!(identityId in all)) return;
  delete all[identityId];
  writeFileSync(GMAIL_TOKENS_PATH, JSON.stringify(all, null, 2));
}

/**
 * True when the stored scope string for this identity includes Calendar
 * read access. Absent scope (pre-#577 token, or one this codebase never
 * saw the grant for) reads as false, never "unknown, try anyway": see the
 * `GmailTokenEntry.scope` doc.
 */
export function hasCalendarScope(entry: GmailTokenEntry | null | undefined): boolean {
  if (!entry?.scope) return false;
  return entry.scope.split(/\s+/).includes(CALENDAR_READONLY_SCOPE);
}

/**
 * Clear the persisted scope for one identity WITHOUT touching its refresh
 * token: used when a live API call answers `403
 * ACCESS_TOKEN_SCOPE_INSUFFICIENT` even though the stored scope claims
 * calendar access (a scope revoked at myaccount.google.com doesn't
 * invalidate the refresh token, so this is the only signal that arrives).
 * A no-op if the identity has no stored token.
 */
export function clearGmailTokenScope(identityId: string): void {
  const all = loadGmailTokens();
  const entry = all[identityId];
  if (!entry) return;
  entry.scope = null;
  writeFileSync(GMAIL_TOKENS_PATH, JSON.stringify(all, null, 2));
}

/** The secret each LLM provider reads its key from. */
export const LLM_KEY_ENV = {
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  proxy: "LLM_PROXY_API_KEY",
} as const satisfies Record<OneShotConfig["llmProvider"], SecretKey>;

export const LLM_PROVIDERS = Object.keys(LLM_KEY_ENV) as OneShotConfig["llmProvider"][];

/** A proxy origin as the client calls it: trimmed, without a trailing slash or `/v1`. */
export function llmProxyOrigin(raw: string | undefined): string {
  let base = (raw ?? "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return base.endsWith("/v1") ? base.slice(0, -3) : base;
}

/** This machine: the only place plain http keeps the key and prompts off the network. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Why the proxy key must not be sent to this origin, or null. Plain http is
 * allowed only on this machine: anywhere else the key and every prompt would
 * cross a network in cleartext (use https, or an SSH tunnel to loopback).
 */
export function llmProxyOriginProblem(origin: string): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "must be a URL such as http://127.0.0.1:8317";
  }
  if (url.protocol === "https:") return null;
  if (url.protocol !== "http:") return "must start with http:// or https://";
  return isLoopbackHost(url.hostname)
    ? null
    : "must use https:// unless the proxy is on this machine (or tunnelled to it)";
}

export function llmApiKey(provider: OneShotConfig["llmProvider"]): string | null {
  return process.env[LLM_KEY_ENV[provider]] ?? null;
}

export function oneshotEnvReady(): boolean {
  return Boolean(
    (process.env.CDP_API_KEY_ID &&
      process.env.CDP_API_KEY_SECRET &&
      process.env.CDP_WALLET_SECRET) ||
    process.env.AGENT_PRIVATE_KEY,
  );
}
