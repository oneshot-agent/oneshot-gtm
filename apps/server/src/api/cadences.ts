import {
  canonicalLinkedInProfileKey,
  CONTACT_TOUCH_WINDOW_MS,
  countriesOf,
  currentWorkspaceName,
  getLedger,
  isDraining,
  linkedInInviteTimeoutDays,
  loadConfig,
  logEvent,
  recentTouchElsewhere,
  senderHoldChecker,
  selectedLinkedInConversationIndex,
  type CadencePlanStep,
} from "@oneshot-gtm/core";
import {
  awayNote,
  CALL_STEP_NOT_SENT,
  PREVIEW_STEP_MOVED,
  callStepIsNext,
  cadenceDraftIsStale,
  cadenceHold,
  cadenceSenderHold,
  cadenceSequence,
  connectionVoided,
  draftConfigKeyer,
  getPriorStepsBulk,
  linkedInWaitingSince,
  liveLinkedInInvite,
  nextStepInfo,
  playFollowupCount,
  previewCadenceStep,
  previewCadenceStepBatch,
  sendCadenceStep,
  sendCadenceStepBatch,
  skipDirectMailStep,
  STALE_DRAFT_FLAG,
  STALE_DRAFT_REASON,
  type BatchItem,
  type LoadedCadence,
  type PriorStepRow,
  cadenceStepAttempted,
  cadenceTitleConflict,
  type EmployerConfirmation,
  employerRefusal,
  titleConflictNote,
} from "@oneshot-gtm/plays";
import { countryRank, requestsByRank } from "@oneshot-gtm/shared-types";
import type {
  CadenceHeldElsewhere,
  CadenceCounts,
  CadenceNextStepDraft,
  CadenceSenderHold,
  CadenceEndReason,
  CadenceStatus,
  CadenceStopReason,
  CadenceView,
  CadencesResult,
  DraftAngleChoice,
  SendDeliveryView,
} from "@oneshot-gtm/shared-types";
import { jsonResponse } from "../server.ts";
import { callLinkedIn } from "../linkedin-client.ts";
import { toDraftVersionView } from "./_draft-versions.ts";
import { cadenceOfferFor } from "./cadence-offer.ts";
import { sendsToday } from "./_capacity.ts";
import { reportServerExecution } from "../telemetry.ts";
import { cadenceAutoReasonOf } from "./_auto-reply-view.ts";

/**
 * In-flight cadence sends are tracked on the row's `sending_started_at`
 * column (claimed atomically before the background SDK send, cleared on
 * success by `advanceCadence`, on failure in the catch): DB-backed so it
 * survives restarts; the cold-boot sweeper recovers stranded rows. A fresh
 * Send click can reclaim a marker older than this cutoff.
 */
const MAX_SEND_AGE_MS = 5 * 60 * 1000;

type CadenceRow = ReturnType<ReturnType<typeof getLedger>["listAllCadences"]>[number];

type ConversationLookup = (person: {
  prospectId: number;
  linkedinUrl: string | null;
}) => string | null;

/** The date the invite behind a waiting LinkedIn step went out; null once accepted or on any read failure. */
function safeWaitingSince(
  row: CadenceRow,
  conversationLookup?: ConversationLookup | null,
): string | null {
  try {
    return linkedInWaitingSince({
      prospectId: row.prospect_id,
      playName: row.play_name,
      prospectLinkedinUrl: row.prospect_linkedin_url,
      conversationLookup,
    });
  } catch {
    return null;
  }
}

/**
 * A LinkedIn message step (not the connection request itself) is waiting
 * while its invite has not been accepted: the date the invite went out, else
 * null.
 */
function waitingSinceFor(
  row: CadenceRow,
  next: ReturnType<typeof nextStepInfo> | undefined,
  conversationLookup?: ConversationLookup | null,
): string | null {
  const step =
    next === undefined ? nextStepInfo(row.play_name, row.current_step, row.prospect_id) : next;
  return row.status === "active" &&
    step?.channel === "linkedin" &&
    step.stepId !== "linkedin:invite"
    ? safeWaitingSince(row, conversationLookup)
    : null;
}

/** A cadence's key in the page's bulk reads: prospect, then play. */
function cadenceKey(row: Pick<CadenceRow, "prospect_id" | "play_name">): string {
  return `${row.prospect_id}|${row.play_name}`;
}

/**
 * What the page read for every cadence at once, so a row's view reads none
 * of it again: the sent steps, the intro's queue payload, and (`plans` null
 * when the bulk read failed: each row then reads its own) the saved plans
 * and the config its sequence is built from.
 */
interface PageReads {
  priorByKey: Map<string, PriorStepRow[]>;
  payloadByKey: Map<string, Record<string, unknown>>;
  plans: Map<string, CadencePlanStep[]> | null;
  cfg: LoadedCadence["cfg"];
  /** Today's draft config key per surface and play (`draftConfigKey`); null when the config can't be read. */
  keyOf: ReturnType<typeof draftConfigKeyer> | null;
  /** Days an unaccepted invite stays out before it is withdrawn; null when the config can't be read. */
  inviteTimeoutDays: number | null;
  /** Lazy page-level LinkedIn conversation index so active LinkedIn cadences never scan all threads per row. */
  getConversationLookup: () => ConversationLookup | null;
  /** Memoized per-prospect delivery map so multiple cadences for one prospect share a single DB read. */
  deliveriesByProspect: Map<number, Map<string, SendDeliveryView>>;
  /** Memoized per-prospect mail address lookup. */
  mailAddressByProspect: Map<number, ReturnType<ReturnType<typeof getLedger>["getMailAddress"]>>;
  /** Memoized cross-workspace hold lookup by normalized email. */
  heldByEmail: Map<string, CadenceHeldElsewhere | null>;
  /** The mailboxes' capacity, read once; null when it can't be. */
  senderHoldOf: ReturnType<typeof senderHoldChecker> | null;
}

/** The day an invite sent on `sentOn` (YYYY-MM-DD) is withdrawn if not accepted. */
function inviteExpiresOn(sentOn: string | null, timeoutDays: number | null): string | null {
  if (sentOn === null || timeoutDays === null) return null;
  const sentMs = Date.parse(sentOn);
  if (!Number.isFinite(sentMs)) return null;
  return new Date(sentMs + timeoutDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

function toView(row: CadenceRow, page: PageReads): CadenceView {
  const { priorByKey, payloadByKey } = page;
  let nextStepDraft: CadenceNextStepDraft | null = null;
  if (row.next_step_draft_json) {
    try {
      const parsed = JSON.parse(row.next_step_draft_json) as CadenceNextStepDraft & {
        payload?: unknown;
      };
      // Strip `payload` from the wire view. Only the send route reads it.
      // The angle it carries is the one field the founder reviews by.
      const angle = draftAngleChoiceOf(parsed.payload);
      // Written under another config than today's: re-preview before it goes.
      const stale = page.keyOf !== null && cadenceDraftIsStale(parsed, row.play_name, page.keyOf);
      nextStepDraft = {
        subject: parsed.subject,
        body: parsed.body,
        flags: parsed.flags ?? [],
        draftedAt: parsed.draftedAt,
        ...(angle ? { angle } : {}),
        ...(stale ? { stale: true } : {}),
      };
    } catch {
      nextStepDraft = null;
    }
  }
  // The listed row and the page's plans: the sequence is built without
  // reading the cadence again.
  const loaded: LoadedCadence | undefined = page.plans
    ? {
        cadence: row,
        plan: page.plans.get(cadenceKey(row)) ?? null,
        ...(page.cfg ? { cfg: page.cfg } : {}),
      }
    : undefined;
  const next = nextStepInfo(row.play_name, row.current_step, row.prospect_id, loaded);
  const linkedinWaitingSince =
    row.status === "active" && next?.channel === "linkedin" && next.stepId !== "linkedin:invite"
      ? safeWaitingSince(row, page.getConversationLookup())
      : null;
  const followupCount = playFollowupCount(row.play_name, row.prospect_id, loaded);
  let deliveries = page.deliveriesByProspect.get(row.prospect_id);
  if (!deliveries) {
    try {
      deliveries = getLedger().sendDelivery.forProspectSteps(row.prospect_id);
    } catch {
      deliveries = new Map();
    }
    page.deliveriesByProspect.set(row.prospect_id, deliveries);
  }
  const priorSteps = (priorByKey.get(cadenceKey(row)) ?? []).map((s) => ({
    stepIndex: s.stepIndex,
    label: s.label,
    subject: s.subject,
    body: s.body,
    sentAt: s.sentAt,
    status: s.status,
    delivery: deliveries.get(`${row.play_name}|${s.stepIndex}`) ?? null,
  }));
  const mailDraft = getLedger().findDirectMail(
    row.prospect_id,
    row.play_name,
    row.enrolled_at,
    row.current_step + 1,
  );
  // The offer the follow-ups restate: only an active cadence has more to send.
  const offer = row.status === "active" ? cadenceOfferFor(row) : undefined;
  let businessAddress = page.mailAddressByProspect.get(row.prospect_id);
  if (businessAddress === undefined) {
    businessAddress = getLedger().getMailAddress(`prospect:${row.prospect_id}`);
    page.mailAddressByProspect.set(row.prospect_id, businessAddress);
  }
  const { first } = countriesOf(page.cfg ?? {});
  let heldElsewhere: CadenceHeldElsewhere | null = null;
  if (row.status === "active" && row.prospect_email) {
    const emailKey = row.prospect_email.trim().toLowerCase();
    if (page.heldByEmail.has(emailKey)) {
      heldElsewhere = page.heldByEmail.get(emailKey) ?? null;
    } else {
      heldElsewhere = heldElsewhereFor(row.prospect_email);
      page.heldByEmail.set(emailKey, heldElsewhere);
    }
  }
  return {
    nextStepChannel: mailDraft ? "direct_mail" : (next?.channel ?? null),
    businessAddress,
    mailDraftId: mailDraft?.id ?? null,
    prospectId: row.prospect_id,
    prospectEmail: row.prospect_email,
    prospectName: row.prospect_name,
    prospectCompany: row.prospect_company,
    prospectTitle: row.prospect_title,
    prospectLinkedinUrl:
      row.prospect_linkedin_url && canonicalLinkedInProfileKey(row.prospect_linkedin_url)
        ? row.prospect_linkedin_url.trim()
        : null,
    playName: row.play_name,
    status: row.status as CadenceStatus,
    currentStep: row.current_step,
    enrolledAt: row.enrolled_at,
    nextDueAt: row.next_due_at,
    lastPolledAt: row.last_polled_at,
    stopReason: row.stop_reason as CadenceEndReason | null,
    stopNote: row.stop_note,
    stoppedAt: row.stopped_at,
    replyChannel: row.reply_channel,
    replyAt: row.replied_at,
    nextStepDraft,
    nextStepId: mailDraft ? null : (next?.stepId ?? null),
    nextStepLabel: next?.label ?? null,
    nextStepIsBreakup: next?.isBreakup ?? false,
    ...(first.length > 0 &&
    row.status === "active" &&
    !mailDraft &&
    (next?.stepId === "linkedin:invite" ||
      (next?.channel === "linkedin" &&
        connectionVoided(liveLinkedInInvite(row.prospect_id, row.play_name))))
      ? {
          inviteCountryRank: countryRank(
            getLedger().savedCountry({ queueId: row.queue_id, prospectId: row.prospect_id }),
            first,
          ),
        }
      : {}),
    linkedinWaitingSince,
    linkedinInviteExpiresOn: inviteExpiresOn(linkedinWaitingSince, page.inviteTimeoutDays),
    followupCount,
    priorSteps,
    isSending: row.sending_started_at != null,
    lastSendError: row.last_send_error,
    lastSendErrorAt: row.last_send_error_at,
    heldElsewhere,
    senderHold: senderHoldFor(row, page.senderHoldOf, mailDraft ? "direct_mail" : next?.channel),
    queuePayload: payloadByKey.get(cadenceKey(row)) ?? null,
    ...(offer ? { offer } : {}),
    ...autoFieldsOf(row),
  };
}

/** The auto-reply badge fields: the reason, and an out-of-office hold while it is in force. */
function autoFieldsOf(
  row: CadenceRow,
): Pick<CadenceView, "autoReason" | "returnDate" | "heldUntil"> {
  const hold = row.status === "active" ? cadenceHold(row) : null;
  const reason = cadenceAutoReasonOf(row.hold_reason);
  // A past hold is history: the row reads as a plain active cadence again.
  if (reason === "out_of_office" && !hold)
    return { autoReason: null, returnDate: null, heldUntil: null };
  return {
    autoReason: reason,
    returnDate: hold ? hold.returnDate : null,
    heldUntil: hold ? hold.until : null,
  };
}

/**
 * The same cross-workspace check the cadence runner makes before a step
 * (`recentTouchElsewhere`), surfaced on the row so a held step reads as held
 * instead of overdue. Fails open (null) like the runner's read.
 */
function heldElsewhereFor(email: string | null): CadenceHeldElsewhere | null {
  if (!email) return null;
  const touch = recentTouchElsewhere(email);
  if (!touch) return null;
  const sentMs = new Date(touch.sent_at).getTime();
  if (!Number.isFinite(sentMs)) return null;
  return {
    workspace: touch.workspace,
    playName: touch.play_name,
    sentAt: touch.sent_at,
    until: new Date(sentMs + CONTACT_TOUCH_WINDOW_MS).toISOString(),
  };
}

function safeHoldChecker(): PageReads["senderHoldOf"] {
  try {
    return senderHoldChecker();
  } catch {
    return null;
  }
}

/**
 * The mailbox hold on a cadence's next email, read the way the runner reads
 * it. A cap used up today matters only to a step that is due; a paused
 * mailbox holds every one. Fails open (null): the runner still checks.
 */
function senderHoldFor(
  row: CadenceRow,
  holdOf: PageReads["senderHoldOf"],
  channel: Parameters<typeof cadenceSenderHold>[2],
): CadenceSenderHold | null {
  if (!holdOf || row.status !== "active") return null;
  try {
    const hold = cadenceSenderHold(row, holdOf, channel ?? null);
    if (!hold) return null;
    const due = row.next_due_at != null && Date.parse(row.next_due_at) <= Date.now();
    return hold.kind === "paused" || due ? { kind: hold.kind, reason: hold.reason } : null;
  } catch {
    return null;
  }
}

/** The same hold for one row a Send names, whose view is not built. */
function senderHoldForItem(
  item: BatchItem,
  holdOf: PageReads["senderHoldOf"],
): CadenceSenderHold | null {
  try {
    const row = getLedger().getCadence(item.prospectId, item.playName);
    if (!row || !holdOf) return null;
    if (
      getLedger().findDirectMail(
        row.prospect_id,
        row.play_name,
        row.enrolled_at,
        row.current_step + 1,
      )
    )
      return null;
    const hold = cadenceSenderHold(row, holdOf);
    return hold ? { kind: hold.kind, reason: hold.reason } : null;
  } catch {
    return null;
  }
}

/** Same canonical key `latestSentQueuePayloads` builds: play, then the lower-cased trimmed email. */
function payloadKey(playName: string, email: string | null): string {
  return `${playName}|${email?.trim().toLowerCase() ?? ""}`;
}

/**
 * The intro's queue payload (signal + fitReason) for each cadence's sheet
 * reminder (#599), keyed like `cadenceKey`: the row the cadence links
 * (`queue_id`), all in one read; a cadence with no link falls back to the
 * newest sent row of its play to its address, those in one more read.
 * Best-effort like the prior steps: a ledger that cannot answer leaves rows
 * without one, never without a page.
 */
function queuePayloadsFor(rows: ReadonlyArray<CadenceRow>): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  const ledger = getLedger();
  const linked = rows.filter((r) => r.queue_id != null);
  const unlinked = rows.filter((r) => r.queue_id == null);
  if (linked.length > 0) {
    try {
      const byId = ledger.getQueueRowsByIds(linked.map((r) => r.queue_id!));
      for (const r of linked) {
        const q = byId.get(r.queue_id!);
        if (!q) continue;
        try {
          const parsed: unknown = JSON.parse(q.payload_json);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            out.set(cadenceKey(r), parsed as Record<string, unknown>);
          }
        } catch {
          // an unparsable payload is no reminder; the row simply has none
        }
      }
    } catch {
      // no reminders for the linked rows
    }
  }
  if (unlinked.length > 0) {
    try {
      const byAddress = ledger.latestSentQueuePayloads(
        unlinked.map((r) => ({ playName: r.play_name, email: r.prospect_email })),
      );
      for (const r of unlinked) {
        const payload = byAddress.get(payloadKey(r.play_name, r.prospect_email));
        if (payload) out.set(cadenceKey(r), payload);
      }
    } catch {
      // no reminders for the unlinked rows
    }
  }
  return out;
}

/**
 * The views for a page of cadences. Everything a row needs from other rows
 * of the ledger is read for the page at once (#599): the sent steps, the
 * intro payloads, the saved plans. The offer comes from the listed row
 * itself (`offer_json`), so no row costs a query of its own for it.
 */
export function viewsForRows(rows: ReadonlyArray<CadenceRow>): CadenceView[] {
  const pairs = rows.map((r) => ({ prospectId: r.prospect_id, playName: r.play_name }));
  const priorByKey = getPriorStepsBulk(pairs);
  const payloadByKey = queuePayloadsFor(rows);
  let plans: Map<string, CadencePlanStep[]> | null;
  let cfg: LoadedCadence["cfg"];
  try {
    plans = getLedger().cadencePlansFor(rows);
    cfg = loadConfig();
  } catch {
    plans = null;
    cfg = undefined;
  }
  let keyOf: PageReads["keyOf"];
  try {
    keyOf = draftConfigKeyer(cfg ?? loadConfig());
  } catch {
    keyOf = null;
  }
  let inviteTimeoutDays: number | null;
  try {
    inviteTimeoutDays = linkedInInviteTimeoutDays();
  } catch {
    inviteTimeoutDays = null;
  }
  let conversationLookupBuilt = false;
  let conversationLookup: ConversationLookup | null = null;
  const getConversationLookup = (): ConversationLookup | null => {
    if (!conversationLookupBuilt) {
      conversationLookupBuilt = true;
      try {
        conversationLookup = selectedLinkedInConversationIndex(currentWorkspaceName());
      } catch {
        conversationLookup = null;
      }
    }
    return conversationLookup;
  };
  const page: PageReads = {
    priorByKey,
    payloadByKey,
    plans,
    cfg,
    keyOf,
    inviteTimeoutDays,
    getConversationLookup,
    deliveriesByProspect: new Map(),
    mailAddressByProspect: new Map(),
    heldByEmail: new Map(),
    senderHoldOf: safeHoldChecker(),
  };
  return rows.map((r) => toView(r, page));
}

export function listCadences(req: Request): Response {
  const url = new URL(req.url);
  const all = url.searchParams.get("all") === "1";
  // Optional `?sinceRun=N`. The /run → /cadences deep-link; filters to run
  // N's prospect set. Malformed run ids fall back to all-cadences.
  const sinceRunRaw = url.searchParams.get("sinceRun");
  const sinceRunId =
    sinceRunRaw && Number.isFinite(Number.parseInt(sinceRunRaw, 10))
      ? Number.parseInt(sinceRunRaw, 10)
      : null;
  const ledger = getLedger();
  // The active/all toggle only narrows the TABLE; the summary tiles must
  // reflect every status (else REPLIED reads 0 under the default filter).
  const allRows = ledger.listAllCadences();
  let countRows = allRows;
  let rows = all ? allRows : allRows.filter((r) => r.status === "active");
  if (sinceRunId != null) {
    const run = ledger.getRun(sinceRunId);
    // Unknown runId → zero rows (clearer than silently ignoring the filter).
    const wantedEmails = new Set(
      (run?.prospectEmails ?? []).map((e) => e.trim().toLowerCase()).filter((e) => e.length > 0),
    );
    const inRun = (r: { prospect_email: string | null }): boolean => {
      const email = r.prospect_email?.trim().toLowerCase();
      return email != null && wantedEmails.has(email);
    };
    rows = rows.filter(inRun);
    // Scope the tiles to the run too, so they describe the same filtered view.
    countRows = countRows.filter(inRun);
  }
  const cadences = requestsByRank(viewsForRows(rows), (c) => c.inviteCountryRank);
  // A row waiting on its invite's acceptance is not overdue: nothing can be
  // sent until the person accepts. Nor is one whose mailbox is paused. The
  // listed rows already know; any other (none unless a filter hid it) is
  // looked up.
  const listed = new Map(cadences.map((v) => [`${v.prospectId}|${v.playName}`, v]));
  let checker: PageReads["senderHoldOf"] | undefined;
  const holdOf = () => (checker === undefined ? (checker = safeHoldChecker()) : checker);
  const waiting = (r: CadenceRow): boolean => {
    const view = listed.get(cadenceKey(r));
    return view
      ? view.linkedinWaitingSince != null || view.senderHold?.kind === "paused"
      : waitingSinceFor(r, undefined) != null ||
          senderHoldForItem({ prospectId: r.prospect_id, playName: r.play_name }, holdOf())
            ?.kind === "paused";
  };
  const body: CadencesResult = { cadences, counts: tallyCounts(countRows, waiting) };
  const capacity = sendsToday();
  if (capacity) body.sendsToday = capacity;
  return jsonResponse(body, 200, req);
}

/**
 * Status breakdown for the summary tiles: `overdue` = active & past due, and
 * not waiting on an invite's acceptance or a paused mailbox. A cadence that
 * ended because its invite went unaccepted (`invite_timeout`) is counted apart
 * from `stopped`, which is the founder's stops.
 */
function tallyCounts(
  rows: ReadonlyArray<CadenceRow>,
  cannotSend: (row: CadenceRow) => boolean = () => false,
): CadenceCounts {
  const now = Date.now();
  const counts: CadenceCounts = {
    active: 0,
    replied: 0,
    breakup: 0,
    completed: 0,
    paused: 0,
    stopped: 0,
    inviteTimedOut: 0,
    bounced: 0,
    overdue: 0,
  };
  for (const r of rows) {
    if (r.status === "stopped" && r.stop_reason === "invite_timeout") {
      counts.inviteTimedOut++;
      continue;
    }
    if (
      r.status === "active" ||
      r.status === "replied" ||
      r.status === "breakup" ||
      r.status === "completed" ||
      r.status === "paused" ||
      r.status === "stopped" ||
      r.status === "bounced"
    ) {
      counts[r.status]++;
      if (
        r.status === "active" &&
        r.next_due_at &&
        new Date(r.next_due_at).getTime() <= now &&
        !cannotSend(r)
      ) {
        counts.overdue++;
      }
    }
  }
  return counts;
}

export function getCadence(req: Request, params: Record<string, string>): Response {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  const ledger = getLedger();
  const all = ledger.listCadencesForProspect(id);
  if (all.length === 0) return jsonResponse({ error: "no cadences for prospect" }, 404, req);
  return jsonResponse({ cadences: viewsForRows(all) }, 200, req);
}

const STOP_REASONS = new Set<CadenceStopReason>([
  "bad_timing",
  "other",
  "not_a_fit",
  "do_not_contact",
]);

export async function stopCadence(req: Request, params: Record<string, string>): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  const url = new URL(req.url);
  const playName = url.searchParams.get("play");
  if (!playName) return jsonResponse({ error: "play query param required" }, 400, req);
  let body: { reason?: unknown; note?: unknown } = {};
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: "JSON object body required" }, 400, req);
    }
    body = parsed as { reason?: unknown; note?: unknown };
  } catch {
    return jsonResponse({ error: "JSON body required" }, 400, req);
  }
  if (typeof body.reason !== "string" || !STOP_REASONS.has(body.reason as CadenceStopReason)) {
    return jsonResponse({ error: "valid stop reason required" }, 400, req);
  }
  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (body.reason === "other" && !note) {
    return jsonResponse({ error: "note required for other" }, 400, req);
  }
  if (note.length > 500)
    return jsonResponse({ error: "note must be 500 characters or less" }, 400, req);
  const ledger = getLedger();
  const cadence = ledger.getCadence(id, playName);
  if (!cadence) return jsonResponse({ error: "cadence not found" }, 404, req);
  if (cadence.status !== "active") {
    return jsonResponse({ error: `cadence is already ${cadence.status}` }, 409, req);
  }
  if (cadence.sending_started_at) {
    return jsonResponse(
      { error: "cadence send is already in flight; wait for it to finish" },
      409,
      req,
    );
  }
  const stopped = ledger.stopCadence({
    prospectId: id,
    playName,
    reason: body.reason as CadenceStopReason,
    ...(note ? { note } : {}),
  });
  if (!stopped)
    return jsonResponse({ error: "cadence changed while stopping; refresh and retry" }, 409, req);
  return jsonResponse({ stopped: stopped ? 1 : 0 }, 200, req);
}

function parseProspectAndPlay(
  req: Request,
  params: Record<string, string>,
): { prospectId: number; playName: string } | Response {
  const prospectId = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(prospectId)) return jsonResponse({ error: "bad id" }, 400, req);
  const url = new URL(req.url);
  const playName = url.searchParams.get("play") ?? "";
  if (!playName) return jsonResponse({ error: "play query param required" }, 400, req);
  return { prospectId, playName };
}

/** The angle a persisted cadence payload carries, shape-checked. */
function draftAngleChoiceOf(payload: unknown): DraftAngleChoice | null {
  if (!payload || typeof payload !== "object") return null;
  const a = (payload as { angle?: unknown }).angle;
  if (!a || typeof a !== "object") return null;
  const c = a as Partial<DraftAngleChoice>;
  if (typeof c.text !== "string" || !c.text.trim()) return null;
  return {
    text: c.text,
    origin: c.origin === "generated" || c.origin === "offer" ? c.origin : "configured",
    index: Number.isInteger(c.index) ? (c.index as number) : 0,
    count: Number.isInteger(c.count) && (c.count as number) > 0 ? (c.count as number) : 1,
    ...(c.sameAsIntro === true ? { sameAsIntro: true } : {}),
    ...(Number.isInteger(c.usedAtStep) && (c.usedAtStep as number) >= 0
      ? { usedAtStep: c.usedAtStep as number }
      : {}),
  };
}

/**
 * Every draft the cadence's NEXT step went through, newest first. The step is
 * `current_step + 1`. The one a preview/regenerate/send acts on.
 */
export function cadenceDraftVersionsRoute(req: Request, params: Record<string, string>): Response {
  const parsed = parseProspectAndPlay(req, params);
  if (parsed instanceof Response) return parsed;
  const ledger = getLedger();
  const cadence = ledger.getCadence(parsed.prospectId, parsed.playName);
  if (!cadence) return jsonResponse({ error: "no cadence for that prospect+play" }, 404, req);
  const versions = ledger
    .draftVersionsFor({
      prospectId: parsed.prospectId,
      playName: parsed.playName,
      stepIndex: cadence.current_step + 1,
    })
    .map(toDraftVersionView);
  return jsonResponse({ versions }, 200, req);
}

/** The sheet's LinkedIn thread and what is left to send: `cadenceSequence`. */
export function cadenceSequenceRoute(req: Request, params: Record<string, string>): Response {
  const parsed = parseProspectAndPlay(req, params);
  if (parsed instanceof Response) return parsed;
  const view = cadenceSequence(parsed.prospectId, parsed.playName);
  if (!view) return jsonResponse({ error: "no cadence for that prospect+play" }, 404, req);
  return jsonResponse(view, 200, req);
}

export async function previewCadenceStepRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const parsed = parseProspectAndPlay(req, params);
  if (parsed instanceof Response) return parsed;
  // Optional body { rotateAngle?: boolean }, matching the queue's
  // regenerate route. An empty body is a plain regenerate.
  let rotateAngle = false;
  const text = await req.text();
  if (text.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return jsonResponse({ error: "body must be JSON" }, 400, req);
    }
    const value = (body as { rotateAngle?: unknown } | null)?.rotateAngle;
    if (value !== undefined && typeof value !== "boolean") {
      return jsonResponse({ error: "rotateAngle must be a boolean" }, 400, req);
    }
    rotateAngle = value === true;
  }
  try {
    const preview = await previewCadenceStep({ ...parsed, rotateAngle, linkedIn: callLinkedIn });
    if ("waiting" in preview) {
      return jsonResponse(
        { waiting: true, since: preview.since, message: preview.message },
        200,
        req,
      );
    }
    // The invite guard refused the person: the step is skipped and the cadence done.
    if ("skipped" in preview) {
      return jsonResponse({ skipped: true, message: preview.message }, 200, req);
    }
    return jsonResponse(
      {
        subject: preview.subject,
        body: preview.body,
        flags: preview.flags,
        draftedAt: preview.draftedAt,
        stepLabel: preview.stepLabel,
        isBreakup: preview.isBreakup,
        // A call step's preview is its brief: the dial panel reads it whole.
        ...(preview.payload?.kind === "call"
          ? { kind: "call", brief: preview.payload.brief, toPhone: preview.payload.toPhone }
          : {}),
      },
      200,
      req,
    );
  } catch (err) {
    const msg = (err as Error).message ?? "preview failed";
    const status =
      msg.startsWith("no cadence") || msg.startsWith("cadence is") || msg === PREVIEW_STEP_MOVED
        ? 409
        : 500;
    return jsonResponse({ error: msg }, status, req);
  }
}

export async function sendCadenceStepRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  if (isDraining()) {
    return jsonResponse({ error: "server restarting — retry in a moment" }, 503, req);
  }
  const parsed = parseProspectAndPlay(req, params);
  if (parsed instanceof Response) return parsed;
  // Optional body: `confirmHold` and `confirmStale` (booleans) send through an
  // out-of-office hold or a preview written under an older setup, and
  // `confirmEmployer` ({ step, key }) a title that names another employer.
  let confirmHold = false;
  let confirmStale = false;
  let confirmEmployer: EmployerConfirmation | undefined;
  const text = await req.text();
  if (text.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return jsonResponse({ error: "body must be JSON" }, 400, req);
    }
    const value = (body as { confirmHold?: unknown } | null)?.confirmHold;
    if (value !== undefined && typeof value !== "boolean") {
      return jsonResponse({ error: "confirmHold must be a boolean" }, 400, req);
    }
    confirmHold = value === true;
    const stale = (body as { confirmStale?: unknown } | null)?.confirmStale;
    if (stale !== undefined && typeof stale !== "boolean") {
      return jsonResponse({ error: "confirmStale must be a boolean" }, 400, req);
    }
    confirmStale = stale === true;
    const employer = (body as { confirmEmployer?: unknown } | null)?.confirmEmployer;
    if (employer !== undefined) {
      const { step, key } = (employer ?? {}) as { step?: unknown; key?: unknown };
      if (typeof step !== "number" || typeof key !== "string") {
        return jsonResponse({ error: "confirmEmployer must be { step, key }" }, 400, req);
      }
      confirmEmployer = { step, key };
    }
  }
  // 409 synchronously when no persisted draft exists, but the actual send is
  // fire-and-forget. An SDK send takes ~2 min and must not block the modal.
  const ledger = getLedger();
  try {
    const draft = ledger.getCadenceDraft(parsed);
    // Nothing is sent for a call: the founder logs it on /calls.
    if (
      (draft?.payload as { kind?: unknown } | null | undefined)?.kind === "call" ||
      callStepIsNext(parsed.prospectId, parsed.playName)
    ) {
      return jsonResponse({ error: CALL_STEP_NOT_SENT }, 409, req);
    }
    if (!draft) {
      return jsonResponse({ error: "no persisted preview — click Preview first" }, 409, req);
    }
    // The person said they are away: the founder confirms before a step goes
    // out anyway. A batch never sends through a hold.
    const hold = cadenceHoldFor(parsed);
    if (hold && !confirmHold) {
      return jsonResponse(
        {
          error: awayNote(hold),
          hold: { until: hold.until, reason: hold.reason, returnDate: hold.returnDate },
        },
        409,
        req,
      );
    }
    // Its mailbox is paused or at today's cap: the step stays due, with its draft.
    const senderHold = senderHoldForItem(parsed, safeHoldChecker());
    if (senderHold) {
      return jsonResponse({ error: senderHold.reason, deferred: true }, 429, req);
    }
    // Written under another config than today's: the founder confirms, or
    // re-previews. A batch never sends one.
    if (!confirmStale && cadenceDraftIsStale(draft, parsed.playName)) {
      return jsonResponse(
        { error: `${STALE_DRAFT_FLAG}: ${STALE_DRAFT_REASON}`, stale: true },
        409,
        req,
      );
    }
    // Their title names another employer: the founder confirms where they
    // work. A batch never sends one. A step already attempted goes on, only to
    // be settled.
    const refusal = employerRefusal(
      { ...parsed, ...(confirmEmployer ? { confirmEmployer } : {}) },
      draft.payload,
    );
    if (refusal && !cadenceStepAttempted(parsed, draft.payload)) {
      const { error, key } = refusal;
      return jsonResponse({ error, ...(key ? { employerKey: key } : {}) }, 409, req);
    }
  } catch (err) {
    return jsonResponse({ error: (err as Error).message ?? "send failed" }, 500, req);
  }
  // Atomic claim: survives restart; `staleCutoffIso` lets a fresh click
  // reclaim a stranded marker without waiting for the cold-boot sweep.
  const nowIso = new Date().toISOString();
  const staleCutoffIso = new Date(Date.now() - MAX_SEND_AGE_MS).toISOString();
  const claimed = ledger.claimCadenceSendingMarker({
    prospectId: parsed.prospectId,
    playName: parsed.playName,
    startedAtIso: nowIso,
    staleCutoffIso,
  });
  if (!claimed) {
    return jsonResponse(
      { error: "already sending — wait for the in-flight send to complete" },
      409,
      req,
    );
  }
  const sendStartedAt = performance.now();
  void (async () => {
    try {
      await sendCadenceStep({
        ...parsed,
        sendingStartedAt: nowIso,
        linkedIn: callLinkedIn,
        ...(confirmHold ? { confirmHold: true } : {}),
        ...(confirmStale ? { confirmStale: true } : {}),
        ...(confirmEmployer ? { confirmEmployer } : {}),
      });
      void reportServerExecution("server.cadence.send", {
        outcome: "ok",
        durationMs: performance.now() - sendStartedAt,
      });
    } catch (err) {
      void reportServerExecution("server.cadence.send", {
        outcome: "error",
        durationMs: performance.now() - sendStartedAt,
      });
      logEvent(
        "cadence.send.failed",
        {
          prospect_id: parsed.prospectId,
          play_name: parsed.playName,
          message_120: ((err as Error)?.message ?? "").slice(0, 120),
        },
        "error",
      );
    } finally {
      // A sent step clears the marker in advanceCadence. A skip (the
      // cross-workspace hold, a stop that won the race) and a failure never
      // reach it, and a marker left set shows "sending…" until the sweep.
      // The scheduler pass clears in `finally` for the same reason; clearing
      // twice is harmless.
      try {
        ledger.clearCadenceSendingMarker({ ...parsed, startedAtIso: nowIso });
      } catch {
        // sweeper safety net
      }
    }
  })();
  return jsonResponse({ accepted: true }, 202, req);
}

async function parseBatchItems(req: Request): Promise<BatchItem[] | Response> {
  let body: { items?: unknown };
  try {
    body = (await req.json()) as { items?: unknown };
  } catch {
    return jsonResponse({ error: "invalid JSON body" }, 400, req);
  }
  if (!Array.isArray(body.items)) {
    return jsonResponse({ error: "items: array required" }, 400, req);
  }
  const items: BatchItem[] = [];
  for (const raw of body.items) {
    if (raw && typeof raw === "object" && "prospectId" in raw && "playName" in raw) {
      const it = raw as { prospectId: unknown; playName: unknown };
      if (typeof it.prospectId === "number" && typeof it.playName === "string") {
        items.push({ prospectId: it.prospectId, playName: it.playName });
      }
    }
  }
  if (items.length === 0) {
    return jsonResponse({ error: "no valid items in body" }, 400, req);
  }
  return items;
}

export async function previewCadenceBatchRoute(req: Request): Promise<Response> {
  const itemsOrErr = await parseBatchItems(req);
  if (itemsOrErr instanceof Response) return itemsOrErr;
  const results = await previewCadenceStepBatch(itemsOrErr);
  return jsonResponse({ results }, 200, req);
}

export async function sendCadenceBatchRoute(req: Request): Promise<Response> {
  if (isDraining()) {
    return jsonResponse({ error: "server restarting — retry in a moment" }, 503, req);
  }
  const itemsOrErr = await parseBatchItems(req);
  if (itemsOrErr instanceof Response) return itemsOrErr;
  const items = itemsOrErr;
  // Claim each row's marker atomically; unclaimable rows (already sending)
  // are dropped, so `accepted` reflects the actual attempt count. A row an
  // out-of-office holds is skipped and reported, and so is a preview written
  // under an older setup or a title that names another employer: only a
  // single, confirmed Send goes through any of them.
  const ledger = getLedger();
  const nowIso = new Date().toISOString();
  const staleCutoffIso = new Date(Date.now() - MAX_SEND_AGE_MS).toISOString();
  const claimed: BatchItem[] = [];
  const skipped: Array<BatchItem & { reason: string }> = [];
  const keyOf = safeKeyer();
  const holdOf = safeHoldChecker();
  for (const item of items) {
    // A call step is never sent; the founder logs it on /calls.
    if (callStepIsNext(item.prospectId, item.playName)) {
      skipped.push({ ...item, reason: CALL_STEP_NOT_SENT });
      continue;
    }
    const hold = cadenceHoldFor(item);
    if (hold) {
      skipped.push({ ...item, reason: awayNote(hold) });
      continue;
    }
    // Its mailbox is paused or at today's cap: due until it can send.
    const senderHold = senderHoldForItem(item, holdOf);
    if (senderHold) {
      skipped.push({ ...item, reason: senderHold.reason });
      continue;
    }
    if (keyOf && staleDraftFor(item, keyOf)) {
      skipped.push({ ...item, reason: STALE_DRAFT_REASON });
      continue;
    }
    const payload = ledger.getCadenceDraft(item)?.payload;
    const conflict = cadenceTitleConflict(item, payload);
    if (conflict && !cadenceStepAttempted(item, payload)) {
      skipped.push({ ...item, reason: titleConflictNote(conflict) });
      continue;
    }
    const ok = ledger.claimCadenceSendingMarker({
      prospectId: item.prospectId,
      playName: item.playName,
      startedAtIso: nowIso,
      staleCutoffIso,
    });
    if (ok) claimed.push({ ...item, sendingStartedAt: nowIso });
  }
  if (claimed.length === 0) {
    return jsonResponse(
      {
        error:
          skipped.length === items.length
            ? skipped.every((s) => s.reason === STALE_DRAFT_REASON)
              ? `every selected row's ${STALE_DRAFT_REASON}`
              : skipped.every((s) => s.reason === CALL_STEP_NOT_SENT)
                ? `every selected row is a call step: ${CALL_STEP_NOT_SENT}`
                : skipped.every((s) => s.reason === skipped[0]!.reason)
                  ? skipped[0]!.reason
                  : "every selected row is away, stale, a call, or held by its mailbox or title: re-preview, or send each on its own to confirm"
            : "no claimable rows — all selected are already sending",
        ...(skipped.length > 0 ? { skipped } : {}),
      },
      409,
      req,
    );
  }
  const batchStartedAt = performance.now();
  void (async () => {
    try {
      // Per-item marker clear: success already clears via advanceCadence,
      // so this catches the failure path only; the clear is idempotent.
      await sendCadenceStepBatch(
        claimed,
        (item) => {
          try {
            ledger.clearCadenceSendingMarker({ ...item, startedAtIso: nowIso });
          } catch {
            /* sweeper safety net */
          }
        },
        callLinkedIn,
      );
      void reportServerExecution("server.cadence.batch", {
        outcome: "ok",
        durationMs: performance.now() - batchStartedAt,
      });
    } catch (err) {
      void reportServerExecution("server.cadence.batch", {
        outcome: "error",
        durationMs: performance.now() - batchStartedAt,
      });
      // Only fires if the wrapper itself throws: release every marker so a
      // retry needn't wait for the sweep.
      for (const item of claimed) {
        try {
          ledger.clearCadenceSendingMarker({ ...item, startedAtIso: nowIso });
        } catch {
          /* ignore */
        }
      }
      logEvent(
        "cadence.batch.failed",
        { message_120: ((err as Error)?.message ?? "").slice(0, 120) },
        "error",
      );
    }
  })();
  return jsonResponse(
    { accepted: claimed.length, ...(skipped.length > 0 ? { skipped } : {}) },
    202,
    req,
  );
}

/** Today's draft config keys, or null when the config can't be read (the send path still checks). */
function safeKeyer(): ReturnType<typeof draftConfigKeyer> | null {
  try {
    return draftConfigKeyer(loadConfig());
  } catch {
    return null;
  }
}

/**
 * True when the cadence's stored preview was written under another config
 * than today's (`cadenceDraftIsStale`). Fails open (false) on a ledger that
 * cannot answer: `sendCadenceStep` refuses a stale preview itself.
 */
function staleDraftFor(item: BatchItem, keyOf: ReturnType<typeof draftConfigKeyer>): boolean {
  try {
    return cadenceDraftIsStale(getLedger().getCadenceDraft(item), item.playName, keyOf);
  } catch {
    return false;
  }
}

/**
 * The out-of-office hold on one cadence, read the way the runner reads it.
 * Fails open (null) on a ledger that cannot answer: the runner still checks.
 */
function cadenceHoldFor(item: BatchItem): ReturnType<typeof cadenceHold> {
  try {
    const row = getLedger().getCadence(item.prospectId, item.playName);
    return row ? cadenceHold(row) : null;
  } catch {
    return null;
  }
}

/**
 * Skip a cadence's pending direct-mail step and move on to the next email
 * (issue #610). Mirrors `stopCadence`'s gates, then defers to
 * `skipDirectMailStep`, which re-checks them and records the skip as a
 * `skipped` sequence event. A mailpiece already submitted to the printer
 * cannot be skipped from here: recover it in the mail review first.
 */
export function skipCadenceMailRoute(req: Request, params: Record<string, string>): Response {
  const parsed = parseProspectAndPlay(req, params);
  if (parsed instanceof Response) return parsed;
  const { prospectId, playName } = parsed;
  const ledger = getLedger();
  const cadence = ledger.getCadence(prospectId, playName);
  if (!cadence) return jsonResponse({ error: "cadence not found" }, 404, req);
  if (cadence.status !== "active") {
    return jsonResponse({ error: `cadence is already ${cadence.status}` }, 409, req);
  }
  if (cadence.sending_started_at) {
    return jsonResponse(
      { error: "cadence send is already in flight; wait for it to finish" },
      409,
      req,
    );
  }
  const next = nextStepInfo(playName, cadence.current_step, prospectId);
  const mailDraft = ledger.findDirectMail(
    prospectId,
    playName,
    cadence.enrolled_at,
    cadence.current_step + 1,
  );
  if (!mailDraft && next?.channel !== "direct_mail") {
    return jsonResponse({ error: "the next step is not a letter" }, 409, req);
  }
  if (mailDraft?.started) {
    return jsonResponse(
      { error: "the mailpiece was already submitted; recover it in the mail review first" },
      409,
      req,
    );
  }
  try {
    skipDirectMailStep({ prospectId, playName });
  } catch (err) {
    return jsonResponse({ error: (err as Error).message }, 409, req);
  }
  const after = ledger.getCadence(prospectId, playName);
  const following = after ? nextStepInfo(playName, after.current_step, prospectId) : null;
  return jsonResponse(
    {
      ok: true,
      currentStep: after?.current_step ?? cadence.current_step + 1,
      status: after?.status ?? "active",
      nextStepChannel: following?.channel ?? null,
    },
    200,
    req,
  );
}

export interface SkipMailBatchResult {
  prospectId: number;
  playName: string;
  ok: boolean;
  error?: string;
}

/**
 * Skip the letter on many cadences at once (issue #610). The founder who
 * never meant to send post; the rows are unselectable for email batches so
 * this takes its own item list. Sequential and per-item: one submitted
 * mailpiece reports its reason and never stops the rest.
 */
export async function skipCadenceMailBatchRoute(req: Request): Promise<Response> {
  const items = await parseBatchItems(req);
  if (items instanceof Response) return items;
  const results: SkipMailBatchResult[] = [];
  for (const item of items) {
    try {
      skipDirectMailStep(item);
      results.push({ ...item, ok: true });
    } catch (err) {
      results.push({ ...item, ok: false, error: (err as Error).message });
    }
  }
  const skipped = results.filter((r) => r.ok).length;
  return jsonResponse({ results, skipped, failed: results.length - skipped }, 200, req);
}
