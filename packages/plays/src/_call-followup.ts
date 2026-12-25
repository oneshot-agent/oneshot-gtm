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
  acceptedSendTime,
  getLedger,
  isRecentlyContacted,
  isSuppressedRecipient,
  loadConfig,
  logEvent,
  memberPhoneKey,
  outboundSendKey,
  recoverAcceptedEmailReceipt,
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

/**
 * Cadence checks this email does not get. It states what was confirmed on a
 * real call: its prompt forbids introducing the product again, a new thread's
 * subject may say it is following up, and an agreed next step may name a
 * quarter's or a year's end.
 */
const NOT_CHECKED: readonly string[] = ["no-product-line", "signoff-subject", "closing-period"];

const OFFER_CHANGED =
  "The prospect's offer changed after this was drafted. Regenerate it to write toward the offer they have now.";
const NOTES_CHANGED =
  "What you saved for this call changed after this was drafted. Regenerate it to use the call as it stands.";
const CHANGED_ELSEWHERE = "this follow-up was changed elsewhere; reload it and try again";
const THREAD_CHANGED =
  "The email thread this follow-up would reply in changed after it was drafted. Regenerate it.";
const SEND_HELD =
  "a send of this follow-up was started and its outcome is not confirmed. Check the mailbox's Sent folder: this follow-up will not be sent again.";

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
    return { reason: OFFER_CHANGED };
  if (contextKeyOf(call) !== row.contextKey) return { reason: NOTES_CHANGED };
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

/**
 * The writing checks a cadence follow-up gets, less `NOT_CHECKED`, with the
 * price, link and discount holds. Those read the subject too when it is the
 * draft's own: a threaded one is the thread's.
 */
function flagsOf(draft: Draft): string[] {
  return [
    ...new Set([
      ...lintEmail(draft.subject, draft.body, MAX_BODY_WORDS, undefined, {
        followUp: true,
        ...(draft.threaded ? { threadedSubject: true } : {}),
      }),
      ...hardBanFlags(draft.threaded ? draft.body : `${draft.subject}\n${draft.body}`),
    ]),
  ].filter((flag) => !NOT_CHECKED.includes(flag));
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
    ...(stale ? { stale } : {}),
    ...(row.sendStartedAt && !row.sentAt ? { sendStartedAt: row.sendStartedAt } : {}),
    ...(row.sentAt ? { sentAt: row.sentAt } : {}),
  };
}

/**
 * The call's follow-up as it stands; null when none was drafted. A started
 * send is read from its own record first (`reconcileSend`).
 */
export function callFollowupFor(callId: number, actor: CallFollowupActor): CallFollowupView | null {
  const { call, prospect } = callFor(callId, actor);
  reconcileSend(call, prospect);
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

/** Calls whose send is under way in this process: its own outcome is not read as final yet. */
const sending = new Set<number>();

/** One email per call, whatever play it is recorded under. */
const sendKeyOf = (callId: number) =>
  outboundSendKey({ play: NO_PLAY, who: `call:${callId}`, step: "sent" });

/** Stamp the claim taken at `at` as sent and write its one touch, with the email as it went out. */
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
    // Already recorded from the send's own record: one touch.
    if (!stamped) return;
    ledger.recordSequenceEvent({
      prospectId: call.prospectId,
      playName: playOf(call) ?? NO_PLAY,
      stepIndex: CALL_FOLLOWUP_STEP,
      channel: "email",
      status: "sent",
      receiptId: input.receiptId,
      createdAt: input.sentAt,
      metadata: {
        subject: email.subject,
        body: email.body,
        label: "call follow-up",
        callId: call.id,
      },
    });
  });
  logEvent("call.followup.sent", { call_id: call.id });
}

/**
 * What became of a started send, read from the send's own record and never by
 * sending again. Accepted by its transport: recorded as sent now, with the
 * subject and body on that record, whatever has happened to the prospect
 * since. Failed before any transport took it: the claim is given back. Anything
 * else (unknown, unconfirmed, no record at all) stays claimed.
 */
function reconcileSend(call: CallRecordView, prospect: ProspectRecord, own = false): void {
  const ledger = getLedger();
  const row = ledger.callFollowups.get(call.id);
  if (!row?.sendStartedAt || row.sentAt) return;
  const key = sendKeyOf(call.id);
  const sent = ledger.outboundSends.get(key);
  if (!sent) return;
  if (transportAccepted(sent)) {
    const playName = playOf(call) ?? NO_PLAY;
    recordSent({
      call,
      at: row.sendStartedAt,
      sentAt: acceptedSendTime(sent),
      receiptId: recoverAcceptedEmailReceipt(key, sent.recipient, {
        playName,
        memo: `${playName} call follow-up → ${sent.recipient}`,
        decisionContext: { source: "call-followup", callId: call.id, prospectId: prospect.id },
      }),
      email: { ...draftOf(row), subject: sent.subject, body: sent.body },
    });
    // Once uncertain, a failed attempt would be resent as first written: never released.
  } else if (sent.status === "failed" && !sent.exactResend && (own || !sending.has(call.id))) {
    ledger.callFollowups.releaseSend({ callId: call.id, at: row.sendStartedAt });
  }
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
      skipFlags: [...NOT_CHECKED, ...(intro ? THREADED_SUBJECT_FLAGS : [])],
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
 * Send the reviewed draft. The row is claimed in one statement and what the
 * send depends on is read again under the claim. A refusal before any
 * transport gives the claim back. After that the claim stays and the provider
 * is never called again for it: what became of the send is read from its own
 * record (`reconcileSend`), here and on every later read or Send.
 */
export async function sendCallFollowup(input: {
  callId: number;
  actor: CallFollowupActor;
  revision: number;
  now?: Date;
}): Promise<CallFollowupView> {
  const ledger = getLedger();
  const { call, prospect } = callFor(input.callId, input.actor);
  const callId = call.id;
  const before = ledger.callFollowups.get(callId);
  if (!before) throw new CallFollowupError("no follow-up drafted for this call", 404);
  if (before.sendStartedAt && !before.sentAt) {
    reconcileSend(call, prospect);
    if (ledger.callFollowups.get(callId)?.sentAt) return callFollowupFor(callId, input.actor)!;
  }
  const at = (input.now ?? new Date()).toISOString();
  if (!ledger.callFollowups.claimSend({ callId, revision: input.revision, at }))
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
          idempotencyKey: sendKeyOf(callId),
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
      const name = (err as Error)?.name;
      // Refused before any transport was reached: nothing went out.
      if (isSuppressedRecipient(err) || isRecentlyContacted(err) || name === "SendDeferredError") {
        release();
        if (name === "SendDeferredError") throw new CallFollowupError(message, 429);
        refuse(message);
      }
      reconcileSend(call, prospect, true);
      const after = ledger.callFollowups.get(callId);
      if (after?.sentAt) return;
      if (!after?.sendStartedAt) throw new CallFollowupError(message, 502);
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
  return callFollowupFor(callId, input.actor)!;
}

/** The claimed draft as it goes out, read again under the claim; throws the refusal when it may not. */
async function readyToSend(callId: number, actor: CallFollowupActor) {
  const { call, prospect } = callFor(callId, actor);
  const row = getLedger().callFollowups.get(callId)!;
  const draft = draftOf(row);
  const flags = flagsOf(draft);
  const refusal =
    outcomeRefusal(call) ??
    (prospect.email?.trim() ? null : "this prospect has no email address") ??
    staleOf(call, prospect, row)?.reason ??
    (flags.length > 0 ? `draft held by lint (${flags.join(", ")}): edit it or regenerate` : null);
  if (refusal) refuse(refusal);
  const play = playOf(call);
  const intro = await introOf(prospect, play);
  // Written as a reply with no thread to reply in now, or the reverse: not the email reviewed.
  if (!!intro !== !!draft.threaded) refuse(THREAD_CHANGED);
  return {
    playName: play ?? NO_PLAY,
    to: prospect.email!.trim(),
    draft,
    thread: intro?.thread ?? null,
  };
}
