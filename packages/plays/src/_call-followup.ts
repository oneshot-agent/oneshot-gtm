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
  callHasConfirmed,
  isCallConversation,
  offersCallFollowup,
  type CallFollowupView,
  type CallOfferSnapshot,
  type CallRecordView,
} from "@oneshot-gtm/shared-types";
import {
  acceptedSendTime,
  getLedger,
  isRecentlyContacted,
  isSuppressedRecipient,
  isThreadUnavailable,
  loadConfig,
  logEvent,
  memberPhoneKey,
  outboundSendKey,
  recoverAcceptedEmailReceipt,
  replySubject,
  resolveIdentities,
  sendEmail,
  sliceText,
  sqliteToIso,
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
  mentionsClosingPeriod,
  repairWritingLints,
  signatureDirective,
  THREADED_SUBJECT_FLAGS,
  voiceBlock,
} from "./_lib.ts";
import { briefPlay, callWriteHooks, offerSnapshotOf } from "./_calls.ts";
import { introThreadFor, sequenceOffer } from "./_cadence.ts";

const MAX_BODY_WORDS = 110;
/** How much of the thread the prompt reads. */
const THREAD_EMAILS = 3;
const THREAD_BODY_CHARS = 1200;
/** The play a follow-up is recorded under for a prospect no play has emailed. */
const NO_PLAY = "call-followup";
/** Its `sequence_events` step: never a plan step, so no cadence reads it as one of its own. */
export const CALL_FOLLOWUP_STEP = -1;

/** How long a send with no word of its outcome holds the draft before it is given up. */
export const SEND_UNCONFIRMED_MS = 15 * 60_000;

/**
 * Cadence checks this email does not get. It states what was confirmed on a
 * real call: its prompt forbids introducing the product again, and a new
 * thread's subject may say it is following up.
 */
const NOT_CHECKED: readonly string[] = ["no-product-line", "signoff-subject"];

const OFFER_CHANGED =
  "The prospect's offer changed after this was drafted. Regenerate it to write toward the offer they have now.";
const NOTES_CHANGED =
  "What you saved for this call changed after this was drafted. Regenerate it to use the call as it stands.";
const CHANGED_ELSEWHERE = "this follow-up was changed elsewhere; reload it and try again";
const THREAD_CHANGED =
  "The email thread this follow-up would reply in changed after it was drafted. Regenerate it.";
const THREAD_UNAVAILABLE =
  "This thread can't be replied in from this mailbox. Regenerate writes it as a new email.";
const WENT_OUT = "check whether it went out (the mailbox's Sent folder, where it has one)";
const SEND_HELD = `a send of this follow-up was started and its outcome is not confirmed yet: ${WENT_OUT}. With no word of it, the draft unlocks 15 minutes after that send started.`;
const SEND_UNCONFIRMED = `An earlier send of this follow-up was not confirmed: ${WENT_OUT}, then press Send again.`;

/** Thrown for a request refused here; the route answers with its status and message. */
export class CallFollowupError extends Error {
  constructor(
    message: string,
    readonly status: 403 | 404 | 409 | 429 | 502,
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
  /** The email it replies under, by that email's id on its transport; absent for a new thread. */
  thread?: string;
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
    return { reason: OFFER_CHANGED };
  if (contextKeyOf(call) !== row.contextKey) return { reason: NOTES_CHANGED };
  return undefined;
}

function draftOf(row: CallFollowupRow): Draft {
  const stored = row.draft ?? {};
  return {
    subject: typeof stored["subject"] === "string" ? stored["subject"] : "",
    body: typeof stored["body"] === "string" ? stored["body"] : "",
    ...(typeof stored["thread"] === "string" ? { thread: stored["thread"] } : {}),
  };
}

/**
 * The checks this call's follow-up skips: `NOT_CHECKED`, and a closing
 * quarter or year only when what the founder confirmed names one itself.
 */
function notChecked(call: CallRecordView): readonly string[] {
  const confirmed = confirmedOf(call).map((line) => line.text);
  return mentionsClosingPeriod(confirmed.join("\n"))
    ? [...NOT_CHECKED, "closing-period"]
    : NOT_CHECKED;
}

/**
 * The writing checks a cadence follow-up gets, less `notChecked`, with the
 * price, link and discount holds. Those read the subject too when it is the
 * draft's own: a reply's is the thread's.
 */
function flagsOf(draft: Draft, call: CallRecordView): string[] {
  const skipped = notChecked(call);
  return [
    ...new Set([
      ...lintEmail(draft.subject, draft.body, MAX_BODY_WORDS, undefined, {
        followUp: true,
        ...(draft.thread ? { threadedSubject: true } : {}),
      }),
      ...hardBanFlags(draft.thread ? draft.body : `${draft.subject}\n${draft.body}`),
    ]),
  ].filter((flag) => !skipped.includes(flag));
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
    subject: draft.subject,
    body: draft.body,
    ...(draft.thread ? { threaded: true as const } : {}),
    flags: flagsOf(draft, call),
    revision: row.revision,
    ...(stale ? { stale } : {}),
    ...(row.sendStartedAt && !row.sentAt ? { sendStartedAt: row.sendStartedAt } : {}),
    ...(row.sentAt ? { sentAt: row.sentAt } : {}),
    ...(row.unconfirmedAt && !row.sentAt ? { unconfirmedSend: true as const } : {}),
  };
}

/**
 * The call's follow-up as it stands; null when none was drafted. A started
 * send is settled from its own record first (`settleSend`).
 */
export function callFollowupFor(
  callId: number,
  actor: CallFollowupActor,
  now: Date = new Date(),
): CallFollowupView | null {
  const { call, prospect } = callFor(callId, actor);
  settleSend(call, prospect, now);
  const row = getLedger().callFollowups.get(callId);
  return row ? viewOf(call, prospect, row) : null;
}

/** Why a write against `read` was refused, for the row as it stands now. */
function writeRefusal(callId: number): never {
  const row = getLedger().callFollowups.get(callId);
  if (row?.sentAt) return refuse("this follow-up was sent; it can't be changed or sent again");
  if (row?.sendStartedAt) return refuse(SEND_HELD);
  return refuse(CHANGED_ELSEWHERE, CALL_CHANGED_CODE);
}

/** Calls whose send is under way in this process: never settled by another read meanwhile. */
const sending = new Set<number>();

/** One key per started send: a send begun after an earlier one was given up is a new email. */
const sendKeyOf = (callId: number, at: string) =>
  outboundSendKey({ play: NO_PLAY, who: `call:${callId}`, step: at });

/** A mailbox whose sends are keyed in `outbound_sends`: all but a provider's own API. */
const keyed = (m: ReturnType<typeof resolveIdentities>[number]): boolean =>
  !(m.provider === "smartlead" && m.sendVia !== "smtp");

/**
 * Whether the mailbox this address will be sent from writes its send record
 * before it is called: with no record, nothing was sent. Asked when a send
 * is claimed and kept on the row, so a later change of mailbox says nothing.
 */
function recordsBeforeSending(email: string): boolean {
  const mailboxes = resolveIdentities(loadConfig());
  const pinned = getLedger().getSenderAssignment(email);
  // Routed to none yet: whichever takes it must be one that records first.
  if (!pinned) return mailboxes.every(keyed);
  const mailbox = mailboxes.find((m) => m.id === pinned);
  return !!mailbox && keyed(mailbox);
}

/** One step -1 touch for an email of this call that went out. */
function recordTouch(
  call: CallRecordView,
  sent: { at: string; receiptId: number; email: Draft },
): void {
  getLedger().recordSequenceEvent({
    prospectId: call.prospectId,
    playName: playOf(call) ?? NO_PLAY,
    stepIndex: CALL_FOLLOWUP_STEP,
    channel: "email",
    status: "sent",
    receiptId: sent.receiptId,
    createdAt: sent.at,
    metadata: {
      subject: sent.email.subject,
      body: sent.email.body,
      label: "call follow-up",
      callId: call.id,
      // The thread it replied in, so a later follow-up reads only its own thread's emails.
      ...(sent.email.thread ? { thread: sent.email.thread } : {}),
    },
  });
}

/** Stamp the follow-up sent by the send begun at `at` and write its one touch, with the email as it went out. */
function recordSent(input: {
  call: CallRecordView;
  at: string;
  sentAt: string;
  receiptId: number;
  email: Draft;
}): void {
  const ledger = getLedger();
  const { call, email } = input;
  ledger.inTransaction(() => {
    const stamped = ledger.callFollowups.markSent({
      callId: call.id,
      at: input.at,
      sentAt: input.sentAt,
      draft: { ...email },
    });
    // Already recorded as sent: `settleSend` gives this email its touch.
    if (stamped) recordTouch(call, { at: input.sentAt, receiptId: input.receiptId, email });
  });
  logEvent("call.followup.sent", { call_id: call.id });
}

/**
 * Settle a started send from its own record, on a read and never by sending
 * again. Accepted by its mailbox (this send, or any given up earlier): sent,
 * as that record has it, whatever happened to the prospect or the draft
 * since. Failed before a mailbox took it, or no record where one is written
 * first: released. Otherwise it is given up once `SEND_UNCONFIRMED_MS` old.
 * A send still running here is left alone unless it settles itself (`own`).
 */
function settleSend(call: CallRecordView, prospect: ProspectRecord, now: Date, own = false): void {
  const ledger = getLedger();
  const row = ledger.callFollowups.get(call.id);
  if (!row || (!own && sending.has(call.id))) return;
  // Every send this call ever started is keyed under this prefix, separator included.
  const prefix = sendKeyOf(call.id, "");
  const sends = ledger.outboundSends
    .withKeyPrefix(prefix)
    // An attempt its process died in is unknown, which the Sent check can then settle.
    .map((s) =>
      s.status === "pending" ? ledger.outboundSends.settleStalePending(s.key, now)! : s,
    );
  const touched = new Set(
    ledger
      .listSequenceEventsForProspect(call.prospectId)
      .filter((e) => e.step_index === CALL_FOLLOWUP_STEP)
      .map((e) => (e as { receipt_id?: number | null }).receipt_id),
  );
  for (const accepted of sends.filter((s) => transportAccepted(s))) {
    const playName = playOf(call) ?? NO_PLAY;
    const receiptId =
      accepted.receiptId ??
      recoverAcceptedEmailReceipt(accepted.key, accepted.recipient, {
        playName,
        memo: `${playName} call follow-up → ${accepted.recipient}`,
        decisionContext: { source: "call-followup", callId: call.id, prospectId: prospect.id },
      });
    const sentAt = acceptedSendTime(accepted);
    const email = { ...draftOf(row), subject: accepted.subject, body: accepted.body };
    const at = accepted.key.slice(prefix.length);
    // The first one found stamps the follow-up; another that also went out gets its own touch.
    if (!ledger.callFollowups.get(call.id)?.sentAt)
      recordSent({ call, at, sentAt, receiptId, email });
    else if (!touched.has(receiptId)) recordTouch(call, { at: sentAt, receiptId, email });
    touched.add(receiptId);
  }
  const at = row.sendStartedAt;
  if (!at || ledger.callFollowups.get(call.id)?.sentAt) return;
  const sent = sends.find((s) => s.key === sendKeyOf(call.id, at));
  // A failed attempt that was once unknown is no proof it never went out.
  const notSent = sent ? sent.status === "failed" && !sent.exactResend : row.sendKeyed;
  if (notSent) ledger.callFollowups.releaseSend({ callId: call.id, at });
  else if (now.getTime() - Date.parse(at) >= SEND_UNCONFIRMED_MS)
    ledger.callFollowups.releaseUnconfirmed({ callId: call.id, at });
}

// A save of the call, or deleting its recording, settles a started send first, as a read does.
callWriteHooks.settleFollowup = (callId, now) => {
  const call = getLedger().getCall(callId);
  const prospect = call ? getLedger().getProspectById(call.prospectId) : null;
  if (call && prospect) settleSend(call, prospect, now);
};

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
          offer.unverified
            ? `OFFER WHEN LOGGED (the founder's offer for this firm when the call was logged; not known to be the one made on the call): ${offer.offer}`
            : `CALL OFFER (what the founder offered on the call): ${offer.offer}`,
          ...(offer.return?.trim() ? [`RETURN (what they get back): ${offer.return.trim()}`] : []),
          ...(offer.steps.trim() ? [`HOW (how the product delivers it): ${offer.steps}`] : []),
        ]
      : []),
    ...(current
      ? [
          "",
          `CURRENT OFFER (the founder's offer for this firm now; ${offer ? `it replaced ${offer.unverified ? "OFFER WHEN LOGGED" : "CALL OFFER"} after the call` : "none was made on the call"}): ${current.offer}`,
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

/**
 * The email of the prospect's play a follow-up replies under: its first
 * email, else an earlier call follow-up. Null for a new thread.
 */
async function introOf(
  prospect: ProspectRecord,
  playName: string | null,
): Promise<{ subject: string; thread: EmailThread; ref: string; starter: boolean } | null> {
  if (!playName || !prospect.email) return null;
  const first = await introThreadFor(prospect.id, playName);
  const intro = first ?? (await introThreadFor(prospect.id, playName, true, CALL_FOLLOWUP_STEP));
  if (!intro) return null;
  const { subject, ...thread } = intro;
  const ref =
    thread.oneshotEmailId ?? thread.inReplyTo ?? thread.gmailThreadId ?? thread.identityId;
  // `starter`: the thread is one an earlier call follow-up began.
  return { subject, thread, ref, starter: !first };
}

/** The newest emails the play sent them, by when they went out: what a reply in its thread follows. */
function threadEmails(
  prospectId: number,
  playName: string,
  intro: { ref: string; starter: boolean },
): { subject: string; body: string }[] {
  type Meta = { subject?: string; body?: string; thread?: string };
  const emails = getLedger()
    .listSequenceEventsForProspectPlay(prospectId, playName)
    .filter((e) => e.channel === "email" && e.status !== "skipped")
    .map((e) => ({ e, meta: tryParseJsonObject<Meta>(e.metadata_json ?? "", {}) }));
  const starter = intro.starter && emails.find((x) => x.e.step_index === CALL_FOLLOWUP_STEP)?.e;
  return (
    emails
      // A call follow-up only when it is in this thread: sent as a reply in it, or the one that began it.
      .filter((x) => x.e.step_index >= 0 || x.meta.thread === intro.ref || x.e === starter)
      .toSorted((a, b) => sqliteToIso(a.e.created_at).localeCompare(sqliteToIso(b.e.created_at)))
      .map((x) => x.meta)
      .filter((meta) => typeof meta.body === "string" && meta.body.trim())
      .slice(-THREAD_EMAILS)
      .map((meta) => ({
        subject: typeof meta.subject === "string" ? meta.subject : "(no subject)",
        body: sliceText(meta.body!, THREAD_BODY_CHARS),
      }))
  );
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
  const now = input.now ?? new Date();
  const { call, prospect } = callFor(input.callId, input.actor);
  settleSend(call, prospect, now);
  const read = input.revision ?? null;
  const existing = ledger.callFollowups.get(call.id);
  const open = existing
    ? existing.revision === read && existing.sendStartedAt == null
    : read == null;
  if (!open) writeRefusal(call.id);
  const refusal = outcomeRefusal(call);
  if (refusal) refuse(refusal);
  if (!callHasConfirmed(call))
    refuse("save your notes on this call first: a follow-up is written from what you confirmed");
  const offer = ledger.getCallOffer(call.id);
  const current = currentOffer(call, prospect);
  const contextKey = contextKeyOf(call);
  const play = playOf(call);
  // A thread a send found unusable is not written for again: a new email.
  const intro = existing?.noThread ? null : await introOf(prospect, play);
  const thread = intro ? threadEmails(prospect.id, play!, intro) : [];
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
      skipFlags: [...notChecked(call), ...(intro ? THREADED_SUBJECT_FLAGS : [])],
    },
  );
  const draft: Draft = intro
    ? { subject: replySubject(intro.subject), body: written.body, thread: intro.ref }
    : written;
  const revision = ledger.callFollowups.write({
    callId: call.id,
    draft: { ...draft },
    offerKey: current?.key ?? null,
    contextKey,
    read,
    at: now.toISOString(),
  });
  if (revision == null) writeRefusal(call.id);
  return callFollowupFor(call.id, input.actor, now)!;
}

/** Save the founder's edit of an unsent draft. A threaded one keeps its thread's subject. */
export function saveCallFollowup(input: {
  callId: number;
  actor: CallFollowupActor;
  revision: number;
  subject: string;
  body: string;
  now?: Date;
}): CallFollowupView {
  const ledger = getLedger();
  const now = input.now ?? new Date();
  const { call, prospect } = callFor(input.callId, input.actor);
  settleSend(call, prospect, now);
  const row = ledger.callFollowups.get(call.id);
  if (!row) throw new CallFollowupError("no follow-up drafted for this call", 404);
  const stored = draftOf(row);
  const draft: Draft = {
    ...stored,
    subject: stored.thread ? stored.subject : input.subject.trim(),
    body: input.body.trim(),
  };
  if (
    ledger.callFollowups.edit({ callId: call.id, draft: { ...draft }, read: input.revision }) ==
    null
  )
    writeRefusal(call.id);
  return callFollowupFor(call.id, input.actor, now)!;
}

/**
 * Send the reviewed draft. The row is claimed in one statement and what the
 * send depends on is read again under the claim. A refusal before any
 * transport gives the claim back. After that the provider is not called
 * again for this claim: what became of the send is read from its own record
 * (`settleSend`), here and on every later read.
 */
export async function sendCallFollowup(input: {
  callId: number;
  actor: CallFollowupActor;
  revision: number;
  /** The founder saw that an earlier send was not confirmed, and sends again anyway. */
  acknowledgeUnconfirmed?: boolean;
  now?: Date;
}): Promise<CallFollowupView> {
  const ledger = getLedger();
  const now = input.now ?? new Date();
  const { call, prospect } = callFor(input.callId, input.actor);
  const callId = call.id;
  const before = ledger.callFollowups.get(callId);
  if (!before) throw new CallFollowupError("no follow-up drafted for this call", 404);
  settleSend(call, prospect, now);
  const settled = ledger.callFollowups.get(callId);
  // An earlier send turned out accepted: it is recorded, and nothing is sent.
  if (!before.sentAt && settled?.sentAt) return callFollowupFor(callId, input.actor, now)!;
  // An earlier send may have gone out: only a press made with that warning in view sends again.
  const open = !settled?.sentAt && !settled?.sendStartedAt;
  if (settled?.unconfirmedAt && open && !input.acknowledgeUnconfirmed) refuse(SEND_UNCONFIRMED);
  const at = now.toISOString();
  const keyed = !!prospect.email && recordsBeforeSending(prospect.email);
  if (!ledger.callFollowups.claimSend({ callId, revision: input.revision, at, keyed }))
    writeRefusal(callId);
  const release = () => ledger.callFollowups.releaseSend({ callId, at });
  sending.add(callId);
  await trackSend(async () => {
    let ready: Awaited<ReturnType<typeof readyToSend>>;
    try {
      ready = await readyToSend(callId, input.actor);
    } catch (err) {
      release();
      throw err;
    }
    const { playName, to, draft, thread } = ready;
    let sent: Awaited<ReturnType<typeof sendEmail>>;
    try {
      sent = await sendEmail(
        {
          to,
          subject: draft.subject,
          body: draft.body,
          idempotencyKey: sendKeyOf(callId, at),
          // Reviewed as a reply: it goes out in that thread or not at all.
          ...(thread ? { thread, requireThread: true } : {}),
        },
        {
          playName,
          memo: `${playName} call follow-up → ${to}`,
          decisionContext: { source: "call-followup", callId, prospectId: prospect.id },
        },
      );
    } catch (err) {
      const message = (err as Error)?.message ?? "send failed";
      const deferred = (err as Error)?.name === "SendDeferredError";
      // Refused before any transport took it: nothing went out.
      if (
        deferred ||
        isSuppressedRecipient(err) ||
        isRecentlyContacted(err) ||
        isThreadUnavailable(err)
      ) {
        release();
        if (deferred) throw new CallFollowupError(message, 429);
        if (!isThreadUnavailable(err)) refuse(message);
        ledger.callFollowups.markNoThread(callId);
        refuse(THREAD_UNAVAILABLE);
      }
      settleSend(call, prospect, now, true);
      const after = ledger.callFollowups.get(callId);
      if (after?.sentAt) return;
      if (after?.sendStartedAt !== at) throw new CallFollowupError(message, 502);
      logEvent("call.followup.send_unconfirmed", { call_id: callId }, "warn");
      refuse(`${message}. ${SEND_HELD}`);
    }
    recordSent({
      call,
      at,
      sentAt: new Date().toISOString(),
      receiptId: sent.receiptId,
      email: { ...draft, subject: sent.subject ?? draft.subject },
    });
  }).finally(() => sending.delete(callId));
  return callFollowupFor(callId, input.actor, now)!;
}

/**
 * The claimed draft as it goes out; throws the refusal when it may not.
 * Everything is read after the one wait (the thread lookup), so a correction
 * saved meanwhile stops the send.
 */
async function readyToSend(callId: number, actor: CallFollowupActor) {
  const first = callFor(callId, actor);
  const play = playOf(first.call);
  const noThread = getLedger().callFollowups.get(callId)?.noThread;
  const intro = noThread ? null : await introOf(first.prospect, play);
  const { call, prospect } = callFor(callId, actor);
  const row = getLedger().callFollowups.get(callId)!;
  const draft = draftOf(row);
  const flags = flagsOf(draft, call);
  const refusal =
    outcomeRefusal(call) ??
    (prospect.email?.trim() ? null : "this prospect has no email address") ??
    staleOf(call, prospect, row)?.reason ??
    (flags.length > 0 ? `draft held by lint (${flags.join(", ")}): edit it or regenerate` : null) ??
    // Reviewed as a reply in one thread, or as a new email: not another.
    ((intro?.ref ?? null) === (draft.thread ?? null) ? null : THREAD_CHANGED);
  if (refusal) refuse(refusal);
  return {
    playName: play ?? NO_PLAY,
    to: prospect.email!.trim(),
    draft,
    thread: intro?.thread ?? null,
  };
}
