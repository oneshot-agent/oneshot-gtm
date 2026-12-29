import type {
  CallScriptStyle,
  CallTechnique,
  CountriesConfig,
  CountrySource,
  DecisionReason,
  Audience,
  NamedOffer,
  QueueShow,
} from "@oneshot-gtm/shared-types";
export interface ReceiptRecord {
  id: number;
  play_name: string;
  call_type: string;
  cost_usd: number | null;
  signed_receipt: string | null;
  oneshot_request_id: string | null;
  /** Which EmailIdentity sent this (email.send receipts only); null pre-rotation. */
  sender_identity: string | null;
  /** Human-readable call reason, mirrored from the call-time SDK `memo`. */
  memo: string | null;
  /** JSON of the call-time `decisionContext` blob. */
  decision_context: string | null;
  /**
   * RoCS outcome value, JSON `{type, amount?, label?}`, set once a reply/deal
   * lands (tagOutcomeValue). Mirrors what we PATCH to OneShot via tagReceiptValue.
   */
  value_tag: string | null;
  value_tagged_at: string | null;
  /** Cadence correlation key (mirrors decisionContext.goalId); groups a cadence's receipts. */
  goal_id: string | null;
  created_at: string;
}

/**
 * One sending identity in the rotation pool. Either an OneShot wallet-owned
 * domain or a Gmail/Workspace account (refresh token lives in the chmod-600
 * gmail-tokens.json store, keyed by `id`. Never in this config).
 */
export interface EmailIdentity {
  /** Stable key, e.g. "legacy-oneshot", "gmail:you@yourcompany.com". Referenced by sender_assignments rows. Never rename a live id. */
  id: string;
  provider: "oneshot" | "gmail" | "smartlead";
  label?: string | null;
  /** OneShot only: wallet-owned From domain. */
  sendingDomain?: string | null;
  /** OneShot only: From localpart override (default: founder first name). */
  mailbox?: string | null;
  /**
   * Gmail/Smartlead: the account address. For Gmail it is informational (the
   * OAuth token decides the real From); for Smartlead it is the literal
   * `fromEmail` the send API pins, so it must match a connected account.
   */
  address?: string | null;
  /** Hard daily ceiling. Null = uncapped (only sensible for OneShot identities). */
  maxPerDay: number | null;
  /** Auto ramp from first send: cap(day) = start + floor(weeks)*increment, clamped to maxPerDay. Null = no ramp. */
  warmup: { startPerDay: number; incrementPerWeek: number } | null;
  /**
   * Smartlead identities only: how a NEW (non-reply) email leaves. "provider"
   * (default) = the provider's send API. "smtp" = straight through the
   * mailbox's own SMTP with a deterministic Message-ID and an idempotency key,
   * so a retry can never become a second copy. The provider still does warmup.
   * The identity id is unchanged either way, so pins, caps and warmup carry on.
   */
  sendVia?: "provider" | "smtp";
}

/** One persisted inbound reply (inbox_replies, v21): column-shaped row. */
export interface InboxReplyRecord {
  /** Provider email id (Gmail message id / OneShot id). The idempotency key. */
  id: string;
  /** Same key as inbox_drafts / inbox_sent (thread_id, else email id). */
  thread_key: string;
  prospect_id: number;
  play_name: string | null;
  from_email: string;
  subject: string | null;
  body: string;
  received_at: string;
  source_identity_id: string | null;
  thread_id: string | null;
  message_id: string | null;
  /** Reply classification (reply-classify.ts). NULL = pre-classifier row, read as 'human'. */
  kind: string | null;
  /** Sentiment/intent classification (intel/triage.ts TriageCategory). NULL = not yet triaged. */
  intent: string | null;
  /** One-sentence justification for `intent`, from the triage LLM call. */
  intent_reason: string | null;
  /** Classifier confidence in `intent` (0–1); NULL when the engine gives none. */
  intent_confidence?: number | null;
  /** JSON object of per-label probabilities (decisions engine only). */
  intent_probs?: string | null;
  /** Engine and model that produced `intent`, e.g. `decisions:<model>`. */
  intent_classifier?: string | null;
  intent_cost_micros?: number | null;
  intent_classified_at?: string | null;
  /** 1 when the confidence was under the workspace's review threshold. */
  intent_review?: number | null;
  /** What an automatic reply says (auto-reply.ts `AutoReplyReason`); NULL = not read yet, or not automatic. */
  auto_reason?: string | null;
  /** First day back an out-of-office states (YYYY-MM-DD). */
  return_date?: string | null;
  /** JSON `AutoReplySuccessor`: who a "left the company" reply points to. */
  successor_json?: string | null;
  auto_classified_at?: string | null;
  created_at: string;
}

/** How a reply's intent was decided (ledger migration v9). */
export interface InboxReplyIntentDetails {
  confidence?: number | null;
  probabilities?: Record<string, number> | null;
  classifier?: string | null;
  costMicros?: number | null;
  review?: boolean;
}

/** Provider-neutral inbound engagement event. V1 records LinkedIn replies only. */
export interface ChannelEventRecord {
  id: number;
  source: string;
  external_event_id: string;
  prospect_id: number;
  channel: "linkedin";
  event_type: "reply";
  occurred_at: string;
  /** Message text when the channel supplied one; null for older rows. */
  body: string | null;
  created_at: string;
}

/** One `deal_outcomes` row: column-shaped. Positives-only by construction
 *  (the cadences modal offers only the three positive states), so a missing
 *  row is never evidence of failure. */
export interface DealOutcomeRecord {
  id: number;
  prospect_id: number;
  play_name: string | null;
  outcome: string;
  amount_usd: number | null;
  notes: string | null;
  recorded_at: string;
}

export interface CadencePlanStep {
  id: string;
  dayOffset: number;
  channel: "email" | "sms" | "voice" | "direct_mail" | "linkedin" | "call";
  label?: string;
}

export interface ProspectRecord {
  /** Shared person identity; id remains the workspace membership/history key. */
  shared_person_id?: string | null;
  businessAddressSource?: string;
  businessAddress?: import("./direct-mail.ts").PostalAddress | null;
  id: number;
  name: string | null;
  email: string | null;
  phone: string | null;
  company: string | null;
  /** Polymorphic social-profile column: profile-intro stores a LinkedIn, X or
   *  GitHub URL here, so consumers must validate before treating it as LinkedIn. */
  linkedin_url: string | null;
  dossier_json: string | null;
  source: string | null;
  /** The profile URL the finder originally sourced this person from. Unlike
   *  `linkedin_url` this is never repurposed, so it stays a usable key for
   *  re-enrichment. */
  source_profile_url: string | null;
  /** Job title at contact time, from the person-level ICP gate. NULL on rows
   *  contacted before the gate existed (pre 2026-08). */
  title: string | null;
  /** Person-level ICP verdict: 'pass' | 'reject' | 'unclear'. NULL = never
   *  judged. 'unclear' means the gate looked and had nothing to judge on:
   *  distinct from NULL, and PROVISIONAL: a re-audit re-judges unclear rows
   *  (so role text arriving later is used) while leaving pass/reject alone.
   *  Only 'reject' suppresses sending (packages/plays/src/_cadence.ts). */
  icp_verdict: string | null;
  /** Classifier's one-line reason for the verdict. */
  icp_verdict_reason: string | null;
  /**
   * LLM synthesis of dossier + live public work + reply history (issue #355):
   * a prose brief + hook plus a fixed evidence/relationship/valueMode schema.
   * Distinct from `dossier_json` (raw research input) and from `yourEdge`
   * (founder config, identical across every target in a run). NULL = never
   * synthesized. See `packages/core/src/angle.ts` for the shape.
   */
  angle_json: string | null;
  /** ISO timestamp of the last `angle_json` write. NULL alongside it. */
  angle_synthesized_at: string | null;
  /** When the founder approved the active angle (#813); NULL on angles synthesized before review existed. */
  angle_approved_at?: string | null;
  /** When an angle revision was last proposed for review (#813); debounces re-synthesis like `angle_synthesized_at`. */
  angle_proposed_at?: string | null;
  /** Canonical ISO-2 country code, or NULL when unknown. */
  country?: string | null;
  /** Where `country` came from ("profile" | "company"), or NULL when unknown. */
  country_source?: CountrySource | null;
  created_at: string;
}

export interface SequenceEventRecord {
  id: number;
  prospect_id: number;
  play_name: string;
  step_index: number;
  channel:
    | "email"
    | "sms"
    | "voice"
    | "linkedin"
    | "x"
    | "direct_mail"
    | "call"
    | "reddit"
    | "hacker-news";
  status:
    | "queued"
    | "sent"
    | "delivered"
    | "replied"
    | "bounced"
    | "failed"
    | "unsubscribed"
    | "skipped"
    /** A LinkedIn invite withdrawn after it was sent (recorded on the invite's own step, 0 or N). */
    | "withdrawn";
  receipt_id?: number | null;
  metadata_json: string | null;
  created_at: string;
  /**
   * When a `replied` status was stamped (markLatestStepReplied), separate from
   * `created_at`. A reply flips the ORIGINAL sent row in place, so created_at
   * stays pinned to the SEND time. NULL on rows written before this column
   * existed, or rows inserted directly with status `replied` (created_at is
   * already the occurrence time in that case).
   */
  replied_at: string | null;
  /**
   * The provider's own bounce timestamp (DSN `bouncedAt`, from the message's
   * `internalDate`), distinct from `created_at`. A fresh row IS inserted per
   * bounce, but `created_at` is stamped at POLL/detection time, which can lag
   * the real bounce by however long the mailbox went unpolled. NULL on rows
   * written before this column existed, or any non-`bounced` row.
   */
  bounced_at: string | null;
}

/**
 * Severity of a delivery failure, derived from the DSN's RFC 3463 status code.
 *  - `hard`: permanent, address-level (5.1.1 no such user). Suppresses the
 *              address: re-sending can only ever fail again and costs money.
 *  - `block`: permanent, POLICY-level (5.7.x, spam/reputation rejection). The
 *              reputation signal. Kept distinct from `hard` because it's about
 *              the message or the sending domain, not the recipient. The same
 *              address may well accept mail tomorrow, so it never suppresses.
 *  - `soft`: transient (4.x.x mailbox full, greylisted). Recorded for context
 *              only; no cadence or suppression effect.
 */
export type BounceKind = "hard" | "block" | "soft";

export interface BounceRecord {
  /** Provider message id of the DSN itself: PK, so re-sweeping is idempotent. */
  message_id: string;
  /** Identity whose mailbox received the DSN (= the identity that sent). Null pre-rotation. */
  identity_id: string | null;
  /** Canonical Final-Recipient. The address that failed, not the DSN sender. */
  recipient: string;
  kind: BounceKind;
  /** RFC 3463 status, e.g. "5.1.1". Null when only prose was parseable. */
  status_code: string | null;
  /** Truncated Diagnostic-Code / remote SMTP response. */
  diagnostic: string | null;
  /** Matched prospect, or null when the address isn't one of ours. */
  prospect_id: number | null;
  /** When the DSN arrived (provider timestamp). */
  bounced_at: string;
  created_at: string;
}

/**
 * Where a message actually landed in the receiving mailbox. This is the
 * question DSN harvesting cannot answer: a message can be accepted (no bounce)
 * and still be filtered into spam or buried in a tab, which for cold outreach
 * is indistinguishable from never arriving.
 */
export type GmailPlacement =
  | "inbox"
  /** Delivered but tab-binned (Promotions/Social/Updates/Forums): effectively invisible for cold outreach. */
  | "promotions"
  | "tab"
  | "spam"
  /** Accepted but not in the inbox or any tab: filtered straight to a label/archive. */
  | "archived"
  /** Never showed up within the deadline. Inconclusive: silently dropped, or just slow. */
  | "not_delivered";

/** SPF/DKIM/DMARC verdict as reported by the RECEIVING server, not by a DNS lookup. */
export type AuthVerdict = "pass" | "fail" | "softfail" | "neutral" | "none" | "unknown";

export interface CanaryResultRecord {
  id: number;
  from_identity: string;
  to_identity: string;
  placement: GmailPlacement;
  /** Raw Gmail labelIds, JSON: kept so a placement call can be re-litigated later. */
  labels_json: string | null;
  spf: AuthVerdict;
  dkim: AuthVerdict;
  dmarc: AuthVerdict;
  subject: string | null;
  /** Which play's real copy was replayed, or null when a generic sample was used. */
  source_play: string | null;
  /** True when both identities share a domain: internal routing skips most filtering. */
  same_domain: number;
  /** Send → observed, in ms. Null when never observed. */
  latency_ms: number | null;
  created_at: string;
}

export interface InterviewRecord {
  id: number;
  person: string;
  transcript_path: string | null;
  jtbd: string | null;
  pain_quotes_json: string | null;
  created_at: string;
}

export type MeetingOutcome = "held" | "no_show" | "cancelled" | "rescheduled";
/** 'exact' (email-identity, auto-linked) | 'suggested'/'ambiguous' (fuzzy, review-only) | 'dismissed' (founder said no, sticks until the attendee set changes) | null (no candidate at all). */
export type MeetingMatchStatus = "exact" | "suggested" | "ambiguous" | "dismissed" | null;
export type MeetingMatchMethod = "name_domain" | "domain" | "name" | "description" | null;

/** One `meetings` row (v34). A calendar event, possibly a prospect call. */
export interface MeetingRecord {
  calendar_id: string;
  event_id: string;
  ical_uid: string | null;
  recurring_event_id: string | null;
  status: string;
  summary: string | null;
  all_day: number;
  starts_at: string | null;
  ends_at: string | null;
  event_timezone: string | null;
  organizer_email: string | null;
  /** The founder's own (self:true) attendee responseStatus, e.g. 'accepted' | 'declined' | 'tentative' | 'needsAction'. */
  self_response: string | null;
  external_attendee_count: number;
  /** JSON array of external attendee emails, capped ~20. */
  external_attendees_json: string | null;
  attendees_omitted: number;
  prospect_id: number | null;
  suggested_prospect_id: number | null;
  match_status: MeetingMatchStatus;
  match_method: MeetingMatchMethod;
  match_confidence: number | null;
  outcome: MeetingOutcome | null;
  outcome_note: string | null;
  outcome_recorded_at: string | null;
  outcome_prompted_at: string | null;
  event_updated_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  attendees_fingerprint: string | null;
}

export interface ReplyClassifierConfig {
  engine: "llm" | "decisions";
  /** Decisions-engine model id (config data only; required for `decisions`). */
  model?: string;
  /** 0–1. Labels below it are stored with a review flag. Default 0.5. */
  minConfidence?: number;
}

/**
 * How written offers are judged for relevance to the prospect's firm. Same
 * shape as `ReplyClassifierConfig`: `decisions` names a decisions model, with
 * the `llm` engine as fallback on any failure.
 */
export interface OfferJudgeConfig {
  engine: "llm" | "decisions";
  /** Decisions-engine model id (config data only; required for `decisions`). */
  model?: string;
  /** 0–1. An offer passes when `relevant` is the top label and P(relevant) is at least this. Default 0.5. */
  minConfidence?: number;
}

/**
 * How offers are rewritten when the judge passes too few. Absent = three
 * rewrite rounds on `llmModel`, the behaviour from before the setting existed.
 */
export interface OfferWriterConfig {
  /** Rewrite rounds after the first set, 0–5. Default 3. */
  rounds?: number;
  /** Model for the rewrite rounds when the first set had no strong offer, on the same provider. */
  fallbackModel?: string;
  /** Use fallbackModel when the first set had no strong offer. Default false. */
  fallbackOnWeak?: boolean;
}

/** Which anchor an offer rests on where the research allows a choice. */
export type OfferAnchor = "prefer-product" | "either";

export type MessageOpening = "offer" | "problem" | "mixed";

/** The two asks the `influencer` play can make; see `OneShotConfig.influencerAsks`. */
export type InfluencerAskKind = "goal" | "paid";

/** Which ask a row gets: one of the two for every row, or `split` between them. */
export type InfluencerAskMode = InfluencerAskKind | "split";

/** The pattern checks a workspace can run on every written offer; see `OneShotConfig.offerChecks`. */
export const OFFER_CHECKS = ["awareness", "check-lead", "system-wrapper"] as const;

export type OfferCheck = (typeof OFFER_CHECKS)[number];

/** One play's score priors; see `OneShotConfig.priorityPriors`. */
export interface PlayPriorityPriors {
  /** Strength of the title signal for a founder, owner or C-level title; other titles score 50. */
  execTitle?: number;
  /** Strength of the event signal for an event's host; every other role scores 65. */
  host?: number;
}

/** Score priors by play name; see `OneShotConfig.priorityPriors`. */
export type PriorityPriors = Record<string, PlayPriorityPriors>;

/** How drafted email subjects are cased; see `OneShotConfig.subjectCase`. */
export type SubjectCase = "lowercase" | "sentence" | "as-written";

/** Where LLM completions go. `proxy` is a server the user runs (CLIProxyAPI or similar) at `llmBaseUrl`. */
export type LlmProviderName = "openrouter" | "openai" | "anthropic" | "proxy";

/** Second provider for a call the primary could not serve; see `OneShotConfig.llmFallback`. */
export interface LlmFallbackConfig {
  provider: LlmProviderName;
  model: string;
}

/** OpenRouter reasoning efforts a workspace may pick; see `OneShotConfig.llmReasoningEffort`. */
export const LLM_REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type LlmReasoningEffort = (typeof LLM_REASONING_EFFORTS)[number];

export interface OneShotConfig {
  walletMode: "cdp" | "private-key";
  llmProvider: LlmProviderName;
  llmModel: string;
  /**
   * Origin of the user's own proxy (`http://127.0.0.1:8317`). Read only when
   * `llmProvider` is `proxy`; the key is `LLM_PROXY_API_KEY`.
   */
  llmBaseUrl?: string;
  /**
   * Used when the primary is unreachable, rate-limited or refuses the key:
   * the call is sent again here on `model`. Absent or null: no fallback.
   */
  llmFallback?: LlmFallbackConfig | null;
  /**
   * Reasoning effort when `llmProvider` is `openrouter` or `proxy`, with the
   * effort's allowance added to each call's maxTokens. OpenRouter: every model
   * reasons at it; a refused effort is asked at `low`, then with none. Proxy:
   * `reasoning_effort` on chat models, `output_config.effort` on the Claude
   * models already sent one; a refusal sends today's request. Unset: today's
   * requests. A proxy or OpenRouter `llmFallback` reasons at the same effort; the `anthropic` and `openai` providers ignore it.
   */
  llmReasoningEffort?: LlmReasoningEffort;
  telemetryEnabled: boolean;
  founderName: string | null;
  founderEmail: string | null;
  productOneLiner: string | null;
  /**
   * Brand/product domain appended to every generated email signature beneath
   * the founder's name (e.g. "yourcompany.com"). Bare domain, no scheme.
   * Null = no domain line (founderEmail can't stand in. It's often a personal
   * inbox).
   */
  productDomain: string | null;
  /**
   * Domain the founder's agent wallet OWNS, used as the email From domain
   * (sends as `<founder-first-name>@<sendingDomain>`). Distinct from
   * productDomain (signature display): the send domain must be wallet-owned or
   * the SDK 403s with `domain_not_owned`. Null = fall back to the SDK default
   * (which only works for whoever owns that demo domain).
   */
  sendingDomain: string | null;
  /**
   * Which transport sends email. "oneshot" (default) = OneShot SDK from a
   * wallet-owned sendingDomain; "gmail" = the founder's own Gmail / Google
   * Workspace account via OAuth (GMAIL_* secrets, `gmail auth` CLI). In gmail
   * mode the From address is the authenticated account (sendingDomain is
   * ignored) and replies are read from Gmail instead of the OneShot inbox.
   */
  emailProvider: "oneshot" | "gmail";
  /**
   * Sender rotation pool. Null = legacy single-identity mode: behave exactly
   * per `emailProvider` + `sendingDomain` (a synthetic identity is derived at
   * runtime). Once set, `emailProvider` is ignored: routing is per-prospect
   * sticky: the identity that sent the first touch sends every later email
   * to that prospect.
   */
  emailIdentities: EmailIdentity[] | null;
  /** Free-text ICP statement; the find layer's LLM filter uses it as a yes/no classifier. */
  icpOneLiner: string | null;
  /**
   * Per-play cadence timing overrides, keyed by play name. Each value is an
   * array of RELATIVE day offsets (one per follow-up step, in order) that
   * replaces the code-default offsets when its length matches the play's step
   * count. Null/absent = code defaults. Structure (which prompts fire,
   * breakup position) is NOT overridable: timing only.
   */
  cadenceOverrides: Record<string, number[]> | null;
  directMailMotions?: Record<string, import("./mail-policy.ts").MotionMailSettings | null> | null;
  /**
   * Default order of the /queue pending review list. "ranked" interleaves
   * finders with score-within-finder + exploration slots (see find/_rank.ts);
   * "newest" is the classic found_at DESC. Defaults to "newest": the
   * 2026-09-01 heuristic-v2 measurement (luma AUC 0.59-0.63, gap +1) is under
   * the Phase 2 acceptance bar for ranked-by-default. Per-request override:
   * GET /api/queue?order=. Optional so pre-existing config literals and older
   * config files stay valid; readers treat absent as "newest".
   */
  queueReviewOrder?: "ranked" | "newest";
  /**
   * Score priors a workspace measured from its own review decisions, by play
   * name (`luma-events`, `repo-interest`, `free-pilot`): how strongly an
   * exec title (`execTitle`) or an event host (`host`, luma-events only)
   * counts toward a row's priority score, 0-100. Read through
   * `priorityPriorsOf`. Absent: neutral, every title and every event role
   * scores alike. Scores order the ranked review list only.
   */
  priorityPriors?: PriorityPriors;
  /**
   * How inbound human replies get their intent label (see REPLY_INTENTS in
   * shared-types). `llm` is the triage prompt on `llmModel`; `decisions` is a
   * typed decisions model on OpenRouter's decisions API (`model` names it), with
   * the `llm` engine as fallback on any failure. Replies whose label confidence
   * is under `minConfidence` (default 0.5) are stored with a review flag and
   * never drive a positive action. Optional: absent means `{ engine: "llm" }`.
   */
  replyClassifier?: ReplyClassifierConfig;
  /**
   * How each written prospect offer is judged for relevance before it is
   * kept (`judgeOffers` in plays). `llm` is the judge prompt on `llmModel`;
   * `decisions` asks a decisions model one question per offer, falling back
   * to `llm` on any failure. Optional: absent means `{ engine: "llm" }`.
   */
  offerJudge?: OfferJudgeConfig;
  /**
   * How many rewrite rounds follow a first set the judge passed too few of,
   * and which model writes them when the first set passed none. Read through
   * `offerWriterOf`. Optional: absent means three rounds on `llmModel`.
   */
  offerWriter?: OfferWriterConfig;
  /** Founder's résumé / credentials. The founder-trust social-proof beat. */
  founderCredentials: string | null;
  /** Products you've shipped. The peer-founder social-proof beat. */
  productPortfolio: string | null;
  /** Notable partners / customers. The brand-recognition social-proof beat. */
  partners: string | null;
  /**
   * The founder's OWN accelerator batch tag ("yc-w23", "spc-2025-1"), and only
   * when it is true. Null is the default and makes `accelerator-batch` draft as an outsider writing to a company whose
   * batch is a public timing signal, never as a batchmate. It lives here rather
   * than in trigger config on purpose: a per-trigger field that a readiness gate
   * demanded is what produced fabricated "fellow YC" claims in the first place,
   * and one config value is also read at draft time, so a stale cohort stamped
   * into an old queue row can't resurrect the claim. Optional (like
   * `queueReviewOrder`) so pre-existing config literals and older config files
   * stay valid; readers treat absent exactly like null.
   */
  founderCohort?: string | null;
  /**
   * One true concession about the founder/product ("two people, no enterprise
   * logos yet"). The prompt's optional damaging-admission beat. It is the ONLY
   * material the model may draw an admission from; null means the beat is
   * skipped, never improvised.
   */
  founderAdmission: string | null;
  /**
   * The founder's general terms, in plain words and without a price (a pilot,
   * a trial, a partnership, a service). Every prospect offer carries them,
   * and the final follow-up of the builder plays offers them and closes the
   * thread instead of the plain breakup. Absent or null: offers carry no
   * terms and the breakup is unchanged.
   */
  pilotOffer?: string | null;
  /**
   * What the founder answers for on every job, in plain words and without an
   * amount: who decides it is done, what happens when it isn't, what they
   * cover when their work goes wrong. With it, every email, model-written
   * LinkedIn message, reply and call brief of a play that sells is written
   * under the rules in `_commitment.md`, and offers are jobs taken over. The
   * only source of any promise in a message. Absent or null: nothing changes.
   */
  commitment?: string | null;
  /**
   * Kinds of goal the founder never offers a prospect, one plain-language
   * entry each ("recruiting: hiring, sourcing, vetting or interviewing people
   * for the prospect's own open roles"). The offer writer is told never to
   * write one, and the judge rates one `irrelevant`, so it is never used.
   * Read through `offerExclusionsOf` (trimmed, blanks dropped). Not part of
   * an offer's input hash: offers and skips carry their own `exclusionsHash`,
   * so one written under other exclusions is written again, and sequences
   * are brought up to date with `find rejudge-offers --sequences`. Absent or
   * empty: no exclusions.
   */
  offerExclusions?: string[];
  /**
   * The founder's own rules for what counts as an offer, one plain-language
   * entry each ("an offer names a result the firm could count within a
   * result"). The writer follows every one, and the judge rates an offer
   * that breaks one `weak`. Read through `offerRulesOf` (trimmed, blanks
   * dropped). Offers and skips carry a `rulesHash`, so one written under
   * other rules is written again; one from before the field is kept. Absent
   * or empty: the shipped bar alone.
   */
  offerRules?: string[];
  /**
   * The named offers each prospect's offer is fitted from (`NamedOffer`):
   * the problem to test, one discovery question, the work proposed if the
   * buyer confirms, how they verify success, and who it is for. Each edit
   * to a body is kept as the offer's next version (`ensureNamedOfferVersion`).
   * Read through `namedOffersOf`. Absent or empty: no offer is fitted.
   */
  offers?: NamedOffer[];
  /**
   * The kinds of buyer this workspace sells to (`Audience`), in order: the
   * list finder puts each firm in the first one whose `firm` rule it meets,
   * its people are judged against that audience's `who` and get its offer,
   * and the day's first messages are shared out by `share`. Read through
   * `audiencesOf`. Absent or empty: one audience, `icpOneLiner`.
   */
  audiences?: Audience[];
  /**
   * Commercial terms the founder has approved, one entry each; prices are
   * allowed here and nowhere else. An offer may name one as the term it
   * would run under, and the call guide quotes one as written. No email
   * states them. Read through `approvedTermsOf`. Absent or empty: none.
   */
  approvedTerms?: string[];
  /**
   * Pattern checks run on every written offer, by name: `awareness` (it
   * leads with track, monitor, report and the like, or promises visibility,
   * insights, dashboards or alerts), `check-lead` (it leads with vet,
   * verify, audit and the like) and `system-wrapper` ("put into
   * production", "the system that", "deploy a system"). A flagged offer gets
   * one repair round, then is dropped. Read through `offerChecksOf`. Absent
   * or empty: none run.
   */
  offerChecks?: OfferCheck[];
  /**
   * Words and phrases a reply never uses, one entry each: internal tool or
   * module names, or wording the founder keeps out of conversations. The
   * reply options are told to say what the thing does instead, and an option
   * that uses one is flagged `avoid-term` and gets the repair turn. A single
   * word matches as a whole word, a phrase anywhere, both ignoring case.
   * Read through `replyAvoidTermsOf`. Absent or empty: nothing is avoided.
   */
  replyAvoidTerms?: string[];
  /**
   * Draft reply options in the background for conversations that newly need
   * a reply, so Replies opens with them ready. Each costs a model call, like
   * opening the conversation does. Absent or true: on. `false`: drafting
   * starts only when you open a conversation.
   */
  replyPredraft?: boolean;
  /**
   * Companies this workspace never contacts, by email or website domain and
   * by company name. A match is queued as rejected, refused at every email
   * send and LinkedIn invite, and its cadence is stopped as do-not-contact
   * before the next step. Replies you write yourself are not blocked. Read
   * through `doNotContactOf`. Absent or empty: nobody is blocked.
   */
  doNotContact?: { domains?: string[]; companies?: string[] };
  /**
   * Countries to prioritize for LinkedIn requests (`first`) and countries to
   * skip (`skip`). Read through `countriesOf`. Absent or empty: unchanged.
   */
  countries?: CountriesConfig;
  /**
   * Which anchor an offer should rest on where the research allows a choice.
   * `prefer-product`: the writer leads with a goal of the prospect's own
   * product wherever the research supports one, the judge rates a
   * firm-anchored offer `weak` where it plainly did, and the passing
   * product-anchored offers lead. A firm-anchored offer is still written and
   * still used when the research says nothing about their product.
   * `either` (the default, and anything unrecognized): no preference, the
   * behaviour before this setting existed. Read through `offerAnchorOf`. Not
   * part of an offer's input hash: stored offers are swept with
   * `find rejudge-offers`.
   */
  offerAnchor?: OfferAnchor;
  /**
   * What an email that makes an offer opens on. `problem`: one line naming
   * the reader's likely problem, as a bet, may come before the offer.
   * `mixed`: each prospect is assigned one opening (offer first, a bet, an
   * industry number from the brief, or a question) by a stable split, and
   * each follow-up moves to the next. `offer` (the default, and anything
   * unrecognized): the offer first. Email only.
   */
  messageOpening?: MessageOpening;
  /**
   * Plays that make no offer in this workspace, beyond the plays that never
   * make one (`NO_OFFER_PLAYS` in plays): their intros, follow-ups and letters
   * carry no OFFER block, no offer is written or judged for their rows, and
   * neither the `no-offer` nor the `weak-offer` hold applies to them. For an
   * audience that answers a message about their own work rather than an
   * offer. Play names as `/run` lists them. Read through `noOfferPlaysOf`.
   * Absent or empty: every play that makes offers keeps making them.
   */
  noOfferPlays?: string[];
  /**
   * Plays of `noOfferPlays` whose follow-ups still make an offer: the first
   * touch stays offer-free, the sequence behaves as an offer play's
   * (`playMakesSequenceOffer` in plays). Names not in `noOfferPlays`, and
   * `NO_OFFER_PLAYS`, change nothing. Absent or empty (the default): off.
   */
  followUpOfferPlays?: string[];
  /**
   * Never write a queue row's first email before its company has been read
   * (`companyUnread` in find). Not for a row with no company to read, nor
   * for a finder whose `productResearch` is off. Default off.
   */
  requireCompanyResearch?: boolean;
  /**
   * What an organization's members get when it offers the founder's product
   * to them (credits, setup, an extended trial), in the founder's own words.
   * The `multiplier` play quotes it verbatim and refuses to draft without
   * it; the model never writes or embellishes it. A trigger's own
   * `memberOffer` overrides it, as `channels` is overridden. Absent or null:
   * no member offer.
   */
  memberOffer?: string | null;
  /**
   * The asks the `influencer` play makes, in the founder's own words. `goal`:
   * the founder carries one goal for the person's own company or project, and
   * they post about it only if they like the result. `paid`: a request for
   * their rates and an open slot, naming no price. The play makes exactly one
   * per person. Absent or null: the play is not ready.
   */
  influencerAsks?: { goal?: string | null; paid?: string | null } | null;
  /**
   * Which ask an `influencer` row gets. `goal` (the default, and anything
   * unrecognized) or `paid`: that ask for every row. `split`: one ask per row
   * by a stable hash of the row's dedupe key, so reply rates compare per ask.
   */
  influencerAskMode?: InfluencerAskMode | null;
  /**
   * Product knowledge the drafters may cite: concrete facts, architecture,
   * pricing model, and canonical links (docs pages, repo). Free text, founder-
   * edited on /setup (with a derive-from-sources helper). The reply prompt is
   * only allowed to include links that appear verbatim here. It is also the
   * only source of what a prospect offer's steps may claim, so without it no
   * prospect offer is written.
   */
  productBrief: string | null;
  /**
   * The product's source repo, read (never written) to answer how-it-works
   * questions prospects ask that the brief does not settle. `url`: a GitHub
   * repo URL (public needs no token; private uses GITHUB_TOKEN). `path`: a
   * local git checkout, read with git at the resolved commit, never the
   * working tree. `ref`: branch, tag or sha; unset = the repo's default
   * branch. `path` wins when both are set. Absent = the feature is off.
   */
  sourceRepo?: { url?: string; path?: string; ref?: string };
  /**
   * How much an answer from the code may disclose, in plain words. Unset =
   * `DEFAULT_CODE_ANSWER_DISCLOSURE`: behaviour only, what a caller observes.
   */
  codeAnswerDisclosure?: string;
  /**
   * The founder's own register, as a short card (MOVES / SENTENCES / NEVER /
   * EXEMPLARS), written or pasted on /setup or drafted from their writing by
   * `config voice`. Injected into every email draft as a VOICE block that
   * controls tone and rhythm over generic style defaults; factual, audience,
   * channel and lint constraints still apply. Shared structure is flexible.
   * Null = no block, drafts unchanged. Capped at 1500 characters in use.
   */
  founderVoice?: string | null;
  /**
   * The one word drafts open with when they greet ("Yo" → "Yo," or "Yo
   * Sam,"). "none" = never open with a greeting. Null/absent = `Hi`
   * (`DEFAULT_FOUNDER_GREETING`). Every draft states it on a GREETING line.
   */
  founderGreeting?: string | null;
  /**
   * Email subject casing, stated on a SUBJECT CASE line in every draft.
   * Null/absent or "sentence" = sentence case: the first word and proper
   * nouns capitalized, acronyms and identifiers as written. "lowercase" =
   * the whole subject lowercased, brand names and acronyms included, and a
   * subject with an uppercase run is held and repaired (`subject-shouty`).
   * "as-written" = no case rule. Only "lowercase" turns the check on.
   */
  subjectCase?: SubjectCase | null;
  /**
   * When true, the signature directive appends a literal "Sent from my iPhone"
   * line below the domain. Proof-of-human artifact: reads as if the founder
   * forgot to disable the default. Default false.
   */
  mobileSignature: boolean;
  /**
   * Slack incoming-webhook URL for operational notifications (reply received,
   * bounce recorded, daily send summary). Null/empty = feature off. Delivery
   * is best-effort: failures are logged via logEvent and never block or fail
   * the triggering operation.
   */
  slackWebhookUrl: string | null;
  /**
   * IANA zone (e.g. "America/Los_Angeles") this install's dates are rendered in
   * when nothing more specific is known. It is the LAST resort in the event
   * date/time chain (explicit zone on the event → the event's city → this);
   * null means fall back to `Intl.DateTimeFormat().resolvedOptions().timeZone`.
   * See `timezone.ts`.
   */
  timezone: string | null;
  /**
   * Anonymous per-install UUID. Generated by loadConfig() on first sight; never
   * exposed to the web layer or transmitted off-device today. Reserved for
   * opt-in distribution telemetry once that lands: having it now means
   * pre-launch installs aren't attribution-orphaned later.
   */
  clientId: string | null;
  /**
   * Install-wide daily USD spend ceiling (issue #481). Per-run caps
   * (`maxCostUsd`/`maxSpendPerRun`) bound one finder or drain call; this
   * bounds total spend across finder triggers and automatic drains over the
   * local calendar day. Null means unlimited. Checked before each automated call
   * via a reservation against `receipts.cost_usd` summed since local
   * midnight; manual `/queue` sends (approve/reject/mark-sent/send-draft)
   * never consult it. Set from `config spend-ceiling <amount>` or `/setup`.
   */
  dailySpendCeilingUsd: number | null;
  /**
   * No finder starts while the wallet holds less than this many USD, so a day
   * of searches cannot spend what sends and replies need. Null or unset means
   * no floor. Set from `config finder-wallet-floor <amount|off>`.
   */
  finderWalletFloorUsd?: number | null;
  /**
   * Prospects a human should approve per local day, the goal the daily funnel
   * (`GET /api/measure/funnel`, Measure) counts against. Positive number;
   * null or unset means no goal, and Measure shows the numbers alone.
   */
  volumeGoalPerDay?: number | null;
  /**
   * Look up a direct phone number for each row a human approves, in the
   * background. Each lookup is a paid call and a number is never guaranteed;
   * rows with no LinkedIn URL, rows that already have a number, and a day
   * past `dailySpendCeilingUsd` are skipped. Unset means off. Read through
   * `phoneOnApproveOf`.
   */
  phoneOnApprove?: boolean;
  /**
   * The Gmail identity (pool `id`, e.g. `gmail:you@yourcompany.com`) whose
   * calendar the scheduler polls for past meetings needing an outcome
   * (issue #577). Null = feature off, entirely inert: no poll, no logging,
   * no `meetings` writes. Must be a `provider: 'gmail'` identity carrying
   * the calendar.readonly scope; `removeIdentity` clears this back to null
   * when the pointed-at identity is removed, and the poller itself tolerates
   * a dangling id (skip, log once) in case this file is hand-edited.
   */
  calendarIdentityId: string | null;
  /**
   * Which calendar of `calendarIdentityId`'s account to poll. A Google
   * Calendar id, e.g. "primary" or an email-shaped secondary-calendar id.
   * Default "primary": most founders' bookings land on their main calendar,
   * and the /setup picker shows a 7-day event count per calendar because a
   * founder cannot reliably state which one their booking tool actually
   * writes to. Only meaningful when `calendarIdentityId` is set.
   */
  calendarId: string;

  /**
   * Live LinkedIn profile reads. The OneShot browser profile the founder's
   * LinkedIn session lives in: connected once on /setup, either by logging
   * in through the platform's hosted browser (2FA included) or by importing
   * a pasted `LINKEDIN_SESSION_COOKIE` (li_at), and when a task last
   * verified that session. A login wall stamps `linkedinSessionInvalidAt`
   * and pauses reads until a reconnect; `config linkedin-session` / the
   * /setup buttons fill these in.
   */
  linkedinBrowserProfileId?: string | null;
  /**
   * A hosted login in progress: the fresh profile the founder is signing in
   * to. Kept apart from `linkedinBrowserProfileId` so a login that is never
   * finished (or finished before the sign-in completed) cannot replace a
   * working session; it is promoted only once its feed verifies.
   */
  linkedinPendingProfileId?: string | null;
  /**
   * `<profileId>:<completedAt>` of the Done a check already ran for. Setup
   * starts a check by itself only for a Done not yet checked, so a reload or
   * a second tab never repeats a paid verify; a check by hand still runs.
   */
  linkedinPendingCheckedFor?: string | null;
  /** When the session was last confirmed logged in, and as whom. */
  linkedinSessionCheckedAt?: string | null;
  linkedinSessionName?: string | null;
  /** Set when a read hit the login wall; reads stop until a fresh cookie is connected. */
  linkedinSessionInvalidAt?: string | null;
  /**
   * Live profile reads per day before the tier skips with a reason (account
   * safety): the UTC day for the connected account, the local day for the
   * browser session. Default `DEFAULT_LINKEDIN_READS_PER_DAY` (95).
   */
  linkedinReadsPerDay?: number;
  /**
   * LinkedIn outreach settings.
   * - `invitesPerDay`: this workspace's share of the LinkedIn account's daily
   *   invite cap (whole number, UTC day). 0 pauses this workspace's invites.
   *   Unset = no share; only OneShot's account cap applies.
   * - `writer`: who writes the notes and messages. `"template"` (the default)
   *   fills fixed text per step; `"model"` has the model write each one from
   *   the `linkedin-invite-note` and `linkedin-message` prompts.
   * - `templates`: this workspace's text per step. A step left unset uses the
   *   shipped default (`DEFAULT_LINKEDIN_TEMPLATES` in shared-types).
   * - `inviteTimeoutDays`: days an unaccepted invite waits before it is
   *   withdrawn and its cadence ends (positive integer). Unset =
   *   `DEFAULT_LINKEDIN_INVITE_TIMEOUT_DAYS` (21).
   * - `inviteExpiryDays`: days a continuation invite may stay due and unsent
   *   before its cadence is completed without it (positive integer). Unset =
   *   it waits as long as it takes.
   */
  linkedin?: {
    /** Shared account key used for this workspace's sends and profile reads. */
    accountKey?: string;
    invitesPerDay?: number;
    inviteTimeoutDays?: number;
    inviteExpiryDays?: number;
    writer?: LinkedInWriter;
    templates?: LinkedInTemplates;
  };
  /**
   * Outreach channels finders may queue people on, in order of preference
   * ("email", "linkedin", "x"). A trigger's own `channels` overrides it.
   * Unset = email only.
   */
  channels?: string[];
  /**
   * An email cadence that runs out without a reply carries on onto LinkedIn:
   * a connection request, then a first message and a close once it is
   * accepted, all reviewed on /cadences. A trigger's own `linkedinContinuation`
   * overrides it. Unset = off.
   */
  linkedinContinuation?: boolean;
  /**
   * What automatic replies and policy bounces do to a sequence (auto-reply.ts).
   * Every key is optional; absent reads as its default.
   * - `oooBufferDays` (2): an out-of-office with a return date holds the next
   *   step until that date plus this many days.
   * - `undatedDelayDays` (7): an out-of-office with no date holds it this long.
   * - `queueSuccessor` (true): a "left the company" reply that names someone at
   *   the same company domain queues them as a pending row on the same play.
   * - `stopOnBlock` (true): a policy block (5.7.x bounce) stops the sequence.
   * A "left the company" reply always stops the sequence.
   */
  autoReply?: import("./auto-reply.ts").AutoReplyConfig;
  /**
   * Learning-loop v2 (issue #750): minimum number of human approve/reject
   * queue decisions required before the background job will spend a model
   * call proposing a tighter ICP one-liner. Optional so pre-existing config
   * literals stay valid; unset reads as `DEFAULT_ICP_PROPOSAL_MIN_DECISIONS`
   * (icp-proposals.ts). The proposal never changes the active ICP itself —
   * only an explicit founder approval on `/queue` does that.
   */
  icpProposalMinDecisions?: number;
  /**
   * Learning proposals on /queue.
   * - `expireAfterDays`: days a proposal waits for a decision before the
   *   scheduler's sweep retires it as stale (positive integer). Unset =
   *   `DEFAULT_LEARNING_EXPIRE_AFTER_DAYS` (7). A retired proposal is not
   *   raised again.
   */
  learning?: {
    expireAfterDays?: number;
  };
  /**
   * The dialler: the founder calls prospects from the dashboard (never an AI
   * voice; that is the `voice` step kind). Read through `callsOf`. Absent or
   * `enabled: false` = off: no call step, no Calls page.
   */
  calls?: CallsConfig;
}

/**
 * `OneShotConfig.calls`. Every key but `enabled` is optional; `callsOf` fills
 * the defaults.
 */
export interface CallsConfig {
  /** Default off. */
  enabled: boolean;
  /**
   * Where the call step goes in NEW email plans, counted like
   * `directMailMotions` positions (the first email is 1, so 2 is the first
   * follow-up), due `delayDays` after the touch before it. An unlogged call is
   * skipped `holdDays` (default 3) after it came due, so the emails carry on.
   * Null or absent = the Calls page only. A plan already saved keeps what it
   * has: turning this on never adds a call to a running cadence.
   */
  cadenceStep?: { position: number; delayDays: number; holdDays?: number } | null;
  /** The recipient's local hours for a call; default 09:00–17:00 on weekdays. */
  window?: { start: string; end: string; weekdays?: boolean };
  /**
   * OneShot rings the member's verified phone, then the prospect. Null
   * leaves only phone links. Verification is per wallet and member.
   */
  bridge?: {
    provider: "oneshot";
    /** "ask" (default) waits for consent. Legacy true also reads as "ask". */
    record?: "ask" | "always" | boolean;
    /** Whole minutes from the member's answer. Defaults to 10. */
    maxMinutes?: number;
  } | null;
  /**
   * Call script opener/flow style: `"split"` (default) deterministically
   * randomizes across `scriptArms` per prospect so `/measure` can compare
   * conversion rates side by side; a single technique pins that style.
   */
  scriptStyle?: CallScriptStyle;
  /**
   * Techniques included when `scriptStyle` is `"split"`. Defaults to all six
   * techniques (`dos`, `pbo`, `context`, `value`, `question`, `callout`).
   */
  scriptArms?: CallTechnique[];
  /**
   * The first touch of a row that has a phone: `"call"` puts it on the call
   * channel (the Calls page) instead of sending the intro email. Default
   * `"email"`. A row can always be switched by hand.
   */
  firstTouch?: "email" | "call";
}

export type QueueStatus = "pending" | "approved" | "rejected" | "sent" | "expired";

/** Per-component sub-scores of a `ProspectPriority`. Each is a clamped integer 0..100. */
export interface ProspectPriorityComponents {
  personFit: number;
  accountFit: number;
  intentStrength: number;
  timingFreshness: number;
  signalConfidence: number;
  contactability: number;
}

/**
 * Versioned, explainable priority artifact computed at enqueue time from the
 * evidence already in the payload (issue #410, Phase 1). Shadow-mode only: it
 * is persisted and displayed but never drives ordering, approval, drain, or
 * send behavior. Missing evidence scores neutral, not zero; rows enqueued by
 * legacy/manual producers carry null. Hard gates (ICP, role, dedupe,
 * deliverability) are never rescued by a score.
 */
export interface ProspectPriority {
  /**
   * Mirrored union of shared-types' `PriorityVersion` (core can't import it:
   * web depends on shared-types alone; the find version-sync test guards the
   * two lists against drift).
   */
  version: "heuristic-v1" | "heuristic-v2";
  /** Weighted total, clamped integer 0..100. */
  total: number;
  components: ProspectPriorityComponents;
  /** Concise evidence strings, fixed order, no model chain-of-thought. */
  reasons: string[];
  /** The play/finder name the adapter scored under. */
  finder: string;
  /** ISO timestamp of scoring (injected clock: deterministic in tests). */
  scoredAt: string;
}

/** A reviewed queue row, projected into an ICP classifier example. */
export interface IcpDecisionExample {
  candidate: unknown;
  decision: boolean;
  reason: string | null;
  /** The structured reason the founder picked (#813); null on legacy and bulk rows. */
  decisionReason: DecisionReason | null;
}

/** A founder-recorded commercial outcome, with the public context the prospect was reviewed against. */
export interface QualifiedOutcomeExample {
  candidate: unknown;
  outcome: "meeting_booked" | "sql_qualified" | "deal_won";
  recordedAt: string;
}

/**
 * A queue row's phone lookup, kept on its payload as `phoneLookup` (the number
 * itself is `payload.phone`). `running` until the job ends; then `done` (a
 * number), `none` (no provider had one), `other_person` (the profile the
 * number came with is someone else's, so it was not kept), `unavailable` (the
 * provider did not answer; worth asking again) or `error`.
 */
export interface QueuePhoneLookup {
  status: "running" | "done" | "none" | "other_person" | "unavailable" | "error";
  /** When the lookup started (`running`) or ended. */
  at: string;
  /** What went wrong, for `error`; short. */
  message?: string;
  /** What this lookup was billed; 0 when the cache answered. */
  costUsd?: number;
}

export interface QueueRow {
  id: number;
  play_name: string;
  /** Outreach channel of this row's first touch (channels.ts); 'email' unless set. */
  channel: string;
  payload_json: string;
  dedupe_key: string;
  source: string;
  status: QueueStatus;
  found_at: string;
  reviewed_at: string | null;
  sent_at: string | null;
  notes: string | null;
  prospect_id: number | null;
  /**
   * Most-recent draft generated by the play for this row, persisted by the
   * SSE /api/run endpoint after dispatch. JSON envelope:
   * `{subject, body, flags, sent, receiptIds, dryRun, draftedAt}`. Null on
   * rows that have never been drafted (or pre-v6 rows).
   */
  last_draft_json: string | null;
  /** ISO timestamp of `last_draft_json`. Null when no draft persisted. */
  last_drafted_at: string | null;
  /**
   * ISO timestamp when a Send-draft is in flight. Survives server restart so
   * the `/queue` UI's spinner doesn't get stranded by a `bun --watch` reload
   * mid-SDK-call. Claimed atomically by `claimQueueSendingMarker` before the
   * send fires; cleared on success via `setQueueStatus('sent', …)`; cleared
   * on failure or stale by the cold-boot `sweepStaleQueueSends` sweep.
   */
  send_started_at: string | null;
  /**
   * ISO timestamp of the drain's lease on this row (`dequeueApproved`, 15 min
   * by default): set when a drain batch claims it, so a second drain skips
   * it and a move can tell the row is mid-send. Null when never drained or
   * the lease is stale. Present on every row (`SELECT *`) since the drain
   * lease was added; older test fakes may omit it.
   */
  drain_claimed_at?: string | null;
  /**
   * Serialized `ProspectPriority` (shadow-mode score, v25) or null on rows
   * from manual/legacy producers, auto-rejections, and pre-v25 rows.
   */
  priority_json: string | null;
  /**
   * Decision provenance (v26): the decision itself, durable against expiry
   * and re-open: `status` alone is lossy history. NULL on undecided and
   * pre-v26-unbackfillable rows. See core/labels.ts.
   */
  decision: "approve" | "reject" | "auto_reject" | null;
  decided_at: string | null;
  /** 'human' (per-row click) | 'human_bulk' (approve-all batch) | 'machine'. */
  decided_by: "human" | "human_bulk" | "machine" | null;
  /** Member email; null for legacy or unattributed decisions. */
  decided_by_member?: string | null;
  /** Sending member, separate from approval; null for unattended or legacy sends. */
  sent_by_member?: string | null;
  /** Structured decision reason (#813, v13): fit | wrong_audience | wrong_person | bad_timing | already_contacted | draft_problem | other. */
  decision_reason?: DecisionReason | null;
  /** `queue_revision.seq` at the row's last channel, payload or draft write; an approval names it. Older test fakes may omit it. */
  revision?: number;
  /** The `revision` the row's standing approval was written against; null while not approved, or approved before approvals stored it. */
  approved_revision?: number | null;
  /** How many times the row has been approved: one approved again since a read carries a higher count. A rejection or a return to review does not move it. */
  approval_write?: number;
  /** Canonical ISO-2 country code, or NULL when unknown. */
  country?: string | null;
  /** Where `country` came from ("profile" | "company"), or NULL when unknown. */
  country_source?: CountrySource | null;
}

/** Who decided a queue row: `human` groups per-row and bulk clicks; `none` = undecided. */
export type QueueSearchDecidedBy = "human" | "machine" | "none";
export type QueueSearchSort = "found_at" | "decided_at" | "name";

/**
 * The rows whose offer writer found no strong offer: a valid
 * `payload.offerSkip`, no usable `payload.offer`, and a play that makes offers
 * (`noOfferPlays` names the ones that do not: the built-in list plus the
 * workspace's own). `only` keeps those rows, `exclude` drops them.
 */
export interface QueueOfferSkipFilter {
  mode: "only" | "exclude";
  noOfferPlays: readonly string[];
}

/**
 * A /queue "Show" filter (`QueueShow`) for `listQueue`/`countQueue`.
 * `noOfferPlays` names the plays that make no offer (as for
 * `QueueOfferSkipFilter`): their rows count as offer ready. `ready` and
 * `held` are narrowed here and finished by the caller, which knows the fit,
 * email-mismatch and title holds (`queueShowIsExact`).
 */
export interface QueueShowFilter {
  show: QueueShow;
  noOfferPlays: readonly string[];
}

/** `listQueue`/`countQueue` filters beyond play and status. */
export interface QueueListFilters {
  playName?: string;
  status?: QueueStatus;
  offerSkip?: QueueOfferSkipFilter;
  show?: QueueShowFilter;
  /** An outreach channel, read as `channelOf` reads the column: an unknown value is email. */
  channel?: string;
  /** Leave out rows waiting for a first call (channel `call`): a run never takes them. */
  excludeCalls?: boolean;
}

/** Filters for `Ledger.searchQueue`. The /prospects browse view. */
export interface QueueSearchOpts {
  /** Free text; whitespace-split terms are AND-ed, each a case-insensitive substring. */
  q?: string;
  /** Empty or absent = every status. */
  statuses?: QueueStatus[];
  playName?: string;
  decidedBy?: QueueSearchDecidedBy;
  sort?: QueueSearchSort;
  dir?: "asc" | "desc";
  limit: number;
  offset: number;
  /**
   * Skip the COUNT(*) pass and return `total: null`. The /prospects route
   * already runs the per-status facet query under the same filters, and the
   * total is the sum of the selected statuses' counts. A third scan of the
   * haystack buys nothing.
   */
  withTotal?: boolean;
}

/**
 * A queue row joined to the prospect it resolved to: by `prospect_id`, else
 * by the payload's email. `p_*` columns are null when no prospect exists (the
 * common case: `prospects` only holds people who were actually emailed).
 */
export interface QueueSearchRow extends QueueRow {
  p_id: number | null;
  p_name: string | null;
  p_email: string | null;
  p_company: string | null;
  p_title: string | null;
  p_icp_verdict: string | null;
  p_icp_verdict_reason: string | null;
  p_has_dossier: 0 | 1;
  /** 1 when the link came from the email fallback rather than `prospect_id`. */
  p_linked_by_email: 0 | 1;
}

/**
 * One sent queue row joined to its outcome evidence (Phase 3 of #410).
 * Produced by `Ledger.listSentOutcomeRows`; labeled by find/_outcomes.ts.
 */
export interface SentOutcomeRawRow {
  id: number;
  play_name: string;
  dedupe_key: string;
  priority_json: string | null;
  sent_at: string;
  decision: QueueRow["decision"];
  decided_by: QueueRow["decided_by"];
  /** prospect_id, falling back to an email join; NULL = unjoinable. */
  joined_prospect_id: number | null;
  payload_email: string | null;
  /** Earliest human-classified email reply (COALESCE(kind,'human')). */
  first_email_reply_at: string | null;
  /**
   * Sentiment intent of that earliest human email reply (issue #480):
   * `interested` / `not_now` / `wrong_person` / `objection` / `question` /
   * `unsubscribe` / `auto_reply` / `other`, or NULL when not yet triaged (or
   * there was no email reply at all). `_outcomes.ts` uses this to stop
   * labeling a decline (`not_now`) the same `positive` as an interested lead.
   */
  first_email_reply_intent: string | null;
  /** Earliest LinkedIn reply (channel_events, never machine-classified). */
  first_channel_reply_at: string | null;
  /** Max deal_outcomes rank: 5 won / 4 paid pilot / 3 qualified / 2 meeting; NULL = none. */
  deal_rank: number | null;
}

export interface TriggerRow {
  name: string;
  last_polled_at: string | null;
  last_run_summary: string | null;
  enabled: number;
  config_json: string | null;
  /**
   * ISO timestamp set by `fireTriggerNow` before backgrounding the work and
   * cleared by `updateTriggerLastPoll` on completion. Survives server
   * restart so a watch-restart-killed run can be detected and swept by the
   * boot-time `sweepStaleRunningTriggers` call.
   */
  running_started_at: string | null;
  /**
   * Monotonic counter, incremented by exactly 1 every time
   * `updateTriggerLastPoll` records a completed run (issue #708 correction).
   * `hiring-signal`/`job-change`'s company-batch rotation cursor reads this
   * PRE-run value rather than `last_polled_at`: a wall-clock timestamp's
   * value modulo the batch count can repeat across successive runs (e.g.
   * whenever the batch count divides the elapsed milliseconds, or trivially
   * whenever the batch count is 1), so it does not guarantee the starting
   * batch advances. A counter that steps by 1 each run visits every batch
   * index in turn before repeating, regardless of run timing.
   */
  company_batch_seq: number;
  /** When a run hit by a OneShot outage is tried again; null when none is scheduled. */
  retry_after?: string | null;
  /** Early retries made for the current outage (0 after a clean run). */
  outage_retries?: number;
}

/** Who writes LinkedIn notes and messages: fixed templates (default) or the model. */
export type LinkedInWriter = "template" | "model" | "model-last";

/** The steps a LinkedIn template can be set for. */
export const LINKEDIN_TEMPLATE_SLOTS = [
  "note",
  "noteFallback",
  "firstMessage",
  "firstMessageConnected",
  "firstMessageFounder",
  "lastMessage",
  "lastMessageFallback",
  "friendNote",
] as const;

export type LinkedInTemplateSlot = (typeof LINKEDIN_TEMPLATE_SLOTS)[number];

/**
 * LinkedIn copy per step, with placeholders `{first_name}`, `{evidence}` (why
 * they surfaced, as a clause with its subject: "you starred acme/widgets"),
 * `{offer}` (the offer made to this prospect) and, in `firstMessageFounder`
 * only, `{company}` (the company they run, when their live profile shows it).
 * - `note`: connection request when there is evidence; `noteFallback` when not.
 * - `firstMessage`: first message after they accept; `firstMessageConnected`
 *   when you were already connected before the sequence; `firstMessageFounder`
 *   instead of either when their title says founder, co-founder or CEO (unset:
 *   they get the first message).
 * - `lastMessage`: the close when the prospect has an offer;
 *   `lastMessageFallback` when not.
 * - `friendNote`: warm connection request to someone who replied by email.
 */
export type LinkedInTemplates = Partial<Record<LinkedInTemplateSlot, string>>;
