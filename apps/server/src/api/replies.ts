import { removeLinkedInAccount, forceReconnectLinkedInAccount } from "../linkedin-remove.ts";
import { connectLinkedIn } from "../linkedin-connect.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  acknowledgementReply,
  currentWorkspaceName,
  draftLearningContext,
  demoMode,
  isDraining,
  getLedger,
  getLinkedInInboxStore,
  getReplyReviewStore,
  humanReplyIds,
  isKnownConnectionMarker,
  linkedInDuplicateRequestId,
  linkedInMatches,
  loadConfig,
  logEvent,
  openLedgerDatabase,
  replyAvoidTermsOf,
  replySendKey,
  replyWorkspaces,
  trackSend,
  type OutboundSend,
  type LinkedInViewer,
  productBriefText,
  productNameOf,
} from "@oneshot-gtm/core";
import {
  generateReplyOptions,
  improveReplyOption,
  isProspectOffer,
  lintReplyOptions,
  parseReplyAsk,
  type ReplyOptionsContext,
} from "@oneshot-gtm/plays";
import {
  REPLY_VARIANTS,
  type ReplyDraftSet,
  type ReplySendState,
  type ReplyThread,
  type ReplyStateRequest,
  type InboxSendReplyRequest,
  type ReplyLearningStatus,
} from "@oneshot-gtm/shared-types";
import { currentMember, isAllowedOrigin, linkedInViewer } from "../members.ts";
import { jsonResponse } from "../server.ts";
import { evidenceFor, notStored } from "../learning-evidence.ts";
import { callLinkedIn } from "../linkedin-client.ts";
import {
  startLinkedInBackfill,
  backfillStatus,
  resumeLinkedInBackfills,
} from "../linkedin-backfill.ts";
import { refreshLinkedInInbox } from "../linkedin-sync.ts";
import {
  collectReplies,
  collectUnmatchedReplies,
  refreshMailboxThread,
  threadContextVersion,
  withProspect,
} from "./replies-view.ts";
import { sendReplyRoute, archiveInboxConversationRoute } from "./inbox.ts";
import { mailboxStateRoute } from "./mailboxes.ts";
import { captureReplyAsk, draftAnswerMatches } from "./code-answers.ts";
import { ensureReplyFeed, storedReplyPosts } from "./reply-feed.ts";

/** A LinkedIn thread or account that another member connected: answered 403. */
class ForbiddenError extends Error {}

/**
 * The conversation a route acts on, for the member making the request. A
 * LinkedIn thread on an account another member connected is refused, before
 * its saved copy (messages and drafts) is returned to any caller.
 */
function thread(key: unknown, viewer: LinkedInViewer): ReplyThread {
  if (typeof key !== "string") throw new Error("Conversation key is required");
  const t = getReplyReviewStore().get(key);
  if (!t) throw new Error("Conversation not found in this workspace");
  if (t.channel === "linkedin" && !getLinkedInInboxStore().visibleTo(t.accountKey ?? "", viewer))
    throw new ForbiddenError(
      "This conversation is on a LinkedIn account another member connected.",
    );
  if (t.workspace && t.workspace !== currentWorkspaceName())
    throw new Error("Conversation not found in this workspace");
  if (t.channel === "linkedin") {
    const owner = getLinkedInInboxStore().thread(key, viewer)?.owner;
    if (owner?.workspace && owner.workspace !== currentWorkspaceName())
      throw new Error("Conversation has moved to another workspace");
    if ((owner?.prospectId ?? null) !== t.prospectId)
      throw new Error("Conversation assignment changed. Refresh before continuing.");
  }
  // The stored version may be another workspace's (unassigned LinkedIn is shared).
  return { ...t, contextVersion: threadContextVersion(t) };
}
function internalRequest(req: Request, body: unknown) {
  return new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(body) });
}
async function payload(req: Request): Promise<Record<string, unknown>> {
  if (demoMode()) throw new Error("Read-only demo");
  if (!isAllowedOrigin(req.headers.get("origin") ?? "")) throw new Error("Forbidden origin");
  if (!req.headers.get("content-type")?.includes("application/json"))
    throw new Error("JSON is required");
  const b: unknown = await req.json();
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("Invalid request");
  return b as Record<string, unknown>;
}
function failure(req: Request, e: unknown) {
  return jsonResponse(
    {
      error: (e as Error).message,
      requestId: (e as { requestId?: string }).requestId,
      code: (e as { code?: string }).code,
      statusCode: (e as { statusCode?: number }).statusCode,
    },
    (e as Error).message === "Forbidden origin" || e instanceof ForbiddenError
      ? 403
      : /changed|new reply|pending|being sent/.test((e as Error).message)
        ? 409
        : 400,
    req,
  );
}

export async function repliesRoute(req: Request) {
  void refreshLinkedInInbox().catch((e) =>
    logEvent("linkedin.capture.failed", { message: (e as Error).message }, "warn"),
  );
  try {
    return jsonResponse(await collectReplies(req, linkedInViewer(req), [], "latest"), 200, req);
  } catch (e) {
    return failure(req, e);
  }
}

/** Email with no matched prospect, as list rows: read only when the page's filter asks for it. */
export async function unmatchedRepliesRoute(req: Request) {
  try {
    return jsonResponse(await collectUnmatchedReplies(req, "latest"), 200, req);
  } catch (e) {
    return failure(req, e);
  }
}

/** One conversation in full, read again from its mailbox first. */
export async function replyThreadRoute(req: Request) {
  try {
    const viewer = linkedInViewer(req);
    const key = new URL(req.url).searchParams.get("key");
    const t = thread(key, viewer);
    if (t.mailboxThreadKey) await refreshMailboxThread(t.mailboxThreadKey);
    return jsonResponse(withProspect(thread(key, viewer)), 200, req);
  } catch (e) {
    return failure(req, e);
  }
}

export async function replyStateRoute(req: Request) {
  try {
    const b = await payload(req);
    const viewer = linkedInViewer(req);
    let t = thread(b.key, viewer);
    if (
      !["archive", "restore", "snooze", "unsnooze"].includes(String(b.action)) ||
      !Array.isArray(b.observedReplyIds) ||
      !b.observedReplyIds.every((id) => typeof id === "string")
    )
      throw new Error("Invalid conversation state request");
    // Re-read durable inbound state before hiding; never trust the browser's snapshot alone.
    await collectReplies(req, viewer, t.mailboxThreadKey ? [t.mailboxThreadKey] : []);
    t = thread(b.key, viewer);
    const action = b.action as ReplyStateRequest["action"];
    if (
      (action === "archive" || action === "snooze") &&
      humanReplyIds(t).some((id) => !(b.observedReplyIds as string[]).includes(id))
    )
      throw new Error("A new reply arrived. Refresh before hiding this conversation.");
    if ((action === "archive" || action === "restore") && t.channel === "email") {
      const archived = action === "archive";
      const response = t.mailboxThreadKey
        ? await mailboxStateRoute(
            internalRequest(req, {
              threadKey: t.mailboxThreadKey,
              archived,
              observedReplyIds: b.observedReplyIds,
            }),
          )
        : t.prospectId != null
          ? await archiveInboxConversationRoute(
              internalRequest(req, {
                prospectId: t.prospectId,
                archived,
                observedReplyIds: b.observedReplyIds,
              }),
            )
          : null;
      if (response && !response.ok) return response;
    }
    return jsonResponse(
      getReplyReviewStore().setState(t.key, action, b.observedReplyIds as string[]),
      200,
      req,
    );
  } catch (e) {
    return failure(req, e);
  }
}

function curiousInput(text: string, t: ReplyThread) {
  const posts = storedReplyPosts(t);
  return { text, recentPosts: posts?.lines ?? [], postsCapturedAt: posts?.capturedAt ?? null };
}

export function replyOptionsContext(t: ReplyThread, steer = ""): ReplyOptionsContext {
  const cfg = loadConfig();
  const ledger = getLedger();

  const p =
    t.prospectId == null || t.workspace !== currentWorkspaceName()
      ? null
      : ledger.getProspectById(t.prospectId);
  const outreach = p
    ? ledger
        .listSequenceEventsForProspect(p.id)
        // A known connection's record stands in for an invite: nothing was sent.
        // A `replied` step is the message they answered, so it stays in.
        .filter(
          (e) =>
            (e.status === "sent" || e.status === "delivered" || e.status === "replied") &&
            !isKnownConnectionMarker(e.metadata_json),
        )
        .flatMap((e) => {
          try {
            const data = JSON.parse(e.metadata_json ?? "{}");
            return typeof data.body === "string" ? [data.body] : [];
          } catch {
            return [];
          }
        })
    : [];
  const row = p ? ledger.getQueueRowForProspect(p.id) : null;
  let firstTouch: ReplyOptionsContext["firstTouch"] = null;
  let offer: ReplyOptionsContext["offer"] = null;
  if (row?.status === "sent") {
    try {
      const data = JSON.parse(row.payload_json);
      firstTouch = {
        play: row.play_name,
        edge: data.yourEdge ?? "",
        fitReason: data.fitReason ?? "",
      };
      if (isProspectOffer(data.offer))
        offer = { offer: data.offer.offer, steps: data.offer.steps, return: data.offer.return };
    } catch {
      /* Older queue rows lack a structured edge. */
    }
  }
  const guidance = draftLearningContext(ledger, {
    channel: t.channel,
    stage: "reply",
    cfg,
    prospectId: t.workspace === currentWorkspaceName() ? t.prospectId : null,
    history: { outreach, messages: t.messages.filter((m) => !m.deleted) },
    playName: firstTouch?.play,
  });
  const acknowledgement =
    t.channel === "linkedin" ? acknowledgementReply(t.messages, t.intent) : null;
  const context: ReplyOptionsContext = {
    channel: t.channel,
    founder: cfg.founderName ?? "",
    founderCalendarUrl:
      (cfg as unknown as { founderCalendarUrl?: string }).founderCalendarUrl ?? "",
    primaryWorkspace: t.workspace ?? currentWorkspaceName(),
    primaryProduct: cfg.productOneLiner ?? "",
    primaryBrief: productBriefText(cfg) ?? "",
    secondaryProducts: [],
    founderVoice: cfg.founderVoice ?? "",
    // Approved writing preferences for replies on this channel (#813): the
    // ledger's guidance rows, never anything still waiting for review.
    learnedPreferences: guidance.instructions.map((i) => i.instruction),
    learningContext: guidance.text,
    learningKey: guidance.key,
    steer,
    prospect: {
      name: p?.name ?? t.name,
      company: p?.company ?? t.company ?? "",
      title: p?.title ?? "",
      profileUrl: t.profileUrl ?? p?.linkedin_url ?? "",
    },
    dossier: p?.dossier_json ?? "",
    priorOutreach: outreach,
    thread: t.messages
      .filter((m) => !m.deleted)
      .map((m) => ({ direction: m.direction, body: m.body || "[attachment]", at: m.at })),
    casualTexture: false,
    icp: p?.icp_verdict ? { verdict: p.icp_verdict, reason: p.icp_verdict_reason ?? "" } : null,
    firstTouch,
    offer,
    intent: t.intent ?? null,
    avoidTerms: replyAvoidTermsOf(cfg),
    angleJson: p?.angle_json,
    acknowledgement: acknowledgement && curiousInput(acknowledgement.text, t),
    productName: productNameOf(cfg),
  };
  context.learningKey = ledger.learning.captureContext({
    context: guidance.context,
    input: context,
  });
  return context;
}

export function emptyReplyDraft(t: ReplyThread): ReplyDraftSet {
  const body = t.email?.thread?.draftBody ?? "";
  return {
    id: randomUUID(),
    revision: 0,
    contextVersion: t.contextVersion,
    read: "",
    originals: { direct: "", technical: "", warm: "" },
    edits: { direct: body, technical: "", warm: "" },
    moves: {},
    flags: { direct: [], technical: [], warm: [] },
    setFlags: [],
    selected: "direct",
    steer: t.email?.thread?.steer ?? "",
    generated: false,
  };
}
function draftPayload(value: unknown): ReplyDraftSet {
  if (!value || typeof value !== "object") throw new Error("Draft set is required");
  const d = value as ReplyDraftSet;
  if (
    typeof d.id !== "string" ||
    d.id.length > 100 ||
    !Number.isSafeInteger(d.revision) ||
    typeof d.contextVersion !== "string" ||
    typeof d.read !== "string" ||
    d.read.length > 20000 ||
    typeof d.generated !== "boolean" ||
    !d.moves ||
    typeof d.moves !== "object" ||
    !Object.values(d.moves).every((v) => typeof v === "string" && v.length <= 4000) ||
    !REPLY_VARIANTS.includes(d.selected) ||
    typeof d.steer !== "string" ||
    d.steer.length > 4000 ||
    !REPLY_VARIANTS.every(
      (v) =>
        typeof d.edits?.[v] === "string" &&
        d.edits[v].length <= 20000 &&
        typeof d.originals?.[v] === "string" &&
        d.originals[v].length <= 20000,
    )
  )
    throw new Error("Invalid reply draft set");
  // Both are written by the generate route; a saved set carries them back
  // as they were or not at all.
  const { ask: rawAsk, codeAnswerId: rawId, ...rest } = d;
  const ask = parseReplyAsk(rawAsk);
  return {
    ...rest,
    ...(ask ? { ask } : {}),
    ...(typeof rawId === "string" && rawId && rawId.length <= 100 ? { codeAnswerId: rawId } : {}),
  };
}
export async function replyDraftSaveRoute(req: Request) {
  try {
    const b = await payload(req);
    const t = thread(b.key, linkedInViewer(req));
    const d = draftPayload(b.drafts);
    // The composer shows the answer a draft points at for review: only the
    // one this conversation asked, for the question the draft carries.
    if (d.codeAnswerId && !draftAnswerMatches(t.key, d.codeAnswerId, d.ask)) delete d.codeAnswerId;
    if (b.expectedRevision !== null && !Number.isSafeInteger(b.expectedRevision))
      throw new Error("Draft revision is required");
    const flags = lintReplyOptions(d.edits, d.moves, replyOptionsContext(t, d.steer));
    const saved = getReplyReviewStore().saveDrafts(
      t.key,
      { ...d, flags: flags.perVariant, setFlags: flags.set },
      b.expectedRevision as number | null,
    );
    return jsonResponse(saved, 200, req);
  } catch (e) {
    return failure(req, e);
  }
}
/**
 * Whether a finished generation may be saved over the thread's set: it holds
 * nothing the founder made. A never-generated set may hold a single email
 * draft (kept as the first option); a set generated for this state is never
 * replaced. Options emptied count as untouched only when a send emptied them.
 */
export function draftsReplaceable(t: Pick<ReplyThread, "drafts" | "contextVersion" | "send">) {
  const d = t.drafts;
  if (!d) return true;
  if (!d.generated) return !d.edits.technical.trim() && !d.edits.warm.trim();
  if (d.contextVersion === t.contextVersion) return false;
  if (t.send?.status === "sent" && t.send.generationId === d.id)
    return REPLY_VARIANTS.every((v) => !d.edits[v].trim() || d.edits[v] === d.originals[v]);
  return REPLY_VARIANTS.every((v) => d.edits[v] === d.originals[v]);
}

/** A generated set for the conversation as it stands: nothing left to draft. */
export function draftsCurrent(t: ReplyThread): boolean {
  return !!t.drafts?.generated && t.drafts.contextVersion === t.contextVersion;
}

/**
 * One generation of reply options, for a caller holding the conversation's
 * `generate:<key>` lease. The result is saved when the conversation, read
 * again once it is done, still stands where it was and has nothing to
 * protect (`draftsReplaceable`); otherwise it is only returned, for "Use new
 * suggestions". `reread` throws when the conversation is gone or moved.
 */
export async function draftReplyOptions(
  t: ReplyThread,
  steer: string,
  reread: () => ReplyThread,
  opts: { captureAsk?: boolean } = {},
): Promise<{ drafts: ReplyDraftSet; saved: boolean }> {
  await ensureReplyFeed(t);
  const context = replyOptionsContext(t, steer);
  const learningVersion = getLedger().learning.guidanceVersion();
  const generated = await generateReplyOptions(context);
  const next: ReplyDraftSet = {
    ...emptyReplyDraft(t),
    id: randomUUID(),
    revision: t.drafts?.revision ?? 0,
    read: generated.read,
    originals: generated.drafts,
    edits: { ...generated.drafts },
    moves: generated.moves,
    flags: generated.flags.perVariant,
    setFlags: generated.flags.set,
    steer,
    generated: true,
    learningVersion,
    learningKey: context.learningKey ?? null,
    ...(generated.ask ? { ask: generated.ask } : {}),
  };
  // A how-it-works question the brief does not answer goes to the source
  // repo in the background; the draft only learns which row to show. The
  // store counts a question once per conversation, so regenerating does
  // not inflate it.
  const codeAnswerId = opts.captureAsk === false ? null : captureReplyAsk(t.key, generated.ask);
  if (codeAnswerId) next.codeAnswerId = codeAnswerId;
  getReplyReviewStore().learning.recordGeneration(t, next, context);
  let now: ReplyThread;
  try {
    now = reread();
  } catch {
    return { drafts: next, saved: false };
  }
  // Anything saved while this ran (a steer, an edit) is newer: keep it.
  if (
    now.contextVersion !== next.contextVersion ||
    (now.drafts?.revision ?? null) !== (t.drafts?.revision ?? null) ||
    !draftsReplaceable(now)
  )
    return { drafts: next, saved: false };
  const base = now.drafts ?? emptyReplyDraft(now);
  // An existing single email draft is intentional; it stays the first option.
  const kept = !base.generated && base.edits.direct.trim() ? base.edits.direct : null;
  const edits = kept ? { ...next.edits, direct: kept } : next.edits;
  const flags = kept ? lintReplyOptions(edits, next.moves, context) : generated.flags;
  try {
    const saved = getReplyReviewStore().saveDrafts(
      t.key,
      { ...next, edits, flags: flags.perVariant, setFlags: flags.set },
      now.drafts?.revision ?? null,
    );
    return { drafts: saved, saved: true };
  } catch {
    // A save or a send got in first: the result is still a suggestion.
    return { drafts: next, saved: false };
  }
}

/** How long a request waits on another generation of the same conversation. */
const GENERATE_WAIT_MS = 120_000;
/**
 * A generation is up to two 90-second model calls; the server drops a
 * request that writes nothing for 255 seconds. A request that waited longer
 * than the difference does not start its own.
 */
const GENERATE_AFTER_WAIT_MS = 60_000;
const GENERATE_POLL_MS = 500;
async function waitForGeneration(key: string) {
  const until = Date.now() + GENERATE_WAIT_MS;
  while (getReplyReviewStore().held(key) && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, GENERATE_POLL_MS));
}

export async function replyGenerateRoute(req: Request) {
  let lease: string | null = null;
  let key = "";
  try {
    const b = await payload(req);
    const viewer = linkedInViewer(req);
    let t = thread(b.key, viewer);
    key = `generate:${t.key}`;
    if (!t.canGenerate)
      throw new Error(t.unavailableReason ?? "This message cannot be drafted automatically");
    // `saved`: this is the stored set, so the composer takes it as saved.
    if (!b.force && draftsCurrent(t)) return jsonResponse({ ...t.drafts, saved: true }, 200, req);
    const before = t.drafts?.id;
    const started = Date.now();
    lease = getReplyReviewStore().claim(key);
    if (!lease) {
      // The background pre-draft or another window is drafting this
      // conversation: wait for it, and take what it saved.
      await waitForGeneration(key);
      t = thread(b.key, viewer);
      if (draftsCurrent(t) && (!b.force || t.drafts!.id !== before))
        return jsonResponse({ ...t.drafts, saved: true }, 200, req);
      if (Date.now() - started > GENERATE_AFTER_WAIT_MS)
        throw new Error("Reply generation is already pending");
      lease = getReplyReviewStore().claim(key);
      if (!lease) throw new Error("Reply generation is already pending");
    }
    const steer = typeof b.steer === "string" ? b.steer.slice(0, 4000) : (t.drafts?.steer ?? "");
    const { drafts, saved } = await draftReplyOptions(t, steer, () => thread(b.key, viewer));
    return jsonResponse({ ...drafts, saved }, 200, req);
  } catch (e) {
    return failure(req, e);
  } finally {
    if (lease) getReplyReviewStore().release(key, lease);
  }
}
export async function replyImproveRoute(req: Request) {
  try {
    const b = await payload(req);
    const t = thread(b.key, linkedInViewer(req));
    if (
      !REPLY_VARIANTS.includes(b.variant as never) ||
      typeof b.text !== "string" ||
      !b.text.trim() ||
      b.text.length > 20000 ||
      (b.feedback !== undefined && typeof b.feedback !== "string")
    )
      throw new Error("A reply and valid option are required");
    const variant = b.variant as (typeof REPLY_VARIANTS)[number];
    const feedback = String(b.feedback ?? "").slice(0, 4000);
    const text = await improveReplyOption(
      replyOptionsContext(t, t.drafts?.steer),
      b.text,
      t.drafts?.originals[variant] ?? "",
      feedback,
    );
    const improvementId = getReplyReviewStore().learning.recordImprovement(
      t,
      variant,
      b.text,
      text,
      feedback,
    );
    return jsonResponse({ text, improvementId }, 200, req);
  } catch (e) {
    return failure(req, e);
  }
}

/**
 * Errors after which nothing was sent, so the composer may offer Send again
 * under a new request id. A rejected or refused payment is one: OneShot bills
 * before dispatch, so the job never existed. Left "uncertain", the composer's
 * 6-second check would re-run the paid call on every poll until the wallet
 * was funded, then send on its own (2026-10-12, an empty wallet).
 */
const PRE_DISPATCH_ERRORS = new Set([
  "PaymentError",
  "BudgetExceededError",
  "InsufficientCreditsError",
  "ValidationError",
  "ContentBlockedError",
  "ActionDeniedError",
  "ApprovalRequiredError",
]);
function knownFailure(e: unknown) {
  const error = e as { name?: string; statusCode?: number; code?: string };
  return (
    (error.name === "JobError" && error.code !== "send_unverified") ||
    (typeof error.name === "string" && PRE_DISPATCH_ERRORS.has(error.name)) ||
    (typeof error.statusCode === "number" &&
      [400, 401, 403, 404, 422, 429].includes(error.statusCode))
  );
}
/** Provider clocks run a little apart from this one. */
const CLOCK_SLACK_MS = 60_000;

/**
 * The conversation's own copy of an unconfirmed send. A send saved without its
 * start time counts only messages after the last one received.
 */
function deliveredMessage(t: ReplyThread, send: ReplySendState) {
  const lastInbound = t.messages.findLast((m) => m.direction === "inbound" && !m.deleted);
  const since = send.startedAt
    ? Date.parse(send.startedAt) - CLOCK_SLACK_MS
    : Date.parse(lastInbound?.at ?? "");
  return t.messages.find(
    (m) =>
      m.direction === "outbound" &&
      !m.deleted &&
      !m.id.startsWith("sent:") &&
      m.body.trim() === send.body.trim() &&
      Date.parse(m.at) > since,
  );
}

async function sendLinkedIn(
  t: ReplyThread,
  send: ReplySendState,
  viewer: LinkedInViewer,
): Promise<ReplySendState> {
  const store = getReplyReviewStore();
  const a = getLinkedInInboxStore().account(t.accountKey!, viewer);
  if (!a) throw new Error("LinkedIn account not found");
  try {
    const result = send.requestId
      ? await callLinkedIn<Record<string, unknown>>(a.workspace, {
          kind: "wait",
          requestId: send.requestId,
        })
      : await callLinkedIn<Record<string, unknown>>(a.workspace, {
          kind: "reply",
          accountId: a.account.id,
          conversationId: t.conversationId!,
          text: send.body,
          idempotencyKey: send.id,
        });
    const requestId = typeof result.request_id === "string" ? result.request_id : send.requestId;
    const next: ReplySendState =
      result.status === "sent"
        ? {
            ...send,
            requestId,
            status: "sent",
            error: undefined,
            // Confirmation time cannot establish when the provider sent the message.
            sentAt:
              typeof result.sent_at === "string" && Number.isFinite(Date.parse(result.sent_at))
                ? result.sent_at
                : undefined,
          }
        : { ...send, requestId, status: "pending", error: undefined };
    store.updateSend(t.key, next);
    if (next.status === "sent") void refreshLinkedInInbox(true).catch(() => {});
    return next;
  } catch (e) {
    // The send id already ran (a check after an answer that never arrived):
    // OneShot names the original request, read instead. Nothing is resent.
    const original = linkedInDuplicateRequestId(e);
    if (original && original !== send.requestId)
      return sendLinkedIn(t, { ...send, requestId: original }, viewer);
    const err = e as Error & { requestId?: string; jobId?: string };
    const next: ReplySendState = {
      ...send,
      requestId: err.requestId ?? err.jobId ?? send.requestId,
      status: knownFailure(e) ? "failed" : "uncertain",
      error: err.message,
    };
    store.updateSend(t.key, next);
    return next;
  }
}
/**
 * A mailbox reply's composer state, read from its outbound_sends row: pending
 * → pending; submitted or confirmed → sent; uncertain → uncertain (the
 * composer keeps checking, Send stays blocked); failed → failed. not_found
 * (settled: never seen in Sent, never resent) → failed with that said, so
 * the composer offers Send again under a new request id, which the ledger
 * now allows since the inbound is no longer in flight.
 */
export function mailboxReplyOutcome(
  row: OutboundSend | null,
): Pick<ReplySendState, "status" | "error" | "sentAt"> | null {
  if (!row) return null;
  switch (row.status) {
    case "pending":
      return { status: "pending" };
    case "submitted":
    case "confirmed":
      return {
        status: "sent",
        sentAt: row.submittedAt ?? row.confirmedAt ?? row.dateHeader ?? row.firstAttemptAt,
      };
    case "failed":
      return { status: "failed", error: row.error ?? "Reply was not sent." };
    case "not_found":
      return {
        status: "failed",
        error:
          "Delivery was never confirmed in Sent, so it was not resent. Check the recipient's thread before sending again.",
      };
    default:
      return { status: "uncertain", error: "Delivery is not confirmed yet." };
  }
}

export async function replySendRoute(req: Request) {
  try {
    if (isDraining()) throw new Error("Server restarting — retry in a moment");
    const b = await payload(req);
    const viewer = linkedInViewer(req);
    const t = thread(b.key, viewer);
    const review = getReplyReviewStore();
    if (b.check === true) {
      if (!t.send) throw new Error("No send to check");
      if (t.channel === "linkedin" && ["pending", "uncertain"].includes(t.send.status)) {
        const delivered = deliveredMessage(t, t.send);
        if (delivered) {
          const next: ReplySendState = {
            ...t.send,
            status: "sent",
            error: undefined,
            sentAt: delivered.at,
          };
          review.updateSend(t.key, next);
          return jsonResponse(next, 200, req);
        }
        const token = review.claim(`send:${t.key}`, 60_000);
        if (!token) return jsonResponse(t.send, 200, req);
        try {
          return jsonResponse(await sendLinkedIn(t, t.send, viewer), 200, req);
        } finally {
          review.release(`send:${t.key}`, token);
        }
      }
      if (t.channel === "email" && ["pending", "uncertain"].includes(t.send.status)) {
        // The mailbox poll and the confirm sweep reconcile ambiguous email sends against Sent.
        const outcome = mailboxReplyOutcome(getLedger().outboundSends.get(replySendKey(t.send.id)));
        if (
          outcome &&
          outcome.status !== "pending" &&
          (outcome.status !== t.send.status || outcome.error !== t.send.error)
        ) {
          const next: ReplySendState = {
            ...t.send,
            error: undefined,
            sentAt: undefined,
            ...outcome,
          };
          review.updateSend(t.key, next);
          return jsonResponse(next, 200, req);
        }
      }
      return jsonResponse(t.send, 200, req);
    }
    if (!t.canSend || !t.drafts) throw new Error("This conversation is not ready to send");
    if (t.channel === "linkedin") {
      const store = getLinkedInInboxStore();
      const account = store.account(t.accountKey!, viewer);
      const current = store.thread(t.key, viewer);
      if (
        account?.previousAccountIds?.length &&
        (current?.sourceAccountId !== account.account.id ||
          current?.conversation.id !== t.conversationId)
      )
        throw new Error(
          "LinkedIn connection changed. Refresh and review the conversation before sending.",
        );
    }
    if (typeof b.sendId !== "string" || !/^[a-zA-Z0-9-]{16,100}$/.test(b.sendId))
      throw new Error("A send ID is required");
    if (t.send?.id === b.sendId) return jsonResponse(t.send, 200, req);
    const body = t.drafts.edits[t.drafts.selected].trim();
    if (!body || (t.channel === "linkedin" && body.length > 4000))
      throw new Error("Enter a reply within the channel's length limit");
    const send = review.beginSend(
      t.key,
      {
        id: b.sendId,
        status: "pending",
        body,
        variant: t.drafts.selected,
        generationId: t.drafts.id,
        startedAt: new Date().toISOString(),
      },
      Number(b.revision),
    );
    if (t.channel === "linkedin")
      return jsonResponse(await trackSend(() => sendLinkedIn(t, send, viewer)), 200, req);
    const r = t.email!;
    const request: InboxSendReplyRequest = {
      to: r.fromEmail,
      subject: r.subject || "Re:",
      body,
      identityId: r.sourceIdentityId!,
      threadKey: r.threadId ?? r.id,
      threadId: r.threadId,
      inReplyTo: r.messageId,
      replyToEmailId: r.sourceProvider === "oneshot" ? r.id : null,
      ...(r.sourceProvider === "smartlead" ? { inboundEmailId: r.id } : {}),
      sendRequestId: send.id,
    };
    const response = await sendReplyRoute(internalRequest(req, request));
    const result = (await response.json()) as { sent?: boolean; error?: string };
    const outcome =
      r.sourceProvider === "smartlead" || r.sourceProvider === "gmail"
        ? mailboxReplyOutcome(getLedger().outboundSends.get(replySendKey(send.id)))
        : null;
    const confirmed = response.ok && result.sent;
    const failed =
      outcome?.status === "failed" ||
      /was not sent|cannot be sent|required|does not match/.test(result.error ?? "");
    const next: ReplySendState = {
      ...send,
      status: confirmed ? "sent" : failed ? "failed" : "uncertain",
      error: result.error,
      sentAt: confirmed ? new Date().toISOString() : undefined,
    };
    review.updateSend(t.key, next);
    return jsonResponse(next, 200, req);
  } catch (e) {
    return failure(req, e);
  }
}

export async function repliesLinkedInRoute(req: Request) {
  try {
    const b = await payload(req);
    const workspace = currentWorkspaceName();
    const viewer = linkedInViewer(req);
    // Only the member who connected an account acts through it.
    if (
      typeof b.accountKey === "string" &&
      !getLinkedInInboxStore().visibleTo(b.accountKey, viewer)
    )
      throw new ForbiddenError("This LinkedIn account was connected by another member.");
    const a =
      typeof b.accountKey === "string"
        ? getLinkedInInboxStore().account(b.accountKey, viewer)
        : null;
    if (
      [
        "remove",
        "force-reconnect",
        "reconnect",
        "upgrade",
        "sync",
        "backfill",
        "backfill-status",
      ].includes(String(b.action)) &&
      !a
    ) {
      throw new Error("LinkedIn account not found. Refresh Replies and try again.");
    }
    if (b.action === "force-reconnect" && a)
      return jsonResponse(await forceReconnectLinkedInAccount(a.key), 200, req);
    if (b.action === "remove" && a)
      return jsonResponse(await removeLinkedInAccount(a.key), 200, req);
    if (a?.removedAt)
      throw new Error("This LinkedIn account has been removed. Connect an account to continue.");
    if (b.action === "refresh") {
      await refreshLinkedInInbox(true);
      return jsonResponse({ ok: true }, 200, req);
    }
    // The account that comes out of this sign-in belongs to the member who started it.
    if (b.action === "connect")
      return jsonResponse(
        await connectLinkedIn(workspace, currentMember(req)?.email ?? null),
        200,
        req,
      );
    if ((b.action === "reconnect" || b.action === "upgrade") && a) {
      // A refusal recorded when permissions were asked for with a second
      // connection says nothing about a reconnect of this account: drop it.
      if (b.action === "upgrade" && a.permissionUpgradeError) {
        getLinkedInInboxStore().saveAccount({ ...a, permissionUpgradeError: undefined });
      }
      return jsonResponse(
        await callLinkedIn(a.workspace, {
          kind: "connect",
          accountId: a.account.id,
          upgrade: b.action === "upgrade",
        }),
        200,
        req,
      );
    }
    if (b.action === "connection" && typeof b.intentId === "string") {
      const result = await callLinkedIn<{ status: string; failure_reason?: string }>(
        a?.workspace ?? workspace,
        {
          kind: "connection",
          intentId: b.intentId,
        },
      );
      if (result.status === "failed" && result.failure_reason === "duplicate_member" && a) {
        getLinkedInInboxStore().saveAccount({
          ...a,
          permissionUpgradeError:
            "OneShot refused the sign-in because this member is already connected (duplicate_member). Nothing changed: the account, its permissions and its imported history are as they were. Try the button again.",
        });
      }
      if (result.status === "completed") await refreshLinkedInInbox(true);
      return jsonResponse(result, 200, req);
    }
    if (b.action === "backfill-status" && a) return jsonResponse(backfillStatus(a.key), 200, req);
    if ((b.action === "sync" || b.action === "backfill") && a) {
      const job = startLinkedInBackfill(a.key);
      void resumeLinkedInBackfills().catch(() => {});
      return jsonResponse(job, 202, req);
    }
    throw new Error("Unknown LinkedIn action. Reload the dashboard and try again.");
  } catch (e) {
    return failure(req, e);
  }
}
export async function replyAssignRoute(req: Request) {
  try {
    const b = await payload(req);
    const viewer = linkedInViewer(req);
    const t = thread(b.key, viewer);
    if (t.send && ["pending", "uncertain"].includes(t.send.status))
      throw new Error("A reply is still being sent. Wait before changing assignment.");
    if (
      t.channel !== "linkedin" ||
      typeof b.workspace !== "string" ||
      !Number.isSafeInteger(b.prospectId)
    )
      throw new Error("Choose a workspace and prospect");
    const w = replyWorkspaces().find((w) => w.name === b.workspace);
    if (!w) throw new Error("Workspace not found");
    const db = openLedgerDatabase(join(w.home, "ledger.sqlite"), { readonly: true });
    try {
      if (!db.query("SELECT 1 FROM prospects WHERE id=?").get(b.prospectId as number))
        throw new Error("Prospect not found");
    } finally {
      db.close();
    }
    const store = getLinkedInInboxStore();
    store.assign(t.key, { workspace: b.workspace, prospectId: b.prospectId as number });
    store.deliver(store.thread(t.key, viewer)!, linkedInMatches());
    return jsonResponse({ ok: true }, 200, req);
  } catch (e) {
    return failure(req, e);
  }
}
export async function replyProspectsRoute(req: Request) {
  if (demoMode()) return jsonResponse({ prospects: [] }, 200, req);
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const prospects: Array<{ workspace: string; id: number; name: string; email: string | null }> =
    [];
  for (const w of replyWorkspaces()) {
    const db = openLedgerDatabase(join(w.home, "ledger.sqlite"), { readonly: true });
    try {
      prospects.push(
        ...db
          .query<{ id: number; name: string; email: string | null }, [string, string]>(
            "SELECT id,COALESCE(name,email,'Prospect ' || id) name,email FROM prospects WHERE name LIKE ? OR email LIKE ? ORDER BY name LIMIT 100",
          )
          .all(`%${q}%`, `%${q}%`)
          .map((p) => ({ id: p.id, name: p.name, email: p.email, workspace: w.name })),
      );
    } finally {
      db.close();
    }
  }
  return jsonResponse({ prospects }, 200, req);
}

export async function replyLearningRoute(req: Request) {
  try {
    if (demoMode())
      return jsonResponse(
        {
          enabled: false,
          version: 0,
          pending: false,
          imported: false,
          lastRefreshedAt: null,
          error: null,
          preferences: [],
        },
        200,
        req,
      );
    const learning = getReplyReviewStore().learning;
    const ledger = getLedger();
    const workspace = currentWorkspaceName();
    if (req.method === "POST") {
      const b = await payload(req);
      if (
        typeof b.enabled !== "boolean" ||
        (b.preferenceId !== undefined && (typeof b.preferenceId !== "string" || !b.preferenceId))
      )
        throw new Error("A learning setting is required");
      // A preference toggle is a guidance toggle in the ledger (#813); the
      // workspace switch still pauses evidence collection and synthesis.
      if (typeof b.preferenceId === "string")
        ledger.learning.setGuidanceEnabled(b.preferenceId, b.enabled);
      else learning.setEnabled(workspace, b.enabled);
    }
    const viewer = linkedInViewer(req);
    const status: ReplyLearningStatus = {
      ...learning.status(workspace),
      version: ledger.learning.guidanceVersion(),
      preferences: ledger.learning
        .listGuidance(true)
        .filter((g) => g.status !== "rolled_back")
        .map((g) => ({
          id: g.id,
          instruction: g.instruction,
          source: g.source,
          enabled: g.status === "enabled",
          // The rule is shared; a LinkedIn reply it was learned from is shown
          // only to the member who connected that account.
          evidence: (evidenceFor(viewer, g.evidence).samples ?? []).map((s, i) => ({
            id: `${g.id}:${i}`,
            threadKey: "",
            name: s.name ?? "",
            body: s.sent ?? "",
            original: s.original ?? null,
            feedback: s.feedback ?? [],
            historical: false,
            at: s.at ?? g.approvedAt,
          })),
        })),
      pendingProposals: ledger.learning.list({ kind: "preference", status: "pending" }).length,
    };
    return notStored(jsonResponse(status, 200, req));
  } catch (e) {
    return failure(req, e);
  }
}
