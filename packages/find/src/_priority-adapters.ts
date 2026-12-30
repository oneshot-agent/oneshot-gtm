import {
  type Ledger,
  type PlayPriorityPriors,
  type PriorityPriors,
  type ProspectPriority,
  currentPriorityPriors,
  logEvent,
} from "@oneshot-gtm/core";
import { type FitReasonSource, stampFitReason } from "./_fit-reason.ts";
import {
  type PriorityEvidence,
  type PrioritySignal,
  SENIORITY_BANDS,
  computePriority,
} from "./_priority.ts";

/**
 * Per-play adapters: payload already persisted at enqueue time → normalized
 * `PriorityEvidence` (issue #410, Phase 1). Adapters only READ fields the
 * finder already paid for: no enrichment, no network. Payloads are treated
 * as untrusted `Record<string, unknown>` because the backfill replays legacy
 * rows whose shape may predate today's `*Target` interfaces.
 */

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Contact flags every email finder shares (`email`/`linkedinUrl`/`phone`). */
function contact(p: Record<string, unknown>, emailField = "email") {
  return {
    hasEmail: str(p[emailField]) !== null,
    hasLinkedin: str(p["linkedinUrl"]) !== null,
    hasPhone: str(p["phone"]) !== null,
  };
}

function urlCount(...urls: unknown[]): number {
  return urls.filter((u) => str(u) !== null).length;
}

/** Strength of the title signal for any title a workspace sets no prior for. */
const NEUTRAL_TITLE = 50;
/** Strength of the luma event signal for a guest, and a host by default. */
const EVENT_ROLE = 65;

/**
 * Title prior for the finders whose audience the classic seniority boost may
 * not fit (luma-events, repo-interest, local-business rows of free-pilot).
 * Every title is plain neutral evidence unless the workspace measured exec
 * titles converting differently and set `priorityPriors.<play>.execTitle`;
 * a missing title stays unknown (no signal at all).
 */
function minedTitleSignals(title: string | null, priors: PlayPriorityPriors): PrioritySignal[] {
  if (!title) return [];
  const exec = SENIORITY_BANDS[0]!.pattern.test(title);
  const strength = exec ? (priors.execTitle ?? NEUTRAL_TITLE) : NEUTRAL_TITLE;
  return [{ kind: "title-prior", strength, reason: `title: ${title}` }];
}

function fmtUsd(amount: number): string {
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(1)}M`;
  if (amount >= 1_000) return `$${Math.round(amount / 1_000)}k`;
  return `$${amount}`;
}

function fmtFollowers(followers: number): string {
  return followers >= 1_000 ? `${(followers / 1_000).toFixed(1)}k` : String(followers);
}

/** Shared evidence for the three X lanes: lane-local reach/repost signals feed
 *  components; `XScoredCandidate.score` is deliberately never read. */
function xEvidence(p: Record<string, unknown>): PriorityEvidence {
  const accountSignals: PrioritySignal[] = [];
  const followers = num(p["followers"]);
  if (followers !== null) {
    // 50 = "weak but not negative": small reach is unknown-ish, and signals
    // are authoritative in v2 (no neutral floor to lean on).
    const strength = followers >= 10_000 ? 70 : followers >= 1_000 ? 60 : 50;
    accountSignals.push({
      kind: "reach",
      strength,
      reason: `${fmtFollowers(followers)} followers`,
    });
  }
  const seed = str(p["seedHandle"]);
  const quote = p["mode"] === "quote";
  const intentSignals: PrioritySignal[] = [
    {
      kind: "repost",
      strength: quote ? 80 : 70,
      reason: `${quote ? "quote-tweeted" : "reposted"}${seed ? ` @${seed}` : ""}`,
    },
  ];
  return {
    title: str(p["title"]),
    accountSignals,
    intentSignals,
    // No eventAt on purpose: the repost itself is inside the finder's 48h
    // harvest window, so it's inherently fresh at enqueue time, while the
    // campaign's configured launchDate can be far in the past and would
    // wrongly decay a repost that happened yesterday.
    evidenceUrlCount: urlCount(p["tweetUrl"], p["twitterUrl"]),
    hasEvidenceText: str(p["tweetText"]) !== null,
    hasEmail: str(p["email"]) !== null,
    dmOpen: p["dmOpen"] === true,
  };
}

/** A play's adapter; `priors` are the workspace's `priorityPriors` for that play. */
export type PriorityAdapter = (
  p: Record<string, unknown>,
  priors?: PlayPriorityPriors,
) => PriorityEvidence;

export const PRIORITY_ADAPTERS: Record<string, PriorityAdapter> = {
  "show-hn": (p) => ({
    title: str(p["title"]),
    intentSignals: [
      {
        kind: "launch",
        strength: 85,
        reason: `launched on Show HN: ${str(p["postTitle"]) ?? "?"}`,
      },
    ],
    evidenceUrlCount: urlCount(p["postUrl"]),
    hasEvidenceText: str(p["hookSummary"]) !== null,
    ...contact(p, "founderEmail"),
  }),

  "post-funding": (p) => {
    const round = str(p["round"]);
    const amount = num(p["amountUsd"]);
    const lead = str(p["leadInvestor"]);
    const evidence = [
      round,
      // amountUsd 0 is the producer's missing-amount sentinel, not a $0 round.
      amount !== null && amount > 0 ? fmtUsd(amount) : null,
      lead ? `led by ${lead}` : null,
    ]
      .filter(Boolean)
      .join(" ");
    return {
      title: str(p["title"]),
      companyKnown: str(p["company"]) !== null,
      accountSignals: [
        { kind: "funding", strength: 85, reason: `raised ${evidence || "funding"}` },
      ],
      intentSignals: [
        {
          kind: "fresh-budget",
          strength: 70,
          reason: `fresh ${round ?? ""} budget`.replace("  ", " "),
        },
      ],
      evidenceUrlCount: urlCount(p["sourceUrl"]),
      ...contact(p),
    };
  },

  "job-change": (p) => ({
    title: str(p["title"]),
    seniorityHint: str(p["newRole"]),
    companyKnown: str(p["newCompany"]) !== null,
    intentSignals: [
      {
        kind: "new-role",
        strength: 75,
        reason: `just started as ${str(p["newRole"]) ?? "?"} at ${str(p["newCompany"]) ?? "?"}`,
      },
    ],
    hasEvidenceText: str(p["previousRole"]) !== null || str(p["previousCompany"]) !== null,
    ...contact(p),
  }),

  "hiring-signal": (p) => ({
    title: str(p["title"]),
    companyKnown: str(p["company"]) !== null,
    accountSignals: [
      { kind: "hiring", strength: 75, reason: `hiring: ${str(p["jobTitle"]) ?? "?"}` },
    ],
    intentSignals: [{ kind: "hiring-need", strength: 65, reason: "open req = active need" }],
    evidenceUrlCount: urlCount(p["jobPostUrl"]),
    hasEvidenceText: str(p["yourClaim"]) !== null,
    ...contact(p),
  }),

  "podcast-guest": (p) => ({
    title: str(p["title"]),
    companyKnown: str(p["company"]) !== null,
    intentSignals: [
      {
        kind: "podcast",
        strength: 60,
        reason: `guest on ${str(p["podcast"]) ?? "?"}: ${str(p["episodeTitle"]) ?? "?"}`,
      },
    ],
    hasEvidenceText: str(p["hookQuote"]) !== null,
    ...contact(p),
  }),

  "accelerator-batch": (p) => ({
    title: str(p["title"]),
    companyKnown: str(p["company"]) !== null,
    accountSignals: [
      { kind: "accelerator", strength: 80, reason: `${str(p["cohort"]) ?? "accelerator"} cohort` },
    ],
    intentSignals: [{ kind: "launch-mode", strength: 70, reason: "in launch mode" }],
    evidenceUrlCount: urlCount(p["launchUrl"]),
    hasEvidenceText: str(p["productOneLiner"]) !== null,
    ...contact(p),
  }),

  "new-business": (p) => ({
    title: str(p["title"]),
    companyKnown: str(p["company"]) !== null,
    accountSignals: [
      {
        kind: "new-registration",
        strength: 85,
        reason:
          `${str(p["sourceLabel"]) ?? "registry"} match ${str(p["matchedDateIso"])?.slice(0, 10) ?? ""}`.trim(),
      },
    ],
    intentSignals: [
      { kind: "greenfield", strength: 80, reason: "newly licensed — nothing to rip out" },
    ],
    // matchedDateIso is the license/enumeration/registration date
    // this record matched on. The same freshness evidence routePlayFor used
    // to route it to new-business vs free-pilot in the first place. Without
    // it every registry row scores a neutral timingFreshness component,
    // regardless of whether it's 2 days or 55 days old.
    // hasEvidenceText intentionally omitted: sourceLabel is registry
    // metadata (e.g. "NPPES Dentist (NY)"), not quoted/concrete candidate
    // evidence: mapping it here overstated the signalConfidence component
    // on every registry row regardless of whether any real evidence text
    // exists (finding PRRT_kwDOSKzrBs6exPH9, filed against free-pilot;
    // new-business shares the identical payload shape and had the same
    // bug at this line).
    eventAt: str(p["matchedDateIso"]),
    ...contact(p),
  }),

  // Both local-business (#457, `businessType` field) and local-registry
  // (#459, `sourceLabel`+`matchedDateIso`) route through this one play:
  // branch on whichever shape the payload carries.
  "free-pilot": (p, priors = {}) => {
    const businessType = str(p["businessType"]);
    if (businessType !== null) {
      // local-business: the same title prior as luma/repo-interest, not the
      // classic seniority boost: an owner-operator main-street buyer is
      // nearly always "owner", and title data here is thin/absent for most
      // rows anyway.
      return {
        personSignals: minedTitleSignals(str(p["title"]), priors),
        companyKnown: str(p["company"]) !== null,
        intentSignals: [
          { kind: "business-match", strength: 55, reason: `matched ${businessType} search` },
        ],
        // The local-business payload has no evidence-text field: matched
        // businessType/company category is not quoted/concrete candidate
        // evidence, same distinction new-business/free-pilot's registry
        // branch below already draws for sourceLabel. A hardcoded `true`
        // here overstated signalConfidence on every local-business row
        // (finding PRRT_kwDOSKzrBs6fCBdJ).
        ...contact(p),
      };
    }
    return {
      title: str(p["title"]),
      companyKnown: str(p["company"]) !== null,
      accountSignals: [
        {
          kind: "registry-match",
          strength: 55,
          reason: `${str(p["sourceLabel"]) ?? "public registry"} match`,
        },
      ],
      intentSignals: [
        { kind: "free-pilot-fit", strength: 50, reason: "main-street pilot candidate" },
      ],
      // See new-business above: same registry payload shape, same missing
      // freshness signal.
      eventAt: str(p["matchedDateIso"]),
      ...contact(p),
    };
  },

  // v2: titles feed the title prior, not seniority, and bios feed neither.
  // A host and a guest score alike unless the workspace sets
  // `priorityPriors["luma-events"].host`.
  "luma-events": (p, priors = {}) => {
    const role = str(p["role"]);
    return {
      personSignals: minedTitleSignals(str(p["title"]), priors),
      companyKnown: str(p["company"]) !== null,
      intentSignals: [
        {
          kind: "event",
          strength: role === "Host" ? (priors.host ?? EVENT_ROLE) : EVENT_ROLE,
          reason: `${role ?? "attendee"} at ${str(p["eventTitle"]) ?? "?"}`,
        },
      ],
      eventAt: str(p["eventDate"]),
      evidenceUrlCount: urlCount(p["eventUrl"]),
      hasEvidenceText: str(p["attendeeBio"]) !== null || str(p["eventDescription"]) !== null,
      ...contact(p),
    };
  },

  "stack-consolidation": (p) => ({
    title: str(p["title"]),
    companyKnown: str(p["company"]) !== null,
    accountSignals: [
      {
        kind: "stack",
        strength: 65,
        reason: `runs ${str(p["vendorStack"]) ?? "a multi-vendor stack"}`,
      },
    ],
    intentSignals: [{ kind: "consolidation", strength: 60, reason: "consolidation candidate" }],
    evidenceUrlCount: urlCount(p["evidenceUrl"]),
    ...contact(p),
  }),

  "competitor-switch": (p) => ({
    title: str(p["title"]),
    companyKnown: str(p["company"]) !== null,
    intentSignals: [
      {
        kind: "competitor",
        strength: 80,
        reason: `engaging with competitor ${str(p["competitor"]) ?? "?"}`,
      },
    ],
    evidenceUrlCount: urlCount(p["evidenceUrl"]),
    hasEvidenceText: str(p["evidenceText"]) !== null,
    ...contact(p),
  }),

  // v2: the same title prior as luma-events; candidateRepos only marks
  // evidence text.
  "repo-interest": (p, priors = {}) => ({
    personSignals: minedTitleSignals(str(p["title"]), priors),
    companyKnown: str(p["company"]) !== null,
    intentSignals: [
      {
        kind: "repo-star",
        strength: 60,
        reason: `showed interest in ${str(p["repoLabel"]) ?? str(p["repo"]) ?? "the repo"}`,
      },
    ],
    evidenceUrlCount: urlCount(p["evidenceUrl"]),
    hasEvidenceText: Array.isArray(p["candidateRepos"]) && p["candidateRepos"].length > 0,
    ...contact(p),
  }),

  "breakup-revive": (p) => ({
    companyKnown: str(p["company"]) !== null,
    intentSignals: [
      {
        kind: "prior-engagement",
        strength: 55,
        reason: `prior thread ${num(p["daysCold"]) ?? "?"}d cold`,
      },
    ],
    ageDays: num(p["daysCold"]),
    ...contact(p),
  }),

  "x-repost-intro": xEvidence,
  "x-amplify": xEvidence,
  "x-amplify-dm": xEvidence,

  // gov-solicitation routes here for ptype r/p (Sources Sought / Presolicitation):
  // the pre-PMF window: the agency is still writing the requirement.
  "sources-sought": (p) => ({
    title: str(p["role"]),
    companyKnown: str(p["agency"]) !== null,
    accountSignals: [
      { kind: "agency", strength: 60, reason: `${str(p["agency"]) ?? "an agency"} notice` },
    ],
    intentSignals: [
      {
        kind: "sources-sought",
        strength: 85,
        reason: `sources sought: ${str(p["title"]) ?? "?"}`,
      },
    ],
    // A response deadline is the actionable date (an upcoming ask, like a
    // Luma event); absent that, fall back to when the notice posted.
    eventAt: str(p["responseDeadline"]) ?? str(p["postedDate"]),
    evidenceUrlCount: urlCount(p["noticeUrl"]),
    hasEvidenceText: str(p["descriptionSnippet"]) !== null,
    ...contact(p),
  }),

  // design-partner-loi is fed by two payload shapes: gov-solicitation's own
  // routing (GovSolicitationTarget: agency/noticeNumber/noticeType/role/
  // naicsCode, no buyerType) for every non-presolicitation notice, and the
  // five finders `_play-route.ts` lets route here instead of their own play
  // (DesignPartnerLoiTarget: name/email/company/buyerType/yourEdge/title,
  // issue #705). `buyerType` is present on exactly the routed shape
  // (gov-solicitation never sets it), so it is the discriminator: scoring a
  // routed row with the gov-solicitation reasons below persisted a
  // fabricated "<agency> notice" / "<noticeType>: <title>". A routed row
  // carries no agency/noticeType, and its own `title` is the prospect's job
  // title, not a solicitation title (finding F-t_1ec69ea6-3).
  "design-partner-loi": (p) => {
    const buyerType = str(p["buyerType"]);
    if (buyerType !== null) {
      return {
        title: str(p["title"]),
        companyKnown: str(p["company"]) !== null,
        accountSignals: [{ kind: "buyer-type", strength: 60, reason: `${buyerType} buyer` }],
        intentSignals: [
          {
            kind: "routed-edge",
            strength: 55,
            reason: str(p["yourEdge"]) ?? "routed to design-partner-loi",
          },
        ],
        hasEvidenceText: str(p["yourEdge"]) !== null,
        ...contact(p),
      };
    }
    return {
      title: str(p["role"]),
      companyKnown: str(p["agency"]) !== null,
      accountSignals: [
        { kind: "agency", strength: 60, reason: `${str(p["agency"]) ?? "an agency"} notice` },
      ],
      intentSignals: [
        {
          kind: "solicitation",
          strength: 65,
          reason: `${str(p["noticeType"]) ?? "solicitation"}: ${str(p["title"]) ?? "?"}`,
        },
      ],
      eventAt: str(p["responseDeadline"]) ?? str(p["postedDate"]),
      evidenceUrlCount: urlCount(p["noticeUrl"]),
      hasEvidenceText: str(p["descriptionSnippet"]) !== null,
      ...contact(p),
    };
  },

  "civic-pilot": (p) => ({
    title: str(p["role"]),
    companyKnown: str(p["city"]) !== null,
    accountSignals: [
      {
        kind: "civic",
        strength: 60,
        reason: `${str(p["meetingBody"]) ?? "a city body"} in ${str(p["city"]) ?? "?"}`,
      },
    ],
    intentSignals: [
      {
        kind: "agenda-item",
        strength: 65,
        reason: `agenda item: ${str(p["agendaItemTitle"]) ?? "?"}`,
      },
    ],
    // The meeting date is the upcoming event, same semantics as luma-events.
    eventAt: str(p["meetingDate"]),
    evidenceUrlCount: urlCount(p["meetingUrl"]),
    hasEvidenceText: false,
    ...contact(p),
  }),
};

/**
 * Score a payload for a play, or null when it can't be scored: unknown play
 * (manual/legacy producers), non-object payload, or any adapter/engine throw.
 * NEVER throws. A scoring failure must not block an enqueue or a backfill.
 */
export function safeScorePriority(
  playName: string,
  payload: unknown,
  now: Date = new Date(),
  priors: PriorityPriors = currentPriorityPriors(),
): ProspectPriority | null {
  try {
    const adapter = PRIORITY_ADAPTERS[playName];
    if (!adapter) return null;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
    return computePriority(
      playName,
      adapter(payload as Record<string, unknown>, priors[playName] ?? {}),
      now,
    );
  } catch (err) {
    logEvent("priority.score_failed", {
      play: playName,
      error: ((err as Error).message ?? "unknown").slice(0, 200),
    });
    return null;
  }
}

/**
 * Compute shadow priority before delegating to `ledger.enqueueTarget`.
 * Auto-rejections skip scoring: their payloads lack evidence, and scores
 * cannot override a gate.
 */
/** `enqueueTarget`'s input plus the finder's ICP-fit sentence, when it has one in hand (#592). */
export type ScoredEnqueueInput = Parameters<Ledger["enqueueTarget"]>[0] & {
  fitReason?: string | null;
  /** Defaults to `company-gate` when `fitReason` is given. */
  fitReasonSource?: FitReasonSource;
};

export function enqueueScoredTarget(ledger: Ledger, input: ScoredEnqueueInput): number | null {
  const { fitReason, fitReasonSource, ...rest } = input;
  // A gate's "no" is not a fit reason: rejected inserts are never stamped.
  const payload =
    rest.initialStatus === "rejected"
      ? rest.payload
      : stampFitReason(rest.playName, rest.payload, fitReason, fitReasonSource);
  const priority =
    rest.initialStatus === "rejected" ? null : safeScorePriority(rest.playName, payload);
  return ledger.enqueueTarget({ ...rest, payload, priority, found: true });
}
