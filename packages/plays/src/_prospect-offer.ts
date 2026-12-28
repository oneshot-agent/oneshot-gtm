/**
 * The prospect offer: the founder's offer made specific to one prospect's
 * firm. It is the outcome the founder's product would deliver there, written
 * from everything known about the person and the firm. Every outreach
 * message opens with it.
 *
 * Product facts come only from config: `productOneLiner`, `productBrief`, and
 * `pilotOffer` (the general terms: a pilot, a trial, a partnership). The kinds
 * of goal a founder never offers come from `offerExclusions`: the writer is
 * told them and the judge rates such an offer `irrelevant`. `offerAnchor`
 * says which anchor to prefer where the research allows a choice. With
 * named `offers` or `approvedTerms` set (`offerSetupOf`), each offer is
 * fitted from one named offer, keeps what is assumed apart from what the
 * research shows, and the passing ones are ordered by the judge's scores.
 * Nothing here names a product or assumes what kind of offer a founder makes.
 *
 * Before the first send it is stored on the queue row (`payload.offer`, with
 * the ranked `offerCandidates`). The send hands it to the sequence it starts
 * (`cadence_state.offer_json`, see `_sequence-offer.ts`), which owns it from
 * then on, so every later touch carries the same one. An offer the founder
 * edited is never re-derived.
 *
 * The writer may decline (`{"skip": true, "why": ...}`). Its reason is kept
 * where the offer would be (`payload.offerSkip`, or the cadence's
 * `offer_json.skip`) with the hash of the input it read, so the founder sees
 * why, and the writer is not asked again until that input changes.
 */
import { createHash } from "node:crypto";
import {
  approvedTermsOf,
  currentFollowUpOfferPlays,
  currentNoOfferPlays,
  followUpOfferPlaysOf,
  getLedger,
  isPersonResearchDossier,
  commitmentOf,
  configForTarget,
  loadConfig,
  noOfferPlaysOf,
  logEvent,
  messageOpeningOf,
  namedOfferBody,
  namedOffersOf,
  offerAnchorOf,
  offerChecksOf,
  offerExclusionsOf,
  offerRulesOf,
  offerWriterOf,
  productBriefText,
  type OfferAnchor,
  type OfferCheck,
  sliceText,
} from "@oneshot-gtm/core";
import {
  callDecisions,
  complete,
  loadPrompt,
  topDecisionLabels,
  tryParseJsonObject,
  type DecisionsChoiceQuestion,
} from "@oneshot-gtm/intel";
import {
  nearDuplicateOffer,
  saysPrice,
  type NamedOffer,
  type NamedOfferRef,
} from "@oneshot-gtm/shared-types";
import {
  ANGLE_SEPARATOR,
  angleTextKey,
  describeTargetForAngle,
  edgeFieldOf,
  splitEdgeAngles,
} from "./_angles.ts";
import { openingLine, openingShapeFor } from "./_opening.ts";
import { slopFlags } from "./_lib.ts";
import { recentPosts } from "./_recent-posts.ts";

type AppConfig = ReturnType<typeof loadConfig>;
type JsonRecord = Record<string, unknown>;

/** Bump when the prompt or the lint changes: unedited offers re-derive. */
export const OFFER_PROMPT_VERSION = "offer-v10";

export const OFFER_MAX = {
  offer: 140,
  steps: 260,
  evidence: 200,
  return: 120,
  fit: 160,
  angle: 300,
  /** `value`, `stall`, `verify` and each of `hypotheses`. */
  claim: 200,
} as const;

/** Most `hypotheses` kept on one offer. */
const HYPOTHESES_MAX = 4;

/**
 * Output room for one writer reply. A fitted offer adds up to about 1,800
 * characters (`value`, `stall`, `verify`, a term and four hypotheses), so
 * five of them need twice the room: a reply cut short parses to nothing.
 */
const WRITER_MAX_TOKENS = 3000;
const FITTED_WRITER_MAX_TOKENS = 6000;

/** Offers written per prospect, ranked by return; the first is active. */
export const OFFER_COUNT = 5;
/** Angles written per active offer: the intro takes one, each follow-up another. */
export const OFFER_ANGLE_COUNT = 5;

const RESEARCH_MAX = 12_000;
const BRIEF_MAX = 6_000;
const THREAD_EMAIL_MAX = 1_500;
const THREAD_MAX = 4_000;

export interface ProspectOffer {
  /** The outcome for their firm, imperative, in their terms. */
  offer: string;
  /** How the product delivers it: verb phrases, material for the writer only. */
  steps: string;
  /** Short quotes from the research the offer rests on. Empty at role level. */
  evidence: string[];
  /** The firm's stage as the writer judged it, e.g. "scaling startup", "enterprise". */
  stage: string;
  /** `researched`: built on firm facts. `role`: research was thin, built on role and firm type. */
  level: "researched" | "role";
  /** What the firm gets back when the job is done, and how they would count it. */
  return?: string;
  /** The anchor it rests on (their product, or their firm) and the fact behind it. */
  fit?: string;
  /**
   * Which anchor it rests on, as the writer named it: the machine-readable
   * half of `fit`, which states the same thing in prose. Absent on every
   * offer written before the field existed, and on a founder's own edit, so
   * a reader treats absent as unknown rather than as `firm`.
   */
  anchor?: OfferAnchorKind;
  /**
   * The relevance judge's label (see `judgeOffers`). A fresh set keeps only
   * offers that passed (from offer-v7): `weak` is on offers written before
   * that, kept to make up the five, and on a re-judge of stored offers.
   */
  relevance?: OfferRelevance;
  /** 0–1: the probability of `relevant`, when the judge gives one. */
  relevanceScore?: number;
  /** One line: why the judge labelled it so. */
  relevanceWhy?: string;
  /** `<engine>:<model>` that judged it. */
  relevanceClassifier?: string;
  /** The named offer version it was fitted from, when the workspace has named offers. */
  named?: NamedOfferRef;
  /** What the buyer could recover: a hypothesis, never shown to the prospect as fact. */
  value?: string;
  /** Why the work may have stalled at this firm: a hypothesis. */
  stall?: string;
  /** How the buyer would verify success. */
  verify?: string;
  /** The approved term it would run under, as the founder wrote it; absent for none. */
  terms?: string;
  /** What is assumed and still to be tested. `evidence` holds the verified facts. */
  hypotheses?: string[];
  /** The judge's ranking scores (`OFFER_SCORE_KEYS`, 0–2 each), with named offers or approved terms. */
  scores?: OfferScores;
  /**
   * The model that wrote it (`complete()`'s answer): the workspace's
   * `llmModel`, or `offerWriter.fallbackModel` for an offer from a rewrite
   * round after a first set with none strong. Absent on offers written
   * before the field existed and on a founder's own.
   */
  writtenBy?: string;
  /**
   * Reasons this offer pays back, one per touch: the draft's angle pool when
   * set (see `overlayOfferAngles` in core). Written for the active offer.
   */
  angles?: string[];
  version: string;
  /** Hash of the inputs it was written from. */
  inputHash: string;
  /** Hash of the product config alone (one-liner, brief, terms): its claims rest on it. */
  productHash?: string;
  /**
   * Hash of the workspace's `offerExclusions` it was written or last judged
   * under (`offerExclusionsHash`). Absent on offers from before the field,
   * which read as written under no exclusions.
   */
  exclusionsHash?: string;
  /**
   * Hash of the workspace's `offerRules` and `offerChecks` it was written or
   * last judged under (`offerRulesHash`). Absent on offers from before the
   * fields, which are kept whatever the rules say now.
   */
  rulesHash?: string;
  /**
   * The prompt version a re-judge passed it under (`find rejudge-offers
   * --sequences`), when that is newer than the version it was written by. A
   * sequence keeps such an offer as current (`offerConfigIsCurrent`).
   */
  judgedVersion?: string;
  /**
   * Hash of the named offers and approved terms it was written under
   * (`offerSetupHash`). Absent when the workspace had neither, which is how
   * every offer from before the field reads.
   */
  setupHash?: string;
  /** Hash of the `commitment` it was written under; absent when there was none. */
  commitmentHash?: string;
  /** Set when the founder wrote or edited it. Never re-derived. */
  editedBy?: string;
  /**
   * When the founder approved this offer although the judge rated it `weak`.
   * Lives on this offer object only: picking another offer or writing new
   * ones starts without it, so the approval never carries over.
   */
  weakApprovedAt?: string;
  derivedAt: string;
}

export type OfferRelevance = "relevant" | "weak" | "irrelevant";

/** Which of the two anchors one offer rests on. */
export type OfferAnchorKind = "product" | "firm";

/** Longest skip reason kept: the writer's one line, clipped. */
export const OFFER_SKIP_WHY_MAX = 300;

/**
 * The writer's own refusal: it read the research and wrote no offer. Kept so
 * the founder is told why, and so the writer is not paid again for the same
 * answer: it stands while `inputHash` matches (as an offer's does) and is
 * replaced by any offer written or chosen.
 */
export interface OfferSkip {
  /** What the writer said, clipped. */
  why: string;
  version: string;
  /** Hash of the inputs it read (`offerInputHash`). */
  inputHash: string;
  /** Hash of the product config alone (`offerProductHash`). */
  productHash: string;
  /** Hash of the `offerExclusions` the writer read (`offerExclusionsHash`); absent reads as none. */
  exclusionsHash?: string;
  /** Hash of the `offerRules` and `offerChecks` it ran under (`offerRulesHash`); absent is kept. */
  rulesHash?: string;
  /** Hash of the named offers and approved terms it ran under (`offerSetupHash`); absent reads as none. */
  setupHash?: string;
  /**
   * On a skip because no offer passed (`noStrongOfferWhy`): the writer
   * settings its rounds ran under (`offerWriterHash`). New rounds or a
   * fallback model ask again. Absent on the writer's own refusal, and on a
   * no-strong-offer skip from before the field, which reads as the defaults.
   */
  writerHash?: string;
  skippedAt: string;
}

export function isOfferSkip(value: unknown): value is OfferSkip {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const o = value as Partial<OfferSkip>;
  return (
    typeof o.why === "string" &&
    typeof o.version === "string" &&
    typeof o.inputHash === "string" &&
    typeof o.productHash === "string" &&
    typeof o.skippedAt === "string"
  );
}

/**
 * Hash of the offer writer settings a no-strong-offer skip rests on: the
 * rewrite rounds and the fallback model when it is on (`offerWriterOf`).
 */
export function offerWriterHash(cfg: { offerWriter?: unknown }): string {
  const w = offerWriterOf(cfg);
  return createHash("sha256")
    .update([String(w.rounds), w.fallbackModel ?? ""].join("\u0000"))
    .digest("hex")
    .slice(0, 16);
}

/** The start every `noStrongOfferWhy` shares; the writer's own refusal is free text. */
const NO_STRONG_OFFER_WHY = /^no offer passed the relevance check\b/;

/**
 * True when the skip is not the writer's refusal but a set no round passed
 * (`noStrongOfferWhy`): it rests on the writer settings those rounds ran
 * under as well as on the research.
 */
export function isNoStrongOfferSkip(skip: OfferSkip): boolean {
  return NO_STRONG_OFFER_WHY.test(skip.why);
}

/**
 * True when a skip's writer settings are today's. The writer's own refusal
 * came before any rewrite round, so it rests on none and always is. A
 * no-strong-offer skip is while its `writerHash` matches; one from before
 * the field ran under the defaults.
 */
function skipWriterIsCurrent(skip: OfferSkip, cfg: { offerWriter?: unknown }): boolean {
  if (!isNoStrongOfferSkip(skip)) return true;
  // A skip from before the field ran under no `offerWriter`: three rounds, no fallback.
  const made = typeof skip.writerHash === "string" ? skip.writerHash : offerWriterHash({});
  return made === offerWriterHash(cfg);
}

/**
 * True when a stored skip still answers to today's inputs: the writer would
 * read the same, and a no-strong-offer skip's rounds would run the same
 * (`skipWriterIsCurrent`).
 */
export function offerSkipIsCurrent(
  stored: unknown,
  inputHash: string,
  cfg: {
    offerWriter?: unknown;
    offerExclusions?: unknown;
    offers?: unknown;
    approvedTerms?: unknown;
  },
  /** `DeriveOfferInput.approved`: a changed named-offer setup alone does not make it stale. */
  approved = false,
): stored is OfferSkip {
  return (
    isOfferSkip(stored) &&
    stored.version === OFFER_PROMPT_VERSION &&
    stored.inputHash === inputHash &&
    skipWriterIsCurrent(stored, cfg) &&
    offerExclusionsCurrent(stored, cfg) &&
    (approved || offerSetupCurrent(stored, cfg))
  );
}

/**
 * Hash of the workspace's `offerExclusions` as the writer and judge read
 * them (`offerExclusionsOf`). The list's text is hashed, never read.
 */
export function offerExclusionsHash(cfg: { offerExclusions?: unknown }): string {
  return createHash("sha256")
    .update(offerExclusionsOf(cfg).join("\u0000"))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Hash of the workspace's `offerRules` and `offerChecks` as the writer, the
 * judge and the checks read them (`offerRulesOf`, `offerChecksOf`).
 */
export function offerRulesHash(cfg: { offerRules?: unknown; offerChecks?: unknown }): string {
  return createHash("sha256")
    .update([...offerRulesOf(cfg), "\u0001", ...offerChecksOf(cfg)].join("\u0000"))
    .digest("hex")
    .slice(0, 16);
}

/**
 * True when an offer or skip was written (or judged) under today's
 * `offerExclusions`, and today's `offerRules` and `offerChecks`. One from
 * before the exclusions stamp existed reads as written under none, so a
 * workspace with no exclusions keeps every stored offer. One from before the
 * rules stamp is kept: the rules were part of the shipped prompt then.
 */
export function offerExclusionsCurrent(
  stored: { exclusionsHash?: unknown; rulesHash?: unknown },
  cfg: { offerExclusions?: unknown; offerRules?: unknown; offerChecks?: unknown },
): boolean {
  const made =
    typeof stored.exclusionsHash === "string" ? stored.exclusionsHash : offerExclusionsHash({});
  if (made !== offerExclusionsHash(cfg)) return false;
  return typeof stored.rulesHash !== "string" || stored.rulesHash === offerRulesHash(cfg);
}

/** The workspace's named offers and approved terms, as the writer, the judge and the lint read them. */
export interface OfferSetup {
  named: NamedOffer[];
  terms: string[];
  /** Set for offers written mid-sequence: they continue the thread, fitted or not. */
  namedOptional?: boolean;
}

type OfferSetupConfig = { offers?: unknown; approvedTerms?: unknown };

/** The workspace's named offers and approved terms; null when it has neither. */
export function offerSetupOf(cfg: OfferSetupConfig): OfferSetup | null {
  const named = namedOffersOf(cfg);
  const terms = approvedTermsOf(cfg);
  return named.length > 0 || terms.length > 0 ? { named, terms } : null;
}

/**
 * Hash of the named offers (id and body; a name is a label) and approved
 * terms an offer is written under. Null when the workspace has neither, so
 * such an offer carries no stamp and is stored as it always was.
 */
export function offerSetupHash(cfg: OfferSetupConfig): string | null {
  const setup = offerSetupOf(cfg);
  if (!setup) return null;
  const named = setup.named.map((o) => [o.id, namedOfferBody(o)]);
  return createHash("sha256")
    .update(JSON.stringify([named, setup.terms]))
    .digest("hex")
    .slice(0, 16);
}

/**
 * True when an offer or skip was written under today's named offers and
 * approved terms. One with no stamp was written under none. Checked for
 * queue rows only: a sequence keeps the offer it is carrying.
 */
export function offerSetupCurrent(stored: { setupHash?: unknown }, cfg: OfferSetupConfig): boolean {
  const made = typeof stored.setupHash === "string" ? stored.setupHash : null;
  return made === offerSetupHash(cfg);
}

/**
 * Each configured named offer's current version, by id, for an offer about
 * to be fitted: a body edited since is recorded as the next version here
 * (`ensureNamedOfferVersion`). An id is left out when its version could not
 * be read or stored.
 */
export function namedOfferVersions(setup: OfferSetup | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const offer of setup?.named ?? []) {
    try {
      out.set(offer.id, getLedger().ensureNamedOfferVersion(offer));
    } catch (err) {
      logEvent(
        "error.swallowed",
        { kind: "named-offer-version", message_120: ((err as Error).message ?? "").slice(0, 120) },
        "warn",
      );
    }
  }
  return out;
}

/** The writer's skip a queue payload carries, when it has one. */
export function offerSkipOf(payload: Record<string, unknown>): OfferSkip | null {
  const s = payload["offerSkip"];
  return isOfferSkip(s) ? s : null;
}

export function isProspectOffer(value: unknown): value is ProspectOffer {
  if (!value || typeof value !== "object") return false;
  const o = value as Partial<ProspectOffer>;
  return typeof o.offer === "string" && o.offer.trim().length > 0 && typeof o.steps === "string";
}

/**
 * Plays whose message is not an offer: a learning interview, a survey, a
 * customer's onboarding call, a missed demo, a launch repost, a public reply.
 * They get no prospect offer and no OFFER block. `multiplier` pitches the
 * founder's member offer verbatim from config, never a written one, and
 * `influencer` makes one of the workspace's two asks. A workspace adds its
 * own with `noOfferPlays` (`playMakesOffer`).
 */
export const NO_OFFER_PLAYS: ReadonlySet<string> = new Set([
  "discovery-interview",
  "pmf-survey",
  "concierge",
  "demo-no-show",
  "x-amplify",
  "x-amplify-dm",
  "community-reply",
  "multiplier",
  "influencer",
]);

/**
 * True when rows of this play get a prospect offer: it is not one of
 * `NO_OFFER_PLAYS` and not one of the workspace's `noOfferPlays`. `cfg` is
 * the whole config when the caller has it; without one the config file is
 * read as it is now (`currentNoOfferPlays`).
 */
export function playMakesOffer(playName: string, cfg?: { noOfferPlays?: unknown }): boolean {
  if (NO_OFFER_PLAYS.has(playName)) return false;
  const own = cfg ? noOfferPlaysOf(cfg) : currentNoOfferPlays();
  return !own.includes(playName);
}

/**
 * True when every touch after the first carries the sequence's offer: the
 * play makes offers, or the workspace lists it in both `noOfferPlays` and
 * `followUpOfferPlays`. Never for `NO_OFFER_PLAYS`.
 */
export function playMakesSequenceOffer(
  playName: string,
  cfg?: { noOfferPlays?: unknown; followUpOfferPlays?: unknown },
): boolean {
  if (playMakesOffer(playName, cfg)) return true;
  if (NO_OFFER_PLAYS.has(playName)) return false;
  const followUps = cfg ? followUpOfferPlaysOf(cfg) : currentFollowUpOfferPlays();
  return followUps.includes(playName);
}

function offerPlayAllowed(
  playName: string,
  cfg: { noOfferPlays?: unknown; followUpOfferPlays?: unknown },
  sequence: boolean | undefined,
): boolean {
  return sequence ? playMakesSequenceOffer(playName, cfg) : playMakesOffer(playName, cfg);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${sliceText(text, max - 1)}…` : text;
}

function compactJson(value: unknown, drop: ReadonlySet<string>): string {
  return JSON.stringify(value, (key, v) => (drop.has(key) ? undefined : v));
}

const PERSON_NOISE = new Set(["version", "seed", "researchedAt", "status", "receiptIds", "cost"]);
const PRODUCT_NOISE = new Set(["version", "researchedAt", "status", "warning", "cost", "kind"]);

/** Longest GitHub record kept: the profile and their own repositories. */
const GITHUB_EVIDENCE_MAX = 3_000;

/**
 * True when offers of this prompt version read the row's `githubEvidence` as
 * its own section (from offer-v6). Older versions read the row alone, which
 * drops any field over 240 characters, so that record never reached them.
 */
function readsGithubEvidence(version: string): boolean {
  const n = /^offer-v(\d+)$/.exec(version)?.[1];
  return n === undefined || Number(n) >= 6;
}

/**
 * Everything known about the person and the firm, as one text the offer is
 * written from and its evidence and numbers are checked against. `version`
 * builds the text as that prompt version read it: an older one to check a
 * kept offer's input hash against the research it was written from.
 */
export function offerResearchText(
  target: object,
  dossier?: string | null,
  version: string = OFFER_PROMPT_VERSION,
): string {
  const t = target as JsonRecord;
  const parts: string[] = [];
  const github = readsGithubEvidence(version) ? githubEvidenceOf(t) : "";
  // A short record would also be a row line; it is read once, in its own section.
  const rowFields = github ? { ...t, githubEvidence: undefined } : t;
  const row = describeTargetForAngle(rowFields, null).trim();
  if (row) parts.push(`HOW THEY WERE FOUND AND WHAT THE ROW SAYS:\n${row}`);
  // What they build themselves: their profile and their own repositories.
  if (github) parts.push(`THEIR GITHUB:\n${clip(github, GITHUB_EVIDENCE_MAX)}`);
  const person = t["personResearch"];
  if (isPersonResearchDossier(person) && person.status !== "unavailable") {
    parts.push(`PERSON RESEARCH:\n${clip(compactJson(person, PERSON_NOISE), 4_000)}`);
  }
  const firm = t["productResearch"] as JsonRecord | undefined;
  if (firm && typeof firm === "object" && firm["status"] !== "unavailable") {
    const sources = Array.isArray(firm["sources"]) ? (firm["sources"] as JsonRecord[]) : [];
    const pages = sources
      .filter((s) => typeof s["excerpt"] === "string" && (s["excerpt"] as string).trim())
      .map((s) => `${String(s["url"] ?? "")}\n${clip(String(s["excerpt"]), 2_500)}`);
    if (pages.length > 0) parts.push(`THEIR OWN PAGES:\n${pages.join("\n\n")}`);
    if (firm["external"]) {
      parts.push(`FIRM RESEARCH:\n${clip(compactJson(firm["external"], PRODUCT_NOISE), 5_000)}`);
    }
  }
  const posts = recentPosts(t);
  if (posts.length > 0) parts.push(`THEIR RECENT POSTS:\n${posts.join("\n")}`);
  const extra = dossier?.trim();
  if (extra) parts.push(`ENRICHMENT:\n${clip(extra, 4_000)}`);
  return clip(parts.join("\n\n"), RESEARCH_MAX);
}

function githubEvidenceOf(t: JsonRecord): string {
  const v = t["githubEvidence"];
  return typeof v === "string" ? v.trim() : "";
}

const TITLE_KEYS = ["title", "newTitle", "jobTitle"];
const COMPANY_KEYS = ["company", "newCompany", "guestCompany", "businessName", "municipality"];

function firstString(t: JsonRecord, keys: string[]): string {
  for (const k of keys) {
    const v = t[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "(unknown)";
}

export function offerInputHash(
  research: string,
  cfg: Pick<AppConfig, "productOneLiner" | "productBrief" | "pilotOffer" | "commitment">,
  /** The prompt version the hash is for: an older one to check a kept offer. */
  version: string = OFFER_PROMPT_VERSION,
): string {
  return createHash("sha256")
    .update(
      [
        version,
        research,
        cfg.productOneLiner ?? "",
        productBriefText(cfg) ?? "",
        cfg.pilotOffer ?? "",
        ...commitmentPart(cfg),
      ].join("\u0000"),
    )
    .digest("hex")
    .slice(0, 16);
}

/** Spread into an offer's hashes: nothing when no commitment is set, so stored offers stay current. */
function commitmentPart(cfg: { commitment?: unknown }): string[] {
  const commitment = commitmentOf(cfg);
  return commitment ? [commitment] : [];
}

/** What an offer written now is stamped with (`commitmentHash`); null without a commitment. */
export function commitmentHash(cfg: { commitment?: unknown }): string | null {
  const commitment = commitmentOf(cfg);
  return commitment ? createHash("sha256").update(commitment).digest("hex").slice(0, 16) : null;
}

/** Hash of the product config an offer's claims rest on. */
export function offerProductHash(
  cfg: Pick<AppConfig, "productOneLiner" | "productBrief" | "pilotOffer" | "commitment">,
): string {
  return createHash("sha256")
    .update(
      [
        cfg.productOneLiner ?? "",
        productBriefText(cfg) ?? "",
        cfg.pilotOffer ?? "",
        ...commitmentPart(cfg),
      ].join("\u0000"),
    )
    .digest("hex")
    .slice(0, 16);
}

/** True when the founder approved this offer although the judge rated it `weak`. */
function offerWeakApproved(offer: Pick<ProspectOffer, "weakApprovedAt">): boolean {
  return typeof offer.weakApprovedAt === "string" && offer.weakApprovedAt.trim().length > 0;
}

/**
 * True when the stored offer still answers to today's inputs, today's
 * `offerExclusions` and today's named offers and approved terms, or the
 * founder wrote it. `cfg` defaults to the config
 * file as it is now.
 */
export function offerIsCurrent(
  stored: unknown,
  inputHash: string,
  cfg: { offerExclusions?: unknown; offers?: unknown; approvedTerms?: unknown } = loadConfig(),
  /** `DeriveOfferInput.approved`: a changed named-offer setup alone does not make it stale. */
  approved = false,
): stored is ProspectOffer {
  if (!isProspectOffer(stored)) return false;
  if (typeof stored.editedBy === "string" && !!stored.editedBy?.trim()) return true;
  return (
    stored.version === OFFER_PROMPT_VERSION &&
    stored.inputHash === inputHash &&
    offerExclusionsCurrent(stored, cfg) &&
    (approved || offerSetupCurrent(stored, cfg))
  );
}

/**
 * True when an offer was written, or re-judged and passed
 * (`judgedVersion`), under today's prompt version, product config and
 * `offerExclusions`: what a sequence's offer must be to be restated. The
 * research it rests on is not checked (a sequence keeps its offer while the
 * firm's research grows). Says nothing of the founder's own or approved
 * offers, which callers keep whatever this says.
 */
export function offerConfigIsCurrent(
  offer: Pick<
    Partial<ProspectOffer>,
    "version" | "judgedVersion" | "productHash" | "exclusionsHash"
  >,
  cfg: Pick<AppConfig, "productOneLiner" | "productBrief" | "pilotOffer" | "commitment"> & {
    offerExclusions?: unknown;
  },
): boolean {
  return (
    (offer.version === OFFER_PROMPT_VERSION || offer.judgedVersion === OFFER_PROMPT_VERSION) &&
    offer.productHash === offerProductHash(cfg) &&
    offerExclusionsCurrent(offer, cfg)
  );
}

/**
 * True when an offer the founder approved (`weakApprovedAt`) was written from
 * the same research and product config as today's, under any prompt version.
 * The research is rebuilt as the offer's own version read it, so a prompt
 * bump alone, or a new section a later version reads, never rewrites an
 * offer the founder read and approved; new research or a new brief still does.
 */
function approvedOfferStands(
  stored: unknown,
  target: JsonRecord,
  dossier: string | null | undefined,
  cfg: Pick<AppConfig, "productOneLiner" | "productBrief" | "pilotOffer" | "commitment">,
): stored is ProspectOffer {
  return (
    isProspectOffer(stored) &&
    offerWeakApproved(stored) &&
    stored.inputHash ===
      offerInputHash(offerResearchText(target, dossier, stored.version), cfg, stored.version)
  );
}

const BANNED: Array<[flag: string, pattern: RegExp]> = [
  ["price", /[$€£¥]|\b(usd|eur|discount\w*|pricing|priced|per (month|seat|call|user))\b/i],
  ["link", /https?:\/\/|www\.|\b[a-z0-9-]+\.(com|ai|io|dev|co|org|net|app)\b/i],
  [
    "observation",
    /\b(you mentioned|i noticed|noticed (that|you|your)|saw (that|you|your)|i came across|congrat\w*|your recent post)\b/i,
  ],
  ["punctuation", /[!"“”—–]|--/],
  // A promise the founder never made: the offer states an outcome, not a warranty.
  ["guarantee", /\bguarantee\w*\b/i],
];

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const ECHO_STOPWORDS = new Set(
  (
    "a an the and or but of to in on at by for with from into onto over under your their our its " +
    "this that these those it they them you we i is are be been was were as so than then very " +
    "can will would could should may might each every any all one own do does did not no"
  ).split(" "),
);

/** Three-word phrases of a text, lowercased. */
function trigrams(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const out = new Set<string>();
  for (let i = 0; i + 2 < words.length; i++) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

/**
 * Adjacent pairs of content words, lowercased, stopwords dropped and a plural
 * "s" trimmed: "done-checks outside your models" and "a done check outside the
 * model" share "done check" and "check outside model"'s pairs. Rephrasing the
 * product's own wording does not escape it.
 */
function contentBigrams(text: string): Set<string> {
  const words = (text.toLowerCase().match(/[a-z0-9']+/g) ?? [])
    .filter((w) => !ECHO_STOPWORDS.has(w))
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
  const out = new Set<string>();
  for (let i = 0; i + 1 < words.length; i++) out.add(`${words[i]} ${words[i + 1]}`);
  return out;
}

/**
 * An offer that is awareness, not an execution: it leads with watching or
 * reporting, or promises visibility. Product-neutral: whatever a product
 * notices, the offer is what gets done about it. Steps and angles may still
 * name watching as the mechanism.
 */
const AWARENESS_LEAD =
  /^(?:track|monitor|watch|observe|alert|notify|surface|flag|report|ground|stay|keep|maintain)\b/i;
const AWARENESS_ANYWHERE = /\b(?:visibility|insights?|dashboards?|alerts?|alerting)\b/i;

/**
 * An offer that is one pass of checking, not a goal: it leads with a check
 * verb. Product-neutral: whatever a product checks, the offer is what the
 * checking wins, and the check belongs in steps. Only the first word counts,
 * so a goal that names a check later on still passes.
 */
const CHECK_LEAD = /^(?:vet|verify|validate|screen|scan|audit|check)\b/i;

/**
 * An offer that names the system instead of the result: "put into production
 * the system that…". The founder (2026-10-29): saying that in an offer is
 * wrong; the offer is what is true for their firm when the goal is reached.
 */
const SYSTEM_WRAPPER =
  /\b(?:put\s+(?:[\w'’-]+\s+){0,6}into\s+production|the\s+system\s+that|deploy(?:s|ed|ing)?\s+(?:a|the)\s+system)\b/i;

/**
 * An offer to get listed, certified or approved on a platform whose own
 * evidence is that platform's entry page: a partner, marketplace or directory
 * page with an entry after it ("/partners/<entry>"), on a host whose own name
 * the offer names ("sap.com/.../partners/<entry>" for a goal on SAP). Such a
 * page in the research is the listing itself, so the goal is already reached.
 * Kept narrow on purpose: every part must hold. The page must name an entry
 * (a bare "/partners" or "/marketplace" page may be the programme), pages that
 * are often the firm's own ("/integrations", "/apps") never count, and an
 * entry on another platform than the one the goal names never counts. When
 * the platform cannot be matched, the evidence-aware judge decides.
 */
const LISTING_GOAL =
  /\b(?:listed|listing|certified|certification|accredited|accreditation|approved|approval)\b/i;
const LISTING_PLATFORM =
  /\b(?:marketplaces?|partners?|partner\s+(?:ecosystem|network|programme|program|directory)|ecosystem|directory|app\s?store|appexchange)\b/i;
/** Path segments that open a partner, marketplace or directory entry ("/partners/<entry>"). */
const LISTING_PATH_SEGMENTS = new Set([
  "partner",
  "partners",
  "partner-directory",
  "marketplace",
  "directory",
  "listing",
  "listings",
  "appexchange",
  "ecosystem",
]);
/** Characters that end a URL inside a quote. */
const URL_END_CHARS = new Set(['"', "'", "<", ">"]);
/** Host labels that name no platform: subdomains, directory words and suffixes. */
const GENERIC_HOST_LABELS = new Set(
  (
    "www www2 m en us uk eu global partners partner partnerportal marketplace marketplaces apps app " +
    "store appstore directory ecosystem listings listing solutions solution products product catalog " +
    "community developer developers docs portal hub cloud services " +
    "com co org net io ai dev biz info gov edu ac"
  ).split(" "),
);

/**
 * The URLs in a quote, parsed. Linear in the quote's length: split on
 * whitespace, cut each token at the first "http://" or "https://" and at the
 * first quote or angle bracket, and let `URL` parse the rest. No regular
 * expression runs over the quote's URLs, so no input can make it slow.
 */
function urlsIn(quote: string): URL[] {
  const out: URL[] = [];
  for (const token of quote.split(/\s/)) {
    const lower = token.toLowerCase();
    const at = [lower.indexOf("https://"), lower.indexOf("http://")]
      .filter((i) => i >= 0)
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (at === Infinity) continue;
    let end = at;
    while (end < token.length && !URL_END_CHARS.has(token[end]!)) end++;
    try {
      out.push(new URL(token.slice(at, end)));
    } catch {
      // Not a URL after all: nothing to match.
    }
  }
  return out;
}

/** True when the URL's path has a listing segment with an entry of 3+ characters after it. */
function isListingEntry(url: URL): boolean {
  const segments = url.pathname.split("/");
  for (let i = 0; i + 1 < segments.length; i++) {
    if (LISTING_PATH_SEGMENTS.has(segments[i]!.toLowerCase()) && segments[i + 1]!.length >= 3) {
      return true;
    }
  }
  return false;
}

/** The labels of a host that can name its platform: "partners.sap.com" gives "sap". */
function platformLabels(host: string): string[] {
  const labels = host.toLowerCase().split(".").filter(Boolean);
  // The last label is the suffix (".com", ".de"); a bare host names nothing.
  return labels
    .slice(0, -1)
    .filter((l) => l.length >= 3 && !GENERIC_HOST_LABELS.has(l) && /^[a-z0-9-]+$/.test(l));
}

/** True when the offer names this label as a word ("example-platform" also as "example platform" or "exampleplatform"). */
function offerNamesLabel(offer: string, label: string): boolean {
  const parts = label.split("-").filter(Boolean);
  if (parts.length === 0) return false;
  const words = offer
    .toLowerCase()
    .split(/[^a-z0-9]/)
    .filter(Boolean);
  const joined = parts.join("");
  for (let i = 0; i < words.length; i++) {
    if (words[i] === joined) return true;
    if (parts.every((part, k) => words[i + k] === part)) return true;
  }
  return false;
}

export function isAlreadyMetOffer(offer: string, evidence: readonly string[]): boolean {
  if (!LISTING_GOAL.test(offer) || !LISTING_PLATFORM.test(offer)) return false;
  return evidence.some((quote) =>
    urlsIn(quote).some(
      (url) =>
        isListingEntry(url) &&
        platformLabels(url.hostname).some((label) => offerNamesLabel(offer, label)),
    ),
  );
}

export function isSystemWrapperOffer(offer: string): boolean {
  return SYSTEM_WRAPPER.test(offer);
}

export function isCheckOffer(offer: string): boolean {
  return CHECK_LEAD.test(offer.trim());
}

export function isAwarenessOffer(offer: string): boolean {
  const text = offer.trim();
  return AWARENESS_LEAD.test(text) || AWARENESS_ANYWHERE.test(text);
}

/**
 * Lint flags for a written offer, keyed on the output alone. An offer that
 * fails gets one repair round, then is dropped.
 */
export function lintOffer(
  parts: {
    offer: string;
    steps: string;
    evidence: string[];
    level: ProspectOffer["level"];
    return?: string;
    fit?: string;
  } & OfferFitParts,
  research: string,
  /** The product's description (one-liner and brief). */
  product = "",
  /** The one-liner alone: positioning, never an outcome. */
  oneLiner = "",
  /** The pattern checks the workspace runs (`offerChecksOf`); none by default. */
  checks: readonly OfferCheck[] = [],
  /** The workspace's named offers and approved terms (`offerSetupOf`); none by default. */
  setup: OfferSetup | null = null,
): string[] {
  const flags: string[] = [];
  const offer = parts.offer.trim();
  const steps = parts.steps.trim();
  if (!offer || !steps) return ["empty"];
  const ret = (parts.return ?? "").trim();
  if (offer.length > OFFER_MAX.offer) flags.push("offer-too-long");
  if (steps.length > OFFER_MAX.steps) flags.push("steps-too-long");
  if (ret.length > OFFER_MAX.return) flags.push("return-too-long");
  const fit = (parts.fit ?? "").trim();
  if (fit.length > OFFER_MAX.fit) flags.push("fit-too-long");
  flags.push(...offerCheckFlags(offer, checks));
  if (isAlreadyMetOffer(offer, parts.evidence)) flags.push("offer-already-met");
  if (parts.level === "researched" && !ret) flags.push("no-return");
  const both = `${offer} ${steps} ${ret}`;
  for (const [flag, pattern] of BANNED) if (pattern.test(both)) flags.push(flag);
  if (setup) flags.push(...lintOfferFit(parts, research, setup, flags));
  const haystack = normalizeForMatch(research);
  // The fit is the writer's reasoning, shown to the founder only: its
  // numbers must still come from the research.
  // A fitted offer may also repeat a number its own named offer states.
  const own = namedOfferText(parts.named, setup);
  for (const n of `${both} ${fit}`.match(/\d[\d,.]*/g) ?? []) {
    const bare = n.replace(/[.,]$/, "");
    if (!research.includes(bare) && !holdsNumber(own, bare))
      flags.push(`number-not-in-research:${n}`);
  }
  if (parts.level === "researched" && parts.evidence.length === 0) flags.push("no-evidence");
  // With a setup the evidence is shown as facts before a call, whatever the level.
  if (parts.level === "researched" || setup) {
    for (const quote of parts.evidence) {
      const q = normalizeForMatch(quote).replace(/^["']|["']$/g, "");
      if (q && !haystack.includes(q)) flags.push(`evidence-not-in-research:${clip(quote, 40)}`);
    }
  }
  if (steps.split(/,| and /).filter((p) => p.trim()).length < 2) flags.push("steps-too-few");
  // The offer is their outcome, not the product's mechanism. The one-liner
  // is pure positioning, so any pair of its content words, however
  // rephrased, means it leaked in. The brief also names what the product
  // works on (filings, registries), which an offer may name, so only an exact
  // three-word phrase from it counts. Either is allowed when their own
  // research uses it.
  const researchPairs = contentBigrams(research);
  const linePairs = contentBigrams(oneLiner);
  const briefPhrases = trigrams(product);
  const researchPhrases = trigrams(research);
  const echoed = [
    ...[...contentBigrams(offer)].filter((g) => linePairs.has(g) && !researchPairs.has(g)),
    ...[...trigrams(offer)].filter((g) => briefPhrases.has(g) && !researchPhrases.has(g)),
  ];
  if (echoed.length > 0) flags.push(`offer-echoes-product:${echoed.join(", ")}`);
  return flags;
}

/** What an offer fitted under named offers or approved terms adds to the writer's fields. */
type OfferFitParts = Pick<
  Partial<ProspectOffer>,
  "named" | "value" | "stall" | "verify" | "terms" | "hypotheses"
>;

/** The numbers in a text, as `lintOffer` reads them. */
function numbersIn(text: string): string[] {
  return (text.match(/\d[\d,.]*/g) ?? []).map((n) => n.replace(/[.,]$/, ""));
}

/**
 * True when `text` holds the number as a whole: "20" is not in "2020",
 * "1,200" or "0.20". A scan, not a pattern built from the number.
 */
function holdsNumber(text: string, n: string): boolean {
  if (!n) return false;
  for (let at = text.indexOf(n); at !== -1; at = text.indexOf(n, at + 1)) {
    const end = at + n.length;
    const before = isDigit(text[at - 1]) || (joinsDigits(text[at - 1]) && isDigit(text[at - 2]));
    const after = isDigit(text[end]) || (joinsDigits(text[end]) && isDigit(text[end + 1]));
    if (!before && !after) return true;
  }
  return false;
}

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";
const joinsDigits = (c: string | undefined): boolean => c === "," || c === ".";

/**
 * A fitted offer's own named offer, as the text its numbers may come from;
 * empty for none. Its `problem` is a hypothesis, so a number there is no fact.
 */
function namedOfferText(named: OfferFitParts["named"], setup: OfferSetup | null): string {
  const own = setup?.named.find((o) => o.id === named?.id);
  return own ? `${own.work} ${own.verify}` : "";
}

/** The text without its closing dots. A scan, not a pattern: a long run of dots cannot make it slow. */
function withoutClosingDots(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === ".") end--;
  return text.slice(0, end);
}

/** The approved entry a `terms` text names, whitespace, case and a closing period aside; null for none. */
export function approvedTerm(terms: string, approved: readonly string[]): string | null {
  const key = (t: string): string => withoutClosingDots(normalizeForMatch(t));
  const wanted = key(terms);
  return approved.find((entry) => key(entry) === wanted) ?? null;
}

/**
 * Flags for what a fitted offer adds (`OfferFitParts`). `terms` must be an
 * approved entry, the only place a price may stand. What is assumed
 * (`value`, `stall`, `hypotheses`) carries no number the research lacks: a
 * figure there reads as a fact. `seen` are the flags already raised.
 */
function lintOfferFit(
  parts: OfferFitParts,
  research: string,
  setup: OfferSetup,
  seen: readonly string[],
): string[] {
  const flags: string[] = [];
  const named = setup.named.find((o) => o.id === parts.named?.id);
  if (setup.named.length > 0 && !named && !setup.namedOptional) flags.push("no-named-offer");
  const value = (parts.value ?? "").trim();
  const stall = (parts.stall ?? "").trim();
  const verify = (parts.verify ?? "").trim();
  const hypotheses = (parts.hypotheses ?? []).map((h) => h.trim()).filter(Boolean);
  for (const [name, text] of [
    ["value", value],
    ["stall", stall],
    ["verify", verify],
    ...hypotheses.map((h): [string, string] => ["hypothesis", h]),
  ] as Array<[string, string]>) {
    if (text.length > OFFER_MAX.claim && !flags.includes(`${name}-too-long`))
      flags.push(`${name}-too-long`);
  }
  const terms = (parts.terms ?? "").trim();
  if (terms && !approvedTerm(terms, setup.terms)) flags.push("terms-not-approved");
  const assumed = [value, stall, ...hypotheses].join(" ");
  // Compared with fullwidth digits read as plain ones; the stored text is not changed.
  const known = research.normalize("NFKC");
  for (const n of numbersIn(assumed.normalize("NFKC"))) {
    if (!holdsNumber(known, n)) flags.push(`hypothesis-as-fact:${n}`);
  }
  // The check may count in the named offer's own words ("within 30 days").
  const own = namedOfferText(parts.named, setup).normalize("NFKC");
  for (const n of numbersIn(verify.normalize("NFKC"))) {
    if (!holdsNumber(known, n) && !holdsNumber(own, n)) flags.push(`number-not-in-research:${n}`);
  }
  const fitted = `${assumed} ${verify}`;
  for (const [flag, pattern] of BANNED) {
    if (flag !== "price" && flag !== "guarantee") continue;
    // An amount is a price however it is written ("2,000 dollars"), research or not.
    const hit = pattern.test(fitted) || (flag === "price" && saysPrice(fitted));
    if (hit && !seen.includes(flag)) flags.push(flag);
  }
  return flags;
}

interface RawOffer {
  named?: unknown;
  value?: unknown;
  stall?: unknown;
  verify?: unknown;
  terms?: unknown;
  hypotheses?: unknown;
  offer?: unknown;
  steps?: unknown;
  evidence?: unknown;
  stage?: unknown;
  level?: unknown;
  return?: unknown;
  fit?: unknown;
  anchor?: unknown;
  skip?: unknown;
}

/** The workspace's setup and each named offer's current version, for reading and linting a reply. */
interface OfferFit {
  setup: OfferSetup;
  versions: ReadonlyMap<string, number>;
}

/** One line of a reply: whitespace flattened, no closing period; empty for anything but text. */
function replyLine(v: unknown): string {
  return typeof v === "string" ? withoutClosingDots(v.replace(/\s+/g, " ").trim()) : "";
}

/** What a fitted offer adds, read from the writer's reply; each field only when it says something. */
function readFit(raw: RawOffer, fit: OfferFit): OfferFitParts {
  const id = typeof raw.named === "string" ? raw.named.trim() : "";
  const version = fit.versions.get(id);
  const [value, stall, verify] = [raw.value, raw.stall, raw.verify].map(replyLine);
  // An approved entry is kept as the founder wrote it; anything else is left for the lint.
  const said = typeof raw.terms === "string" ? raw.terms.replace(/\s+/g, " ").trim() : "";
  const terms = approvedTerm(said, fit.setup.terms) ?? said;
  const hypotheses = (Array.isArray(raw.hypotheses) ? raw.hypotheses : [])
    .map(replyLine)
    .filter(Boolean)
    .slice(0, HYPOTHESES_MAX);
  return {
    ...(version !== undefined ? { named: { id, version } } : {}),
    ...(value ? { value } : {}),
    ...(stall ? { stall } : {}),
    ...(verify ? { verify } : {}),
    ...(terms ? { terms } : {}),
    ...(hypotheses.length > 0 ? { hypotheses } : {}),
  };
}

function readRaw(
  raw: RawOffer,
  fitting: OfferFit | null = null,
): Omit<ProspectOffer, "version" | "inputHash" | "derivedAt"> | null {
  if (raw.skip === true) return null;
  const offer = typeof raw.offer === "string" ? raw.offer.trim().replace(/[.]+$/, "") : "";
  const steps = typeof raw.steps === "string" ? raw.steps.trim().replace(/[.]+$/, "") : "";
  if (!offer || !steps) return null;
  const evidence = Array.isArray(raw.evidence)
    ? raw.evidence
        .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        .map((e) => clip(e.trim(), OFFER_MAX.evidence))
        .slice(0, 4)
    : [];
  const ret = typeof raw.return === "string" ? raw.return.trim().replace(/[.]+$/, "") : "";
  const fit = typeof raw.fit === "string" ? raw.fit.trim().replace(/[.]+$/, "") : "";
  // Absent or anything else stays absent: unknown, never a guessed "firm".
  const anchor = raw.anchor === "product" || raw.anchor === "firm" ? raw.anchor : null;
  return {
    offer,
    steps,
    evidence,
    stage: typeof raw.stage === "string" ? raw.stage.trim().slice(0, 60) : "",
    level: raw.level === "role" ? "role" : "researched",
    ...(ret ? { return: ret } : {}),
    ...(fit ? { fit } : {}),
    ...(anchor ? { anchor } : {}),
    ...(fitting ? readFit(raw, fitting) : {}),
  };
}

/** The offers in a model reply: `{offers: [...]}`, or a lone offer object; a skip with its why. */
function readRawList(content: string): RawOffer[] | { skip: string } {
  const parsed = tryParseJsonObject<{ offers?: unknown; skip?: unknown; why?: unknown } & RawOffer>(
    content,
    {},
  );
  if (parsed.skip === true) {
    const why = typeof parsed.why === "string" ? parsed.why.replace(/\s+/g, " ").trim() : "";
    return { skip: clip(why, OFFER_SKIP_WHY_MAX) };
  }
  if (Array.isArray(parsed.offers)) {
    return parsed.offers.filter(
      (o): o is RawOffer => !!o && typeof o === "object" && !Array.isArray(o),
    );
  }
  return typeof parsed.offer === "string" ? [parsed] : [];
}

/** One email a sequence already sent, as the offer writer is shown it. */
export interface OfferThreadEmail {
  subject: string;
  body: string;
}

export interface DeriveOfferInput {
  target: object;
  /** Extra research the caller holds (a play's enrichment dossier). */
  dossier?: string | null;
  playName: string;
  cfg?: AppConfig;
  /**
   * The emails already sent in this sequence, oldest first, for an offer
   * written mid-sequence: the offer continues what they named. Context for
   * the writer only, never research: nothing in it grounds a number, a
   * quote or the evidence.
   */
  thread?: ReadonlyArray<OfferThreadEmail>;
  /**
   * Offers the writer must not write again: the set "New offers" replaces.
   * Its first message names them, and a reply that repeats one is dropped
   * as a repeat.
   */
  avoid?: ReadonlyArray<string>;
  /**
   * The queue row the target came from, for the company research a weak set
   * gets before it is written again (`registerOfferResearch`). Absent, that
   * round writes from what the target holds. `waitMs` bounds the wait on a
   * click (see `OfferResearch`).
   */
  research?: { queueRowId: number; source: string; waitMs?: number };
  /** Told what each model call and research read cost, in USD. */
  onCost?: (usd: number) => void;
  /** For a touch after the first: checked with `playMakesSequenceOffer`. */
  sequence?: boolean;
  /**
   * The queue row is approved and about to be sent: its offer, or the
   * writer's skip, stands when only the named offers or approved terms
   * changed since, so nothing goes out that was not reviewed. Anything else
   * still rewrites it.
   */
  approved?: boolean;
}

/** What the registered company research gave: the target, with research added when any came back. */
export interface OfferResearchResult {
  target: JsonRecord;
  /** True when new research is on the target. */
  researched: boolean;
  costUsd: number;
}

/**
 * Reads the firm's pages and its outside research for an offer, from the
 * queue row the target came from. Registered by `@oneshot-gtm/find`
 * (offer-research.ts), which owns company research, its per-row spend cap and
 * which rows need it, so plays never imports find. With `waitMs`, a read
 * still running past it comes back with the target as it was, and lands on a
 * live queue row when it finishes. Never throws.
 */
export type OfferResearch = (input: {
  target: JsonRecord;
  playName: string;
  queueRowId: number;
  source: string;
  waitMs?: number;
}) => Promise<OfferResearchResult>;

let offerResearch: OfferResearch | null = null;

export function registerOfferResearch(fn: OfferResearch | null): void {
  offerResearch = fn;
}

/** The registered company research; the target as it was when none is registered. */
export async function researchForOffer(
  input: Parameters<OfferResearch>[0],
): Promise<OfferResearchResult> {
  if (!offerResearch) return { target: input.target, researched: false, costUsd: 0 };
  return offerResearch(input);
}

/** True when the target's company research has its outside half (`status: "complete"`). */
function hasCompleteResearch(target: JsonRecord): boolean {
  const firm = target["productResearch"];
  return !!firm && typeof firm === "object" && (firm as JsonRecord)["status"] === "complete";
}

/** A row's offers: the active one (with its angles) and the ranked list it came from. */
export interface OfferSet {
  offer: ProspectOffer;
  candidates: ProspectOffer[];
}

/**
 * No offer, because the writer declined or no offer passed the judge in any
 * round: its reason, for the caller to keep and show.
 */
export interface OfferSkipped {
  skipped: OfferSkip;
}

/** What one writer run gave: the offers that passed, or, when none came back, the writer's skip. */
export interface DerivedOffers {
  offers: ProspectOffer[];
  /** Set only when no offer came back: the writer declined, or none passed (`noStrongOfferWhy`). */
  skip: OfferSkip | null;
}

/** True when an offer lookup ended in the writer's skip rather than an offer. */
export function isOfferSkipped(value: unknown): value is OfferSkipped {
  return !!value && typeof value === "object" && isOfferSkip((value as OfferSkipped).skipped);
}

/** The THREAD SO FAR block: each sent email, capped, oldest first. */
function threadBlock(thread: ReadonlyArray<OfferThreadEmail> | undefined): string | null {
  const emails = (thread ?? []).filter((e) => e.body.trim());
  if (emails.length === 0) return null;
  const parts = emails.map(
    (e, i) =>
      `--- email ${i + 1} ---\nSubject: ${clip(e.subject.trim(), 200)}\n${clip(e.body.trim(), THREAD_EMAIL_MAX)}`,
  );
  return `THREAD SO FAR:\n${clip(parts.join("\n"), THREAD_MAX)}`;
}

function offerUserMessage(input: DeriveOfferInput, cfg: AppConfig, research: string): string {
  const t = input.target as JsonRecord;
  const thread = threadBlock(input.thread);
  const avoid = avoidList(input);
  return [
    `PRODUCT: ${cfg.productOneLiner ?? ""}`,
    `PRODUCT BRIEF:\n${productBriefText(cfg, undefined, { max: BRIEF_MAX }) ?? ""}`,
    ...(cfg.pilotOffer?.trim() ? [`OFFER TERMS: ${cfg.pilotOffer.trim()}`] : []),
    ...(commitmentOf(cfg) ? [`COMMITMENT: ${commitmentOf(cfg)}`] : []),
    ...neverOfferBlock(offerExclusionsOf(cfg)),
    ...offerRulesBlock(offerRulesOf(cfg)),
    ...anchorBlock(offerAnchorOf(cfg)),
    ...offerSetupBlocks(offerSetupOf(cfg)),
    `PLAY: ${input.playName}`,
    `PROSPECT: ${firstString(t, ["name", "founderName", "guestName", "hostName"])}`,
    `TITLE: ${firstString(t, TITLE_KEYS)}`,
    `COMPANY: ${firstString(t, COMPANY_KEYS)}`,
    `RESEARCH:\n${research || "(none)"}`,
    ...(thread ? [thread] : []),
    ...(avoid.length > 0
      ? [`ALREADY OFFERED:\n${avoid.map((o) => `- ${clip(o, OFFER_MAX.offer)}`).join("\n")}`]
      : []),
  ].join("\n\n");
}

/** The OFFER RULES section the writer and the judge read; none without rules. */
function offerRulesBlock(rules: readonly string[]): string[] {
  return rules.length > 0 ? [`OFFER RULES:\n${rules.map((r) => `- ${r}`).join("\n")}`] : [];
}

/** The NAMED OFFERS and APPROVED TERMS sections the writer and the judge read; none without a setup. */
function offerSetupBlocks(setup: OfferSetup | null): string[] {
  if (!setup) return [];
  const named = setup.named.map((o) =>
    [
      `- id: ${o.id}`,
      `  problem: ${o.problem}`,
      `  question: ${o.question}`,
      `  work: ${o.work}`,
      `  verify: ${o.verify}`,
      ...(o.audience ? [`  audience: ${o.audience}`] : []),
    ].join("\n"),
  );
  return [
    ...(named.length > 0 ? [`NAMED OFFERS:\n${named.join("\n")}`] : []),
    ...(setup.terms.length > 0
      ? [`APPROVED TERMS:\n${setup.terms.map((t) => `- ${t}`).join("\n")}`]
      : []),
  ];
}

/** The NEVER OFFER section the writer and the judge read; none without exclusions. */
function neverOfferBlock(exclusions: readonly string[]): string[] {
  return exclusions.length > 0
    ? [`NEVER OFFER:\n${exclusions.map((e) => `- ${e}`).join("\n")}`]
    : [];
}

/**
 * The ANCHOR section the writer and the judge read. Nothing under `either`,
 * so a workspace that has not set the preference sends the message it always
 * sent, byte for byte.
 */
function anchorBlock(anchor: OfferAnchor): string[] {
  return anchor === "prefer-product"
    ? [
        "ANCHOR: prefer their product. Where RESEARCH says what their own product does, " +
          "the strongest offers supply a piece their product is missing to finish its job " +
          "for its own users, never the job it already does, and the best of those leads. Where RESEARCH says nothing about their product, " +
          "a firm-anchored offer is right and is not penalised.",
      ]
    : [];
}

/** The offers to write around, trimmed, without blanks. */
function avoidList(input: Pick<DeriveOfferInput, "avoid">): string[] {
  return (input.avoid ?? []).map((o) => o.trim()).filter((o) => o.length > 0);
}

type DraftOffer = Omit<ProspectOffer, "version" | "inputHash" | "derivedAt">;
type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

/** One offer's relevance verdict. */
export interface OfferJudgement {
  label: OfferRelevance;
  /** 0–1: the probability of `relevant`, when the engine gives one. */
  score: number | null;
  why: string;
  /** `<engine>:<model>`. */
  classifier: string;
  /**
   * The top label is `relevant` and P(relevant) is at least
   * `offerJudge.minConfidence` (the decisions answer's `confidence` only when
   * it gives no probabilities). The `llm` engine gives labels only: its
   * `relevant` passes.
   */
  pass: boolean;
  /**
   * Set (always true) when the offer is of a kind the workspace never offers
   * (`offerExclusions`). Its label is then `irrelevant` and it never passes.
   */
  excluded?: true;
  /** The ranking scores, asked for with named offers or approved terms; absent when none came back. */
  scores?: OfferScores;
}

/**
 * What the judge scores an offer on, 0–2 each, with named offers or approved
 * terms: the value the buyer could recover, why the work may have stalled,
 * what the product can deliver, how success is verified, and the approved
 * terms. The passing offers are ordered by the total (`rankByScores`).
 */
export const OFFER_SCORE_KEYS = ["value", "stall", "delivery", "verify", "terms"] as const;
export type OfferScores = Record<(typeof OFFER_SCORE_KEYS)[number], number>;

/** A judgement's `scores`: all five, each a whole number 0–2; null otherwise. */
function readScores(raw: unknown): OfferScores | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {} as OfferScores;
  for (const key of OFFER_SCORE_KEYS) {
    const v = (raw as Record<string, unknown>)[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 2) return null;
    out[key] = v;
  }
  return out;
}

export function offerScoreTotal(scores: OfferScores): number {
  return OFFER_SCORE_KEYS.reduce((sum, key) => sum + scores[key], 0);
}

/**
 * The offers ordered by their scores' total, highest first; a tie keeps the
 * writer's order. A set where any offer has no scores is left as written.
 */
export function rankByScores<T extends Pick<ProspectOffer, "scores">>(offers: readonly T[]): T[] {
  if (offers.some((o) => !o.scores)) return [...offers];
  return offers
    .map((offer, index) => ({ offer, index, total: offerScoreTotal(offer.scores!) }))
    .toSorted((a, b) => b.total - a.total || a.index - b.index)
    .map((entry) => entry.offer);
}

const OFFER_RELEVANCE_LABELS: readonly OfferRelevance[] = ["relevant", "weak", "irrelevant"];
const DEFAULT_JUDGE_MIN_CONFIDENCE = 0.5;
// The judge checks `fit` against RESEARCH, so it sees what the writer saw.
const JUDGE_RESEARCH_MAX = RESEARCH_MAX;
const JUDGE_WHY_MAX = 140;

/**
 * The decisions-engine criteria for one offer's relevance. With `exclusions`
 * (the workspace's `offerExclusions`), an offer of one of those kinds is
 * `irrelevant`; with `rules` (its `offerRules`), one that breaks a rule is
 * `weak`, or `irrelevant` where the rule says so. Without either, the
 * criteria are the shipped bar alone.
 */
export function offerRelevanceCriteria(
  exclusions: readonly string[] = [],
  anchor: OfferAnchor = "either",
  rules: readonly string[] = [],
): Record<OfferRelevance, string> {
  const excluded =
    exclusions.length > 0
      ? ` Also irrelevant, whatever else is true of it: a goal of a kind listed under NEVER OFFER, in any wording (${exclusions.join("; ")}).`
      : "";
  // Narrow on purpose: only where RESEARCH plainly says what their product
  // does. Thin research leaves a firm-anchored offer exactly as strong as it
  // was, so the preference never turns into a hold on rows that know little.
  const preferProduct =
    anchor === "prefer-product"
      ? " Also weak: an offer resting on their firm where RESEARCH plainly says what their own product does and a missing piece of that product was available instead."
      : "";
  const broken =
    rules.length > 0
      ? ` Also weak: an offer that breaks one of the founder's OFFER RULES, or irrelevant where that rule says so (${rules.join("; ")}).`
      : "";
  return {
    relevant:
      "A goal this firm at its stage would put on its plan and this person is measured on, carried to a counted return (money in or no longer spent, or something signed, closed, launched or shipped), resting on a specific fact about them: a piece their own product is missing to finish its job for its customers (never the job it already does), or a goal their own firm visibly has outside its core product.",
    weak: `Plausible, but generic (it would fit most firms of this kind unchanged) or resting on an industry, sector or customer word rather than a fact about this firm. Also weak: an offer that does the job their own product already does or sells for its customers (it could be their own homepage headline), a goal another leader owns rather than one this person is measured on, a return that is not a counted outcome, an offer about a third party's project the person only follows, starred, forked or attended an event about, or one that restates the product's own capability rather than a goal of the prospect's firm or own project. Their own product's job includes more of what it already sells: more records, sources or fields in the data or pages it sells.${preferProduct}${broken}`,
    irrelevant: `A job this firm does not have: work for a department a firm of its size and stage does not have, a process in a market it only sells into, or work far from this person's role. Also a goal already reached: RESEARCH, or the offer's own evidence, shows the listing, certification, approval, launch, integration, signature or result it would win already exists.${excluded}`,
  };
}

/** The decisions-engine criteria for whether one offer is of a kind the founder never offers. */
function offerExclusionCriteria(
  exclusions: readonly string[],
): Record<"excluded" | "allowed", string> {
  const kinds = exclusions.join("; ");
  return {
    excluded: `The offer's goal is of one of these kinds, in any wording: ${kinds}.`,
    allowed: `The offer's goal is of none of these kinds: ${kinds}.`,
  };
}

function isOfferRelevance(v: unknown): v is OfferRelevance {
  return typeof v === "string" && (OFFER_RELEVANCE_LABELS as readonly string[]).includes(v);
}

function judgeMinConfidence(cfg: AppConfig): number {
  const v = cfg.offerJudge?.minConfidence;
  return typeof v === "number" && v >= 0 && v <= 1 ? v : DEFAULT_JUDGE_MIN_CONFIDENCE;
}

/** An offer as the judge reads it; `evidence`, when given, is the writer's own quotes from RESEARCH. */
export type JudgedOffer = Pick<ProspectOffer, "offer" | "return" | "fit"> & {
  evidence?: readonly string[];
} & Partial<Pick<ProspectOffer, "steps">> &
  OfferFitParts;

/** `fitted`: the workspace has named offers or approved terms, so the lines the scores read are added. */
function describeOffer(o: JudgedOffer, fitted = false): string {
  const evidence = (o.evidence ?? []).map((e) => e.trim()).filter((e) => e.length > 0);
  const assumes = (o.hypotheses ?? []).map((h) => h.trim()).filter(Boolean);
  return [
    `offer: ${o.offer}`,
    ...(o.return?.trim() ? [`returns: ${o.return.trim()}`] : []),
    ...(o.fit?.trim() ? [`fit: ${o.fit.trim()}`] : []),
    // So a goal its own evidence shows already reached is seen as reached.
    ...(evidence.length > 0
      ? [`evidence: ${evidence.map((e) => JSON.stringify(e)).join("; ")}`]
      : []),
    ...(fitted
      ? [
          ...(o.named ? [`named: ${o.named.id}`] : []),
          ...(o.steps?.trim() ? [`how: ${o.steps.trim()}`] : []),
          ...(o.value?.trim() ? [`could recover: ${o.value.trim()}`] : []),
          ...(o.stall?.trim() ? [`may have stalled: ${o.stall.trim()}`] : []),
          ...(o.verify?.trim() ? [`verified by: ${o.verify.trim()}`] : []),
          ...(o.terms?.trim() ? [`terms: ${o.terms.trim()}`] : []),
          ...(assumes.length > 0 ? [`assumes: ${assumes.join("; ")}`] : []),
        ]
      : []),
  ].join("\n");
}

function judgeState(
  offers: ReadonlyArray<JudgedOffer>,
  research: string,
  who: { company: string; title: string },
  exclusions: readonly string[],
  anchor: OfferAnchor,
  rules: readonly string[],
  thread?: readonly OfferThreadEmail[],
  /** With named offers or approved terms: the product and those sections, for the scores. */
  fitted: readonly string[] = [],
): string {
  const prior = threadBlock(thread);
  const scored = fitted.length > 0;
  return [
    `COMPANY: ${who.company}`,
    `TITLE: ${who.title}`,
    ...neverOfferBlock(exclusions),
    ...offerRulesBlock(rules),
    ...anchorBlock(anchor),
    ...fitted,
    `RESEARCH:\n${clip(research, JUDGE_RESEARCH_MAX) || "(none)"}`,
    ...(prior ? [prior] : []),
    `OFFERS:\n${offers.map((o, i) => `${i + 1}.\n${describeOffer(o, scored)}`).join("\n\n")}`,
  ].join("\n\n");
}

async function judgeWithDecisions(
  offers: ReadonlyArray<JudgedOffer>,
  state: string,
  model: string,
  key: string,
  min: number,
  exclusions: readonly string[],
  anchor: OfferAnchor,
  rules: readonly string[],
  fetchImpl: typeof fetch | undefined,
  onCost: ((usd: number) => void) | undefined,
): Promise<OfferJudgement[]> {
  const criteria = offerRelevanceCriteria(exclusions, anchor, rules);
  const exclusionCriteria = exclusions.length > 0 ? offerExclusionCriteria(exclusions) : null;
  const questions: Record<string, DecisionsChoiceQuestion> = {};
  offers.forEach((o, i) => {
    questions[`offer_${i + 1}`] = {
      type: "choice",
      instructions:
        `A founder wants to offer this prospect's firm a goal their product would help it reach. ` +
        `Judge offer ${i + 1} in the state on its own: is it a real goal for this firm and this person? ` +
        `A market the firm sells into is not a need of the firm. How they were found is not what they own: an offer ` +
        `about a third party's project they only follow, or one restating what the product does, is weak. ` +
        `A goal RESEARCH or the offer's own evidence shows already reached is irrelevant. ` +
        `If THREAD SO FAR is supplied, mark a different job irrelevant even for the same person. ` +
        `Require the original work or a step toward that outcome. Prior email is context only, never evidence.` +
        (rules.length > 0
          ? ` An offer that breaks one of the founder's OFFER RULES is weak, or irrelevant where that rule says so.`
          : "") +
        (exclusionCriteria
          ? ` A goal of a kind listed under NEVER OFFER, in any wording, is irrelevant.`
          : "") +
        `\nOffer ${i + 1}:\n${describeOffer(o)}`,
      criteria,
    };
    // Its own question, so an excluded offer is known as excluded, not only as irrelevant.
    if (exclusionCriteria) {
      questions[`excluded_${i + 1}`] = {
        type: "choice",
        instructions:
          `The founder never offers a goal of a kind listed under NEVER OFFER in the state. ` +
          `Is offer ${i + 1} a goal of one of those kinds, however it is worded?` +
          `\nOffer ${i + 1}:\n${describeOffer(o)}`,
        criteria: exclusionCriteria,
      };
    }
  });
  const res = await callDecisions({
    model,
    key,
    questions,
    state,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const classifier = `decisions:${res.model}`;
  if (res.costUsd != null) onCost?.(res.costUsd);
  logEvent("prospect_offer.judged", {
    engine: "decisions",
    count: offers.length,
    cost_micros: res.costUsd == null ? null : Math.round(res.costUsd * 1_000_000),
  });
  return offers.map((_, i) => {
    const a = res.answers[`offer_${i + 1}`]!;
    const label = a.choice as OfferRelevance;
    const p = a.probabilities?.["relevant"];
    // The bar is P(relevant), the label's own probability. The API's
    // `confidence` is a separate, lower number ("relevant 0.66, weak 0.30"
    // can come with a confidence of 0.3), so it stands in only when no
    // probabilities came back.
    const score =
      typeof p === "number"
        ? p
        : label === "relevant" && a.confidence != null
          ? a.confidence
          : null;
    const ex = res.answers[`excluded_${i + 1}`];
    if (ex?.choice === "excluded") {
      return {
        label: "irrelevant",
        score,
        why: topDecisionLabels(ex.probabilities, 1) || "excluded",
        classifier,
        pass: false,
        excluded: true,
      };
    }
    return {
      label,
      score,
      why: topDecisionLabels(a.probabilities) || label,
      classifier,
      // P(relevant) is the bar, whatever the top label: graded by the founder
      // (2026-10-29, 24 sdk offers), offers the judge labelled weak at
      // P(relevant) 0.37–0.46 were ones they would send. A job the firm does
      // not have (top label irrelevant) never passes.
      pass: label !== "irrelevant" && (score ?? 0) >= min,
    };
  });
}

async function judgeWithLlm(
  offers: ReadonlyArray<JudgedOffer>,
  state: string,
  cfg: AppConfig,
  exclusions: readonly string[],
  onCost: ((usd: number) => void) | undefined,
  /** Ask for the ranking scores too (the prompt's `named-offers` section). */
  scored = false,
): Promise<Array<OfferJudgement | null>> {
  const system = scored
    ? loadPrompt("prospect-offer-judge", { sections: ["named-offers"] })
    : loadPrompt("prospect-offer-judge");
  const res = await complete({
    messages: [
      { role: "system", content: system },
      { role: "user", content: state },
    ],
    temperature: 0,
    maxTokens: scored ? 2000 : 1500,
  });
  if (res.costUsd != null) onCost?.(res.costUsd);
  const parsed = tryParseJsonObject<{ judgements?: unknown }>(res.content, {});
  const list = Array.isArray(parsed.judgements) ? parsed.judgements : [];
  const classifier = `llm:${cfg.llmModel ?? res.model}`;
  const byIndex = new Map<
    number,
    { label: OfferRelevance; why: string; excluded?: true; scores?: OfferScores }
  >();
  list.forEach((raw, position) => {
    if (!raw || typeof raw !== "object") return;
    const j = raw as {
      offer?: unknown;
      label?: unknown;
      why?: unknown;
      excluded?: unknown;
      scores?: unknown;
    };
    const scores = scored ? readScores(j.scores) : null;
    // Only with NEVER OFFER given: an excluded offer is irrelevant whatever
    // label came with it, including none.
    const excluded = exclusions.length > 0 && j.excluded === true;
    if (!excluded && !isOfferRelevance(j.label)) return;
    const n = typeof j.offer === "number" && Number.isInteger(j.offer) ? j.offer - 1 : position;
    if (n < 0 || n >= offers.length || byIndex.has(n)) return;
    const why = typeof j.why === "string" ? clip(j.why.trim(), JUDGE_WHY_MAX) : "";
    if (excluded) {
      const text = why || "of a kind never offered";
      byIndex.set(n, {
        label: "irrelevant",
        why: text.startsWith("excluded") ? text : clip(`excluded: ${text}`, JUDGE_WHY_MAX),
        excluded: true,
      });
      return;
    }
    if (!isOfferRelevance(j.label)) return;
    byIndex.set(n, { label: j.label, why: why || j.label, ...(scores ? { scores } : {}) });
  });
  logEvent("prospect_offer.judged", {
    engine: "llm",
    count: offers.length,
    judged: byIndex.size,
  });
  return offers.map((_, i) => {
    const j = byIndex.get(i);
    return j ? { ...j, score: null, classifier, pass: j.label === "relevant" } : null;
  });
}

/**
 * Judge each offer's relevance to this firm and this person, with the
 * workspace's `offerJudge` engine. `decisions` asks one choice question per
 * offer in one request, and falls back to the `llm` judge prompt on a missing
 * key or model or any failure, like the reply classifier. One entry per offer;
 * null where no engine gave that offer a verdict. Null overall when no engine
 * ran at all: the caller keeps the offers unjudged rather than lose them.
 * An offer that breaks one of the workspace's `offerChecks` never passes,
 * whatever the engine said: a stored offer re-judged under checks turned on
 * since it was written is held like any weak one.
 */
export async function judgeOffers(
  offers: ReadonlyArray<JudgedOffer>,
  research: string,
  row: object,
  cfg: AppConfig,
  opts: {
    thread?: readonly OfferThreadEmail[];
    fetchImpl?: typeof fetch;
    onCost?: (usd: number) => void;
  } = {},
): Promise<Array<OfferJudgement | null> | null> {
  const verdicts = await judgeOffersByEngine(
    offers,
    research,
    row,
    configForTarget(cfg, row),
    opts,
  );
  const checks = offerChecksOf(cfg);
  if (!verdicts || checks.length === 0) return verdicts;
  return verdicts.map((v, i) => {
    const flags = offerCheckFlags(offers[i]?.offer ?? "", checks);
    if (!v || flags.length === 0) return v;
    // The engine's own fresh verdict, so it is updated in place.
    return Object.assign(v, {
      label: v.label === "irrelevant" ? "irrelevant" : ("weak" as const),
      pass: false,
      why: clip(`breaks the workspace's offer checks: ${flags.join(", ")}`, JUDGE_WHY_MAX),
    });
  });
}

/** The `offerChecks` flags an offer's text trips, as `lintOffer` names them. */
export function offerCheckFlags(offer: string, checks: readonly OfferCheck[]): string[] {
  const text = offer.trim();
  const flags: string[] = [];
  if (checks.includes("awareness") && isAwarenessOffer(text)) flags.push("offer-not-execution");
  if (checks.includes("check-lead") && isCheckOffer(text)) flags.push("offer-is-a-check");
  if (checks.includes("system-wrapper") && isSystemWrapperOffer(text))
    flags.push("offer-names-the-system");
  return flags;
}

async function judgeOffersByEngine(
  offers: ReadonlyArray<JudgedOffer>,
  research: string,
  row: object,
  cfg: AppConfig,
  opts: {
    thread?: readonly OfferThreadEmail[];
    fetchImpl?: typeof fetch;
    onCost?: (usd: number) => void;
  },
): Promise<Array<OfferJudgement | null> | null> {
  if (offers.length === 0) return [];
  const t = row as JsonRecord;
  const exclusions = offerExclusionsOf(cfg);
  const anchor = offerAnchorOf(cfg);
  const rules = offerRulesOf(cfg);
  const setup = offerSetupOf(cfg);
  const state = judgeState(
    offers,
    research,
    { company: firstString(t, COMPANY_KEYS), title: firstString(t, TITLE_KEYS) },
    exclusions,
    anchor,
    rules,
    opts.thread,
    setup
      ? [
          `PRODUCT: ${cfg.productOneLiner ?? ""}`,
          `PRODUCT BRIEF:\n${productBriefText(cfg, undefined, { max: BRIEF_MAX }) ?? ""}`,
          ...offerSetupBlocks(setup),
        ]
      : [],
  );
  if (cfg.offerJudge?.engine === "decisions") {
    const model = cfg.offerJudge.model?.trim();
    const key = process.env["OPENROUTER_API_KEY"]?.trim();
    if (model && key) {
      try {
        const verdicts = await judgeWithDecisions(
          offers,
          state,
          model,
          key,
          judgeMinConfidence(cfg),
          exclusions,
          anchor,
          rules,
          opts.fetchImpl,
          opts.onCost,
        );
        return setup ? await withLlmScores(verdicts, offers, state, cfg, opts.onCost) : verdicts;
      } catch (err) {
        logEvent(
          "prospect_offer.judge_fallback",
          {
            reason: "decisions_failed",
            message_120: ((err as Error)?.message ?? "").slice(0, 120),
          },
          "warn",
        );
      }
    } else {
      logEvent(
        "prospect_offer.judge_fallback",
        { reason: !model ? "no_model" : "no_openrouter_key" },
        "warn",
      );
    }
  }
  try {
    return await judgeWithLlm(offers, state, cfg, exclusions, opts.onCost, setup !== null);
  } catch (err) {
    logEvent(
      "error.swallowed",
      { kind: "prospect-offer-judge", message_120: ((err as Error).message ?? "").slice(0, 120) },
      "warn",
    );
    return null;
  }
}

/**
 * The decisions engine's verdicts with the ranking scores added. That engine
 * answers with labels alone, so the judge prompt is asked once for the
 * scores, and only when an offer passed (the scores order passing offers).
 * Its labels are not read. A failed call leaves the verdicts unscored, and
 * the set in the writer's order.
 */
async function withLlmScores(
  verdicts: OfferJudgement[],
  offers: ReadonlyArray<JudgedOffer>,
  state: string,
  cfg: AppConfig,
  onCost: ((usd: number) => void) | undefined,
): Promise<OfferJudgement[]> {
  if (!verdicts.some((v) => v.pass)) return verdicts;
  try {
    const scored = await judgeWithLlm(offers, state, cfg, [], onCost, true);
    return verdicts.map((v, i) => {
      const scores = scored[i]?.scores;
      return scores ? { ...v, scores } : v;
    });
  } catch (err) {
    logEvent(
      "error.swallowed",
      { kind: "prospect-offer-scores", message_120: ((err as Error).message ?? "").slice(0, 120) },
      "warn",
    );
    return verdicts;
  }
}

/**
 * The label an offer is stored with after a verdict: `relevant` when it
 * passed, else `weak`, the label that holds a send for the founder
 * (`offerHoldsSend`). A pass rests on P(relevant), so a `weak` top label
 * at or over `offerJudge.minConfidence` is stored `relevant`, and a
 * `relevant` one under it `weak`. An `irrelevant` one is stored `weak` only
 * in a re-judge of stored offers (which keeps every candidate); a fresh set
 * never keeps one. The judge's own label stays readable in `relevanceWhy`.
 */
export function storedRelevance(j: Pick<OfferJudgement, "label" | "pass">): OfferRelevance {
  return j.pass ? "relevant" : "weak";
}

/** The judge's fields for an offer: `relevance`, its score, why and classifier. */
export function judgementFields(
  j: OfferJudgement,
): Pick<
  ProspectOffer,
  "relevance" | "relevanceScore" | "relevanceWhy" | "relevanceClassifier" | "scores"
> {
  const relevance = storedRelevance(j);
  return {
    relevance,
    ...(j.score != null ? { relevanceScore: Math.round(j.score * 1000) / 1000 } : {}),
    // A decisions why already leads with the labels ("relevant 0.45, weak
    // 0.40"); an llm why is free text, so name the label it overrode.
    relevanceWhy:
      relevance === j.label || j.why.startsWith(j.label)
        ? j.why
        : clip(`${j.label}: ${j.why}`, JUDGE_WHY_MAX),
    relevanceClassifier: j.classifier,
    ...(j.scores ? { scores: j.scores } : {}),
  };
}

function withJudgement(o: DraftOffer, j: OfferJudgement | null): DraftOffer {
  if (!j) return o;
  return { ...o, ...judgementFields(j) };
}

/**
 * What a lint flag means, for the repair round: the flags that name a rule
 * of the prompt rather than spell out what is wrong.
 */
const OFFER_FLAG_HINTS: ReadonlyArray<[flag: string, hint: string]> = [
  [
    "offer-not-execution",
    "the offer watches or reports instead of doing; name the action taken and its result",
  ],
  [
    "offer-is-a-check",
    "the offer is one pass of checking; name the goal that checking wins, with a counted return, and put the check in steps",
  ],
  [
    "offer-names-the-system",
    'the offer names the system ("put into production", "the system that", "deploy a system"); name the result for their firm instead, e.g. "work every failed delivery in their dispatch app to a rebooked slot"',
  ],
  [
    "offer-already-met",
    "the offer's own evidence is the partner, marketplace or directory page that already lists them, so the goal is reached; write a goal not yet reached, such as what that listing now wins, counted",
  ],
  ["no-named-offer", "`named` must be the id of one entry of NAMED OFFERS, copied exactly"],
  [
    "terms-not-approved",
    "`terms` must be one entry of APPROVED TERMS copied character for character, or an empty string",
  ],
  [
    "hypothesis-as-fact",
    "`value`, `stall` and `hypotheses` are assumptions: no number unless the same number is in RESEARCH",
  ],
];

/** The repair round's explanation of the flags in `failed`; empty when none needs one. */
function offerRepairHints(failed: ReadonlyArray<string>): string {
  const flags = new Set(
    failed
      .flatMap((f) => f.slice(f.indexOf(":") + 1).split(","))
      // "hypothesis-as-fact:40" names the rule before its colon.
      .map((f) => f.trim().split(":")[0]!),
  );
  const hints = OFFER_FLAG_HINTS.filter(([flag]) => flags.has(flag)).map(
    ([flag, hint]) => `${flag}: ${hint}`,
  );
  return hints.length > 0 ? ` What the flags mean: ${hints.join("; ")}.` : "";
}

/**
 * Lint each offer in a reply, dropping failures and repeats (near-duplicates
 * of one already seen, `offersNearDuplicate`). The ones that pass come back
 * in the model's order; `failed` names what was wrong.
 */
function lintReply(
  content: string,
  research: string,
  product: string,
  oneLiner: string,
  seen: Set<string>,
  /** The model that wrote the reply, stamped on each offer kept. */
  writtenBy: string,
  checks: readonly OfferCheck[],
  /** With named offers or approved terms: what a fitted offer is read and linted against. */
  fitting: OfferFit | null = null,
): { kept: DraftOffer[]; failed: string[]; skip: string | null } {
  const raws = readRawList(content);
  if (!Array.isArray(raws)) return { kept: [], failed: [], skip: raws.skip };
  const kept: DraftOffer[] = [];
  const failed: string[] = [];
  raws.forEach((raw, i) => {
    const parsed = readRaw(raw, fitting);
    if (!parsed) return;
    const flags = lintOffer(parsed, research, product, oneLiner, checks, fitting?.setup ?? null);
    if (flags.length > 0) {
      failed.push(`offer ${i + 1}: ${flags.join(", ")}`);
      return;
    }
    // A repeat, exact or reworded, is dropped and named, so a short set
    // gets the repair round like a lint failure. `seen` holds the offers as
    // written: a "$", a "%" or a capitalized name tells two apart.
    if (nearDuplicateOffer(parsed.offer, seen) !== null) {
      failed.push(`offer ${i + 1}: the same job as another offer`);
      return;
    }
    seen.add(parsed.offer);
    kept.push(writtenBy ? { ...parsed, writtenBy } : parsed);
  });
  return { kept, failed, skip: null };
}

/**
 * Write OFFER_COUNT offers, ranked by return, in one call. Each is linted on
 * its own; the ones that fail get one repair round together. The ones that
 * pass are judged for relevance (`judgeOffers`): those the judge does not
 * pass are dropped, and a replacement round (rewrite round 1) asks for as
 * many new ones, told why the dropped ones failed. Passing offers keep the
 * model's order, and only they are returned: a set holds one to five, never
 * a weak one to make up the count. When the judge still passed none, a
 * rescue round (round 2, `rescueWeakSet`) reads the firm's research if the
 * row has none complete and writes five again another way; each round after
 * that writes from what the person's title is measured on. The workspace's
 * `offerWriter.rounds` (default 3, 0–5) caps the rewrite rounds; they stop
 * at the first that passes an offer. With `offerWriter.fallbackOnWeak` and a
 * `fallbackModel`, a first set that passed none has every rewrite round
 * written on that model; the judge never is. A call on it that throws is
 * asked again on the workspace's model, which writes the rounds after
 * (`completeRewrite`). Each kept offer records its
 * model in `writtenBy`. No offers when there is no brief, the model skips,
 * or nothing lints; a skip with nothing else kept comes back as `skip`, with
 * the writer's why and the input hash it read, and so does a set every round
 * was judged and none passed (`noStrongOfferWhy`), unless a round's writer
 * or judge threw.
 */
export async function deriveOffers(
  input: DeriveOfferInput & { fetchImpl?: typeof fetch },
): Promise<DerivedOffers> {
  const cfg = configForTarget(input.cfg ?? loadConfig(), input.target);
  if (!offerPlayAllowed(input.playName, cfg, input.sequence)) return { offers: [], skip: null };
  // The steps may claim only what the product brief says the product does.
  // With no brief there is nothing to ground them in.
  if (!cfg.productBrief?.trim()) return { offers: [], skip: null };
  let research = offerResearchText(input.target as JsonRecord, input.dossier);
  const base = offerSetupOf(cfg);
  // Mid-sequence the thread's own work comes first: no named offer has to fit it.
  const setup = base && input.thread?.length ? { ...base, namedOptional: true } : base;
  const fitting = setup ? { setup, versions: namedOfferVersions(setup) } : null;
  const maxTokens = setup ? FITTED_WRITER_MAX_TOKENS : WRITER_MAX_TOKENS;
  const sections = [
    ...(setup ? ["named-offers"] : []),
    ...(commitmentOf(cfg) ? ["commitment"] : []),
  ];
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        sections.length > 0
          ? loadPrompt("prospect-offer", { sections })
          : loadPrompt("prospect-offer"),
    },
    { role: "user", content: offerUserMessage(input, cfg, research) },
  ];
  const product = `${cfg.productOneLiner ?? ""}\n${productBriefText(cfg)}`;
  const oneLiner = cfg.productOneLiner ?? "";
  let kept: DraftOffer[] = [];
  // The offers being replaced count as written: a reply repeating one is a repeat.
  const seen = new Set<string>(avoidList(input));
  let lastReply = "";
  let skipWhy: string | null = null;
  // Set when every rewrite round ran and the judge passed none.
  let failedRounds: number | null = null;
  const spend = (usd: number | undefined): void => {
    if (typeof usd === "number" && Number.isFinite(usd) && usd > 0) input.onCost?.(usd);
  };
  try {
    for (let round = 0; round < 2; round++) {
      const res = await complete({ messages, temperature: 0.4, maxTokens });
      spend(res.costUsd);
      lastReply = res.content;
      const out = lintReply(
        res.content,
        research,
        product,
        oneLiner,
        seen,
        res.model || cfg.llmModel,
        offerChecksOf(cfg),
        fitting,
      );
      if (out.skip !== null) {
        skipWhy = out.skip;
        logEvent("prospect_offer.skipped", {
          play: input.playName,
          round,
          why_200: out.skip.slice(0, 200),
        });
        break;
      }
      kept.push(...out.kept);
      if (kept.length >= OFFER_COUNT || out.failed.length === 0) break;
      logEvent("prospect_offer.lint_failed", {
        play: input.playName,
        round,
        kept: kept.length,
        flags_200: out.failed.join("; ").slice(0, 200),
      });
      messages.push(
        { role: "assistant", content: res.content },
        {
          role: "user",
          content:
            `These offers cannot be used: ${out.failed.join("; ")}.${offerRepairHints(out.failed)} ` +
            (input.thread?.length
              ? `Return only options continuing the original work, best return `
              : setup?.named.length
                ? `Return every offer that fits a named offer again, best return `
                : `Return all five again, best return `) +
            `first, each within every rule, or {"skip": true, "why": "..."} if nothing supports ` +
            `one. JSON only.`,
        },
      );
    }
    kept = kept.slice(0, OFFER_COUNT);
    if (kept.length > 0) {
      const ctx: OfferRoundContext = {
        input,
        cfg,
        research,
        target: input.target as JsonRecord,
        product,
        oneLiner,
        seen,
        messages,
        lastReply,
        spend,
        fitting,
        maxTokens,
      };
      const writer = offerWriterOf(cfg);
      const judged = await judgeAndReplace(kept, ctx, writer);
      kept = judged.offers;
      // Every offer the judge did not pass, from every round: each rescue is
      // told them all.
      const rejected = [...judged.rejected];
      let rounds = judged.replaced ? 1 : 0;
      // A round whose writer or judge failed passed nothing because it never
      // ran: no skip rests on it, so the row is written again next pass.
      let errored = judged.errored;
      // Round 2 reads the firm's research; rounds 3 and on write from the role.
      for (let round = 2; round <= writer.rounds; round++) {
        if (kept.length > 0 || rejected.length === 0) break;
        const rescued = await rescueWeakSet(rejected, ctx, { fromRole: round >= 3, round });
        kept = rescued.offers;
        rejected.push(...rescued.rejected);
        errored ||= rescued.errored;
        rounds++;
      }
      research = ctx.research;
      if (kept.length === 0 && rejected.length > 0 && !errored) {
        failedRounds = rounds;
        logEvent("prospect_offer.no_strong_offer", {
          play: input.playName,
          rounds,
          rejected: rejected.length,
          // The fallback only when a rewrite round was written on it.
          model: ctx.fallbackRan && writer.fallbackModel ? writer.fallbackModel : cfg.llmModel,
        });
      }
    }
  } catch (err) {
    logEvent(
      "error.swallowed",
      {
        kind: "prospect-offer",
        play: input.playName,
        message_120: ((err as Error).message ?? "").slice(0, 120),
      },
      "warn",
    );
  }
  // In an existing conversation, an unjudged alternative cannot establish
  // continuity. Leave a failed judge retryable rather than caching a skip.
  if (input.thread?.length && kept.length) {
    kept = kept.filter((o) => o.relevance === "relevant");
    if (!kept.length) skipWhy = null;
  }
  // With named offers or approved terms the judge's scores order the set.
  kept = preferProductAnchor(setup ? rankByScores(kept) : kept, offerAnchorOf(cfg));
  // Hashed after any research the rescue read: the row holds it now.
  const inputHash = offerInputHash(research, cfg);
  const derivedAt = new Date().toISOString();
  const productHash = offerProductHash(cfg);
  const exclusionsHash = offerExclusionsHash(cfg);
  const rulesHash = offerRulesHash(cfg);
  // Stamped only with a setup: without one an offer is stored as it always was.
  const setupHash = offerSetupHash(cfg);
  const promise = commitmentHash(cfg);
  const setupStamp = setupHash ? { setupHash } : {};
  const offers: ProspectOffer[] = kept.slice(0, OFFER_COUNT).map((o) =>
    Object.assign(o, {
      version: OFFER_PROMPT_VERSION,
      inputHash,
      productHash,
      exclusionsHash,
      rulesHash,
      ...setupStamp,
      ...(promise ? { commitmentHash: promise } : {}),
      derivedAt,
    }),
  );
  if (offers.length > 0) {
    logEvent("prospect_offer.derived", {
      play: input.playName,
      count: offers.length,
      level: offers[0]!.level,
      offer_120: offers[0]!.offer.slice(0, 120),
    });
  }
  // A skip after a round that kept offers is no skip: those offers stand.
  const why = skipWhy ?? (failedRounds !== null ? noStrongOfferWhy(failedRounds) : null);
  const skip: OfferSkip | null =
    offers.length === 0 && why !== null
      ? {
          why,
          version: OFFER_PROMPT_VERSION,
          inputHash,
          productHash,
          exclusionsHash,
          rulesHash,
          ...setupStamp,
          // Rounds ran: the skip rests on the settings they ran under.
          ...(skipWhy === null ? { writerHash: offerWriterHash(cfg) } : {}),
          skippedAt: derivedAt,
        }
      : null;
  return { offers, skip };
}

/**
 * The skip's why when every round was judged and none passed: the row is
 * held `no-offer` and not written again until its research, the brief, the
 * prompt version or the workspace's `offerWriter` changes
 * (`offerSkipIsCurrent`). Every such why starts the same (`isNoStrongOfferSkip`).
 */
export function noStrongOfferWhy(rounds: number): string {
  if (rounds <= 0) return "no offer passed the relevance check, with rewrites turned off";
  return clip(
    `no offer passed the relevance check after ${rounds} ${rounds === 1 ? "rewrite" : "rewrites"}`,
    OFFER_SKIP_WHY_MAX,
  );
}

/**
 * The last rescue's ask, product-neutral: written from what the person's
 * title is measured on, when every offer written from the firm was weak.
 */
export const OFFER_ROLE_RESCUE =
  "Every offer so far was rated weak. Start from what this person's title is measured on " +
  "at this firm, not from what the firm does: name the result their own leadership reviews " +
  "them on this quarter, and write each offer as a goal that moves that result, resting on " +
  "a fact in RESEARCH.";

/** What the judge and replacement rounds share with the writer's first round. */
interface OfferRoundContext {
  input: DeriveOfferInput & { fetchImpl?: typeof fetch };
  cfg: AppConfig;
  /** RESEARCH as the writer reads it now: a rescue that read the firm's replaces it. */
  research: string;
  /** The target the judge reads, with any research a rescue read. */
  target: JsonRecord;
  product: string;
  oneLiner: string;
  seen: Set<string>;
  /** The writer's conversation; each round appends its reply and the next ask. */
  messages: ChatMessage[];
  /** The writer's latest reply, not yet in `messages`. */
  lastReply: string;
  spend: (usd: number | undefined) => void;
  /**
   * The model the rewrite rounds write on, when it is not `llmModel`:
   * `offerWriter.fallbackModel`, set once the first set passed none, and
   * cleared when a call on it throws (`completeRewrite`).
   */
  rewriteModel?: string;
  /** True once a rewrite round's writer call answered on `rewriteModel`. */
  fallbackRan?: boolean;
  /** With named offers or approved terms: what each reply is read and linted against. */
  fitting: OfferFit | null;
  /** Output room for each writer reply (`WRITER_MAX_TOKENS`, more for fitted offers). */
  maxTokens: number;
}

/**
 * One rewrite round's writer call, on `ctx.rewriteModel` when set. When the
 * call on that model throws (an unknown id, a provider error), the same
 * round is asked once more on the workspace's own model, and the rounds
 * after it stay there: a broken fallback never leaves a row unwritten.
 * `model` is the one that answered, for the logs. Throws only when the
 * workspace's own model does.
 */
async function completeRewrite(
  ctx: OfferRoundContext,
  params: { temperature: number; maxTokens: number },
): Promise<{ res: Awaited<ReturnType<typeof complete>>; model: string }> {
  const fallback = ctx.rewriteModel;
  if (fallback) {
    try {
      const res = await complete({ messages: ctx.messages, ...params, model: fallback });
      ctx.fallbackRan = true;
      return { res, model: fallback };
    } catch (err) {
      logEvent(
        "prospect_offer.fallback_failed",
        {
          play: ctx.input.playName,
          model: fallback,
          message_120: ((err as Error).message ?? "").slice(0, 120),
        },
        "warn",
      );
      delete ctx.rewriteModel;
    }
  }
  const res = await complete({ messages: ctx.messages, ...params });
  return { res, model: ctx.cfg.llmModel };
}

/** One offer the judge did not pass, with the verdict the next round is told. */
interface Rejected {
  offer: DraftOffer;
  judgement: OfferJudgement;
}

/**
 * The judge's pass over the linted offers, and the replacement round (rewrite
 * round 1, skipped when `offerWriter.rounds` is 0). Only offers that pass
 * come back. Offers the judge gave no verdict are kept as they are: a judge
 * outage never empties a row. `rejected` lists every offer the judge did not
 * pass, irrelevant ones included, from both rounds. When the first set passed
 * none and the workspace names a fallback writer, it is set on `ctx` here, so
 * the replacement round and every rescue after it write on that model.
 * `replaced` is true when the replacement round ran; `errored` when its
 * writer or judge threw.
 */
async function judgeAndReplace(
  kept: DraftOffer[],
  ctx: OfferRoundContext,
  writer: { rounds: number; fallbackModel: string | null },
): Promise<{ offers: DraftOffer[]; rejected: Rejected[]; replaced: boolean; errored: boolean }> {
  const { input, cfg, research } = ctx;
  const judgeOpts = {
    ...(input.thread?.length ? { thread: input.thread } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    onCost: ctx.spend,
  };
  const verdicts = await judgeOffers(kept, research, ctx.target, cfg, judgeOpts);
  if (!verdicts) return { offers: kept, rejected: [], replaced: false, errored: false };
  const passing: DraftOffer[] = [];
  const rejected: Rejected[] = [];
  const dropped: string[] = [];
  kept.forEach((o, i) => {
    const j = verdicts[i] ?? null;
    const judged = withJudgement(o, j);
    if (!j || j.pass) {
      passing.push(judged);
      return;
    }
    rejected.push({ offer: judged, judgement: j });
    dropped.push(`"${o.offer}": ${j.label}, ${j.why}`);
  });
  if (passing.length === 0 && writer.fallbackModel) ctx.rewriteModel = writer.fallbackModel;
  if (dropped.length > 0) {
    logEvent("prospect_offer.judge_dropped", {
      play: input.playName,
      dropped: dropped.length,
      kept: passing.length,
      why_200: dropped.join("; ").slice(0, 200),
    });
  }
  const missing = OFFER_COUNT - passing.length;
  let replaced = false;
  let errored = false;
  if (writer.rounds >= 1 && dropped.length > 0 && missing > 0) {
    replaced = true;
    const keptList = passing.map((o) => `- ${o.offer}`).join("\n");
    ctx.messages.push(
      { role: "assistant", content: ctx.lastReply },
      {
        role: "user",
        content:
          `A relevance check dropped these offers: ${dropped.join("; ")}. ` +
          (input.thread?.length
            ? `Write up to ${missing} distinct options continuing the original work, `
            : `Write ${ctx.fitting?.setup.named.length ? "up to" : "exactly"} ${missing} new ${missing === 1 ? "offer" : "offers"}, best return first, ` +
              `each a different job from ${keptList ? `the ones kept:\n${keptList}\n` : "the dropped ones, "}`) +
          `each resting on an anchor (their product or their firm) and a fact in RESEARCH, ` +
          `never on an industry word alone, each a goal with a counted return this ` +
          `person owns, and within every rule, OFFER RULES included. ` +
          `Return {"offers": [...]} with the same fields. JSON only.`,
      },
    );
    try {
      const { res, model } = await completeRewrite(ctx, {
        temperature: 0.4,
        maxTokens: ctx.maxTokens,
      });
      ctx.spend(res.costUsd);
      ctx.lastReply = res.content;
      const out = lintReply(
        res.content,
        research,
        ctx.product,
        ctx.oneLiner,
        ctx.seen,
        res.model || model,
        offerChecksOf(ctx.cfg),
        ctx.fitting,
      );
      const fresh = out.kept.slice(0, missing);
      if (out.failed.length > 0) {
        logEvent("prospect_offer.lint_failed", {
          play: input.playName,
          round: "replacement",
          kept: fresh.length,
          model,
          flags_200: out.failed.join("; ").slice(0, 200),
        });
      }
      if (fresh.length > 0) {
        const more = await judgeOffers(fresh, research, ctx.target, cfg, judgeOpts);
        fresh.forEach((o, i) => {
          const j = more?.[i] ?? null;
          const judged = withJudgement(o, j);
          if (!j || j.pass) passing.push(judged);
          else rejected.push({ offer: judged, judgement: j });
        });
      }
    } catch (err) {
      errored = true;
      logEvent(
        "error.swallowed",
        {
          kind: "prospect-offer-replace",
          play: input.playName,
          message_120: ((err as Error).message ?? "").slice(0, 120),
        },
        "warn",
      );
    }
  }
  return { offers: passing.slice(0, OFFER_COUNT), rejected, replaced, errored };
}

/**
 * A rescue round, for a set the judge passed none of. The writer had the
 * facts it had, and the judge says only how weak each offer was, so a plain
 * retry writes the same offers again. The writer is asked again in the same
 * conversation (`prospect-offer-rescue`): the rejected offers, what the judge
 * means by weak, and a different approach, built on the most specific facts
 * RESEARCH holds. Only offers that pass come back (or, when the judge gave no
 * verdict, unjudged ones); none when nothing passes. Never throws.
 *
 * The first rescue (round 2) reads the row's company research once, when it
 * is missing or lacks its outside half (the registered `OfferResearch`,
 * within find's per-row cap), and leaves it on `ctx` for the rounds after.
 * `fromRole` (rounds 3 and on, up to `offerWriter.rounds`) reads nothing new,
 * is told every offer rejected so far, and writes from what the person's
 * title is measured on (`OFFER_ROLE_RESCUE`). The writer runs on
 * `ctx.rewriteModel` when set; the judge always on its own engine.
 */
async function rescueWeakSet(
  rejected: ReadonlyArray<Rejected>,
  ctx: OfferRoundContext,
  opts: { fromRole?: boolean; round?: number } = {},
): Promise<{ offers: DraftOffer[]; rejected: Rejected[]; errored: boolean }> {
  const { input, cfg } = ctx;
  const round = opts.round ?? (opts.fromRole ? 3 : 2);
  let model = ctx.rewriteModel ?? cfg.llmModel;
  let cost = 0;
  const spend = (usd: number | undefined): void => {
    if (typeof usd === "number" && Number.isFinite(usd) && usd > 0) cost += usd;
    ctx.spend(usd);
  };
  let researched = false;
  if (!opts.fromRole && input.research && !hasCompleteResearch(ctx.target)) {
    const out = await researchForOffer({
      target: ctx.target,
      playName: input.playName,
      queueRowId: input.research.queueRowId,
      source: input.research.source,
      ...(input.research.waitMs !== undefined ? { waitMs: input.research.waitMs } : {}),
    });
    spend(out.costUsd);
    if (out.researched) {
      const next = offerResearchText(out.target, input.dossier);
      researched = next !== ctx.research;
      ctx.target = out.target;
      ctx.research = next;
    }
  }
  const research = ctx.research;
  const criteria = offerRelevanceCriteria([], "either", offerRulesOf(cfg));
  const content = loadPrompt("prospect-offer-rescue")
    .replace("{{rejected}}", () =>
      rejected
        .map(({ offer, judgement }) => `- "${offer.offer}": ${judgement.label}, ${judgement.why}`)
        .join("\n"),
    )
    .replace("{{weak}}", () => criteria.weak)
    .replace("{{research}}", () =>
      researched ? `New research about this firm was read. RESEARCH is now:\n${research}\n\n` : "",
    )
    .replace("{{role}}", () => (opts.fromRole ? `${OFFER_ROLE_RESCUE}\n` : ""));
  if (ctx.messages.at(-1)?.role !== "assistant") {
    ctx.messages.push({ role: "assistant", content: ctx.lastReply });
  }
  ctx.messages.push({ role: "user", content });
  const offers: DraftOffer[] = [];
  const failed: Rejected[] = [];
  let errored = false;
  try {
    const call = await completeRewrite(ctx, { temperature: 0.7, maxTokens: ctx.maxTokens });
    const res = call.res;
    model = call.model;
    spend(res.costUsd);
    // The next rescue answers in the same conversation, after this reply.
    ctx.lastReply = res.content;
    const out = lintReply(
      res.content,
      research,
      ctx.product,
      ctx.oneLiner,
      ctx.seen,
      res.model || model,
      offerChecksOf(ctx.cfg),
      ctx.fitting,
    );
    if (out.failed.length > 0) {
      logEvent("prospect_offer.lint_failed", {
        play: input.playName,
        round: "rescue",
        rescue_round: round,
        model,
        kept: out.kept.length,
        flags_200: out.failed.join("; ").slice(0, 200),
      });
    }
    const fresh = out.kept.slice(0, OFFER_COUNT);
    if (fresh.length > 0) {
      const judgeOpts = {
        ...(input.thread?.length ? { thread: input.thread } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        onCost: spend,
      };
      const verdicts = await judgeOffers(fresh, research, ctx.target, cfg, judgeOpts);
      fresh.forEach((o, i) => {
        // No verdict (or no judge at all): kept unjudged, as the first round keeps it.
        const j = verdicts?.[i] ?? null;
        const judged = withJudgement(o, j);
        if (!j || j.pass) offers.push(judged);
        else failed.push({ offer: judged, judgement: j });
      });
    }
  } catch (err) {
    errored = true;
    logEvent(
      "error.swallowed",
      {
        kind: "prospect-offer-rescue",
        play: input.playName,
        message_120: ((err as Error).message ?? "").slice(0, 120),
      },
      "warn",
    );
  }
  logEvent("prospect_offer.rescue", {
    play: input.playName,
    round,
    model,
    researched,
    passed: offers.length,
    cost_micros: Math.round(cost * 1_000_000),
  });
  return { offers, rejected: failed, errored };
}

/** Flags for one written angle, keyed on its text alone. */
export function lintOfferAngle(
  angle: string,
  research: string,
  product: string,
  /** The pattern checks the workspace runs (`offerChecksOf`); none by default. */
  checks: readonly OfferCheck[] = [],
): string[] {
  const flags: string[] = [];
  const text = angle.trim();
  if (!text) return ["empty"];
  if (text.length > OFFER_MAX.angle) flags.push("too-long");
  if (text.includes(ANGLE_SEPARATOR)) flags.push("separator");
  if (checks.includes("awareness") && AWARENESS_LEAD.test(text)) flags.push("awareness-lead");
  for (const [flag, pattern] of BANNED)
    if (flag !== "punctuation" && pattern.test(text)) flags.push(flag);
  if (slopFlags(text).includes("negative-parallelism")) flags.push("negation-contrast");
  for (const n of text.match(/\d[\d,.]*/g) ?? []) {
    const bare = n.replace(/[.,]$/, "");
    if (!research.includes(bare) && !product.includes(bare)) flags.push(`number:${n}`);
  }
  return flags;
}

/**
 * Write OFFER_ANGLE_COUNT reasons the offer pays back, for its first message
 * and each follow-up. The founder's own angles on the row's edge are passed
 * as reasons the writer may reuse. Angles that fail lint are dropped; one
 * retry when fewer than two survive. A finished attempt returns what
 * survived, possibly nothing; a failed call (provider error) returns null, so
 * the caller can tell "none usable" from "try again later". With no angles
 * the draft falls back to the row's own edge.
 */
export async function deriveOfferAngles(
  input: DeriveOfferInput & { offer: Pick<ProspectOffer, "offer" | "steps" | "return"> },
): Promise<string[] | null> {
  const cfg = configForTarget(input.cfg ?? loadConfig(), input.target);
  if (!cfg.productBrief?.trim()) return [];
  const t = input.target as JsonRecord;
  const research = offerResearchText(t, input.dossier);
  const field = edgeFieldOf(t);
  const founderAngles = field ? splitEdgeAngles(String(t[field])) : [];
  const brief = (productBriefText(cfg) ?? "").trim();
  const product = `${cfg.productOneLiner ?? ""}\n${brief}`;
  const user = [
    `OFFER: ${input.offer.offer}`,
    ...(input.offer.return?.trim() ? [`RETURN: ${input.offer.return.trim()}`] : []),
    ...(input.offer.steps.trim() ? [`HOW: ${input.offer.steps.trim()}`] : []),
    `PRODUCT: ${cfg.productOneLiner ?? ""}`,
    `PRODUCT BRIEF:\n${productBriefText(cfg, undefined, { max: BRIEF_MAX }) ?? ""}`,
    ...(founderAngles.length > 0
      ? [`FOUNDER'S ANGLES:\n${founderAngles.map((a) => `- ${a}`).join("\n")}`]
      : []),
    `PLAY: ${input.playName}`,
    `PROSPECT:\n${research || "(nothing known beyond the offer)"}`,
  ].join("\n\n");
  const offerKey = angleTextKey(input.offer.offer);
  try {
    for (let round = 0; round < 2; round++) {
      const res = await complete({
        messages: [
          { role: "system", content: loadPrompt("offer-angles") },
          { role: "user", content: user },
        ],
        temperature: 0.6,
        maxTokens: 2500,
      });
      if (res.costUsd != null && res.costUsd > 0) input.onCost?.(res.costUsd);
      const parsed = tryParseJsonObject<{ angles?: unknown }>(res.content, {});
      const raw = Array.isArray(parsed.angles) ? parsed.angles : [];
      const seen = new Set<string>([offerKey]);
      const out: string[] = [];
      const dropped: string[] = [];
      for (const value of raw) {
        const text = typeof value === "string" ? value.trim() : "";
        const flags = lintOfferAngle(text, research, product, offerChecksOf(cfg));
        const key = angleTextKey(text);
        if (flags.length > 0 || seen.has(key)) {
          dropped.push(flags.join(",") || "duplicate");
          continue;
        }
        seen.add(key);
        out.push(text);
      }
      if (dropped.length > 0) {
        logEvent("prospect_offer.angles_dropped", {
          play: input.playName,
          round,
          kept: out.length,
          flags_200: dropped.join("; ").slice(0, 200),
        });
      }
      if (out.length >= 2 || round === 1) return out.slice(0, OFFER_ANGLE_COUNT);
    }
  } catch (err) {
    logEvent(
      "error.swallowed",
      {
        kind: "offer-angles",
        play: input.playName,
        message_120: ((err as Error).message ?? "").slice(0, 120),
      },
      "warn",
    );
    return null;
  }
  return [];
}

/**
 * The offer with its angles written. A finished attempt is recorded even
 * when nothing usable came back (`angles: []`), so drafts do not pay for it
 * again; a failed call leaves the offer as it was, to be tried next time.
 */
export async function withOfferAngles(
  offer: ProspectOffer,
  input: DeriveOfferInput,
): Promise<ProspectOffer> {
  const angles = await deriveOfferAngles({ ...input, offer });
  return angles === null ? offer : { ...offer, angles };
}

/** True once an angle attempt finished for this offer, usable angles or not. */
export function offerAnglesWritten(offer: Pick<ProspectOffer, "angles">): boolean {
  return Array.isArray(offer.angles);
}

/**
 * Up to five ranked offers that passed, and the first one's angles.
 * `skipped` when the writer declined or none passed, with its why; null when
 * no offer can be written otherwise: no brief, or nothing passes lint.
 */
export async function deriveOfferSet(
  input: DeriveOfferInput,
): Promise<OfferSet | OfferSkipped | null> {
  const cfg = configForTarget(input.cfg ?? loadConfig(), input.target);
  const { offers, skip } = await deriveOffers({ ...input, cfg });
  if (offers.length === 0) return skip ? { skipped: skip } : null;
  const offer = await withOfferAngles(offers[0]!, { ...input, cfg });
  return { offer, candidates: [offer, ...offers.slice(1)] };
}

/** The active offer of an offer lookup; null when it gave none, a skip included. */
function activeOf(set: OfferSet | OfferSkipped | null): ProspectOffer | null {
  return set && !isOfferSkipped(set) ? set.offer : null;
}

/** One offer, the best of a fresh set: for callers that keep only the active one. */
export async function deriveOffer(input: DeriveOfferInput): Promise<ProspectOffer | null> {
  return activeOf(await deriveOfferSet(input));
}

/** The ranked offers a queue payload carries, when it has any. */
export function offerCandidatesOf(payload: Record<string, unknown>): ProspectOffer[] {
  const list = payload["offerCandidates"];
  return Array.isArray(list) ? list.filter(isProspectOffer) : [];
}

/**
 * The offers a queue row should carry: the stored set when its active offer
 * is current (or the founder's) and holds no send, with angles written if
 * they are missing, else a fresh set. A stored weak offer nobody approved
 * (written before sets kept only passing offers) is written again. A writer skip stored on the target (`offerSkip`) that is
 * current stands in for a fresh set: the writer would read the same input,
 * so it is not asked again. `changed` says whether the caller has anything
 * to persist (a fresh set, or a fresh skip).
 */
export async function ensureOfferSet(
  input: DeriveOfferInput,
): Promise<((OfferSet | OfferSkipped) & { changed: boolean }) | null> {
  const cfg = configForTarget(input.cfg ?? loadConfig(), input.target);
  if (!offerPlayAllowed(input.playName, cfg, input.sequence)) return null;
  const t = input.target as JsonRecord;
  const stored = t["offer"];
  const research = offerResearchText(t, input.dossier);
  const inputHash = offerInputHash(research, cfg);
  if (
    (offerIsCurrent(stored, inputHash, cfg, input.approved) && !offerHoldsSend(stored)) ||
    approvedOfferStands(stored, t, input.dossier, cfg)
  ) {
    const candidates = offerCandidatesOf(t);
    if (offerAnglesWritten(stored) || !cfg.productBrief?.trim()) {
      return { offer: stored, candidates, changed: false };
    }
    const offer = await withOfferAngles(stored, { ...input, cfg });
    return { offer, candidates, changed: offer !== stored };
  }
  const skip = t["offerSkip"];
  if (cfg.productBrief?.trim() && offerSkipIsCurrent(skip, inputHash, cfg, input.approved)) {
    return { skipped: skip, changed: false };
  }
  const fresh = await deriveOfferSet({ ...input, cfg });
  return fresh ? { ...fresh, changed: true } : null;
}

/**
 * The offer a queue row should carry: the stored one when current (or the
 * founder's), else a fresh one. The caller persists a fresh one.
 */
export async function ensureOffer(input: DeriveOfferInput): Promise<ProspectOffer | null> {
  return activeOf(await ensureOfferSet(input));
}

/**
 * The offer a draft is written around. A stored offer of the current version
 * is used as it stands, even though the play's enrichment adds research it
 * never saw: re-deriving on every draft would change the offer under the
 * founder's feet. A change to the product config is different: the offer's
 * claims rest on the brief, so it is written again. A founder's own offer is
 * always kept. A stored weak offer the founder did not approve is never
 * drafted from: it is written again. With no brief there is no offer.
 */
export async function offerForDraft(input: DeriveOfferInput): Promise<ProspectOffer | null> {
  return activeOf(await offerSetForDraft(input));
}

/**
 * `offerForDraft` with where the offer came from: `derived` when this call
 * wrote it (nothing current was stored), with the ranked set it came from,
 * so a caller holding a queue row can store it there. A writer skip stored
 * on the target (`offerSkip`) under today's prompt and product config is
 * kept as it stands, as a stored offer is (the queue's `ensureOfferSet`
 * already asked the writer about the row's own research): `skipped`.
 */
export async function offerSetForDraft(
  input: DeriveOfferInput,
): Promise<((OfferSet | OfferSkipped) & { derived: boolean }) | null> {
  const cfg = configForTarget(input.cfg ?? loadConfig(), input.target);
  if (!offerPlayAllowed(input.playName, cfg, input.sequence)) return null;
  const t = input.target as JsonRecord;
  const stored = t["offer"];
  if (isProspectOffer(stored) && typeof stored.editedBy === "string" && !!stored.editedBy?.trim()) {
    return { offer: stored, candidates: offerCandidatesOf(t), derived: false };
  }
  if (!cfg.productBrief?.trim()) return null;
  // A current-version offer is kept whatever research the play's enrichment
  // added (see `offerForDraft`). An approved one of an older version is kept
  // only while it answers to the research it was written from: the row's own
  // (as `ensureOfferSet` writes it) or the row's with this dossier (as a
  // draft that wrote it did). A prompt bump alone never rewrites it. A weak
  // one nobody approved never stands, whatever its version.
  // One written before the workspace's `offerExclusions`, named offers or
  // approved terms changed is written again, unless the founder approved it.
  if (
    isProspectOffer(stored) &&
    !offerHoldsSend(stored) &&
    ((stored.version === OFFER_PROMPT_VERSION &&
      offerExclusionsCurrent(stored, cfg) &&
      (input.approved || offerSetupCurrent(stored, cfg))) ||
      approvedOfferStands(stored, t, null, cfg) ||
      approvedOfferStands(stored, t, input.dossier, cfg)) &&
    stored.productHash === offerProductHash(cfg)
  ) {
    return { offer: stored, candidates: offerCandidatesOf(t), derived: false };
  }
  const skip = t["offerSkip"];
  if (
    isOfferSkip(skip) &&
    skip.version === OFFER_PROMPT_VERSION &&
    skip.productHash === offerProductHash(cfg) &&
    skipWriterIsCurrent(skip, cfg) &&
    offerExclusionsCurrent(skip, cfg) &&
    (input.approved || offerSetupCurrent(skip, cfg))
  ) {
    return { skipped: skip, derived: false };
  }
  const fresh = await deriveOfferSet({ ...input, cfg });
  return fresh ? { ...fresh, derived: true } : null;
}

/**
 * Plays whose sequence never carries the founder's general terms. Kept from
 * before prospect offers: an accelerator-batch sequence ends on a plain
 * breakup, never a pilot.
 */
const NO_TERMS_PLAYS: ReadonlySet<string> = new Set(["accelerator-batch"]);

/**
 * The lines every outreach writer gets: the offer for this prospect, how the
 * product delivers it, the founder's general terms and the product facts.
 */
export function offerBlock(
  offer: Pick<ProspectOffer, "offer" | "steps" | "return"> | null,
  cfg: Pick<AppConfig, "pilotOffer" | "productBrief" | "noOfferPlays" | "followUpOfferPlays">,
  playName: string,
  opts: { brief?: boolean; sequence?: boolean; call?: boolean } = {},
): string | null {
  if (!offerPlayAllowed(playName, cfg, opts.sequence)) return null;
  const lines: string[] = [];
  if (offer) {
    lines.push(
      `OFFER (what you offer to do for them${opts.call ? "" : "; the message opens with it"}): ${offer.offer}`,
    );
    if (offer.return?.trim()) {
      lines.push(`RETURN (what they get back when it is done): ${offer.return.trim()}`);
    }
    if (offer.steps.trim()) {
      lines.push(
        `HOW (how the product delivers it; material, never a list in the message): ${offer.steps}`,
      );
    }
  }
  if (cfg.pilotOffer?.trim() && !NO_TERMS_PLAYS.has(playName)) {
    lines.push(
      `OFFER TERMS (the founder's general terms; never a price): ${cfg.pilotOffer.trim()}`,
    );
  }
  if (opts.brief !== false && cfg.productBrief?.trim()) {
    lines.push(
      `PRODUCT BRIEF (the only source of product claims):\n${productBriefText(cfg, undefined, { max: BRIEF_MAX }) ?? ""}`,
    );
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

export const PROBLEM_OPENING_LINE = "OPENING: problem";

/**
 * Email drafts only; unset leaves `offerLines` byte-identical. `problem`
 * adds the bet line; `mixed` adds the line for the shape `to` is assigned
 * for its `emailIndex`th email (`openingShapeFor`), none for an offer-first one.
 */
export function withOpeningLine(
  offerLines: string | null,
  offer: unknown,
  cfg: { messageOpening?: unknown; productBrief?: unknown },
  to: { email: string; emailIndex: number } = { email: "", emailIndex: 0 },
): string | null {
  if (!offerLines || !offer) return offerLines;
  const mode = messageOpeningOf(cfg);
  if (mode === "offer") return offerLines;
  if (mode === "problem") return `${offerLines}\n${PROBLEM_OPENING_LINE}`;
  // The rendered block carries the brief as the writer reads it (clipped, code answers added).
  const line = openingLine(openingShapeFor(cfg, to.email, to.emailIndex, offerLines));
  return line ? `${offerLines}\n${line}` : offerLines;
}

/** What the founder reads on a row held for a weak offer. */
export const WEAK_OFFER_HOLD_REASON =
  "The offer was rated a weak fit for this firm. Rewrite it, pick another, or approve it.";

/**
 * True when this offer must not go out as it stands: the relevance judge
 * rated it `weak` (on a set written before offer-v7, or a re-judge), the
 * founder did not write it, and the founder has not approved it anyway. Rewriting it, picking
 * another or approving it releases the send; redrafting the letter does not.
 */
export function offerHoldsSend(offer: unknown): boolean {
  if (!isProspectOffer(offer)) return false;
  return (
    offer.relevance === "weak" &&
    !(typeof offer.editedBy === "string" && !!offer.editedBy?.trim()) &&
    !offerWeakApproved(offer)
  );
}

/**
 * Under `prefer-product`, the ranked offers with the product-anchored ones
 * that would go out moved to the front. Stable: the order inside each group
 * is the model's, so the best return still leads within it, and an offer the
 * judge did not pass never overtakes one it did. Under `either` the list
 * comes back untouched, which is every workspace that has not set the
 * preference.
 *
 * `anchor` absent reads as unknown, not as `firm`, so a set written before
 * the writer emitted the field keeps its order exactly. An offer the judge
 * gave no verdict on is unknown too: `judgeAndReplace` keeps it (a missing
 * judgement is not a failure), but it was never assessed, so it holds its
 * place rather than overtaking one that passed.
 */
export function preferProductAnchor<
  T extends Pick<ProspectOffer, "offer" | "steps" | "anchor" | "relevance">,
>(offers: readonly T[], anchor: OfferAnchor): T[] {
  if (anchor !== "prefer-product") return [...offers];
  // `relevance` set means the judge assessed it; `!offerHoldsSend` then means
  // it may go out, which keeps the founder's approval of a weak offer working.
  const leads = (o: T): boolean =>
    o.anchor === "product" && o.relevance !== undefined && !offerHoldsSend(o);
  return [...offers.filter(leads), ...offers.filter((o) => !leads(o))];
}

/** True when a queue row of this play is held for its active offer (`offerHoldsSend`). */
export function weakOfferHold(playName: string, payload: unknown): boolean {
  if (!playMakesOffer(playName)) return false;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  return offerHoldsSend((payload as JsonRecord)["offer"]);
}

/**
 * The payload patch that makes `offer` a row's active offer. The ledger
 * applies it as a JSON merge patch, which merges nested objects key by key, so
 * every key of the previous offer the new one lacks is named with null (which
 * deletes it). Otherwise the old offer's approval, judge label or fit would
 * carry over onto the new one. A writer skip the row kept is deleted too:
 * the row has an offer now.
 */
export function activeOfferPatch(
  previous: unknown,
  offer: ProspectOffer,
  candidates: ProspectOffer[],
): { offer: Record<string, unknown>; offerCandidates: ProspectOffer[]; offerSkip: null } {
  const next: Record<string, unknown> = { ...offer };
  if (previous && typeof previous === "object" && !Array.isArray(previous)) {
    for (const key of Object.keys(previous)) if (next[key] === undefined) next[key] = null;
  }
  return { offer: next, offerCandidates: candidates, offerSkip: null };
}

/**
 * True when a row's stored offer is strong enough to keep beside a new set:
 * the founder's own, or one the judge passed under today's prompt version
 * and today's product config (`productHash`: its claims rest on the brief).
 * A weak one (approved or not), one of an older version and one written
 * from another brief are not.
 */
function offerIsStrong(
  offer: unknown,
  productHash: string,
  exclusionsHash: string,
  rulesHash: string,
  setupHash: string | null,
): offer is ProspectOffer {
  return (
    isProspectOffer(offer) &&
    ((typeof offer.editedBy === "string" && !!offer.editedBy?.trim()) ||
      (offer.version === OFFER_PROMPT_VERSION &&
        offer.relevance === "relevant" &&
        offer.productHash === productHash &&
        (offer.exclusionsHash ?? offerExclusionsHash({})) === exclusionsHash &&
        (offer.rulesHash === undefined || offer.rulesHash === rulesHash) &&
        (offer.setupHash ?? null) === setupHash))
  );
}

/** An offer's text as `mergeKeptOffers` compares it: whitespace and case aside. */
function keptOfferKey(o: ProspectOffer): string {
  return o.offer.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * The candidates a row keeps after New offers wrote `fresh`: the new ones
 * first, in their order (the first is the new active offer), then the row's
 * previous strong offers (`offerIsStrong` against today's `productHash`:
 * its active one, then its candidates), so a click never throws away an
 * offer that would have gone out. The founder's own offers are always kept:
 * each takes the place of the lowest-ranked new offer when the five are
 * full, though never the new active one. Other old strong offers fill what
 * room is left; weak and stale ones are dropped. Repeats by offer text
 * (whitespace and case aside) are kept once, the first seen; at most
 * OFFER_COUNT in all.
 */
export function mergeKeptOffers(
  fresh: readonly ProspectOffer[],
  previousActive: unknown,
  previousCandidates: readonly unknown[],
  productHash: string,
  /** Today's `offerExclusionsHash`; an offer written under other exclusions is not kept. */
  exclusionsHash: string = offerExclusionsHash(loadConfig()),
  /** Today's `offerRulesHash`; an offer written under other rules is not kept. */
  rulesHash: string = offerRulesHash(loadConfig()),
  /** Today's `offerSetupHash`; an offer written under other named offers or terms is not kept. */
  setupHash: string | null = offerSetupHash(loadConfig()),
): ProspectOffer[] {
  const seen = new Set<string>();
  const unseen = (o: ProspectOffer): boolean => {
    const k = keptOfferKey(o);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
  const previous = [previousActive, ...previousCandidates].filter((o): o is ProspectOffer =>
    offerIsStrong(o, productHash, exclusionsHash, rulesHash, setupHash),
  );
  const newOnes = fresh.filter(unseen);
  const founders = previous
    .filter((o) => typeof o.editedBy === "string" && !!o.editedBy?.trim())
    .filter(unseen);
  const others = previous
    .filter((o) => !(typeof o.editedBy === "string" && !!o.editedBy?.trim()))
    .filter(unseen);
  const kept = founders.slice(0, OFFER_COUNT - Math.min(1, newOnes.length));
  return [...newOnes.slice(0, OFFER_COUNT - kept.length), ...kept, ...others].slice(0, OFFER_COUNT);
}

/**
 * The payload patch that keeps a writer skip on a row (a JSON merge patch,
 * as `activeOfferPatch`). The row's stored offer and its candidates are
 * deleted with it, unless that offer still stands: the founder's own, one
 * the founder approved, or a passing one of today's prompt version (a draft
 * would use it, `offerSetForDraft`). Otherwise a weak or stale set would stay
 * on screen beside a row held `no-offer`. The skip replaces `previousSkip`
 * whole: a stamp only the old one carried (`setupHash`, `writerHash`) goes.
 */
export function offerSkipPatch(
  previous: unknown,
  skip: OfferSkip,
  cfg: {
    offerExclusions?: unknown;
    offerRules?: unknown;
    offerChecks?: unknown;
    offers?: unknown;
    approvedTerms?: unknown;
  } = loadConfig(),
  /** The skip the row holds now: a key it has and the new one lacks is named with null. */
  previousSkip: unknown = null,
): { offerSkip: Record<string, unknown>; offer?: null; offerCandidates?: null } {
  const offerSkip: Record<string, unknown> = { ...skip };
  if (previousSkip && typeof previousSkip === "object" && !Array.isArray(previousSkip)) {
    for (const key of Object.keys(previousSkip)) offerSkip[key] ??= null;
  }
  const stands =
    isProspectOffer(previous) &&
    ((typeof previous.editedBy === "string" && !!previous.editedBy?.trim()) ||
      offerWeakApproved(previous) ||
      (previous.version === OFFER_PROMPT_VERSION &&
        offerExclusionsCurrent(previous, cfg) &&
        offerSetupCurrent(previous, cfg) &&
        !offerHoldsSend(previous)));
  return stands ? { offerSkip } : { offerSkip, offer: null, offerCandidates: null };
}

/**
 * True when an intro of this play must not go out for want of an offer: the
 * play makes one, the workspace has a product brief to write it from, and
 * none could be written. Without a brief no play makes offers, so nothing
 * is held.
 */
export function offerMissingHoldsSend(
  playName: string,
  offer: unknown,
  cfg: Pick<AppConfig, "productBrief">,
): boolean {
  return playMakesOffer(playName) && !isProspectOffer(offer) && !!cfg.productBrief?.trim();
}

/** The offer a queue payload carries, when it has one. */
export function offerOf(payload: Record<string, unknown>): ProspectOffer | null {
  const o = payload["offer"];
  return isProspectOffer(o) ? o : null;
}
