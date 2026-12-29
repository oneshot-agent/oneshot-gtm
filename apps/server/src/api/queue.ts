import { currentMember } from "../members.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { draftAngleFor, parseDraftAngle } from "./_draft-angle.ts";
import { toDraftVersionView } from "./_draft-versions.ts";
import {
  companyRecordFromResearch,
  isPersonResearchDossier,
  personRecordFromResearch,
  channelOf,
  SendClaimLostError,
  withSendFence,
  communityThread,
  communityProfile,
  isCommunityPlatform,
  isWithdrawnStatus,
  withdrawLinkedInInvite,
  xHandleFrom,
  firstTouchSender,
  linkedInOutreachAccount,
  isOutreachChannel,
  channelAddresses,
  rowChannelFor,
  queueShowIsExact,
  queueDraftAbsent,
} from "@oneshot-gtm/core";
import {
  audiencesOf,
  countriesOf,
  currentNoOfferPlays,
  currentWorkspaceName,
  describeLiveCadence,
  describeSkippedCountry,
  getLedger,
  isCountrySkipped,
  isDraining,
  LIVE_ELSEWHERE_FLAG,
  liveCadenceElsewhere,
  loadConfig,
  logEvent,
  isRecentlyContacted,
  isSendDeferred,
  parseCountryEntry,
  parseProspectPriority,
  resolveCountryFromPayload,
  sqliteToIso,
  type CountrySource,
  type DraftDiscardReason,
  type QueueListFilters,
  type ProspectRecord,
  type QueueOfferSkipFilter,
  type Ledger,
  type PendingQueueMove,
  type QueueRow,
  type QueueSearchOpts,
  type QueueSearchRow,
  type QueueStatus,
  type SequenceEventRecord,
  type TelemetryOutcome,
  titleCompanyHold,
} from "@oneshot-gtm/core";
import {
  drainQueue,
  isDudDomain,
  isAudienceRetryKey,
  portableQueuePayload,
  rankPendingRows,
  type RankableRow,
  rederiveQueueRow,
  resolveQueueTarget,
  CLICK_RESEARCH_WAIT_MS,
  companyUnread,
  ensureQueueRowOffer,
  onlyResearchWritesSince,
  safeEnrichCompany,
  scheduleNewsfeedOnApproval,
  type MovedFrom,
} from "@oneshot-gtm/find";
import { ensureWorkspaceRunning, resolveOtherWorkspace } from "./workspace.ts";
import { schedulePhoneOnApproval } from "./queue-phone.ts";
import {
  MANUAL_PLAYS,
  PLAYS,
  enrollInCadence,
  FIRST_CALL_NO_IDENTITY,
  FirstCallLinkError,
  firstCallRefusal,
  generateRejectReason,
  linkFirstCallProspect,
  logTargetError,
  NO_OFFER_PLAYS,
  offerCandidatesOf,
  offerHoldsSend,
  offerOf,
  offerSkipOf,
  playMakesOffer,
  queueFirstTouchFields,
  reviewedIntroMetadata,
  sendDraftedEmail,
  draftLinkedInNote,
  draftXDm,
  type KnownConnection,
  knownConnection,
  knownConnectionDraft,
  linkedInProfileOf,
  recordKnownConnection,
  sendLinkedInInvite,
  WEAK_OFFER_FLAG,
  WEAK_OFFER_HOLD_REASON,
  weakOfferHold,
  EMAIL_MISMATCH_FLAG,
  emailMismatchHold,
  endLinkedInInvite,
  liveInviteFromEvents,
  draftConfigKeyer,
  draftIsStale,
  queueRowDraftKey,
  queueRowAudience,
  queueDraftSurface,
  STALE_DRAFT_FLAG,
  STALE_DRAFT_REASON,
} from "@oneshot-gtm/plays";
import { reportServerExecution } from "../telemetry.ts";
import {
  blockingFlags,
  type CadenceStatus,
  isQueueImportInProgress,
  type ImportQueueRowRequest,
  type ImportQueueRowResult,
  type MoveQueueRowResult,
  type QueueImportOutcome,
  type DrainRequest,
  type DrainResult,
  type LastDraft,
  parseQueueIds,
  type DecidedByFilter,
  type ProspectBrowseRow,
  type ProspectPriorityView,
  type ProspectSearchResponse,
  type ProspectSortKey,
  type QueueCounts,
  isQueueShow,
  queueRowMatchesShow,
  type QueueListResponse,
  type QueueOrder,
  type QueueRowDetail,
  type QueueShow,
  type QueueRowView,
  type RunPlayRequest,
  type SendDeliveryView,
} from "@oneshot-gtm/shared-types";
import { DECISION_REASONS, isDecisionReason, type DecisionReason } from "@oneshot-gtm/shared-types";
import {
  isRoleGroup,
  isSizeBucket,
  payloadMatchesMetrics,
  type ProspectMetricFilter,
  SKIPPED_COUNTRY_FLAG,
  TITLE_COMPANY_FLAG,
} from "@oneshot-gtm/shared-types";
import { jsonResponse } from "../server.ts";
import { callLinkedIn } from "../linkedin-client.ts";
import { sendsToday } from "./_capacity.ts";
import { dispatchPlay } from "./_play-dispatch.ts";
import { buildProspectTimeline } from "./_prospect-timeline.ts";
import { viewsForRows } from "./cadences.ts";
import { cadenceOfferFor } from "./cadence-offer.ts";

/**
 * Shape-check a stored priority artifact via the shared core validator:
 * strict integers 0..100 on every score, so corruption like `total: -1` or
 * `personFit: 999` reads as null instead of rendering. The backfill's
 * resume-skip uses the same validator, so anything hidden here is seen as
 * unscored and repaired on the next `find score-prospects` run.
 */
function parsePriority(raw: string | null): ProspectPriorityView | null {
  return parseProspectPriority(raw);
}

/** Resolve the same fresh-verdict precedence used by the email send gate. */
function emailFitHold(payload: unknown): QueueRowView["sendHold"] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  let verdict = p.icpVerdict;
  let reason = p.icpVerdictReason;
  if (verdict !== "pass" && verdict !== "reject" && verdict !== "unclear") {
    const email = typeof p.email === "string" && p.email.trim() ? p.email.trim() : p.founderEmail;
    if (typeof email !== "string" || !email) return null;
    const ledger = getLedger();
    const existing = ledger.findProspectByEmail(email);
    const stored = existing ? ledger.getProspectById(existing.id) : null;
    verdict = stored?.icp_verdict;
    reason = stored?.icp_verdict_reason;
  }
  return verdict === "reject"
    ? {
        code: "off-icp",
        reason:
          typeof reason === "string" && reason.trim()
            ? reason
            : "Saved assessment says this person does not fit the target customer profile.",
      }
    : null;
}

/**
 * The hold an address at none of the person's current companies puts on the
 * row's send (`emailMismatchHold`), naming the domain and those companies.
 */
function emailMismatchSendHold(payload: unknown): QueueRowView["sendHold"] {
  if (!emailMismatchHold(payload)) return null;
  const m = (payload as { emailMismatch: { emailDomain: string; companies?: unknown } })
    .emailMismatch;
  const companies = Array.isArray(m.companies)
    ? m.companies.filter((c): c is string => typeof c === "string" && c.trim() !== "")
    : [];
  const where = companies.length > 0 ? companies.join(", ") : "another company";
  return {
    code: "email-mismatch",
    reason: `The address is at ${m.emailDomain}, but person research says they work at ${where} now. Fix the address or the company, or send to this address anyway.`,
  };
}

/** The hold a title that names another employer puts on the row's send (`titleCompanyHold`). */
function titleConflictSendHold(payload: unknown): QueueRowView["sendHold"] {
  const conflict = titleCompanyHold(payload);
  return conflict
    ? {
        code: TITLE_COMPANY_FLAG,
        reason: `Their title names ${conflict.employer}, but the company is ${conflict.company}. Confirm they work at ${conflict.company}, or reject the row.`,
        key: conflict.key,
      }
    : null;
}

/** The hold a weak-fit offer puts on the row's send (`weakOfferHold`), when it applies. */
function weakOfferSendHold(playName: string, payload: unknown): QueueRowView["sendHold"] {
  return weakOfferHold(playName, payload)
    ? { code: "weak-offer", reason: WEAK_OFFER_HOLD_REASON }
    : null;
}

/**
 * The writer's reason for an unsent row that has no offer
 * (`QueueRowView.offerSkip`): what the row's `no-offer` hold rests on.
 */
function offerSkipView(row: QueueRow, payload: unknown): QueueRowView["offerSkip"] {
  if (row.status === "sent" || !playMakesOffer(row.play_name)) return undefined;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const p = payload as Record<string, unknown>;
  if (offerOf(p)) return undefined;
  const skip = offerSkipOf(p);
  return skip ? { why: skip.why, at: skip.skippedAt } : undefined;
}

/**
 * The sequence each listed SENT row started and the offer it carries now
 * (`QueueRowView.sequenceOffer`), for the page in one read
 * (`cadencesForQueueRows`). Best-effort: a ledger that cannot answer leaves
 * the rows showing their own offer.
 */
function sequenceOffersFor(
  rows: ReadonlyArray<QueueRow>,
): Map<number, NonNullable<QueueRowView["sequenceOffer"]>> {
  const out = new Map<number, NonNullable<QueueRowView["sequenceOffer"]>>();
  const sent = rows.filter((r) => r.status === "sent");
  if (sent.length === 0) return out;
  try {
    for (const [id, cadence] of getLedger().cadencesForQueueRows(sent)) {
      const offer = cadenceOfferFor(cadence);
      if (offer) out.set(id, { status: cadence.status as CadenceStatus, offer });
    }
  } catch {
    // the rows show their own offer
  }
  return out;
}

type LinkedInInviteView = NonNullable<QueueRowView["linkedinInvite"]>;

function eventMeta(json: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * A sent row's invite state from its prospect and play's invite events,
 * oldest first. Undefined for a known connection (no request was sent) or
 * no invite recorded: the page then shows Withdraw as it always did.
 */
function linkedInInviteState(
  rowId: number,
  events: SequenceEventRecord[],
): LinkedInInviteView | undefined {
  const invite = liveInviteFromEvents(events);
  if (!invite || invite.knownConnection) return undefined;
  // A later row invited the person again: this row's own invite is over.
  if (invite.queueId != null && invite.queueId !== rowId) return { state: "ended" };
  if (invite.withdrawn) {
    const after = events.slice(events.indexOf(invite.event) + 1);
    const by = eventMeta(after.findLast((e) => e.status === "withdrawn")?.metadata_json ?? null)[
      "withdrawnBy"
    ];
    return {
      state: "withdrawn",
      withdrawnBy: by === "manual" || by === "timeout" || by === "opt_out" ? by : null,
    };
  }
  if (invite.acceptedAt || invite.alreadyConnected) return { state: "accepted" };
  if (invite.endedAt) return { state: "ended" };
  return { state: "pending" };
}

/** The first call logged for each listed row, in one read. Best-effort, as `linkedInInvitesFor`. */
function firstCallsFor(views: ReadonlyArray<{ id: number }>) {
  try {
    return getLedger().firstCallsForRows(views.map((v) => v.id));
  } catch {
    return new Map<number, NonNullable<QueueRowView["firstCall"]>>();
  }
}

/**
 * Each listed sent LinkedIn row's invite state (`QueueRowView.linkedinInvite`),
 * from one read of the page's invite events. Best-effort: a ledger that cannot
 * answer leaves the rows without it.
 */
function linkedInInvitesFor(rows: ReadonlyArray<QueueRow>): Map<number, LinkedInInviteView> {
  const out = new Map<number, LinkedInInviteView>();
  const sent = rows.filter(
    (r) => r.status === "sent" && r.prospect_id != null && channelOf(r.channel) === "linkedin",
  );
  if (sent.length === 0) return out;
  let events: SequenceEventRecord[];
  try {
    events = getLedger().listLinkedInInviteEventsForProspects([
      ...new Set(sent.map((r) => r.prospect_id!)),
    ]);
  } catch {
    return out;
  }
  const byKey = new Map<string, SequenceEventRecord[]>();
  for (const e of events) {
    const key = `${e.prospect_id}:${e.play_name}`;
    const list = byKey.get(key);
    if (list) list.push(e);
    else byKey.set(key, [e]);
  }
  for (const row of sent) {
    const state = linkedInInviteState(
      row.id,
      byKey.get(`${row.prospect_id}:${row.play_name}`) ?? [],
    );
    if (state) out.set(row.id, state);
  }
  return out;
}

export function toView(
  row: QueueRow,
  /** A sent row's sequence and its offer (`sequenceOffersFor`), when the caller read it. */
  sequenceOffer?: QueueRowView["sequenceOffer"],
  /** A sent LinkedIn row's invite state (`linkedInInvitesFor`), when the caller read it. */
  linkedinInvite?: QueueRowView["linkedinInvite"],
  /**
   * Today's draft config keys (`draftConfigKeyer`), read once for the page:
   * an unsent draft written under another config reads `stale`. Absent, the
   * view does not say.
   */
  keyOf?: ReturnType<typeof draftConfigKeyer> | null,
): QueueRowView {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = row.payload_json;
  }
  let lastDraft: LastDraft | null = null;
  if (row.last_draft_json) {
    try {
      const parsed = JSON.parse(row.last_draft_json) as Partial<LastDraft>;
      // Shape check: schema drift must not crash the queue listing.
      if (parsed && typeof parsed.subject === "string" && typeof parsed.body === "string") {
        lastDraft = {
          subject: parsed.subject,
          body: parsed.body,
          flags: Array.isArray(parsed.flags) ? parsed.flags : [],
          sent: parsed.sent === true,
          receiptIds: Array.isArray(parsed.receiptIds) ? parsed.receiptIds : [],
          dryRun: parsed.dryRun === true,
          editedBy: typeof parsed.editedBy === "string" ? parsed.editedBy : null,
          draftedAt: typeof parsed.draftedAt === "string" ? parsed.draftedAt : "",
          ...(parseDraftAngle(parsed.angle) ? { angle: parseDraftAngle(parsed.angle)! } : {}),
          ...(typeof parsed.voiceKey === "string" && parsed.voiceKey
            ? { voiceKey: parsed.voiceKey }
            : {}),
          ...(typeof parsed.learningKey === "string" && parsed.learningKey
            ? { learningKey: parsed.learningKey }
            : {}),
          ...(typeof parsed.formatKey === "string" && parsed.formatKey
            ? { formatKey: parsed.formatKey }
            : {}),
          ...(typeof parsed.askKey === "string" && parsed.askKey ? { askKey: parsed.askKey } : {}),
          ...(typeof parsed.evidenceClause === "boolean"
            ? { evidenceClause: parsed.evidenceClause }
            : {}),
          ...(parsed.enrichmentFailed === true ? { enrichmentFailed: true } : {}),
          ...(typeof parsed.knownConnection?.readAt === "string"
            ? { knownConnection: { readAt: parsed.knownConnection.readAt } }
            : {}),
        };
        if (keyOf && unsentDraftIsStale(row, parsed, keyOf)) lastDraft.stale = true;
      }
    } catch {
      lastDraft = null;
    }
  }
  const offerSkip = offerSkipView(row, payload);
  const colCountry = parseCountryEntry(row.country);
  const geo = colCountry
    ? {
        country: colCountry,
        source: (row.country_source === "profile" || row.country_source === "company"
          ? row.country_source
          : "profile") as CountrySource,
      }
    : resolveCountryFromPayload(payload);
  const skippedCountryHold =
    geo.country && isCountrySkipped(geo.country, countriesOf(loadConfig()))
      ? ({ code: "skipped-country", reason: describeSkippedCountry(geo.country) } as const)
      : null;
  return {
    id: row.id,
    revision: row.revision ?? 0,
    playName: row.play_name,
    channel: channelOf(row.channel),
    sender: firstTouchSender(channelOf(row.channel)),
    payload,
    // A fit hold wins over an offer hold: the person comes before the offer.
    // The invite guard makes the other checks on a LinkedIn row.
    sendHold:
      row.status === "sent" || lastDraft?.sent
        ? null
        : channelOf(row.channel) === "email"
          ? (skippedCountryHold ??
            emailFitHold(payload) ??
            emailMismatchSendHold(payload) ??
            titleConflictSendHold(payload) ??
            weakOfferSendHold(row.play_name, payload))
          : channelOf(row.channel) === "linkedin"
            ? (skippedCountryHold ?? titleConflictSendHold(payload))
            : null,
    offerReady: offerReady(row.play_name, payload),
    dedupeKey: row.dedupe_key,
    source: row.source,
    status: row.status,
    country: geo.country,
    countrySource: geo.source,
    foundAt: sqliteToIso(row.found_at),
    reviewedAt: row.reviewed_at,
    sentAt: row.sent_at,
    notes: row.notes,
    prospectId: row.prospect_id,
    lastDraft,
    lastDraftedAt: row.last_drafted_at,
    isSending: row.send_started_at != null,
    priority: parsePriority(row.priority_json),
    // `?? null`: pre-v26 rows and test fakes may not carry the columns.
    decision: row.decision ?? null,
    decidedBy: row.decided_by ?? null,
    decidedByMember: row.decided_by === "machine" ? null : (row.decided_by_member ?? null),
    sentByMember: row.sent_by_member ?? null,
    decisionReason: isDecisionReason(row.decision_reason) ? row.decision_reason : null,
    decidedAt: row.decided_at ?? null,
    delivery: deliveryFor(row.status, lastDraft),
    ...(sequenceOffer && row.status === "sent" ? { sequenceOffer } : {}),
    ...(offerSkip ? { offerSkip } : {}),
    ...(linkedinInvite && row.status === "sent" ? { linkedinInvite } : {}),
  };
}

/**
 * True when an unsent draft that will go out as written was written under
 * another config than today's (`draftIsStale`): no key, or another one. A
 * known connection sends no text and never is.
 */
function unsentDraftIsStale(
  row: Pick<QueueRow, "status" | "channel" | "play_name" | "payload_json">,
  parsed: Partial<LastDraft>,
  keyOf: ReturnType<typeof draftConfigKeyer>,
): boolean {
  if (row.status === "sent" || parsed.sent === true || parsed.knownConnection) return false;
  return draftIsStale(
    parsed,
    keyOf(queueDraftSurface(row.channel), row.play_name, queueRowAudience(row)),
  );
}

/**
 * True when sending this row puts no text in front of anyone: a draft of a
 * known connection, or a LinkedIn row a recent profile read shows connected
 * (the send records the connection instead of an invite).
 */
function sendsNoText(row: Pick<QueueRow, "channel" | "payload_json">, parsed: Partial<LastDraft>) {
  if (parsed.knownConnection) return true;
  if (channelOf(row.channel) !== "linkedin") return false;
  try {
    const p: unknown = JSON.parse(row.payload_json);
    return (
      !!p &&
      typeof p === "object" &&
      knownConnection(linkedInProfileOf(p as Record<string, unknown>)) != null
    );
  } catch {
    return false;
  }
}

/** `draftConfigKeyer` for a page, or null when the config can't be read: views then say nothing. */
function pageKeyer(): ReturnType<typeof draftConfigKeyer> | null {
  try {
    return draftConfigKeyer();
  } catch {
    return null;
  }
}

/**
 * The Sent-folder delivery check of a sent row's first touch, when one ran.
 * Best-effort: a ledger without the table (or a test fake) reads as none.
 */
function deliveryFor(status: string, lastDraft: LastDraft | null): SendDeliveryView | null {
  if (status !== "sent" || !lastDraft?.receiptIds?.length) return null;
  try {
    return getLedger().sendDelivery.forReceipts(
      lastDraft.receiptIds.filter((n): n is number => typeof n === "number"),
    );
  } catch {
    return null;
  }
}

function toBrowseRow(row: QueueSearchRow): ProspectBrowseRow {
  return {
    ...toView(row),
    prospect:
      row.p_id == null
        ? null
        : {
            id: row.p_id,
            name: row.p_name,
            email: row.p_email,
            company: row.p_company,
            title: row.p_title,
            icpVerdict: row.p_icp_verdict,
            icpVerdictReason: row.p_icp_verdict_reason,
            hasDossier: row.p_has_dossier === 1,
            linkedBy: row.p_linked_by_email === 1 ? "email" : "prospect_id",
          },
  };
}

const QUEUE_STATUS_VALUES = new Set<QueueStatus>([
  "pending",
  "approved",
  "rejected",
  "sent",
  "expired",
]);
const SORT_KEYS: Record<ProspectSortKey, QueueSearchOpts["sort"]> = {
  found: "found_at",
  decided: "decided_at",
  name: "name",
};
const DECIDED_FILTERS = new Set<DecidedByFilter>(["human", "machine", "none"]);
/** Longest search string accepted: anything longer is a paste, not a search. */
const MAX_QUERY_CHARS = 200;

/**
 * GET /api/queue/search. The /prospects browse view. Every queue row, any
 * status, with free-text search, sort and offset paging. `status` is a comma
 * list; absent means all. Junk values fall back rather than 400: a stale
 * bookmark should still open the page.
 */
export function searchQueueRoute(req: Request): Response {
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY_CHARS);
  const statuses = (url.searchParams.get("status") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is QueueStatus => QUEUE_STATUS_VALUES.has(s as QueueStatus));
  const playName = url.searchParams.get("play") ?? undefined;
  const decidedRaw = url.searchParams.get("decided");
  const decidedBy = DECIDED_FILTERS.has(decidedRaw as DecidedByFilter)
    ? (decidedRaw as DecidedByFilter)
    : undefined;
  const sortRaw = url.searchParams.get("sort");
  // Own-property check: `"toString" in SORT_KEYS` is true via the prototype.
  const sort =
    sortRaw && Object.hasOwn(SORT_KEYS, sortRaw)
      ? SORT_KEYS[sortRaw as ProspectSortKey]
      : "found_at";
  const dir = url.searchParams.get("dir") === "asc" ? "asc" : "desc";
  const limit = Math.min(
    200,
    Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50),
  );
  const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);

  const ledger = getLedger();
  const opts: QueueSearchOpts = { limit, offset, sort, dir, withTotal: false };
  if (q) opts.q = q;
  if (statuses.length > 0) opts.statuses = statuses;
  if (playName) opts.playName = playName;
  if (decidedBy) opts.decidedBy = decidedBy;
  const { rows } = ledger.searchQueue(opts);
  const countOpts: Pick<QueueSearchOpts, "q" | "playName" | "decidedBy"> = {};
  if (q) countOpts.q = q;
  if (playName) countOpts.playName = playName;
  if (decidedBy) countOpts.decidedBy = decidedBy;
  // The facets are computed under every filter but status, so the total of
  // the selected statuses IS the page total: no separate COUNT(*) scan.
  const counts = ledger.searchQueueStatusCounts(countOpts);
  const selected = statuses.length > 0 ? statuses : ([...QUEUE_STATUS_VALUES] as QueueStatus[]);
  const total = [...new Set(selected)].reduce((n, st) => n + counts[st], 0);
  const body: ProspectSearchResponse = {
    rows: rows.map(toBrowseRow),
    total,
    limit,
    offset,
    counts,
    plays: ledger.listQueuePlayNames(),
  };
  return jsonResponse(body, 200, req);
}

function payloadString(row: QueueRow, ...keys: string[]): string | null {
  try {
    const p = JSON.parse(row.payload_json) as Record<string, unknown> | null;
    if (!p || typeof p !== "object") return null;
    for (const key of keys) {
      const v = p[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return null;
  } catch {
    return null;
  }
}

function payloadEmail(row: QueueRow): string | null {
  return payloadString(row, "email", "founderEmail");
}

/** The prospect a queue row resolves to: its FK, else the payload's email. */
export function resolveProspectId(
  ledger: ReturnType<typeof getLedger>,
  row: QueueRow,
): number | null {
  if (row.prospect_id != null) return row.prospect_id;
  const email = payloadEmail(row);
  return email ? (ledger.findProspectByEmail(email)?.id ?? null) : null;
}

/**
 * Has this person answered, on any channel? Human email replies, LinkedIn
 * replies, or a step whose status flipped to `replied` (legacy rows that
 * predate `inbox_replies`). Overrides must not email past this.
 */
function hasReplied(history: {
  replies: ReadonlyArray<{ kind?: string | null }>;
  channelEvents: ReadonlyArray<{ event_type: string }>;
  sequenceEvents: ReadonlyArray<{ status: string }>;
}): boolean {
  return (
    history.replies.some((r) => (r.kind ?? "human") === "human") ||
    history.channelEvents.some((e) => e.event_type === "reply") ||
    history.sequenceEvents.some((e) => e.status === "replied")
  );
}

/**
 * Delivery checks for a prospect's sequence events, keyed by event id: one
 * read for all of them (`forSequenceEvents`) rather than one per event
 * (issue #929), with the attribution a per-event read makes, so two events
 * on the same play|step (a re-run cadence) each keep their own check.
 */
export function deliveriesForEvents(
  ledger: ReturnType<typeof getLedger>,
  events: ReadonlyArray<{ id: number }>,
): Map<number, SendDeliveryView> {
  if (events.length === 0) return new Map();
  try {
    return ledger.sendDelivery.forSequenceEvents(events.map((ev) => ev.id));
  } catch {
    // A ledger without the delivery table reads as no checks.
    return new Map();
  }
}

/**
 * Whether this person may be contacted, for the /prospects drawer and the
 * person pane alike. The prospect record wins; without one, the row's payload
 * email and the gate's verdict on the payload stand in. `history` is the
 * prospect's full history: `sequenceEvents` is every non-queued step, a
 * superset of the conversation view's, so a `replied` step is in it.
 */
export function contactFlags(
  ledger: ReturnType<typeof getLedger>,
  row: QueueRow | null,
  prospect: ProspectRecord | null,
  history: Parameters<typeof hasReplied>[0],
): QueueRowDetail["flags"] {
  const flagEmail = prospect?.email ?? (row ? payloadEmail(row) : null);
  const contactSuppressed = flagEmail ? ledger.contactSuppressionFor(flagEmail) : null;
  // The row sends to its payload address, which can differ from the
  // prospect's: a bounce on either is a bounce for this person.
  const rowEmail = row ? payloadEmail(row) : null;
  const bounced = [flagEmail, rowEmail].some((e) => e != null && ledger.suppressionFor(e) != null);
  return {
    replied: prospect ? hasReplied(history) : false,
    bounced,
    contactSuppressed: contactSuppressed?.kind ?? null,
    breakupHold: flagEmail ? ledger.breakupReviveHoldFor(flagEmail) != null : false,
    // A row that was never emailed only carries the gate's verdict on its payload.
    icpReject:
      prospect != null
        ? prospect.icp_verdict === "reject"
        : row != null && payloadString(row, "icpVerdict") === "reject",
  };
}

/**
 * GET /api/queue/:id. The /prospects detail drawer. The queue row, the
 * prospect it resolved to, and everything recorded against that prospect.
 * Reads only; nothing here spends (no `gatherReplyContext`).
 */
export function queueRowDetailRoute(req: Request, params: Record<string, string>): Response {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);

  const prospectId = resolveProspectId(ledger, row);
  const prospect = prospectId != null ? ledger.getProspectById(prospectId) : null;
  const linkedBy = row.prospect_id != null ? "prospect_id" : "email";

  const browseRow = toBrowseRow({
    ...row,
    p_id: prospect?.id ?? null,
    p_name: prospect?.name ?? null,
    p_email: prospect?.email ?? null,
    p_company: prospect?.company ?? null,
    p_title: prospect?.title ?? null,
    p_icp_verdict: prospect?.icp_verdict ?? null,
    p_icp_verdict_reason: prospect?.icp_verdict_reason ?? null,
    p_has_dossier: prospect?.dossier_json && prospect.dossier_json.trim() ? 1 : 0,
    p_linked_by_email: prospect && linkedBy === "email" ? 1 : 0,
  });

  const cadences = prospect ? viewsForRows(ledger.listCadencesForProspect(prospect.id)) : [];
  const sequenceEvents = prospect ? ledger.listAllSequenceEventsForProspect(prospect.id) : [];
  const deliveries = prospect
    ? deliveriesForEvents(ledger, sequenceEvents)
    : new Map<number, SendDeliveryView>();
  const replies = prospect ? ledger.listInboxRepliesForProspect(prospect.id) : [];
  const channelEvents = prospect ? ledger.listChannelEventsForProspect(prospect.id) : [];
  const timeline = buildProspectTimeline({
    rows: [row],
    sequenceEvents,
    replies,
    channelEvents,
    outcomes: prospect ? ledger.listDealOutcomesForProspect(prospect.id) : [],
    deliveries,
  });
  const body: QueueRowDetail = {
    row: browseRow,
    prospect:
      prospect && browseRow.prospect
        ? {
            ...browseRow.prospect,
            linkedinUrl: prospect.linkedin_url,
            createdAt: prospect.created_at,
          }
        : null,
    cadences,
    timeline,
    flags: contactFlags(ledger, row, prospect, { replies, channelEvents, sequenceEvents }),
  };
  return jsonResponse(body, 200, req);
}

/**
 * Rank a wider pending window in memory, then slice the page. Ranking uses
 * interleaving, scores within each finder, and exploration (find/_rank.ts).
 * Rows beyond the window are excluded. The window is read as the ranking
 * columns alone (issue #929: a thousand full payloads and drafts were read
 * to use six fields), and the page's rows are then read in full by id.
 */
const RANK_WINDOW = 1000;
/** What `rankPendingRows` reads; `event_city` is Luma's city, projected in SQL by the store. */
const RANK_COLUMNS: readonly string[] = [
  "id",
  "play_name",
  "dedupe_key",
  "found_at",
  "priority_json",
  "event_city",
];

/** `Ledger.listQueue` options; `columns` projects the read (issue #929). */
interface QueueListArgs extends QueueListFilters {
  limit?: number;
  offset?: number;
  dir?: "asc" | "desc";
  ids?: number[];
  columns?: readonly string[];
}

/** True when the row's offer is ready: the play makes none, or it has one that does not hold the send. */
function offerReady(playName: string, payload: unknown): boolean {
  if (!playMakesOffer(playName)) return true;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const offer = offerOf(payload as Record<string, unknown>);
  return offer != null && !offerHoldsSend(offer);
}

/**
 * The /queue "Show" filters over a row and its view (`queueRowMatchesShow`).
 * The ledger's SQL mirrors this (exactly for `offer-ready`, `has-draft` and
 * `no-draft`, as a superset for `ready` and `held`), and the route finishes
 * `ready` and `held` with it.
 */
export function rowMatchesShow(
  show: QueueShow,
  row: Pick<QueueRow, "last_draft_json">,
  view: Pick<QueueRowView, "lastDraft" | "sendHold" | "offerReady">,
): boolean {
  return queueRowMatchesShow(show, view, queueDraftAbsent(row.last_draft_json));
}

/** A row's parsed payload, or null when it is not JSON. */
function payloadOf(row: Pick<QueueRow, "payload_json">): unknown {
  try {
    return JSON.parse(row.payload_json);
  } catch {
    return null;
  }
}

/**
 * The JS check a list or approve batch finishes with: a `ready`/`held` show
 * filter, the role and size filters, or both. Null when SQL alone decides.
 */
function rowMatcher(
  show: QueueShow | undefined,
  metrics: ProspectMetricFilter,
): ((row: QueueRow) => boolean) | null {
  const byShow = show && !queueShowIsExact(show) ? show : null;
  const byMetrics = metrics.role != null || metrics.size != null;
  if (!byShow && !byMetrics) return null;
  return (row) =>
    (!byShow || rowMatchesShow(byShow, row, toView(row))) &&
    (!byMetrics || payloadMatchesMetrics(metrics, payloadOf(row)));
}

/** `?role=` and `?size=` of a list or approve request; an unknown value is an error. */
function metricFilters(
  role: unknown,
  size: unknown,
): { metrics: ProspectMetricFilter } | { error: string } {
  const metrics: ProspectMetricFilter = {};
  if (role != null && role !== "") {
    if (!isRoleGroup(role)) return { error: `unknown role filter: ${String(role)}` };
    metrics.role = role;
  }
  if (size != null && size !== "") {
    if (!isSizeBucket(size)) return { error: `unknown size filter: ${String(size)}` };
    metrics.size = size;
  }
  return { metrics };
}

/**
 * Limits on one `ready`/`held` request's scan: rows read per step; once the
 * page is full, candidates read (on a first page, for its total) before the
 * total is reported as a floor; and candidates read at most, full page or not
 * (checked after each step, so a request may read up to a step past it).
 */
const showScan = { window: 200, budget: 2000, max: 10_000 };

/** Shrink the `ready`/`held` scan limits so a test can cross them with a few rows. */
export function setShowScanLimitsForTests(limits: Partial<typeof showScan>): void {
  Object.assign(showScan, limits);
}

/**
 * One page of a list and where the next starts. `offset` and `nextOffset`
 * are positions in the list the SQL (or the ranking) returns: for a plain or
 * exact list that is the row's place in the result, and for `ready`/`held`
 * it counts the candidates the JS check drops too, so a page that resumes
 * there neither skips nor repeats one. `total` is absent on a `ready`/`held`
 * page that did not start at the first candidate (it cannot count what came
 * before).
 */
interface ListPage {
  rows: QueueRow[];
  total?: number;
  lowerBound: boolean;
  nextOffset: number;
  hasMore: boolean;
}

/** A plain or exact page: the next starts after its rows, and there is more while the total says so. */
function exactPage(rows: QueueRow[], offset: number, total: number, lowerBound: boolean): ListPage {
  const nextOffset = offset + rows.length;
  return { rows, total, lowerBound, nextOffset, hasMore: nextOffset < total || lowerBound };
}

/**
 * A JS-filtered page (`ready`/`held`, role, size): `next` reads the SQL
 * candidates in order, a step at a time from a position; each is checked with `match` and the page
 * is the first `limit` matches from candidate `offset`. Reading on past a
 * held row keeps the page full, up to `showScan.max` candidates a request:
 * a scan that stops there returns what it found, `hasMore` and the position
 * to resume from. A first page reads on past a full page (up to
 * `showScan.budget`) to count its total, exact when it reached the last
 * candidate and otherwise a floor (`lowerBound`).
 */
function matchPage(
  match: (row: QueueRow) => boolean,
  next: (from: number) => { rows: QueueRow[]; done: boolean },
  offset: number,
  limit: number,
): ListPage {
  const rows: QueueRow[] = [];
  const counting = offset === 0;
  let matched = 0;
  let pos = offset;
  // The candidate after the page's last row, once the page is full.
  let filledAt: number | null = null;
  for (;;) {
    const step = next(pos);
    step.rows.forEach((row, i) => {
      if (!match(row)) return;
      matched++;
      if (rows.length < limit) {
        rows.push(row);
        if (rows.length === limit) filledAt = pos + i + 1;
      }
    });
    pos += step.rows.length;
    const scanned = pos - offset;
    const page = (hasMore: boolean, lowerBound: boolean): ListPage => ({
      rows,
      ...(counting ? { total: matched } : {}),
      lowerBound: counting && lowerBound,
      nextOffset: filledAt ?? pos,
      hasMore,
    });
    // The last candidate: more only if a match came after the page's last row.
    if (step.done || step.rows.length === 0) return page(matched > rows.length, false);
    if (filledAt != null && (!counting || scanned >= showScan.budget)) {
      return page(true, true);
    }
    if (scanned >= showScan.max) return page(true, true);
  }
}

/** Pending rows read per step while "Approve pending" collects a filtered batch. */
let approveScanWindow = 1000;

/** Shrink the approve scan's step so a test can cross it with a few rows. */
export function setApproveScanWindowForTests(rows: number): void {
  approveScanWindow = rows;
}

/**
 * Every pending row matching the filters, ids only, finished in JS for a
 * `ready`/`held` filter: what "Approve pending" approves while a filter is on.
 * Read a window at a time to the last row, so no batch is cut short and only
 * one window of full rows is held at once. Nothing changes until the caller
 * approves, so the offsets stay put.
 */
function filteredPendingIds(
  ledger: ReturnType<typeof getLedger>,
  filters: QueueListFilters,
  metrics: ProspectMetricFilter = {},
): number[] {
  const match = rowMatcher(filters.show?.show, metrics);
  const exact = match == null;
  const ids: number[] = [];
  for (let offset = 0; ; offset += approveScanWindow) {
    const args: QueueListArgs = {
      ...filters,
      status: "pending",
      limit: approveScanWindow,
      offset,
      ...(exact ? { columns: ["id"] } : {}),
    };
    const rows = ledger.listQueue(args);
    for (const row of rows) {
      if (!match || match(row)) ids.push(row.id);
    }
    if (rows.length < approveScanWindow) return ids;
  }
}

/** `?show=` and `?channel=` of a list or approve request, as the ledger reads them. */
function showChannelFilters(
  show: unknown,
  channel: unknown,
): Pick<QueueListFilters, "show" | "channel"> {
  const out: Pick<QueueListFilters, "show" | "channel"> = {};
  if (isQueueShow(show)) out.show = { show, noOfferPlays: noOfferPlayNames() };
  if (isOutreachChannel(channel)) out.channel = channel;
  return out;
}

/**
 * The plays whose rows get no offer (`playMakesOffer` false): the built-in
 * list and the workspace's own, for the ledger's no-strong-offer filter.
 */
export function noOfferPlayNames(): string[] {
  return [...new Set([...NO_OFFER_PLAYS, ...currentNoOfferPlays()])];
}

/**
 * The top-level payload keys the queue list renders (apps/web/src/routes/queue.tsx
 * and the helpers it reads a row's payload through: payloadIdentity,
 * queueEvidence, queueCase, queueRationale, rejectReason, channels, liveRead,
 * ProspectOffer, ProductResearch, and the home page's SignalFeed). The list
 * response carries these alone (issue #929: a page of 200 pending rows was
 * 2.66 MB because every row shipped its whole payload); the page reads the
 * raw JSON from the row-detail route when a row is opened. `?forRun=1` is
 * not trimmed: the run form fills itself from every key of the target.
 */
const LIST_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  "agency",
  "agendaItemTitle",
  "amount",
  "amountUsd",
  "angle",
  "audience",
  "audienceEvidence",
  "authorUrl",
  "businessType",
  "buyerType",
  "city",
  "classification",
  "cohort",
  "cohortLabel",
  "company",
  "companyAtFinder",
  "companyFacts",
  "competitor",
  "currentRole",
  "daysCold",
  "dmOpen",
  "email",
  "episodeTitle",
  "eventCity",
  "eventDate",
  "eventTitle",
  "eventUrl",
  "fitReason",
  "followers",
  "formerRoles",
  "founderEmail",
  "founderName",
  "githubUrl",
  "handle",
  "icpVerdict",
  "icpVerdictReason",
  "jobTitle",
  "leadInvestor",
  "linkedinUrl",
  "matchedDateIso",
  "mode",
  "movedFrom",
  "name",
  "newCompany",
  "newRole",
  "offer",
  "offerCandidates",
  "personResearch",
  "phone",
  "phoneLookup",
  "platform",
  "podcast",
  "podcastName",
  "postTitle",
  "postUrl",
  "previousCompany",
  "productResearch",
  "profileUrl",
  "publishedAt",
  "repo",
  "repoLabel",
  "repoUrl",
  "role",
  "round",
  "seedHandle",
  "signal",
  "signalVerified",
  "siteCount",
  "sourceLabel",
  "sourceProfileUrl",
  "subjectType",
  "supportingText",
  "title",
  "titleAtFinder",
  "tweetUrl",
  "twitterUrl",
  "vendorStack",
  "xUrl",
  "xUserId",
  "yourEdgeSource",
]);

/**
 * A list row with its payload cut to `LIST_PAYLOAD_KEYS`. Applied after
 * `toView`, which derives `sendHold` and `offerSkip` from the whole payload.
 * A payload that is not a plain object (an unparsable string, an array) is
 * left as it is: the page shows those as they are.
 */
export function trimListPayload(view: QueueRowView): QueueRowView {
  const { payload } = view;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return view;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (LIST_PAYLOAD_KEYS.has(key)) kept[key] = value;
  }
  return { ...view, payload: kept };
}

/** Rows by id in the given order; a row deleted between the two reads is gone, as it would be from one later read. */
function rowsInOrder(ledger: ReturnType<typeof getLedger>, ids: number[]): QueueRow[] {
  if (ids.length === 0) return [];
  const byId = ledger.getQueueRowsByIds(ids);
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/**
 * The ranked page: rank the projected window, then read the page's rows in
 * full, in rank order. A `ready`/`held` filter reads the ranked ids a step at
 * a time and keeps the matches. The total is the window's (what can rank),
 * a floor when the window is full.
 */
function rankedPage(
  ledger: ReturnType<typeof getLedger>,
  window: RankableRow[],
  match: ((row: QueueRow) => boolean) | null,
  offset: number,
  limit: number,
): ListPage {
  const ids = rankPendingRows(window).map((row) => row.id);
  // A full window may have left rows out: its count is then a floor. Paging
  // ends with the window: rows past it cannot rank.
  const windowFull = window.length >= RANK_WINDOW;
  if (!match) {
    const page = exactPage(
      rowsInOrder(ledger, ids.slice(offset, offset + limit)),
      offset,
      ids.length,
      windowFull,
    );
    return { ...page, hasMore: page.nextOffset < ids.length };
  }
  const page = matchPage(
    match,
    (from) => ({
      rows: rowsInOrder(ledger, ids.slice(from, from + showScan.window)),
      done: from + showScan.window >= ids.length,
    }),
    offset,
    limit,
  );
  return { ...page, lowerBound: page.total != null && (page.lowerBound || windowFull) };
}

export function listQueueRoute(req: Request): Response {
  const url = new URL(req.url);
  const playName = url.searchParams.get("play") ?? undefined;
  const status = (url.searchParams.get("status") ?? undefined) as QueueStatus | undefined;
  // `?ids=1,2,3`: explicit row pick. A present-but-unusable value yields
  // `[]`, NOT `undefined`: falling back to the unscoped batch would hand the
  // caller rows it never picked.
  const ids = parseQueueIds(url.searchParams.get("ids"));
  const limit = Math.min(500, Number.parseInt(url.searchParams.get("limit") ?? "200", 10) || 200);
  const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
  const ledger = getLedger();
  const orderParam = url.searchParams.get("order");
  const requestedOrder: QueueOrder =
    orderParam === "ranked" || orderParam === "newest" || orderParam === "oldest"
      ? orderParam
      : (loadConfig().queueReviewOrder ?? "newest");
  // Ranked order exists for ONE surface: the pending review list. Explicit id
  // picks and every other status keep chronological order.
  const ranked = requestedOrder === "ranked" && status === "pending" && !ids;
  const dir = requestedOrder === "oldest" && !ids ? "asc" : "desc";
  const filters: QueueListFilters = {};
  if (playName) filters.playName = playName;
  if (status) filters.status = status;
  // A run never takes a row waiting for its first call: left out in the
  // query, before the page is cut.
  if (url.searchParams.get("forRun") === "1") filters.excludeCalls = true;
  // `?offerSkip=exclude|only` splits the pending review list: the rows whose
  // writer found no strong offer leave it, and have their own view. Every
  // other status and an explicit id pick ignore it.
  const offerSkipParam = url.searchParams.get("offerSkip");
  const noOfferPlays = noOfferPlayNames();
  if ((offerSkipParam === "exclude" || offerSkipParam === "only") && status === "pending" && !ids) {
    filters.offerSkip = { mode: offerSkipParam, noOfferPlays };
  }
  // `?show=` and `?channel=` narrow the list in the query, before the page is
  // cut. An explicit id pick ignores them: it is already the founder's pick.
  // An unknown value is refused, never read as "no filter": the run page
  // takes its batch from this list.
  const showParam = url.searchParams.get("show");
  const channelParam = url.searchParams.get("channel");
  if (!ids && showParam && !isQueueShow(showParam)) {
    return jsonResponse({ error: `unknown show filter: ${showParam}` }, 400, req);
  }
  if (!ids && channelParam && !isOutreachChannel(channelParam)) {
    return jsonResponse({ error: `unknown channel: ${channelParam}` }, 400, req);
  }
  const metricParams = metricFilters(url.searchParams.get("role"), url.searchParams.get("size"));
  if (!ids && "error" in metricParams) return jsonResponse({ error: metricParams.error }, 400, req);
  if (!ids) {
    Object.assign(
      filters,
      showChannelFilters(url.searchParams.get("show"), url.searchParams.get("channel")),
    );
  }
  // An id pick ignores every filter; otherwise show, role and size may need a JS pass.
  const match =
    ids || "error" in metricParams ? null : rowMatcher(filters.show?.show, metricParams.metrics);
  // Read before the rows: a row that changes after this carries a higher
  // revision than the page reports, so an approve-all from it leaves it out.
  const queueRevision = ledger.queueRevision();
  let page: ListPage | null = null;
  let ordered: QueueRow[];
  if (ids) {
    ordered = ledger.listQueue({ ...filters, ids, limit: Math.max(limit, ids.length) });
  } else if (ranked) {
    const window = ledger.listQueue({ ...filters, limit: RANK_WINDOW, columns: RANK_COLUMNS });
    page = rankedPage(ledger, window, match, offset, limit);
    ordered = page.rows;
  } else if (!match) {
    ordered = ledger.listQueue({ ...filters, limit, offset, dir });
    page = exactPage(ordered, offset, ledger.countQueue(filters), false);
  } else {
    page = matchPage(
      match,
      (from) => {
        const rows = ledger.listQueue({
          ...filters,
          dir,
          limit: showScan.window,
          offset: from,
        });
        return { rows, done: rows.length < showScan.window };
      },
      offset,
      limit,
    );
    ordered = page.rows;
  }
  const counts: QueueCounts = ledger.queueCounts();
  // Unfiltered on purpose. The drain button needs per-play approved counts
  // regardless of the page's current filter.
  // A sent row shows the offer its sequence carries now: one read for the page.
  const sequenceOffers = sequenceOffersFor(ordered);
  // A sent LinkedIn row shows whether its invite can still be withdrawn: one read for the page.
  const invites = linkedInInvitesFor(ordered);
  // An unsent draft written under an older setup reads stale: one key read for the page.
  const keyOf = pageKeyer();
  let views: QueueRowView[];
  try {
    views = ordered.map((row) =>
      url.searchParams.get("forRun") === "1"
        ? Object.assign(toView(row, sequenceOffers.get(row.id), invites.get(row.id), keyOf), {
            payload: resolveQueueTarget(row),
          })
        : trimListPayload(toView(row, sequenceOffers.get(row.id), invites.get(row.id), keyOf)),
    );
  } catch (error) {
    return jsonResponse({ error: (error as Error).message }, 400, req);
  }
  // Rows a move holds until its destination answers: the page offers to ask it.
  const unreported = getLedger().queueIdsWithPendingMoves(views.map((v) => v.id));
  for (const view of views) if (unreported.has(view.id)) view.moveUnreported = true;
  // A row a first call was logged for says so: why it is back in review, or closed.
  const firstCalls = firstCallsFor(views);
  for (const view of views) {
    const firstCall = firstCalls.get(view.id);
    if (firstCall) view.firstCall = firstCall;
  }
  const playCountArgs: Pick<QueueListFilters, "status" | "offerSkip"> = {};
  if (filters.status) playCountArgs.status = filters.status;
  if (filters.offerSkip) playCountArgs.offerSkip = filters.offerSkip;
  const body: QueueListResponse = {
    rows: views,
    queueRevision,
    counts,
    approvedByPlay: ledger.approvedCountsByPlay(),
    playCounts: ledger.queueCountsByPlay(playCountArgs),
    noStrongOffer: ledger.countPendingOfferSkips(noOfferPlays),
    order: ranked ? "ranked" : dir === "asc" ? "oldest" : "newest",
  };
  if (page) {
    if (page.total != null) body.total = page.total;
    if (page.lowerBound) body.totalIsLowerBound = true;
    body.nextOffset = page.nextOffset;
    body.hasMore = page.hasMore;
  }
  const capacity = sendsToday();
  if (capacity) body.sendsToday = capacity;
  return jsonResponse(body, 200, req);
}

/** The revision a request names under `key`: null when it names none. */
function reviewedRevision(body: unknown, key: string): number | null | "malformed" {
  const value = body && typeof body === "object" ? (body as Record<string, unknown>)[key] : null;
  if (value == null) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : "malformed";
}

export async function approveQueueRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  if (isQueueImportInProgress(row)) {
    return jsonResponse(
      { error: "CSV import is still being classified; try again when it finishes" },
      409,
      req,
    );
  }
  // Drain picks up every `approved` row, so re-approving a sent one would
  // email the same person again. /prospects can reach sent rows; /queue
  // never offered the button on them.
  if (row.status === "sent") {
    return jsonResponse({ error: "row already sent; re-approving would re-send" }, 409, req);
  }
  // An override (a row that already left `pending`) must not re-open a
  // conversation the prospect has answered: a breakup-revive row expires with
  // "prospect replied", and nothing downstream of `approved` checks that.
  if (row.status !== "pending") {
    const prospectId = resolveProspectId(ledger, row);
    // Three existence probes in one read (issue #929), not three collections.
    if (prospectId != null && ledger.prospectHasReplied(prospectId)) {
      return jsonResponse(
        { error: "prospect has replied; approving would email them mid-conversation" },
        409,
        req,
      );
    }
  }
  // An optional structured reason (#813). `fit` is the only one an approval
  // can honestly carry; it is what makes the decision ICP evidence.
  // An empty body is a plain approval; a body that cannot be read must not
  // silently become one, since the reason it carried is lost.
  let body: unknown = {};
  const raw = (await req.text()).trim();
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      return jsonResponse({ error: "invalid JSON body" }, 400, req);
    }
  }
  const parsedReason = parseDecisionReason(body, "reason");
  if ("error" in parsedReason) return jsonResponse({ error: parsedReason.error }, 400, req);
  if (parsedReason.decisionReason && parsedReason.decisionReason !== "fit")
    return jsonResponse({ error: "an approval can only carry the reason 'fit'" }, 400, req);
  // The revision the reviewer's page read, compared with the write. A page
  // that sends none shows an unknown state of the row, so it approves nothing.
  const seen = reviewedRevision(body, "revision");
  if (seen === "malformed") {
    return jsonResponse({ error: "revision must be the number the row was read with" }, 400, req);
  }
  if (seen === null) {
    return jsonResponse(
      { error: `this page predates a change to approvals; reload it and review row #${id} again` },
      409,
      req,
    );
  }
  const reservation =
    body && typeof body === "object" && "reviewedReservation" in body
      ? body.reviewedReservation
      : undefined;
  if (reservation !== undefined && reservation !== null && typeof reservation !== "string")
    return jsonResponse(
      { error: "reviewedReservation must match the note on the rejected row" },
      400,
      req,
    );
  let outcome: ReturnType<typeof ledger.approveQueueRowAsReviewed>;
  try {
    outcome = ledger.approveQueueRowAsReviewed({
      id,
      revision: seen,
      reviewedReservation: reservation,
      member: currentMember(req)?.email ?? null,
      ...(parsedReason.decisionReason ? { decisionReason: parsedReason.decisionReason } : {}),
      // A row whose first touch is a call gets its prospect in the same
      // transaction: approved and listed on the Calls page, or neither. An
      // email row read at the revision being approved cannot have become one.
      ...(channelOf(row.channel) === "call" || (row.revision ?? 0) !== seen
        ? { afterApprove: () => void linkFirstCallProspect(id) }
        : {}),
    });
  } catch (err) {
    if (!(err instanceof FirstCallLinkError)) throw err;
    return jsonResponse({ error: `Not approved. ${err.message}` }, 409, req);
  }
  if (outcome === "moving") {
    // Asking settles the move for good, so an approval never asks: the person moving it, or
    // POST /move/check, does.
    return jsonResponse(
      {
        error: `a move of row #${id} to another workspace has not heard back from it; the row stays reserved until that workspace answers (POST /api/queue/${id}/move/check)`,
      },
      409,
      req,
    );
  }
  if (outcome === "sending") {
    return jsonResponse(
      { error: `row #${id} is being sent right now; reload once the send ends` },
      409,
      req,
    );
  }
  if (outcome === "changed") {
    return jsonResponse(
      { error: `row #${id} changed after this page read it; reload and review it again` },
      409,
      req,
    );
  }
  // Recent posts are bought on approval, in the background: the response
  // never waits on them, and a failed capture never fails the approval.
  scheduleNewsfeedOnApproval([id]);
  // So is a phone number, when the workspace turned that on.
  schedulePhoneOnApproval([id]);
  return jsonResponse({ ok: true }, 200, req);
}

/**
 * A sending marker older than this is a stopped sender's: the drain's lease
 * and its own reclaim window (`DRAIN_SEND_MARKER_MS`), so neither a Send click
 * nor a rejection takes over a drain's send that is still running.
 */
const SEND_STALE_MS = 15 * 60 * 1000;

/** An earlier move's marker at the end of a note, with or without its id (rows moved before #983). */
const MOVE_MARK_SUFFIX = /(?:^|\s·\s)moved to \S+(?: #[a-z0-9]+)?$/i;

/**
 * The source row's note once it has been handed over: a human reason is
 * kept and the destination appended; otherwise the destination alone. Never
 * `auto:`. The founder clicked. `token` is the per-move id (issue #983): the
 * marker reads `moved to <workspace> #<token>`, and a later move's marker
 * replaces an earlier one, so the note names the move that holds the row.
 */
export function moveNote(
  existing: string | null | undefined,
  workspace: string,
  token: string,
): string {
  const moved = `moved to ${workspace} #${token}`;
  const prior = (existing?.trim() ?? "").replace(MOVE_MARK_SUFFIX, "").trim();
  if (!prior || MACHINE_PREFIX.test(prior)) return moved;
  // The cap trims the reason, never the marker: the token is what identifies
  // this move's reservation.
  const sep = " · ";
  return `${prior.slice(0, REJECT_REASON_MAX_CHARS - moved.length - sep.length).trimEnd()}${sep}${moved}`;
}

function isImportRequest(body: unknown): body is ImportQueueRowRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  const from = b["movedFrom"];
  return (
    typeof b["playName"] === "string" &&
    b["playName"].trim() !== "" &&
    typeof b["dedupeKey"] === "string" &&
    b["dedupeKey"].trim() !== "" &&
    typeof b["source"] === "string" &&
    !!b["payload"] &&
    typeof b["payload"] === "object" &&
    !Array.isArray(b["payload"]) &&
    !!from &&
    typeof from === "object" &&
    typeof (from as { workspace?: unknown }).workspace === "string" &&
    typeof (from as { queueId?: unknown }).queueId === "number"
  );
}

/**
 * The re-derivation an import started, so tests (and nothing else) can wait
 * for it. The import answers before it finishes: the move route gives the
 * import 10 s, and a slower import would read as a failed hand-over and
 * restore the row at the source while it already exists here.
 */
let importRederive: Promise<unknown> = Promise.resolve();
export function importRederiveSettled(): Promise<unknown> {
  return importRederive;
}

/**
 * Fill in, for this workspace, the edge and verdicts a move stripped
 * (packages/find/src/queue-rederive.ts), then read the company's pages if the
 * row has none and write this workspace's offers. Runs in the background; a
 * failure or timeout leaves a note on the row naming the manual command.
 */
function startImportRederive(queueId: number): void {
  importRederive = rederiveQueueRow(getLedger(), queueId)
    .then(
      (outcome) => {
        logEvent("queue.import_rederive", {
          queue_id: queueId,
          ok: outcome.ok,
          ...(outcome.ok
            ? {
                edge_source: outcome.patch.yourEdgeSource,
                verdict: String(outcome.patch["icpVerdict"] ?? ""),
              }
            : { reason: outcome.reason }),
        });
      },
      (err: unknown) => {
        logEvent(
          "error.swallowed",
          { kind: "import-rederive", message_120: ((err as Error)?.message ?? "").slice(0, 120) },
          "warn",
        );
      },
    )
    .then(() => offerImportedRow(queueId));
}

/** Company research, then offers, for an imported row. Never throws. */
async function offerImportedRow(queueId: number): Promise<void> {
  try {
    const row = getLedger().getQueueRow(queueId);
    // Research only rows still open: a sent or rejected row has no offer to write.
    if (row && (row.status === "pending" || row.status === "approved")) {
      await ensureQueueRowOffer(row, { research: true });
    }
  } catch (err) {
    logEvent(
      "error.swallowed",
      { kind: "import-offer", message_120: ((err as Error)?.message ?? "").slice(0, 120) },
      "warn",
    );
  }
}

/** An import refused before it wrote anything; `withdrawn`: its source was already told so. */
class Refused extends Error {
  constructor(reason: string) {
    super(
      reason === "withdrawn"
        ? "the move's source already asked and was told it failed; nothing was written"
        : reason,
    );
  }
}

/** A delivery of a move that already landed, as `queueId`. */
class Landed extends Error {
  constructor(readonly queueId: number) {
    super("already imported");
  }
}

/**
 * POST /api/queue/import. The destination side of a move. Another workspace's
 * server on this machine hands over a row; only loopback callers get here
 * (the Host and Origin gates in server.ts). The row lands `pending` for
 * review, with the person's research intact and the sender's positioning
 * and verdicts stripped (queue-portable.ts). A rejected/expired row this
 * workspace already holds for the same play + dedupe key is re-opened rather
 * than refused. That is how a prospect comes back after a move away.
 * A move with an id is recorded with its row in the same write, so the
 * source can ask how it ended (`queueImportOutcomeRoute`).
 */
export function importQueueRowRoute(req: Request): Promise<Response> {
  return importRow(req, false);
}

/**
 * POST /api/queue/import/v2: a move's import under the reporting protocol. It
 * requires the move's id and the destination ledger it was meant for, and
 * lives at a path an older build does not serve, so an older receiver can
 * never write a row the source will later ask about.
 */
export function importMovedQueueRowRoute(req: Request): Promise<Response> {
  return importRow(req, true);
}

async function importRow(req: Request, reported: boolean): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "JSON body required" }, 400, req);
  }
  if (!isImportRequest(body)) {
    return jsonResponse(
      {
        error:
          "body must be {playName, dedupeKey, source, payload, movedFrom:{workspace, queueId}}",
      },
      400,
      req,
    );
  }
  if (typeof body.movedFrom.moveId === "string" && body.movedFrom.moveId.startsWith("legacy:")) {
    return jsonResponse({ error: "moveId uses the reserved legacy: prefix" }, 400, req);
  }
  // The sender checked who held this port before posting; a different
  // workspace that took the port since must not keep the row.
  if (body.toWorkspace !== undefined && body.toWorkspace !== currentWorkspaceName()) {
    return jsonResponse(
      { error: `this server is workspace "${currentWorkspaceName()}", not the move's destination` },
      409,
      req,
    );
  }
  const playName = body.playName.trim();
  if (!(playName in PLAYS) && !(playName in MANUAL_PLAYS)) {
    return jsonResponse({ error: `unknown play '${playName}'` }, 400, req);
  }
  const portable = portableQueuePayload(body.payload);
  if (!portable) return jsonResponse({ error: "payload must be an object" }, 400, req);
  const movedFrom: MovedFrom = {
    workspace: body.movedFrom.workspace,
    queueId: body.movedFrom.queueId,
    at: new Date().toISOString(),
  };
  const payload = { ...portable, movedFrom };
  const thread = communityThread(payload);
  if (playName === "community-reply" && !thread)
    return jsonResponse({ error: "valid community thread required" }, 400, req);
  const notes = `moved from ${movedFrom.workspace}`;
  const ledger = getLedger();
  const dedupeKey = body.dedupeKey.trim();
  const moveId = typeof body.movedFrom.moveId === "string" ? body.movedFrom.moveId : null;
  if (reported && (!moveId || typeof body.toLedger !== "string")) {
    return jsonResponse(
      { error: "a reported move names its moveId and the ledger it is for (toLedger)" },
      400,
      req,
    );
  }
  // The sender settles only on the ledger it read: another one under this name takes nothing.
  if (body.toLedger !== undefined && body.toLedger !== ledger.ledgerIdentity()) {
    return jsonResponse(
      { error: `this server's ledger is not the one the move was sent to; nothing was written` },
      409,
      req,
    );
  }
  // Each write below runs under the write lock and starts by asking whether
  // this move already landed or was refused: a repeated or late delivery then
  // edits nothing. An import refused here is recorded refused, so a later
  // delivery of the same move cannot land after its source restored the row.
  const record = (queueId: number): void => {
    if (moveId && !ledger.recordQueueImport({ moveId, queueId })) throw new Refused("withdrawn");
    ledger.countQueueImport(moveId);
  };
  const landed = (): void => {
    const earlier = moveId ? ledger.importedQueueId(moveId) : null;
    if (earlier != null) throw new Landed(earlier);
    // An older build's move names no id: its source was told by row that it did not land.
    if (!moveId && ledger.legacyImportRefused(movedFrom))
      throw new Refused(
        `the move of row #${movedFrom.queueId} from ${movedFrom.workspace} was already answered as not imported; move it again from a current build`,
      );
  };
  const answer = (err: unknown): Response => {
    if (err instanceof Landed) {
      const out: ImportQueueRowResult = { queueId: err.queueId, reused: true };
      return jsonResponse(out, 200, req);
    }
    if (!(err instanceof Refused)) throw err;
    // The ledger's word on the move, not this delivery's: another may have landed it.
    const word = moveId ? ledger.queueImportOutcome(moveId) : null;
    if (word?.outcome === "imported" && word.queueId != null) {
      const out: ImportQueueRowResult = { queueId: word.queueId, reused: true };
      return jsonResponse(out, 200, req);
    }
    return jsonResponse({ error: err.message }, 409, req);
  };
  // The ledger takes a row whose unnamed move it refused only from a move that names itself.
  const writing = <T>(write: () => T): T =>
    ledger.inTransaction(() => {
      landed();
      return moveId ? ledger.asNamedImport(movedFrom, write) : write();
    });
  // The company may be worked here for an audience, under a key of its own.
  const refuseWorkedCompany = (): void => {
    const other = ledger
      .companyQueueRows([playName], dedupeKey)
      .find((r) => !r.own && (r.taken || r.status !== "rejected"));
    if (other) throw new Refused("this company is already worked here for another audience");
  };
  let inserted: number | null;
  try {
    inserted = writing(() => {
      refuseWorkedCompany();
      const id = ledger.enqueueTarget({
        playName,
        payload,
        dedupeKey,
        source: body.source,
        ...(thread ? { channel: thread.platform } : {}),
        notes,
        allowSkippedCountry: true,
      });
      if (id != null) record(id);
      return id;
    });
  } catch (err) {
    return answer(err);
  }
  if (inserted != null) {
    startImportRederive(inserted);
    const out: ImportQueueRowResult = { queueId: inserted, reused: false };
    return jsonResponse(out, 201, req);
  }
  // Unique (play_name, dedupe_key): this workspace already has the person on
  // this play. Re-open it unless it actually went out from here, is being
  // sent, or is held by this workspace's own move out that has not heard back
  // (the person may already be in a third workspace). All read under the lock
  // that reopens it.
  // Draft, then status, in that one transaction: a draft written here against
  // an older payload/edge must not be sendable verbatim.
  // A row whose channel follows its payload cannot change it under a live
  // drain lease, and the payload is refused with it.
  // The person is back from where an earlier move took them: that move holds the row no longer.
  let reopened: number;
  try {
    reopened = writing(() => {
      refuseWorkedCompany();
      const existing = ledger.getQueueRowByDedupe(playName, dedupeKey);
      if (!existing) throw new Refused("could not enqueue the row");
      if (
        existing.status === "sent" ||
        existing.sent_at != null ||
        existing.send_started_at != null
      )
        throw new Refused(`already sent to this person from this workspace (row #${existing.id})`);
      if (ledger.hasPendingMove(existing.id))
        throw new Refused(
          `row #${existing.id} is being moved out of this workspace; try again once that move reports`,
        );
      // Another workspace this row's moves handed the person to still holds them.
      const elsewhere = ledger
        .importedMoves(existing.id)
        .filter((m) => m.destination !== movedFrom.workspace)
        .map((m) => m.destination ?? "another workspace");
      if (elsewhere.length > 0)
        throw new Refused(
          `row #${existing.id} was moved to ${[...new Set(elsewhere)].join(", ")}, which still holds the person; move them from there`,
        );
      if (ledger.updateQueuePayload({ id: existing.id, payload, clearDraft: true }) === "busy")
        throw new Refused(
          `row #${existing.id} is being drafted right now; try again in a few minutes`,
        );
      ledger.forgetReclaimedImports(existing.id, movedFrom.workspace);
      ledger.setQueueStatus({ id: existing.id, status: "pending", notes });
      record(existing.id);
      return existing.id;
    });
  } catch (err) {
    return answer(err);
  }
  startImportRederive(reopened);
  const out: ImportQueueRowResult = { queueId: reopened, reused: true };
  return jsonResponse(out, 200, req);
}

/** The row an older build's move handed over, as its source names it when asking. */
function legacyMoveOf(
  value: unknown,
): { workspace: string; queueId: number; playName: string; dedupeKey: string } | null {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const { workspace, queueId, playName, dedupeKey } = v;
  return typeof workspace === "string" &&
    typeof queueId === "number" &&
    typeof playName === "string" &&
    typeof dedupeKey === "string" &&
    playName.trim() !== "" &&
    dedupeKey.trim() !== ""
    ? { workspace, queueId, playName: playName.trim(), dedupeKey: dedupeKey.trim() }
    : null;
}

/**
 * POST /api/queue/import/outcome {moveId, toWorkspace, startedAt, session}:
 * the destination's final word on a move, for its source. `imported` (with the
 * row) when the import landed; otherwise `refused`, recorded so that it never
 * lands after. A move an older build made sent no id, so its source names the
 * row instead (`legacy`). `unknown`, which settles nothing, when this server
 * cannot say (`QueueStore.queueImportOutcome`, `legacyQueueImportOutcome`).
 */
export async function queueImportOutcomeRoute(req: Request): Promise<Response> {
  let body: Partial<
    Record<"moveId" | "toWorkspace" | "startedAt" | "session" | "legacy", unknown>
  > = {};
  try {
    body = ((await req.json()) as typeof body | null) ?? {};
  } catch {
    // fall through to the guard
  }
  const legacy = legacyMoveOf(body.legacy);
  const moveId = typeof body.moveId === "string" ? body.moveId : "";
  if (moveId.startsWith("legacy:")) {
    return jsonResponse({ error: "moveId uses the reserved legacy: prefix" }, 400, req);
  }
  if (!moveId && !legacy) {
    return jsonResponse(
      {
        error:
          "body must be {moveId: string, toWorkspace?: string, startedAt?: string, session?: string} or {legacy: {workspace, queueId, playName, dedupeKey}, …}",
      },
      400,
      req,
    );
  }
  if (body.toWorkspace !== undefined && body.toWorkspace !== currentWorkspaceName()) {
    return jsonResponse(
      { error: `this server is workspace "${currentWorkspaceName()}", not the move's destination` },
      409,
      req,
    );
  }
  const ledger = getLedger();
  const asked = {
    ...(typeof body.startedAt === "string" ? { startedAt: body.startedAt } : {}),
    ...(typeof body.session === "string" ? { session: body.session } : {}),
  };
  const word = moveId
    ? ledger.queueImportOutcome(moveId, asked)
    : ledger.legacyQueueImportOutcome({ ...legacy!, ...asked });
  const out: QueueImportOutcome = { ...word, ledger: ledger.ledgerIdentity() };
  return jsonResponse(out, 200, req);
}

/**
 * How long a move waits for the destination's answer. Without one it stays
 * reported as nothing: the source asks the destination (`settleQueueMoves`).
 */
const IMPORT_WAIT_MS = 10_000;

/** The `/api/health` field a destination that answers `queueImportOutcomeRoute` carries. */
export const QUEUE_MOVE_REPORTS = "queueMoveReports";

/**
 * The ledger token and session of the server on `port` when it can report a
 * move's outcome; null for an older build, which cannot.
 */
async function reportingLedger(port: number): Promise<{ ledger: string; session: string } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    const out = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const ledger = out?.["ledger"];
    const session = out?.["ledgerSession"];
    return res.ok &&
      out?.[QUEUE_MOVE_REPORTS] === true &&
      typeof ledger === "string" &&
      ledger &&
      typeof session === "string" &&
      session
      ? { ledger, session }
      : null;
  } catch {
    return null;
  }
}

/**
 * Ask the destinations of the row's unreported moves how each ended and settle
 * on the answers. Asking is final (an import not landed yet never will), so a
 * move younger than its own wait is left to its mover. Only the ledger a move
 * went to is believed, and that it never landed only from the server session
 * it was sent to. Returns how many of the row's moves are still unreported.
 */
export async function settleQueueMoves(id: number): Promise<number> {
  const ledger = getLedger();
  for (const move of ledger.pendingQueueMoves(id)) {
    if (Date.now() - Date.parse(move.startedAt) < IMPORT_WAIT_MS) continue;
    await settleQueueMoveOutcome(id, move);
  }
  return ledger.pendingQueueMoves(id).length;
}

/** Ask one move's destination how it ended and settle it on that word; null when it does not say. */
async function settleQueueMoveOutcome(
  id: number,
  move: PendingQueueMove,
): Promise<QueueImportOutcome | null> {
  if (!move.destination) return null;
  const target = resolveOtherWorkspace(move.destination);
  if (!target.ok) return null;
  // A move an older build made sent its destination no id: it is asked about the row instead,
  // which names a move only while the row has no other on record.
  const row = move.destinationLedger || !move.alone ? null : getLedger().getQueueRow(id);
  if (!move.destinationLedger && !row) return null;
  const ask = row
    ? {
        legacy: {
          workspace: currentWorkspaceName(),
          queueId: id,
          playName: row.play_name,
          dedupeKey: row.dedupe_key,
        },
      }
    : { moveId: move.moveId };
  let out: Partial<QueueImportOutcome> | null;
  try {
    const res = await fetch(`http://127.0.0.1:${target.entry.port}/api/queue/import/outcome`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...ask,
        toWorkspace: move.destination,
        startedAt: move.startedAt,
        ...(move.destinationSession ? { session: move.destinationSession } : {}),
      }),
      signal: AbortSignal.timeout(IMPORT_WAIT_MS),
    });
    out = (await res.json().catch(() => null)) as Partial<QueueImportOutcome> | null;
    if (!res.ok) return null;
  } catch {
    return null;
  }
  if (typeof out?.ledger !== "string") return null;
  if (move.destinationLedger && out.ledger !== move.destinationLedger) return null;
  if (out.outcome !== "imported" && out.outcome !== "refused") return null;
  // Whatever is on disk can be put back from a backup: only the session the move was sent
  // to knows that it never landed.
  if (
    out.outcome === "refused" &&
    (!move.destinationLedger || !move.destinationSession || out.session !== move.destinationSession)
  )
    return null;
  getLedger().settleQueueMove({
    moveId: move.moveId,
    id,
    imported: out.outcome === "imported",
    restore: out.outcome === "refused",
  });
  return { outcome: out.outcome, queueId: out.queueId ?? null, ledger: out.ledger };
}

/** The answer a move gets when its row cannot move now. */
const MOVE_REFUSED: Record<NonNullable<ReturnType<Ledger["moveRefusal"]>>, string> = {
  sent: "row already sent from here; it cannot move",
  approved: "row is approved here; reject it first, then move it",
  sending: "row is being sent right now; it cannot move",
  draining: "row is being drained right now; try again in a few minutes",
  moving:
    "an earlier move of this row has not heard back from its destination; it settles once that workspace answers (POST /api/queue/<id>/move/check)",
  moved: "row was already moved to another workspace; move it from there",
};

/**
 * POST /api/queue/:id/move {workspace}: hand this row to another workspace.
 * Only a row that is not approved, sent or being sent moves, so no send of
 * this workspace can be under way for it. The destination is started if it is
 * not running and must be a build that reports a move's outcome. The row is
 * reserved here (`rejected` under a `moved to <workspace> #<id>` note) and
 * then imported through the destination's API. The move ends on the
 * destination's word only: its answer, or, when that is lost, its reply to
 * `settleQueueMoves`; until then the row stays reserved and cannot be approved.
 */
export async function moveQueueRowRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  let workspace = "";
  try {
    const body = (await req.json()) as { workspace?: unknown };
    if (typeof body.workspace === "string") workspace = body.workspace.trim();
  } catch {
    // fall through to the empty guard
  }
  if (!workspace) return jsonResponse({ error: "body must be {workspace: string}" }, 400, req);
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  const refusal = ledger.moveRefusal(row);
  if (refusal) {
    return jsonResponse({ error: MOVE_REFUSED[refusal].replace("<id>", String(id)) }, 409, req);
  }
  if (!portableOf(row)) {
    return jsonResponse({ error: "row payload is not a JSON object" }, 400, req);
  }
  if (isAudienceRetryKey(row.dedupe_key)) {
    return jsonResponse(
      {
        error:
          "this company was found again for another audience, and such a row cannot be moved; add the person in the other workspace instead",
      },
      409,
      req,
    );
  }

  // The destination must exist, not be us, run, and be able to report.
  const target = resolveOtherWorkspace(workspace);
  if (!target.ok) return jsonResponse({ error: target.error }, target.status, req);
  const dest = await ensureWorkspaceRunning(workspace);
  if (!dest.ok) return jsonResponse({ error: dest.error }, dest.status, req);
  const reporting = await reportingLedger(dest.port);
  if (!reporting) {
    return jsonResponse(
      {
        error: `${workspace} runs an older build that cannot report whether it imported a row; update it before moving rows there`,
      },
      409,
      req,
    );
  }

  // A move is a routing decision, never a fit judgment about the person.
  const token = randomBytes(4).toString("hex");
  const moveId = randomUUID();
  const found = ledger.reserveQueueMove({
    moveId,
    destination: workspace,
    destinationLedger: reporting.ledger,
    destinationSession: reporting.session,
    id,
    decidedBy: "human",
    member: currentMember(req)?.email ?? null,
    decisionReason: "other",
    // From the row as reserved: a reason given while the destination started stays.
    noteFor: (reserved) => moveNote(reserved.notes, workspace, token),
  });
  if (!found) {
    const now = ledger.getQueueRow(id);
    const why = now ? ledger.moveRefusal(now) : null;
    return jsonResponse(
      {
        error: why
          ? MOVE_REFUSED[why].replace("<id>", String(id))
          : `row #${id} changed; reload it`,
      },
      409,
      req,
    );
  }
  const refused = (): void => {
    ledger.settleQueueMove({ moveId, id, imported: false, restore: true });
  };
  // The person as the reservation found them, not as read before the awaits.
  const portable = portableOf(found);
  if (!portable) {
    refused();
    return jsonResponse({ error: "row payload is not a JSON object" }, 400, req);
  }
  const request: ImportQueueRowRequest = {
    playName: found.play_name,
    dedupeKey: found.dedupe_key,
    source: found.source ?? "manual",
    payload: portable,
    movedFrom: { workspace: currentWorkspaceName(), queueId: found.id, moveId },
    toWorkspace: workspace,
    toLedger: reporting.ledger,
  };
  let res: Response;
  let out: Partial<ImportQueueRowResult> & { error?: string };
  try {
    res = await fetch(`http://127.0.0.1:${dest.port}/api/queue/import/v2`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(IMPORT_WAIT_MS),
    });
    out = (await res.json().catch(() => ({}))) as typeof out;
  } catch (err) {
    // No answer: ask the destination for its word, which is final either way.
    return unsettled(`could not reach its server — ${(err as Error).message}`, 502);
  }
  const queueId = out?.queueId;
  if (res.ok && typeof queueId === "number" && Number.isSafeInteger(queueId) && queueId > 0) {
    ledger.settleQueueMove({ moveId, id, imported: true });
    return moved(queueId, out.reused === true);
  }
  const error = out?.error ?? `import failed (${res.status})`;
  const status = res.status >= 400 && res.status < 600 ? res.status : 502;
  // An explicit refusal wrote nothing; any other answer is the destination's to settle.
  if ((res.status === 400 || res.status === 409) && typeof out?.error === "string") {
    refused();
    return jsonResponse({ error: `${workspace}: ${error}` }, status, req);
  }
  return unsettled(error, status);

  function moved(queueId: number, reused: boolean): Response {
    // A send from here that a stopped sender's marker no longer kept off the row.
    const after = ledger.getQueueRow(id);
    if (after && (after.status === "sent" || after.sent_at != null)) {
      return jsonResponse(
        {
          error: `sent from here while moving; ${workspace} now holds them as pending (row #${queueId}) — reject it there`,
        },
        409,
        req,
      );
    }
    const result: MoveQueueRowResult = {
      ok: true,
      destination: { name: workspace, port: dest.ok ? dest.port : 0, queueId, reused },
    };
    return jsonResponse(result, 200, req);
  }

  /** Ask the destination how this move ended; it succeeded if it says imported. */
  async function unsettled(error: string, status: number): Promise<Response> {
    const move = ledger.pendingQueueMoves(id).find((pending) => pending.moveId === moveId);
    const word = move ? await settleQueueMoveOutcome(id, move) : null;
    if (word?.outcome === "imported" && word.queueId != null) return moved(word.queueId, false);
    const waiting = word
      ? ""
      : `; the row stays reserved until ${workspace} answers (POST /api/queue/${id}/move/check)`;
    return jsonResponse({ error: `${workspace}: ${error}${waiting}` }, status, req);
  }
}

/** The part of the row's payload that travels with the person; null when it is no JSON object. */
function portableOf(row: QueueRow): Record<string, unknown> | null {
  try {
    return portableQueuePayload(JSON.parse(row.payload_json));
  } catch {
    return null;
  }
}

/**
 * POST /api/queue/:id/move/check: ask the destinations of the row's
 * unreported moves how they ended, and settle the ones that answer.
 */
export async function checkQueueMoveRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  if (!getLedger().getQueueRow(id)) {
    return jsonResponse({ error: `row #${id} not found` }, 404, req);
  }
  const unreported = await settleQueueMoves(id);
  return jsonResponse({ ok: true, unreported }, 200, req);
}

/**
 * The same cap the auto-reject gates apply to their notes
 * (`packages/find/src/_qualify.ts`): the column is one freeform slot and the
 * timeline renders it whole.
 */
export const REJECT_REASON_MAX_CHARS = 300;

/**
 * The `auto:` prefix is how `isAutoRejected` (score-prospects) and the
 * pre-v26 `isHumanDecision` arm tell a machine negative from a human one, and
 * both read `notes` unconditionally. A human-submitted reason must never carry
 * it, or the founder's own decision gets counted as the machine's.
 */
const MACHINE_PREFIX = /^auto:/i;

/**
 * Body → the note to write, or an error. `undefined` means the key was absent
 * (leave the note alone); `""` means the founder emptied the box (clear it).
 */
/**
 * Body → the structured decision reason under `key`, or an error. Absent or
 * null means none was given (the decision is a review verdict, not a fit
 * judgment, and never feeds ICP evidence).
 */
export function parseDecisionReason(
  body: unknown,
  key: string,
): { decisionReason?: DecisionReason } | { error: string } {
  if (!body || typeof body !== "object" || !(key in body)) return {};
  const raw = (body as Record<string, unknown>)[key];
  if (raw === undefined || raw === null || raw === "") return {};
  if (!isDecisionReason(raw))
    return { error: `${key} must be one of ${DECISION_REASONS.join(", ")}` };
  return { decisionReason: raw };
}

export function parseRejectReason(body: unknown): { reason?: string } | { error: string } {
  if (!body || typeof body !== "object" || !("reason" in body)) return {};
  const raw = (body as { reason: unknown }).reason;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return { error: "reason must be a string" };
  const reason = raw.replace(/\s+/g, " ").trim().slice(0, REJECT_REASON_MAX_CHARS);
  if (MACHINE_PREFIX.test(reason)) {
    return { error: "reason can't start with 'auto:' — that prefix marks machine decisions" };
  }
  return { reason };
}

export async function rejectQueueRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    // empty body is fine
  }
  const parsed = parseRejectReason(body);
  if ("error" in parsed) return jsonResponse({ error: parsed.error }, 400, req);
  const parsedReason = parseDecisionReason(body, "decisionReason");
  if ("error" in parsedReason) return jsonResponse({ error: parsedReason.error }, 400, req);
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  // Rejecting would clear the marker of a send that is still running, and an
  // unmarked, unapproved row can be moved. Checked in the write itself. A
  // marker past `SEND_STALE_MS` no longer holds the row; a sender that only
  // stalled is stopped at the provider by its own claim check.
  const written = ledger.rejectUnlessSending(
    {
      id,
      decidedBy: "human",
      member: currentMember(req)?.email ?? null,
      ...(parsedReason.decisionReason ? { decisionReason: parsedReason.decisionReason } : {}),
      ...(parsed.reason !== undefined ? { notes: parsed.reason } : {}),
    },
    new Date(Date.now() - SEND_STALE_MS).toISOString(),
  );
  if (!written) {
    return jsonResponse(
      { error: `row #${id} is being sent right now; reject it once the send ends` },
      409,
      req,
    );
  }
  return jsonResponse({ ok: true }, 200, req);
}

/** How long the reject box waits on a company lookup before judging without it. */
const REJECT_ENRICH_DEADLINE_MS = 12_000;

/** The domain a company lookup can key on: the address's, else the payload's own. */
export function rejectLookupDomain(payload: unknown): string | null {
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const email = typeof p.email === "string" ? p.email.trim().toLowerCase() : "";
  const fromEmail = email.includes("@") ? email.split("@")[1]! : "";
  const own =
    typeof p.companyDomain === "string"
      ? p.companyDomain
      : typeof p.domain === "string"
        ? p.domain
        : "";
  // Normalize first, then peel: scheme, www., and anything from the first
  // path, query or fragment separator on. " HTTPS://WWW.Acme.dev?ref=x " is
  // acme.dev, not "https:".
  const domain = (fromEmail || own)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split(/[/?#]/)[0]!
    .trim();
  return domain || null;
}

/**
 * Preview a one-sentence rejection reason when no stored gate reason or machine
 * negative exists. Write nothing; return { reason: null } on provider failure
 * or no mismatch.
 * Prefer a stored dossier. Otherwise try one bounded enrichCompany lookup by
 * domain ($0.005) for founding year, headcount, and funding stage. Skip personal
 * provider addresses and omit failed or slow lookups.
 */
export async function suggestRejectReasonRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  // What the founder already said, when anything: a category they tapped
  // (`decisionReason`) and/or a few words they typed (`hint`). The model then
  // states their reason instead of choosing its own.
  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    // empty body is fine: no hint
  }
  const hinted = parseDecisionReason(body, "decisionReason");
  if ("error" in hinted) return jsonResponse({ error: hinted.error }, 400, req);
  if (hinted.decisionReason === "fit") {
    return jsonResponse({ error: "decisionReason 'fit' is not a rejection reason" }, 400, req);
  }
  const rawHint = body && typeof body === "object" ? (body as { hint?: unknown }).hint : undefined;
  if (rawHint !== undefined && rawHint !== null && typeof rawHint !== "string") {
    return jsonResponse({ error: "hint must be a string" }, 400, req);
  }
  const hintText =
    typeof rawHint === "string"
      ? rawHint.replace(/\s+/g, " ").trim().slice(0, REJECT_REASON_MAX_CHARS)
      : "";
  const hint =
    hintText || hinted.decisionReason
      ? { text: hintText || null, decisionReason: hinted.decisionReason ?? null }
      : null;
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  let payload: unknown;
  try {
    payload = resolveQueueTarget(row);
  } catch (err) {
    const error =
      err instanceof SyntaxError ? "row payload is not valid JSON" : (err as Error).message;
    return jsonResponse({ error }, 400, req);
  }
  // Research the row already carries (pre-send: `payload.personResearch`;
  // post-send: the prospect's dossier) beats a paid lookup.
  const research = (payload as { personResearch?: unknown } | null)?.personResearch;
  const researched =
    isPersonResearchDossier(research) && research.status !== "unavailable" ? research : null;
  const dossier =
    row.prospect_id != null
      ? (ledger.getProspectById(row.prospect_id)?.dossier_json ?? null)
      : researched
        ? JSON.stringify({ person: personRecordFromResearch(researched) })
        : null;
  let company: Record<string, unknown> | null = researched
    ? companyRecordFromResearch(researched)
    : null;
  const domain = dossier?.trim() || company ? null : rejectLookupDomain(payload);
  if (domain && !isDudDomain(domain)) {
    // The SDK gets the deadline too (totalTimeoutMs), so a slow lookup is
    // cancelled end to end rather than merely released here.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enriched = await Promise.race([
      safeEnrichCompany(
        { domain, timeoutMs: REJECT_ENRICH_DEADLINE_MS },
        {
          playName: row.play_name,
          memo: "company facts before prefilling a reject reason",
          decisionContext: { reason: "queue row has no dossier; reject box prefill", queueId: id },
        },
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), REJECT_ENRICH_DEADLINE_MS + 500);
      }),
    ]).finally(() => clearTimeout(timer));
    const record = enriched && enriched.result.status !== "error" ? enriched.result.company : null;
    if (record && Object.keys(record).length > 0) company = record as Record<string, unknown>;
  }
  const suggested = await generateRejectReason({
    playName: row.play_name,
    payload,
    dossier,
    company,
    ...(hint ? { hint } : {}),
  });
  return jsonResponse(
    {
      reason: suggested.reason,
      decisionReason: suggested.decisionReason,
      source: suggested.reason || suggested.decisionReason ? "llm" : null,
      researched: company !== null,
    },
    200,
    req,
  );
}

export async function approveAllRoute(req: Request): Promise<Response> {
  let body: { play?: string; show?: unknown; channel?: unknown; role?: unknown; size?: unknown } =
    {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    // An empty body names no filter; it names no revision either, and is refused below.
  }
  // The batch takes only rows unchanged since the reviewer's page read the queue.
  const asOf = reviewedRevision(body, "queueRevision");
  if (asOf === "malformed") {
    return jsonResponse(
      { error: "queueRevision must be the number the queue was read with" },
      400,
      req,
    );
  }
  if (asOf === null) {
    return jsonResponse(
      { error: "this page predates a change to approvals; reload it before approving every row" },
      409,
      req,
    );
  }
  // A filter the page never sends must not widen the batch to every pending row.
  if (body.show !== undefined && body.show !== null && !isQueueShow(body.show)) {
    return jsonResponse({ error: `unknown show filter: ${String(body.show)}` }, 400, req);
  }
  if (body.channel !== undefined && body.channel !== null && !isOutreachChannel(body.channel)) {
    return jsonResponse({ error: `unknown channel: ${String(body.channel)}` }, 400, req);
  }
  const metricParams = metricFilters(body.role, body.size);
  if ("error" in metricParams) return jsonResponse({ error: metricParams.error }, 400, req);
  const ledger = getLedger();
  // A row whose writer found no strong offer stays pending: it has no offer
  // to send, so approving it would only count a row the drain then holds.
  const offerSkip: QueueOfferSkipFilter = { mode: "exclude", noOfferPlays: noOfferPlayNames() };
  // The page's Show and Channel filters narrow the batch to the rows the
  // page lists under them (`listQueueRoute`).
  const filters: QueueListFilters = { offerSkip, ...showChannelFilters(body.show, body.channel) };
  if (body.play) filters.playName = body.play;
  // The bulk UPDATE returns a count, not ids: take the pending ids first so
  // the rows it approves get their posts captured (in the background; the
  // capture re-checks each row is still approved). A `ready`/`held` filter
  // is finished in JS, so the UPDATE is then limited to those ids.
  const pendingIds = filteredPendingIds(ledger, filters, metricParams.metrics);
  const exact = rowMatcher(filters.show?.show, metricParams.metrics) == null;
  // Each call row approved gets its prospect in the same transaction. One
  // that names nobody goes back to pending, and the answer says how many.
  let unlisted = 0;
  const approved = ledger.approveAllPending({
    ...(exact ? filters : { ...filters, ids: pendingIds }),
    member: currentMember(req)?.email ?? null,
    maxRevision: asOf,
    afterApprove: () => {
      for (const id of pendingIds) {
        try {
          linkFirstCallProspect(id);
        } catch (err) {
          if (!(err instanceof FirstCallLinkError)) throw err;
          ledger.setQueueStatus({ id, status: "pending" });
          unlisted++;
        }
      }
    },
  });
  const n = approved - unlisted;
  if (n > 0) {
    scheduleNewsfeedOnApproval(pendingIds);
    schedulePhoneOnApproval(pendingIds);
  }
  // Rows of the batch left pending: changed or found after the page was read,
  // or held by a move that has not reported.
  return jsonResponse(
    {
      approved: n,
      changed: Math.max(0, pendingIds.length - n),
      ...(unlisted > 0 ? { notApproved: { count: unlisted, reason: FIRST_CALL_NO_IDENTITY } } : {}),
    },
    200,
    req,
  );
}

export async function drainQueueRoute(req: Request): Promise<Response> {
  let body: DrainRequest;
  try {
    body = (await req.json()) as DrainRequest;
  } catch {
    return jsonResponse({ error: "invalid JSON body" }, 400, req);
  }
  if (!body.playName) return jsonResponse({ error: "playName required" }, 400, req);
  const t0 = performance.now();
  let outcome: TelemetryOutcome = "ok";
  try {
    const account = linkedInOutreachAccount();
    const result = await drainQueue({
      playName: body.playName,
      limit: body.limit ?? 10,
      dryRun: !!body.dryRun,
      linkedIn: account
        ? {
            accountId: account.accountId,
            workspace: account.workspace,
            call: (operation) => callLinkedIn(account.workspace, operation),
          }
        : null,
    });
    const view: DrainResult = {
      drained: result.drained,
      deferred: result.deferred,
      ...(result.deferredReasons ? { deferredReasons: result.deferredReasons } : {}),
      sent: result.sent,
      errors: result.errors,
      ...(result.skipped ? { skipped: result.skipped } : {}),
      ...(result.held ? { held: result.held } : {}),
      ...(result.haltedReason ? { haltedReason: result.haltedReason } : {}),
    };
    return jsonResponse(view, 200, req);
  } catch (err) {
    outcome = "error";
    throw err;
  } finally {
    void reportServerExecution("server.queue.drain", {
      outcome,
      durationMs: performance.now() - t0,
      flags: body.dryRun ? ["dry-run"] : [],
    });
  }
}

/**
 * Re-draft a single queue row in PREVIEW mode and overwrite its persisted
 * draft. Always dry-run: the play's enrichment is skipped (the row's company
 * research is read first when it is missing or incomplete) and nothing is
 * sent, even when the fresh draft is lint-clean.
 */
const generatingDrafts = new Set<number>();

export async function regenerateDraftRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  const out = await regenerateQueueDraft(id, {
    rotate: () => rotateFromBody(req),
    member: currentMember(req)?.email ?? null,
  });
  return jsonResponse(out.body, out.status, req);
}

/** The route's `{ rotateAngle?: boolean }` body; null when it is malformed. */
async function rotateFromBody(req: Request): Promise<boolean | null> {
  try {
    const raw = await req.text();
    const options: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error();
    const value = (options as { rotateAngle?: unknown }).rotateAngle;
    if (value !== undefined && typeof value !== "boolean") throw new Error();
    return value === true;
  } catch {
    return null;
  }
}

export interface RegenerateDraftOpts {
  member?: string | null;
  /** Whether to rotate the angle; read after the row checks. Null: a malformed request (400). */
  rotate?: () => Promise<boolean | null>;
  /**
   * Why the draft this replaces was discarded. Default: what the founder
   * said by asking (`rotate` or `regenerate`); a redraft the server starts
   * on its own passes `redraft`.
   */
  discardReason?: DraftDiscardReason;
}

/**
 * The regenerate route's work without the HTTP: the status and body it
 * answers with. One regenerate per row at a time (409 for a second).
 */
export async function regenerateQueueDraft(
  id: number,
  opts: RegenerateDraftOpts = {},
): Promise<{ status: number; body: LastDraft | { error: string } }> {
  if (generatingDrafts.has(id))
    return {
      status: 409,
      body: { error: "Already generating this draft; wait for it to finish." },
    };
  generatingDrafts.add(id);
  try {
    return await regenerateDraftInner(id, opts);
  } finally {
    generatingDrafts.delete(id);
  }
}

/** Why Regenerate wrote nothing (`requireCompanyResearch`). */
const COMPANY_UNREAD =
  "Nothing is known about their company yet, so no email was written. Try again in a minute; if it still fails, check the company's web domain.";

async function regenerateDraftInner(
  id: number,
  opts: RegenerateDraftOpts,
): Promise<{ status: number; body: LastDraft | { error: string } }> {
  if (!Number.isFinite(id)) return answer({ error: "bad id" }, 400);
  const ledger = getLedger();
  let row = ledger.getQueueRow(id);
  if (!row) return answer({ error: `row #${id} not found` }, 404);
  // Once sent, last_draft_json IS the frozen sent content. Never overwrite it.
  if (row.status === "sent") return answer({ error: "row already sent" }, 400);
  // A send claimed the row but hasn't flipped status yet: refuse to start a
  // regenerate that would race it.
  if (row.send_started_at != null) {
    return answer({ error: "send in flight, can't regenerate" }, 409);
  }

  if (isCommunityPlatform(row.channel) && row.play_name !== "community-reply")
    return answer({ error: "Public replies require the community-reply play" }, 400);
  if (channelOf(row.channel) === "call") return answer({ error: FIRST_CALL_ROW }, 400);
  // Read before anything is awaited (the row's offer, then the draft): a
  // setup saved meanwhile leaves this draft stale, never current.
  const configKey = queueRowDraftKey(row);
  let target: unknown;
  try {
    // The row's offer is made current first: the draft opens with it. A row
    // whose company research is missing or incomplete has it read first, so
    // the offers are written again from it; a read past the wait lands on the
    // row for the next regenerate. The row is re-read so the payload check
    // below compares against it.
    row = await ensureQueueRowOffer(row, {
      research: true,
      researchWaitMs: CLICK_RESEARCH_WAIT_MS,
    });
    if ((channelOf(row.channel) ?? "email") === "email" && companyUnread(row))
      return answer({ error: COMPANY_UNREAD }, 409);
    target = resolveQueueTarget(row);
  } catch (err) {
    const error =
      err instanceof SyntaxError ? "row payload is not valid JSON" : (err as Error).message;
    return answer({ error }, 400);
  }

  const rotate = opts.rotate ? await opts.rotate() : false;
  if (rotate === null) return answer({ error: "rotateAngle must be a boolean" }, 400);
  let previous: Partial<LastDraft> = {};
  try {
    previous = JSON.parse(row.last_draft_json ?? "{}");
  } catch {
    /* legacy draft */
  }
  if (previous?.sent === true) return answer({ error: "draft already sent" }, 400);
  let angle: LastDraft["angle"];
  try {
    const research =
      row.prospect_id != null ? ledger.getProspectById(row.prospect_id)?.dossier_json : null;
    angle =
      row.play_name === "community-reply"
        ? undefined
        : await draftAngleFor({
            ...(research ? { research } : {}),
            target,
            playName: row.play_name,
            ...(parseDraftAngle(previous?.angle)
              ? { previous: parseDraftAngle(previous.angle)! }
              : {}),
            ...(typeof previous?.body === "string" ? { previousBody: previous.body } : {}),
            rotate,
          });
  } catch (err) {
    return answer({ error: (err as Error).message }, 400);
  }

  // The target retains queued prospect facts with current trigger edges.
  const body: RunPlayRequest = {
    dryRun: true,
    targets: [target],
  };

  let drafted: Awaited<ReturnType<typeof dispatchPlay>>;
  try {
    // A LinkedIn row is drafted as a connection-request note with the play's
    // signal, not as the play's email (channels.ts).
    const draftRow = {
      id: row.id,
      playName: row.play_name,
      payload: target && typeof target === "object" ? (target as Record<string, unknown>) : {},
      notes: row.notes,
      ...(row.country ? { country: row.country } : {}),
      ...(row.country_source ? { countrySource: row.country_source } : {}),
    };
    // Already connected, from a recent profile read: no note to write.
    const connection =
      channelOf(row.channel) === "linkedin"
        ? knownConnection(linkedInProfileOf(draftRow.payload))
        : null;
    drafted =
      channelOf(row.channel) === "x" && row.play_name !== "x-amplify-dm"
        ? [
            {
              ...(await draftXDm(draftRow, { draftAngle: angle?.text ?? null })),
              sent: false,
              receiptIds: [],
            },
          ]
        : channelOf(row.channel) === "linkedin"
          ? [
              {
                ...(connection
                  ? knownConnectionDraft(connection)
                  : await draftLinkedInNote(draftRow, { draftAngle: angle?.text ?? null })),
                sent: false,
                receiptIds: [],
              },
            ]
          : await dispatchPlay(
              row.play_name,
              body,
              undefined,
              undefined,
              angle?.text,
              // The row's trigger settings apply to the redraft as they did to
              // the drained draft (the multiplier play's own `memberOffer`).
              row.source,
              undefined,
              // Its own row, as the drain names it: the `influencer` play
              // splits its asks on the row's dedupe key.
              [row.id],
            );
  } catch (err) {
    return answer({ error: (err as Error).message }, 400);
  }
  const draft = drafted[0];
  if (!draft || !draft.body.trim() || draft.flags.some((f) => f.startsWith("error:"))) {
    return answer(
      { error: "Draft generation failed. Your existing draft is unchanged; try again." },
      500,
    );
  }

  // TOCTOU close: re-read after the multi-second dispatchPlay await. A
  // concurrent send completing mid-LLM-call must not get its canonical sent
  // body/receiptIds overwritten below.
  const fresh = ledger.getQueueRow(id);
  if (!fresh || fresh.status === "sent" || fresh.send_started_at != null) {
    return answer({ error: "send completed (or started) during regenerate" }, 409);
  }

  const out: LastDraft = {
    subject: draft.subject,
    body: draft.body,
    flags: draft.flags,
    sent: false,
    receiptIds: [],
    dryRun: true,
    draftedAt: new Date().toISOString(),
    editedBy: opts.member ?? null,
    ...(angle ? { angle } : {}),
    ...(draft.enrichmentFailed ? { enrichmentFailed: true } : {}),
    // The voice card the draft was written with, so its version splits by voice.
    ...(draft.voiceKey ? { voiceKey: draft.voiceKey } : {}),
    ...(draft.learningKey ? { learningKey: draft.learningKey } : {}),
    // The first-touch format arm, so outcomes split by format.
    ...(draft.formatKey ? { formatKey: draft.formatKey } : {}),
    // The ask it makes, so reply rates split by ask.
    ...(draft.askKey ? { askKey: draft.askKey } : {}),
    ...(draft.evidenceClause !== undefined ? { evidenceClause: draft.evidenceClause } : {}),
    ...(draft.writer ? { writer: draft.writer } : {}),
    ...(draft.knownConnection ? { knownConnection: draft.knownConnection } : {}),
    // The config it was written under: a later setup change makes it stale.
    configKey,
  };
  // The payload the save compares against. A company research read that
  // outlived its wait above goes on and writes the row when it lands, often
  // mid-generation on a row never researched before: that write adds
  // evidence and changes nothing the draft was written from, so the payload
  // it left counts as current. Any other change still refuses the save.
  const previousPayload = onlyResearchWritesSince(id, row.payload_json, fresh.payload_json)
    ? fresh.payload_json
    : row.payload_json;
  const saved = ledger.setQueueDraftIfCurrent({
    member: opts.member,
    id,
    previousDraft: row.last_draft_json ?? null,
    previousPayload,
    previousChannel: row.channel,
    draft: out,
    // What the founder said about the draft this replaces: rotate = the
    // angle was wrong, plain regenerate = the text was (angle kept). A
    // server redraft says neither.
    discardReason: opts.discardReason ?? (rotate ? "rotate" : "regenerate"),
  });
  if (!saved)
    return answer({ error: "Draft changed during generation; refresh and try again." }, 409);
  return answer(out, 200);
}

/** A route answer without the Response: the status and the JSON body. */
function answer<T>(body: T, status: number): { status: number; body: T } {
  return { status, body };
}

/** What a draft or send route answers for a row whose first touch is a call. */
const FIRST_CALL_ROW =
  "This row's first touch is a call: nothing is drafted or sent for it. Make the call and log it on the Calls page, or move the row to another channel.";

/**
 * Record that a MANUAL play's draft was sent by hand (e.g. x-amplify-dm: the
 * founder copied the DM text and sent it from the X app). No transport, no
 * receipt: writes the prospect + a step-0 sequence event on the play's manual
 * channel and flips the row to `sent`. Only plays in MANUAL_PLAYS qualify;
 * everything else must go through the real send route.
 */
export async function markSentRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  // Hand-sent channels only (X DMs today: channels.ts); every other channel
  // goes through its real sender.
  const channel = channelOf(row.channel);
  if (channel === "call") return jsonResponse({ error: FIRST_CALL_ROW }, 400, req);
  if (firstTouchSender(channel) !== "manual") {
    return jsonResponse(
      { error: `${row.play_name} rows are sent on ${channel}, not by hand — use send-draft` },
      400,
      req,
    );
  }
  if (row.status === "sent")
    return jsonResponse({ ok: true, prospectId: row.prospect_id }, 200, req);
  // Same review gate as the send path: only an approved row may be recorded
  // as sent: marking a rejected (or never-reviewed) row would silently
  // un-reject it and log outreach to a person the founder killed.
  if (row.status !== "approved") {
    return jsonResponse(
      { error: `row is ${row.status} — approve it before marking sent` },
      400,
      req,
    );
  }
  if (!row.last_draft_json) {
    return jsonResponse({ error: "no draft on this row — drain or regenerate first" }, 400, req);
  }
  let draft: Partial<LastDraft>;
  try {
    draft = JSON.parse(row.last_draft_json) as Partial<LastDraft>;
  } catch {
    return jsonResponse({ error: "stored draft is not valid JSON" }, 400, req);
  }
  const body = typeof draft.body === "string" ? draft.body : "";
  if (!body) return jsonResponse({ error: "stored draft is empty" }, 400, req);

  let payload: Record<string, unknown> = {};
  try {
    const p = JSON.parse(row.payload_json);
    if (p && typeof p === "object") payload = p as Record<string, unknown>;
  } catch {
    // tolerated: prospect fields below just come up null
  }
  const pstr = (k: string): string | null => (typeof payload[k] === "string" ? payload[k] : null);
  // The profile the touch went to. `prospects.linkedin_url` holds whichever
  // social profile a prospect was reached on (it has always carried X URLs).
  // On X that is the handle the draft was addressed to (handle first, then
  // the profile URL: draftXDm's order), recorded as its profile URL.
  const xHandle = xHandleFrom(pstr("handle")) ?? xHandleFrom(pstr("twitterUrl"));
  if (channel === "x" && !xHandle) {
    return jsonResponse({ error: "this row has no X handle to have sent it to" }, 400, req);
  }
  const profileUrl = channel === "linkedin" ? pstr("linkedinUrl") : `https://x.com/${xHandle}`;

  const thread = communityThread(payload);
  const community = isCommunityPlatform(channel);
  if (community && (!thread || thread.platform !== channel || row.play_name !== "community-reply"))
    return jsonResponse({ error: "invalid community thread" }, 400, req);
  const destination =
    community && thread ? communityProfile(thread.platform, thread.handle)! : profileUrl;
  try {
    const result = ledger.recordManualQueueSend({
      member: currentMember(req)?.email ?? null,
      id: row.id,
      profileUrl: destination!,
      name: community && thread ? thread.handle : pstr("name"),
      draftJson: row.last_draft_json,
      metadata: {
        body,
        // The row's offer and the draft's angle, as a sent email records them.
        ...reviewedIntroMetadata(row.play_name, payload, draft),
        ...(thread
          ? { postUrl: thread.postUrl, threadId: thread.threadId, platform: thread.platform }
          : {}),
      },
    });
    return jsonResponse({ ok: true, ...result }, 200, req);
  } catch (err) {
    return jsonResponse({ error: (err as Error).message }, 409, req);
  }
}

/**
 * Every draft this row went through, newest first: what the founder
 * regenerated or rotated away from, and what was finally sent.
 */
export function queueDraftVersionsRoute(req: Request, params: Record<string, string>): Response {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  const versions = ledger.draftVersionsFor({ queueId: id }).map(toDraftVersionView);
  return jsonResponse({ versions }, 200, req);
}

/**
 * A send the guard refused: keep the reason on the reviewed draft and move
 * the row back to pending, so /queue shows why on every later read and the
 * founder can fix the row and resend. Never silently dropped.
 */
/**
 * Run a send's own write of its outcome only while the row still carries the
 * send's claim, checked in the same transaction: a sender that lost the row
 * leaves it, and its draft, to the one that took it. Returns whether it ran.
 */
function whileClaimed(
  ledger: ReturnType<typeof getLedger>,
  id: number,
  claimedAt: string | undefined,
  write: () => void,
): boolean {
  if (claimedAt === undefined) {
    write();
    return true;
  }
  return ledger.inTransaction(() => {
    if (ledger.getQueueRow(id)?.send_started_at !== claimedAt) return false;
    write();
    return true;
  });
}

function holdRefusedDraft(
  ledger: ReturnType<typeof getLedger>,
  input: {
    id: number;
    parsed: Partial<LastDraft>;
    subject: string;
    body: string;
    flags: string[];
    /** The send's own claim: only it is released. */
    claimedAt?: string;
  },
): void {
  const { id, parsed } = input;
  try {
    whileClaimed(ledger, id, input.claimedAt, () => holdDraft(ledger, input, parsed));
  } catch {
    // The refusal itself stands; only its persistence failed.
    ledger.clearQueueSendingMarker(id, input.claimedAt);
  }
}

function holdDraft(
  ledger: ReturnType<typeof getLedger>,
  input: { id: number; subject: string; body: string; flags: string[] },
  parsed: Partial<LastDraft>,
): void {
  const { id } = input;
  {
    ledger.setQueueDraft({
      id,
      draft: {
        subject: input.subject,
        body: input.body,
        flags: input.flags,
        sent: false,
        receiptIds: Array.isArray(parsed.receiptIds) ? parsed.receiptIds : [],
        dryRun: false,
        editedBy: typeof parsed.editedBy === "string" ? parsed.editedBy : null,
        ...(parsed.enrichmentFailed ? { enrichmentFailed: true } : {}),
        ...(parsed.angle ? { angle: parsed.angle } : {}),
        ...(parsed.voiceKey ? { voiceKey: parsed.voiceKey } : {}),
        ...(parsed.learningKey ? { learningKey: parsed.learningKey } : {}),
        ...(parsed.formatKey ? { formatKey: parsed.formatKey } : {}),
        ...(parsed.askKey ? { askKey: parsed.askKey } : {}),
        ...(typeof parsed.evidenceClause === "boolean"
          ? { evidenceClause: parsed.evidenceClause }
          : {}),
        ...(parsed.writer === "template" || parsed.writer === "model"
          ? { writer: parsed.writer }
          : {}),
        ...(typeof parsed.configKey === "string" ? { configKey: parsed.configKey } : {}),
      },
      sentBy: "human",
    });
    ledger.setQueueStatus({ id, status: "pending", decidedBy: "human" });
  }
}

/**
 * Send the row's already-reviewed draft VERBATIM (no LLM re-roll) via
 * `sendDraftedEmail`, then enroll the cadence and flip the row to `sent`.
 * Requires a clean (lint-flag-free), not-yet-sent draft. One written under
 * an older setup (`draftIsStale`) needs `{ confirmStale: true }` (409
 * `stale` otherwise).
 */
export async function sendDraftRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  // Optional body { confirmStale?: boolean }.
  let confirmStale = false;
  const text = await req.text().catch(() => "");
  if (text.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return jsonResponse({ error: "body must be JSON" }, 400, req);
    }
    const value = (body as { confirmStale?: unknown } | null)?.confirmStale;
    if (value !== undefined && typeof value !== "boolean") {
      return jsonResponse({ error: "confirmStale must be a boolean" }, 400, req);
    }
    confirmStale = value === true;
  }
  // Server is draining for shutdown: don't start a new send.
  if (isDraining()) {
    return jsonResponse({ error: "server restarting — retry in a moment" }, 503, req);
  }
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  if (channelOf(row.channel) === "call") return jsonResponse({ error: FIRST_CALL_ROW }, 400, req);
  if (firstTouchSender(channelOf(row.channel)) !== "api" || row.play_name === "community-reply") {
    return jsonResponse(
      { error: "This channel is posted by hand; use Open thread, Copy reply and Mark posted." },
      400,
      req,
    );
  }
  if (row.status === "sent") return jsonResponse({ error: "row already sent" }, 400, req);
  if (row.status !== "approved") {
    return jsonResponse({ error: `row is ${row.status}; approve it before sending` }, 409, req);
  }
  if (!row.last_draft_json) {
    return jsonResponse({ error: "no draft to send — regenerate a draft first" }, 400, req);
  }

  let parsed: Partial<LastDraft>;
  try {
    parsed = JSON.parse(row.last_draft_json) as Partial<LastDraft>;
  } catch {
    return jsonResponse({ error: "stored draft is not valid JSON" }, 400, req);
  }
  const subject = typeof parsed.subject === "string" ? parsed.subject : "";
  const body = typeof parsed.body === "string" ? parsed.body : "";
  const flags = Array.isArray(parsed.flags) ? parsed.flags : [];
  if (!subject || !body) {
    return jsonResponse({ error: "stored draft is empty — regenerate first" }, 400, req);
  }
  // Soft review flags are founder-overridable here. This IS the
  // review-then-send step. Only blocking flags refuse a manual send.
  if (blockingFlags(flags).length > 0) {
    return jsonResponse(
      { error: "draft has lint flags — regenerate to clear them before sending" },
      400,
      req,
    );
  }
  if (parsed.sent === true) return jsonResponse({ error: "draft already sent" }, 400, req);
  // Written under another config than today's: the founder confirms, or
  // regenerates. A known connection sends no text, whatever the draft says.
  if (!confirmStale && !sendsNoText(row, parsed) && draftIsStale(parsed, queueRowDraftKey(row))) {
    return jsonResponse(
      { error: `${STALE_DRAFT_FLAG}: ${STALE_DRAFT_REASON}`, stale: true },
      409,
      req,
    );
  }

  // Atomic claim of the sending marker. Past `SEND_STALE_MS` a fresh click can
  // reclaim it. Cleared on success by setQueueStatus('sent'); explicitly in the
  // catch on failure.
  // Every release below is of this claim only: a later sender's stays theirs,
  // and the provider is called only while this claim still holds the row.
  const claimedAt = new Date().toISOString();
  const sendClaim = { ledger: ledger.ledgerFile(), queueId: id, marker: claimedAt };
  const ownsSend = (): boolean => ledger.getQueueRow(id)?.send_started_at === claimedAt;
  const claimed = ledger.claimQueueSendingMarker({
    id,
    startedAtIso: claimedAt,
    staleCutoffIso: new Date(Date.now() - SEND_STALE_MS).toISOString(),
  });
  if (!claimed) {
    return jsonResponse(
      { error: "already sending — wait for the in-flight send to complete" },
      409,
      req,
    );
  }
  // The claim itself requires status='approved'. Re-read so an expiry that
  // raced immediately after the claim is observed before provider dispatch.
  // Everything below judges and sends the row as read before the claim, so
  // that must still be the row; nothing patches it while the claim holds.
  const claimedRow = ledger.getQueueRow(id);
  if (
    claimedRow?.status !== "approved" ||
    claimedRow.payload_json !== row.payload_json ||
    claimedRow.last_draft_json !== row.last_draft_json ||
    claimedRow.channel !== row.channel
  ) {
    ledger.clearQueueSendingMarker(id, claimedAt);
    return jsonResponse({ error: "row changed while sending; refresh and retry" }, 409, req);
  }

  let payload: Record<string, unknown> = {};
  try {
    const p = JSON.parse(row.payload_json);
    if (p && typeof p === "object") payload = p as Record<string, unknown>;
  } catch {
    // fall through: handled by the missing-email check below
  }
  // LinkedIn row: the reviewed note goes out verbatim as a connection request
  // through OneShot's invite route, from the account's owning workspace.
  if (channelOf(row.channel) === "linkedin") {
    const account = linkedInOutreachAccount();
    if (!account) {
      ledger.clearQueueSendingMarker(id, claimedAt);
      return jsonResponse({ error: "connect LinkedIn on /setup before sending invites" }, 409, req);
    }
    // Read again at send: someone a recent profile read shows as connected
    // gets no request, whatever the draft was.
    const connection = knownConnection(linkedInProfileOf(payload));
    if (connection || parsed.knownConnection) {
      return sendKnownConnectionRow(req, {
        id,
        row,
        parsed,
        payload,
        account,
        connection,
        claimedAt,
      });
    }
    try {
      const out = await withSendFence(
        sendClaim,
        () =>
          sendLinkedInInvite({
            row: {
              id,
              playName: row.play_name,
              payload,
              notes: row.notes,
              ...(row.country ? { country: row.country } : {}),
              ...(row.country_source ? { countrySource: row.country_source } : {}),
            },
            note: body,
            sender: {
              accountId: account.accountId,
              workspace: account.workspace,
              call: (operation) => callLinkedIn(account.workspace, operation),
            },
            workspace: currentWorkspaceName(),
            evidenceClause:
              typeof parsed.evidenceClause === "boolean" ? parsed.evidenceClause : undefined,
          }),
        ownsSend,
      );
      if (!out.sent) {
        if (out.guard) {
          holdRefusedDraft(ledger, { id, parsed, subject, body, flags: out.flags, claimedAt });
        } else {
          ledger.clearQueueSendingMarker(id, claimedAt);
        }
        return jsonResponse({ error: out.flags.join("; "), flags: out.flags }, 409, req);
      }
      try {
        ledger.setQueueProspectId(id, out.prospectId);
      } catch {
        // best-effort backfill. The invite is already recorded
      }
      ledger.setQueueStatus({
        id,
        status: "sent",
        decidedBy: "human",
        member: currentMember(req)?.email ?? null,
      });
      try {
        ledger.closeQueueDraftVersion(id, "sent");
      } catch {
        // older ledgers / test doubles without draft versions
      }
      return jsonResponse(
        {
          ok: true,
          prospectId: out.prospectId,
          invitationId: out.invitationId,
          status: out.status,
        },
        200,
        req,
      );
    } catch (err) {
      ledger.clearQueueSendingMarker(id, claimedAt);
      const message = (err as Error).message ?? "LinkedIn invite failed";
      if (err instanceof SendClaimLostError) return jsonResponse({ error: message }, 409, req);
      return jsonResponse({ error: message }, isSendDeferred(err) ? 429 : 502, req);
    }
  }

  const str = (k: string): string | null => (typeof payload[k] === "string" ? payload[k] : null);
  const email = str("email")?.trim() || str("founderEmail")?.trim();
  if (!email) return jsonResponse({ error: "row has no recipient email" }, 400, req);

  // Exactly one telemetry event per send attempt; declared after pre-send
  // validation so bad-request returns don't count as executions.
  const t0 = performance.now();
  const done = (outcome: TelemetryOutcome, res: Response): Response => {
    void reportServerExecution("server.queue.send", {
      outcome,
      durationMs: performance.now() - t0,
    });
    return res;
  };

  // sendDraftedEmail pushes dedup outcomes here: distinguishes a deliberate
  // skip from a genuine send failure below.
  const sendFlags: string[] = [];
  let result: Awaited<ReturnType<typeof sendDraftedEmail>>;
  try {
    result = await withSendFence(
      sendClaim,
      () =>
        sendDraftedEmail({
          playName: row.play_name,
          to: email,
          draft: { subject, body },
          flags: sendFlags,
          ...queueFirstTouchFields(row, payload, email, parsed),
          dryRun: false,
          // This route IS the review-then-send override for `contacted-elsewhere`.
          allowContactedElsewhere: true,
          // Not for a weak offer: the founder releases that on the offer itself.
          ...(weakOfferHold(row.play_name, payload) ? { weakOffer: true } : {}),
          // Nor for an address at none of their companies: released on the row.
          ...(emailMismatchHold(payload) ? { emailMismatch: true } : {}),
          ...(titleCompanyHold(payload) ? { titleConflict: true } : {}),
        }),
      ownsSend,
    );
  } catch (err) {
    // Release the marker so a retry needn't wait for the cold-boot sweep.
    try {
      ledger.clearQueueSendingMarker(id, claimedAt);
    } catch {
      /* sweeper safety net */
    }
    // Another sender took the row over while this one was preparing: nothing went out.
    if (err instanceof SendClaimLostError) {
      return done("ok", jsonResponse({ error: err.message }, 409, req));
    }
    // Daily caps exhausted, not a failure; row stays approved.
    if (isSendDeferred(err)) {
      return done("ok", jsonResponse({ error: (err as Error).message, deferred: true }, 429, req));
    }
    // A race with a touch recorded mid-send is a hold, not a failure.
    if (isRecentlyContacted(err)) {
      return done("ok", jsonResponse({ error: (err as Error).message, held: true }, 409, req));
    }
    // The 400 body carries only the SDK's generic message; log the status +
    // response body so the real reason is recoverable.
    logTargetError({ playName: row.play_name, to: email, err });
    return done(
      "error",
      jsonResponse({ error: (err as Error).message ?? "send failed" }, 400, req),
    );
  }
  if (!result.sent) {
    // The refusal is recorded under this send's claim, which it keeps until then.
    const release = (): void => {
      try {
        ledger.clearQueueSendingMarker(id, claimedAt);
      } catch {
        /* sweeper safety net */
      }
    };
    // Deliberate dedup skip: mark the row rejected with the reason so it
    // leaves the actionable queue instead of inviting endless re-clicks.
    const dedup = sendFlags.find((f) => f === "already-contacted" || f === "already-enrolled");
    if (dedup) {
      const reason =
        dedup === "already-contacted"
          ? "already contacted via another play"
          : "already sent this play";
      whileClaimed(ledger, id, claimedAt, () =>
        ledger.setQueueStatus({ id, status: "rejected", notes: `auto: ${reason} — not re-sent` }),
      );
      release();
      return done(
        "ok",
        jsonResponse({ error: `${reason} — not re-sent`, skipped: true, reason: dedup }, 409, req),
      );
    }
    if (sendFlags.includes(LIVE_ELSEWHERE_FLAG)) {
      // Not a reject: the hold lasts while the other workspace's sequence
      // does. The flag stays on the draft and the row goes back to pending,
      // as for an invite the guard refused; a later Send checks again.
      const live = liveCadenceElsewhere({ email, linkedinUrl: str("linkedinUrl") });
      holdRefusedDraft(ledger, {
        id,
        claimedAt,
        parsed,
        subject,
        body,
        flags: [...flags.filter((f) => f !== LIVE_ELSEWHERE_FLAG), LIVE_ELSEWHERE_FLAG],
      });
      release();
      return done(
        "ok",
        jsonResponse(
          {
            error: `Send held: this person is ${live ? describeLiveCadence(live) : "in a live sequence in another workspace"}. It can go once that sequence has ended.`,
            held: true,
            reason: LIVE_ELSEWHERE_FLAG,
          },
          409,
          req,
        ),
      );
    }
    if (sendFlags.includes(SKIPPED_COUNTRY_FLAG)) {
      const colCountry = parseCountryEntry(row.country);
      const country = colCountry ?? resolveCountryFromPayload(payload).country;
      holdRefusedDraft(ledger, {
        id,
        claimedAt,
        parsed,
        subject,
        body,
        flags: [...flags.filter((f) => f !== SKIPPED_COUNTRY_FLAG), SKIPPED_COUNTRY_FLAG],
      });
      release();
      return done(
        "ok",
        jsonResponse(
          {
            error: `Send held: ${country ? describeSkippedCountry(country) : "this person's country is on the workspace's skip list"}.`,
            held: true,
            reason: SKIPPED_COUNTRY_FLAG,
          },
          409,
          req,
        ),
      );
    }
    if (sendFlags.includes("off-icp")) {
      const hold = emailFitHold(payload);
      release();
      return done(
        "ok",
        jsonResponse(
          {
            error: `Send held for fit review: ${hold?.reason ?? "Saved assessment says this person does not fit the target customer profile."} Review their fit before sending; regenerating the draft will not clear this hold.`,
            held: true,
            reason: "off-icp",
          },
          409,
          req,
        ),
      );
    }
    if (sendFlags.includes(EMAIL_MISMATCH_FLAG)) {
      release();
      return done(
        "ok",
        jsonResponse(
          {
            error: `Send held: ${emailMismatchSendHold(payload)?.reason ?? "the address matches none of their current companies."} Regenerating the draft will not clear this hold.`,
            held: true,
            reason: EMAIL_MISMATCH_FLAG,
          },
          409,
          req,
        ),
      );
    }
    if (sendFlags.includes(TITLE_COMPANY_FLAG)) {
      release();
      return done(
        "ok",
        jsonResponse(
          {
            error: `Send held: ${titleConflictSendHold(payload)?.reason ?? "their title names another employer."} Regenerating the draft will not clear this hold.`,
            held: true,
            reason: TITLE_COMPANY_FLAG,
          },
          409,
          req,
        ),
      );
    }
    if (sendFlags.includes(WEAK_OFFER_FLAG)) {
      release();
      return done(
        "ok",
        jsonResponse(
          {
            error: `Send held for a weak offer: ${WEAK_OFFER_HOLD_REASON} Regenerating the draft will not clear this hold.`,
            held: true,
            reason: WEAK_OFFER_FLAG,
          },
          409,
          req,
        ),
      );
    }
    release();
    return done("error", jsonResponse({ error: "send did not complete" }, 500, req));
  }

  const prospect = ledger.findProspectByEmail(email);
  if (prospect) {
    // The sequence starts with the offer this draft opened with, linked to the row.
    const offer = offerOf(payload);
    enrollInCadence({
      prospectId: prospect.id,
      playName: row.play_name,
      queueSource: row.source,
      queueId: id,
      ...(offer ? { offer, offerCandidates: offerCandidatesOf(payload) } : {}),
    });
    // Link the row to the person, as the LinkedIn branch above and the drain do.
    try {
      ledger.setQueueProspectId(id, prospect.id);
    } catch {
      // best-effort backfill. The send is already recorded
    }
  }
  // The human read this draft and clicked Send. A per-row judgment.
  ledger.setQueueStatus({
    id,
    status: "sent",
    decidedBy: "human",
    member: currentMember(req)?.email ?? null,
  });
  ledger.setQueueDraft({
    id,
    draft: {
      subject,
      body,
      flags: [],
      sent: true,
      receiptIds: result.receiptIds,
      dryRun: false,
      editedBy: typeof parsed.editedBy === "string" ? parsed.editedBy : null,
      ...(parseDraftAngle(parsed.angle) ? { angle: parseDraftAngle(parsed.angle)! } : {}),
      ...(typeof parsed.askKey === "string" && parsed.askKey ? { askKey: parsed.askKey } : {}),
    },
    sentBy: "human",
  });

  return done("ok", jsonResponse({ sent: true, receiptIds: result.receiptIds }, 200, req));
}

/**
 * The send of a LinkedIn row for a known connection: no request goes out. With
 * a recent profile read that shows the connection, it is recorded in place of
 * the invite (same guard, same claim) and the first message comes up on
 * /cadences, due now. A row drafted as a connection whose read no longer says
 * so gets its connection request drafted and goes back for review: a note is
 * never sent unseen. Called holding the row's sending marker.
 */
async function sendKnownConnectionRow(
  req: Request,
  input: {
    id: number;
    row: QueueRow;
    parsed: Partial<LastDraft>;
    payload: Record<string, unknown>;
    account: { accountId: string; workspace: string };
    connection: KnownConnection | null;
    /** The send's own claim: only it is released. */
    claimedAt: string;
  },
): Promise<Response> {
  const ledger = getLedger();
  const { id, row, parsed, claimedAt } = input;
  const firstTouch = {
    id,
    playName: row.play_name,
    payload: input.payload,
    notes: row.notes,
    ...(row.country ? { country: row.country } : {}),
    ...(row.country_source ? { countrySource: row.country_source } : {}),
  };
  try {
    if (!input.connection) {
      // Read before the note is drafted: a setup saved meanwhile leaves it stale.
      const configKey = queueRowDraftKey(row);
      const note = await draftLinkedInNote(firstTouch);
      const kept = whileClaimed(ledger, id, claimedAt, () => {
        ledger.setQueueDraft({
          id,
          draft: {
            subject: note.subject,
            body: note.body,
            flags: note.flags,
            sent: false,
            receiptIds: [],
            dryRun: true,
            ...(note.voiceKey ? { voiceKey: note.voiceKey } : {}),
            ...(note.learningKey ? { learningKey: note.learningKey } : {}),
            ...(note.evidenceClause !== undefined ? { evidenceClause: note.evidenceClause } : {}),
            ...(note.writer ? { writer: note.writer } : {}),
            configKey,
          },
          discardReason: "redraft",
        });
        ledger.setQueueStatus({ id, status: "pending", decidedBy: "machine" });
      });
      if (!kept) {
        return jsonResponse(
          { error: "another sender took this row over; nothing was sent from here" },
          409,
          req,
        );
      }
      return jsonResponse(
        {
          error:
            "no recent profile read shows them as connected: a connection request was drafted for review",
        },
        409,
        req,
      );
    }
    const out = recordKnownConnection({
      row: firstTouch,
      connection: input.connection,
      sender: input.account,
      workspace: currentWorkspaceName(),
    });
    if (!out.sent) {
      if (out.guard) {
        // As for an invite: the reason stays on the draft and the row goes
        // back to pending, so /queue shows why.
        ledger.setQueueDraft({
          id,
          draft: {
            subject: typeof parsed.subject === "string" ? parsed.subject : "",
            body: typeof parsed.body === "string" ? parsed.body : "",
            flags: out.flags,
            sent: false,
            receiptIds: [],
            dryRun: false,
            editedBy: typeof parsed.editedBy === "string" ? parsed.editedBy : null,
            ...(parsed.knownConnection ? { knownConnection: parsed.knownConnection } : {}),
          },
          sentBy: "human",
        });
        ledger.setQueueStatus({ id, status: "pending", decidedBy: "human" });
      } else {
        ledger.clearQueueSendingMarker(id, claimedAt);
      }
      return jsonResponse({ error: out.flags.join("; "), flags: out.flags }, 409, req);
    }
    try {
      ledger.setQueueProspectId(id, out.prospectId);
    } catch {
      // best-effort backfill. The connection is already recorded
    }
    try {
      // The row keeps what happened, whatever the draft was (a reviewed note
      // for someone now read as connected): /queue then offers no withdraw.
      // Stored as unattended: no text went out, so it is no writing evidence.
      ledger.setQueueDraft({
        id,
        draft: {
          ...knownConnectionDraft(input.connection),
          sent: true,
          receiptIds: [],
          dryRun: false,
        },
        sentBy: "machine",
      });
    } catch {
      // The connection is recorded either way; the draft is only its label.
    }
    ledger.setQueueStatus({
      id,
      status: "sent",
      decidedBy: "human",
      member: currentMember(req)?.email ?? null,
    });
    return jsonResponse({ ok: true, prospectId: out.prospectId, status: out.status }, 200, req);
  } catch (err) {
    ledger.clearQueueSendingMarker(id, claimedAt);
    return jsonResponse({ error: (err as Error).message ?? "LinkedIn send failed" }, 502, req);
  }
}

/**
 * Withdraw the LinkedIn invite a sent row went out with, through OneShot's
 * withdraw route. Recorded as its own `withdrawn` event on the invite's step; the original
 * send stays in the history. Never disconnects an accepted connection:
 * OneShot answers `not_pending` for those.
 */
export async function withdrawInviteRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  if (channelOf(row.channel) !== "linkedin") {
    return jsonResponse({ error: "only a LinkedIn row has an invite to withdraw" }, 400, req);
  }
  if (row.status !== "sent" || row.prospect_id == null) {
    return jsonResponse({ error: "this row's invite hasn't been sent" }, 400, req);
  }
  // The newest sent invite is the live one (a person can be invited again
  // after a withdrawal); it's withdrawn only if a withdrawal follows it.
  const invite = liveInviteFromEvents(
    ledger.listLinkedInInviteEvents(row.prospect_id, row.play_name),
  );
  // An invite recorded with another row's id: a later row invited the person
  // again, and this row's own invite is gone.
  if (invite?.queueId != null && invite.queueId !== id) {
    return jsonResponse({ error: "a later invite replaced this row's" }, 409, req);
  }
  if (invite?.withdrawn) {
    return jsonResponse({ error: "invite already withdrawn" }, 409, req);
  }
  const invitationId = invite?.invitationId ?? null;
  const sentBy = invite?.sentBy ?? null;
  if (!invitationId) {
    return jsonResponse({ error: "no OneShot invitation id recorded for this row" }, 409, req);
  }
  // The account that sent the invite; invites recorded before that was
  // stored fall back to the current outreach account.
  const account = sentBy ?? linkedInOutreachAccount();
  if (!account) {
    return jsonResponse({ error: "connect LinkedIn on /setup to withdraw invites" }, 409, req);
  }
  // A failed withdrawal job is replayed under its own key: Withdraw again
  // goes under a new one.
  const withdrawKey = ledger.linkedInSendAttempts.key(
    `gtm:${currentWorkspaceName()}:queue:${id}:withdraw:${invitationId}`,
  );
  try {
    const result = await withdrawLinkedInInvite(
      (operation) => callLinkedIn(account.workspace, operation),
      {
        kind: "withdraw",
        accountId: account.accountId,
        invitationId,
        idempotencyKey: withdrawKey,
        playName: row.play_name,
      },
    );
    // not_pending means the invite was accepted or is otherwise gone. Nothing
    // was withdrawn, so nothing is recorded.
    if (!isWithdrawnStatus(result.status)) {
      return jsonResponse(
        { error: `the invite is no longer pending (${result.status ?? "unknown"})` },
        409,
        req,
      );
    }
    ledger.recordLinkedInInviteEvent({
      prospectId: row.prospect_id,
      playName: row.play_name,
      stepIndex: invite?.event.step_index ?? 0,
      status: "withdrawn",
      metadata: { invitationId, withdrawStatus: result.status ?? null, withdrawnBy: "manual" },
    });
    // Nothing is left to wait for: stop the cadence and close the invite. A
    // send in flight or no active cadence leaves the cadence as it is; the
    // withdrawal is recorded either way, so the answer is still 200.
    endLinkedInInvite({
      prospectId: row.prospect_id,
      playName: row.play_name,
      invite,
      note: "LinkedIn invite withdrawn by hand",
      holdingSendingMarker: false,
    });
    return jsonResponse({ ok: true, status: result.status ?? null }, 200, req);
  } catch (err) {
    ledger.linkedInSendAttempts.noteFailed(withdrawKey, err);
    return jsonResponse({ error: (err as Error).message ?? "withdraw failed" }, 502, req);
  }
}

/**
 * POST /api/queue/:id/audience `{audience: id | null}`: put a pending row in
 * another of the workspace's audiences, or in none. Its offer, draft and fit
 * verdict were about the old one, so they go in the same write; the caller
 * regenerates, and the member's pick stands in for the verdict. An approved row is refused: its approval was for that text.
 */
export async function setQueueAudienceRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  let audience: unknown;
  try {
    audience = ((await req.json()) as { audience?: unknown } | null)?.audience;
  } catch {
    audience = undefined;
  }
  if (audience !== null && typeof audience !== "string") {
    return jsonResponse({ error: "body must be {audience: id or null}" }, 400, req);
  }
  if (audience !== null && !audiencesOf(loadConfig()).some((a) => a.id === audience)) {
    return jsonResponse({ error: `no audience ${audience} in this workspace` }, 400, req);
  }
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  if (row.status !== "pending") {
    return jsonResponse({ error: "only a pending row can change audience" }, 409, req);
  }
  if (queueRowAudience(row) === audience) return jsonResponse({ ok: true, audience }, 200, req);
  const moved = ledger.patchLiveQueuePayload({
    id,
    patch: {
      audience,
      audienceEvidence: null,
      offer: null,
      offerCandidates: null,
      offerSkip: null,
      icpVerdict: null,
      icpVerdictReason: null,
      fitReason: null,
      fitReasonSource: null,
    },
    expectReview: { status: "pending" },
    discardDraft: true,
  });
  return moved
    ? jsonResponse({ ok: true, audience }, 200, req)
    : jsonResponse({ error: "row changed meanwhile; refresh and try again" }, 409, req);
}

/**
 * Move an unsent row to another outreach channel it has an address for. The
 * old draft is dropped; Regenerate writes one for the new channel. `call`
 * (the founder's call as the first touch) needs calls on and a phone on the
 * row; an approved row is then listed on the Calls page, and nothing is
 * drafted or sent for it.
 */
export async function setQueueChannelRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  let body: { channel?: unknown };
  try {
    body = (await req.json()) as { channel?: unknown };
  } catch {
    return jsonResponse({ error: "body must be {channel}" }, 400, req);
  }
  if (!isOutreachChannel(body.channel)) {
    return jsonResponse({ error: "channel must be email, linkedin, x or call" }, 400, req);
  }
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  let payload: Record<string, unknown> = {};
  try {
    const p = JSON.parse(row.payload_json);
    if (p && typeof p === "object") payload = p as Record<string, unknown>;
  } catch {
    // no addresses → refused below
  }
  if (
    row.play_name === "community-reply" &&
    (!communityThread(payload) || body.channel !== payload.platform)
  )
    return jsonResponse({ error: "Community replies stay on their source platform" }, 400, req);
  if (isCommunityPlatform(body.channel) && row.play_name !== "community-reply")
    return jsonResponse({ error: "Public replies require the community-reply play" }, 400, req);
  // A call needs the dialler on and a number to dial.
  const noCall = body.channel === "call" ? firstCallRefusal(payload) : null;
  if (noCall) return jsonResponse({ error: noCall }, 400, req);
  if (!channelAddresses(payload).includes(body.channel)) {
    return jsonResponse({ error: `this person has no ${body.channel} address` }, 400, req);
  }
  const decided = rowChannelFor(row.play_name, payload);
  if (decided && body.channel !== decided) {
    return jsonResponse(
      {
        error: `${row.play_name} rows go by email when the row has one, else as an X DM — this row stays on ${decided}`,
      },
      400,
      req,
    );
  }
  const channel = body.channel;
  let switched: ReturnType<typeof ledger.setQueueChannel>;
  try {
    // An approved row put on the call channel is a first call from then on:
    // the move and its prospect land together, or the row stays where it was.
    switched = ledger.inTransaction(() => {
      const moved = ledger.setQueueChannel(id, channel);
      if (moved === "changed" && channel === "call") linkFirstCallProspect(id);
      return moved;
    });
  } catch (err) {
    if (!(err instanceof FirstCallLinkError)) throw err;
    return jsonResponse({ error: err.message }, 400, req);
  }
  if (switched === "sent") return jsonResponse({ error: "row already sent" }, 409, req);
  if (switched === "busy") {
    return jsonResponse(
      { error: "row is being drained or sent — try again in a few minutes" },
      409,
      req,
    );
  }
  return jsonResponse({ ok: true, channel: body.channel }, 200, req);
}
