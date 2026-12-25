/**
 * The email a founder sends after a conversation on a call: drafted from what
 * they confirmed of that call and the offer the call kept, reviewed and
 * edited, then sent once (docs/calls.md). It never reads the transcript, its
 * suggestion or another call.
 */
import { createHash } from "node:crypto";
import {
  CALL_CHANGED_CODE,
  CALL_CONFIRMED_NOTES,
  CALL_OUTCOMES,
  isCallConversation,
  offersCallFollowup,
  type CallFollowupView,
  type CallOfferSnapshot,
  type CallRecordView,
} from "@oneshot-gtm/shared-types";
import {
  getLedger,
  isRecentlyContacted,
  isSendDeferred,
  isSuppressedRecipient,
  loadConfig,
  logEvent,
  memberPhoneKey,
  outboundSendKey,
  replySubject,
  sendEmail,
  sliceText,
  trackSend,
  transportAccepted,
  type CallFollowupRow,
  type EmailThread,
  type ProspectRecord,
} from "@oneshot-gtm/core";
import { complete, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import {
  firstNameFrom,
  hardBanFlags,
  humanizeDraft,
  lintEmail,
  repairWritingLints,
  signatureDirective,
  THREADED_SUBJECT_FLAGS,
  voiceBlock,
} from "./_lib.ts";
import { briefPlay, offerSnapshotOf } from "./_calls.ts";
import { introThreadFor, sequenceOffer } from "./_cadence.ts";

const MAX_BODY_WORDS = 110;
/** How much of the thread the prompt reads. */
const THREAD_EMAILS = 3;
const THREAD_BODY_CHARS = 1200;
/** The play a follow-up is recorded under for a prospect no play has emailed. */
const NO_PLAY = "call-followup";
/** Its `sequence_events` step: never a plan step, so no cadence reads it as one of its own. */
export const CALL_FOLLOWUP_STEP = -1;

const OFFER_CHANGED =
  "The prospect's offer changed after this was drafted. Regenerate it to write toward the offer they have now.";
const NOTES_CHANGED =
  "What you saved for this call changed after this was drafted. Regenerate it to use the call as it stands.";
const CHANGED_ELSEWHERE = "this follow-up was changed elsewhere; reload it and try again";
const SEND_HELD =
  "a send of this follow-up was started and is being confirmed: it is under way, or its outcome is unknown. Check the Sent folder before writing to them another way.";
/** What a refused Send adds: when the held send can be tried again. */
const retryHint = (staleMs: number) =>
  ` Send can be tried again ${Math.round(staleMs / 60_000)} minutes after it started; an email already accepted is recorded, not sent twice.`;

/** Thrown for a request refused here; the route answers with its status and message. */
export class CallFollowupError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 429 | 502,
    readonly code?: string,
  ) {
    super(message);
    this.name = "CallFollowupError";
  }
}

/** Who is asking: the signed-in member; no email is the install's local owner. */
export interface CallFollowupActor {
  email: string | null;
  role: "owner" | "member";
}

interface Draft {
  subject: string;
  body: string;
  threaded?: true;
}

function refuse(message: string, code?: string): never {
  throw new CallFollowupError(message, 409, code);
}

/**
 * The call and its prospect, for someone allowed to write its follow-up: the
 * member who placed the call or an owner, as for its confirmed notes. A call
 * with no recorded member is the owner's.
 */
function callFor(
  callId: number,
  actor: CallFollowupActor,
): { call: CallRecordView; prospect: ProspectRecord } {
  const ledger = getLedger();
  const call = ledger.getCall(callId);
  const prospect = call ? ledger.getProspectById(call.prospectId) : null;
  if (!call || !prospect) throw new CallFollowupError("call not found", 404);
  const placedBy = call.member ? memberPhoneKey(call.member) : null;
  if (actor.role !== "owner" && (placedBy == null || placedBy !== memberPhoneKey(actor.email)))
    throw new CallFollowupError(
      "only the member who placed this call, or an owner, can write its follow-up",
      403,
    );
  return { call, prospect };
}

/** Why this call gets no follow-up, by its outcome; null when it may. */
function outcomeRefusal(call: CallRecordView): string | null {
  if (call.outcome == null) return "log this call's outcome before writing a follow-up";
  if (offersCallFollowup(call.outcome)) return null;
  return isCallConversation(call.outcome)
    ? "no follow-up is written for a call logged not interested or do not contact"
    : "nobody spoke with the prospect on this call, so there is no conversation to follow up";
}

/** What the founder saved of the call, trimmed: the only account of it a follow-up reads. */
function confirmedOf(call: CallRecordView): { label: string; text: string }[] {
  const lines: { label: string; text: string }[] = [];
  const add = (label: string, text: string | null | undefined) => {
    const flat = text?.replace(/\s+/g, " ").trim();
    if (flat) lines.push({ label, text: flat });
  };
  add("Note", call.note);
  for (const { field, label } of CALL_CONFIRMED_NOTES) add(label, call[field]);
  add(
    "Promised",
    call.commitments
      ?.map((c) => c.trim())
      .filter(Boolean)
      .join("; "),
  );
  return lines;
}

/** Fingerprint of everything of the call a draft reads: any change makes the draft stale. */
function contextKeyOf(call: CallRecordView): string {
  return createHash("sha256")
    .update(JSON.stringify([call.outcome, confirmedOf(call)]))
    .digest("hex")
    .slice(0, 16);
}

/** The play the follow-up belongs to, found as the call brief finds its own. */
function playOf(call: CallRecordView): string | null {
  return briefPlay(call.prospectId, call.playName);
}

/** The prospect's offer today, read as the call brief reads it; null for none. */
function currentOffer(call: CallRecordView, prospect: ProspectRecord): CallOfferSnapshot | null {
  const playName = playOf(call);
  return playName ? offerSnapshotOf(sequenceOffer(prospect, playName)) : null;
}

function staleOf(
  call: CallRecordView,
  prospect: ProspectRecord,
  row: Pick<CallFollowupRow, "offerKey" | "contextKey">,
): CallFollowupView["stale"] {
  if ((currentOffer(call, prospect)?.key ?? null) !== row.offerKey)
    return { cause: "offer", reason: OFFER_CHANGED };
  if (contextKeyOf(call) !== row.contextKey) return { cause: "notes", reason: NOTES_CHANGED };
  return undefined;
}

function draftOf(row: CallFollowupRow): Draft {
  const stored = row.draft ?? {};
  return {
    subject: typeof stored["subject"] === "string" ? stored["subject"] : "",
    body: typeof stored["body"] === "string" ? stored["body"] : "",
    ...(stored["threaded"] === true ? { threaded: true as const } : {}),
  };
}

/** The writing checks a cadence follow-up gets, with the price, link and discount holds. */
function flagsOf(draft: Draft): string[] {
  return [
    ...new Set([
      ...lintEmail(draft.subject, draft.body, MAX_BODY_WORDS, undefined, {
        followUp: true,
        ...(draft.threaded ? { threadedSubject: true } : {}),
      }),
      ...hardBanFlags(draft.body),
    ]),
  ];
}

function viewOf(
  call: CallRecordView,
  prospect: ProspectRecord,
  row: CallFollowupRow,
): CallFollowupView {
  const draft = draftOf(row);
  const stale = row.sentAt ? undefined : staleOf(call, prospect, row);
  return {
    callId: row.callId,
    ...draft,
    flags: flagsOf(draft),
    revision: row.revision,
    draftedAt: row.createdAt,
    ...(stale ? { stale } : {}),
    ...(row.sendStartedAt && !row.sentAt ? { sendStartedAt: row.sendStartedAt } : {}),
    ...(row.sentAt ? { sentAt: row.sentAt } : {}),
  };
}

/** The call's follow-up as it stands; null when none was drafted. */
export function callFollowupFor(callId: number, actor: CallFollowupActor): CallFollowupView | null {
  const { call, prospect } = callFor(callId, actor);
  const row = getLedger().callFollowups.get(callId);
  return row ? viewOf(call, prospect, row) : null;
}

/** Why a write against `read` was refused, for the row as it stands now. `hint` ends a held send's reason. */
function writeRefusal(callId: number, hint = ""): never {
  const row = getLedger().callFollowups.get(callId);
  if (row?.sentAt) return refuse("this follow-up was sent; it can't be changed or sent again");
  if (row?.sendStartedAt) return refuse(SEND_HELD + hint);
  return refuse(CHANGED_ELSEWHERE, CALL_CHANGED_CODE);
}

/** The prompt for one call: the system text and the one user message. */
export function callFollowupPrompt(input: {
  call: CallRecordView;
  prospect: ProspectRecord;
  /** The offer the call kept. */
  offer: CallOfferSnapshot | null;
  /** The prospect's offer now, when it is not the one the call kept: the email is written toward it. */
  current?: CallOfferSnapshot | null;
  /** The emails already in the thread the follow-up replies in. */
  thread: { subject: string; body: string }[];
}): { system: string; user: string } {
  const { call, prospect, offer, current } = input;
  const cfg = loadConfig();
  const outcome = CALL_OUTCOMES.find((o) => o.outcome === call.outcome)?.title ?? "";
  const firstName = firstNameFrom(prospect.name);
  const user = [
    `FOUNDER: ${cfg.founderName ?? "(unknown)"}`,
    `PRODUCT: ${cfg.productOneLiner ?? "(unknown)"}`,
    `PROSPECT: ${prospect.name ?? "(unknown)"}`,
    ...(prospect.title?.trim() ? [`ROLE: ${prospect.title.replace(/\s+/g, " ").trim()}`] : []),
    `COMPANY: ${prospect.company ?? "(unknown)"}`,
    "",
    `CALL (${call.startedAt.slice(0, 10)}, logged: ${outcome}; what the founder confirmed):`,
    ...confirmedOf(call).map((line) => `${line.label}: ${line.text}`),
    ...(offer
      ? [
          "",
          `CALL OFFER (what the founder offered on the call): ${offer.offer}`,
          ...(offer.return?.trim() ? [`RETURN (what they get back): ${offer.return.trim()}`] : []),
          ...(offer.steps.trim() ? [`HOW (how the product delivers it): ${offer.steps}`] : []),
        ]
      : []),
    ...(current
      ? [
          "",
          `CURRENT OFFER (the founder's offer for this firm now; ${offer ? "it replaced CALL OFFER after the call" : "none was made on the call"}): ${current.offer}`,
          ...(current.return?.trim()
            ? [`CURRENT RETURN (what they get back): ${current.return.trim()}`]
            : []),
          ...(current.steps.trim()
            ? [`CURRENT HOW (how the product delivers it): ${current.steps}`]
            : []),
        ]
      : []),
    ...(input.thread.length > 0
      ? [
          "",
          "PRIOR EMAILS (already sent in the thread this email replies in):",
          ...input.thread.flatMap((e) => [`Subject: ${e.subject}`, e.body, "---"]),
        ]
      : []),
    "",
    voiceBlock("followup").text,
    ...(firstName ? ["", `PROSPECT_FIRST_NAME: ${firstName}`] : []),
  ].join("\n");
  return {
    system: loadPrompt("call-followup", { humanizer: "followup" }) + signatureDirective(),
    user,
  };
}

/** The first email of the prospect's play, as a thread to reply in; null when there is none. */
async function introOf(
  prospect: ProspectRecord,
  playName: string | null,
): Promise<{ subject: string; thread: EmailThread } | null> {
  const intro = playName && prospect.email ? await introThreadFor(prospect.id, playName) : null;
  if (!intro) return null;
  const { subject, ...thread } = intro;
  return { subject, thread };
}

/** The latest emails the play sent them: what a reply in its thread follows. */
function threadEmails(prospectId: number, playName: string): { subject: string; body: string }[] {
  return getLedger()
    .listSequenceEventsForProspectPlay(prospectId, playName)
    .filter((e) => e.channel === "email" && e.status !== "skipped")
    .map((e) => tryParseJsonObject<{ subject?: string; body?: string }>(e.metadata_json ?? "", {}))
    .filter((meta) => typeof meta.body === "string" && meta.body.trim())
    .slice(-THREAD_EMAILS)
    .map((meta) => ({
      subject: typeof meta.subject === "string" ? meta.subject : "(no subject)",
      body: sliceText(meta.body!, THREAD_BODY_CHARS),
    }));
}

/**
 * Draft the call's follow-up, or write an unsent one again. `revision` names
 * the draft being replaced (none for the first). Refused for a call that was
 * no conversation and one with nothing confirmed. It is written toward the
 * prospect's offer today and keeps that offer's key, so a later switch makes
 * it stale and writing it again clears that. With no offer today it is
 * written from the one the call kept.
 */
export async function draftCallFollowup(input: {
  callId: number;
  actor: CallFollowupActor;
  revision?: number | null;
  now?: Date;
}): Promise<CallFollowupView> {
  const ledger = getLedger();
  const { call, prospect } = callFor(input.callId, input.actor);
  const read = input.revision ?? null;
  const existing = ledger.callFollowups.get(call.id);
  const open = existing
    ? existing.revision === read && existing.sendStartedAt == null
    : read == null;
  if (!open) writeRefusal(call.id);
  const refusal = outcomeRefusal(call);
  if (refusal) refuse(refusal);
  if (confirmedOf(call).length === 0)
    refuse("save your notes on this call first: a follow-up is written from what you confirmed");
  const offer = ledger.getCallOffer(call.id);
  const current = currentOffer(call, prospect);
  const contextKey = contextKeyOf(call);
  const play = playOf(call);
  const intro = await introOf(prospect, play);
  const thread = intro ? threadEmails(prospect.id, play!) : [];
  const { system, user } = callFollowupPrompt({
    call,
    prospect,
    offer,
    current: current && current.key !== offer?.key ? current : null,
    thread,
  });
  const messages: Parameters<typeof repairWritingLints>[0] = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  const res = await complete({ messages, temperature: 0.6, maxTokens: 500 });
  const parsed = tryParseJsonObject<{ subject?: unknown; body?: unknown }>(res.content, {});
  if (typeof parsed.subject !== "string" || typeof parsed.body !== "string" || !parsed.body.trim())
    throw new CallFollowupError("the model returned no usable draft; try again", 502);
  const written = await repairWritingLints(
    messages,
    humanizeDraft({ subject: parsed.subject.trim(), body: parsed.body.trim() }),
    {
      promptName: "call-followup",
      temperature: 0.4,
      maxTokens: 500,
      maxBodyWords: MAX_BODY_WORDS,
      followUp: true,
      hardBans: true,
      ...(intro ? { skipFlags: THREADED_SUBJECT_FLAGS } : {}),
    },
  );
  const draft: Draft = intro
    ? { subject: replySubject(intro.subject), body: written.body, threaded: true }
    : written;
  const revision = ledger.callFollowups.write({
    callId: call.id,
    draft: { ...draft },
    offerKey: current?.key ?? null,
    contextKey,
    read,
    at: (input.now ?? new Date()).toISOString(),
  });
  if (revision == null) writeRefusal(call.id);
  return callFollowupFor(call.id, input.actor)!;
}

/** Save the founder's edit of an unsent draft. A threaded one keeps its thread's subject. */
export function saveCallFollowup(input: {
  callId: number;
  actor: CallFollowupActor;
  revision: number;
  subject: string;
  body: string;
}): CallFollowupView {
  const ledger = getLedger();
  const { call } = callFor(input.callId, input.actor);
  const row = ledger.callFollowups.get(call.id);
  if (!row) throw new CallFollowupError("no follow-up drafted for this call", 404);
  const stored = draftOf(row);
  const draft: Draft = {
    ...stored,
    subject: stored.threaded ? stored.subject : input.subject.trim(),
    body: input.body.trim(),
  };
  if (
    ledger.callFollowups.edit({ callId: call.id, draft: { ...draft }, read: input.revision }) ==
    null
  )
    writeRefusal(call.id);
  return callFollowupFor(call.id, input.actor)!;
}

/**
 * Send the reviewed draft, once. The row is claimed in one statement and what
 * the send depends on is read again under the claim. `sendEmail` refuses a
 * suppressed or do-not-contact recipient and keys the send. A send that
 * certainly did not go out gives the claim back; an unknown outcome, or one
 * that went out unrecorded, keeps it. A claim older than `staleMs` is taken
 * over: under the same key the retry records an accepted email, never resends.
 */
export async function sendCallFollowup(input: {
  callId: number;
  actor: CallFollowupActor;
  revision: number;
  /** How long a started send holds the follow-up before another Send may take it over. */
  staleMs: number;
  now?: Date;
}): Promise<CallFollowupView> {
  const ledger = getLedger();
  const callId = callFor(input.callId, input.actor).call.id;
  if (!ledger.callFollowups.get(callId))
    throw new CallFollowupError("no follow-up drafted for this call", 404);
  const now = input.now ?? new Date();
  const at = now.toISOString();
  const staleBefore = new Date(now.getTime() - input.staleMs).toISOString();
  const hint = retryHint(input.staleMs);
  // One email per call, whatever play it is recorded under: a retry keeps the key.
  const key = outboundSendKey({ play: NO_PLAY, who: `call:${callId}`, step: "sent" });
  if (!ledger.callFollowups.claimSend({ callId, revision: input.revision, at, staleBefore }))
    writeRefusal(callId, hint);
  const release = () => ledger.callFollowups.releaseSend({ callId, at });
  await trackSend(async () => {
    let ready: Awaited<ReturnType<typeof readyToSend>>;
    try {
      ready = await readyToSend(callId, input.actor, key);
    } catch (err) {
      release();
      throw err;
    }
    const { prospect, playName, to, subject, body, thread } = ready;
    let sent: Awaited<ReturnType<typeof sendEmail>>;
    try {
      sent = await sendEmail(
        {
          to,
          subject,
          body,
          idempotencyKey: key,
          ...(thread ? { thread } : {}),
        },
        {
          playName,
          memo: `${playName} call follow-up → ${to}`,
          decisionContext: { source: "call-followup", callId, prospectId: prospect.id },
        },
      );
    } catch (err) {
      const message = (err as Error)?.message ?? "send failed";
      if ((err as Error)?.name === "UncertainSendError") {
        logEvent("call.followup.send_unconfirmed", { call_id: callId }, "warn");
        refuse(`${message}. ${SEND_HELD}${hint}`);
      }
      release();
      if (isSuppressedRecipient(err) || isRecentlyContacted(err)) refuse(message);
      throw new CallFollowupError(message, isSendDeferred(err) ? 429 : 502);
    }
    ledger.inTransaction(() => {
      const stamped = ledger.callFollowups.markSent({
        callId,
        at,
        sentAt: new Date().toISOString(),
        messageRef: String(sent.result.request_id ?? sent.receiptId),
      });
      // Taken over meanwhile: that send records the one touch.
      if (!stamped) return;
      ledger.recordSequenceEvent({
        prospectId: prospect.id,
        playName,
        stepIndex: CALL_FOLLOWUP_STEP,
        channel: "email",
        status: "sent",
        receiptId: sent.receiptId,
        // What went out: a retry of an accepted send records that email, not the draft since.
        metadata: {
          subject: sent.subject ?? subject,
          body: ledger.outboundSends.get(key)?.body ?? body,
          label: "call follow-up",
          callId,
        },
      });
    });
  });
  logEvent("call.followup.sent", { call_id: callId });
  return callFollowupFor(callId, input.actor)!;
}

/**
 * The claimed draft as it goes out, read again under the claim; throws the
 * refusal when it may not. An email a transport already accepted under `key`
 * is out: nothing about the draft holds its record back.
 */
async function readyToSend(callId: number, actor: CallFollowupActor, key: string) {
  const ledger = getLedger();
  const { call, prospect } = callFor(callId, actor);
  const row = ledger.callFollowups.get(callId)!;
  const draft = draftOf(row);
  const flags = flagsOf(draft);
  const prior = ledger.outboundSends.get(key);
  const refusal =
    (prospect.email?.trim() ? null : "this prospect has no email address") ??
    (prior && transportAccepted(prior)
      ? null
      : (outcomeRefusal(call) ??
        staleOf(call, prospect, row)?.reason ??
        (flags.length > 0
          ? `draft held by lint (${flags.join(", ")}): edit it or regenerate`
          : null)));
  if (refusal) refuse(refusal);
  const play = playOf(call);
  const intro = await introOf(prospect, play);
  return {
    prospect,
    playName: play ?? NO_PLAY,
    to: prospect.email!.trim(),
    subject: intro ? replySubject(intro.subject) : draft.subject,
    body: draft.body,
    thread: intro?.thread ?? null,
  };
}
