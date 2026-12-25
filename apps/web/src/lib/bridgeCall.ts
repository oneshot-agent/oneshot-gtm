import {
  CALL_CONFIRMED_NOTES,
  type CallConfirmedNote,
  type CallOutcome,
  type CallRecordView,
  type LogCallRequest,
  type CurrentMember,
} from "@oneshot-gtm/shared-types";

/**
 * A bridged call as the dial panel shows it: Call rings the member's own
 * phone, then the prospect's; the panel polls the call for its live state,
 * then for the transcript and the suggested outcome. Kept out of the
 * component so it can be read and tested without a browser.
 */

export type BridgeStatus = NonNullable<CallRecordView["status"]>;

/** Read out at the start of a recorded call. */
export const CONSENT_LINE = "I record my calls so I can take notes — is that OK?";

/** How often the panel re-reads a call while it rings or is connected. */
export const LIVE_POLL_MS = 1500;
/** How often it re-reads an ended call while the transcript is on its way. */
export const TRANSCRIPT_POLL_MS = 4000;

/** Still ringing someone or connected: Hang up applies and Save waits. */
export function isLive(call: Pick<CallRecordView, "status"> | null | undefined): boolean {
  const s = call?.status;
  return s === "ringing_founder" || s === "ringing_prospect" || s === "connected";
}

/**
 * Save (button and Enter) waits while the call still rings or is connected
 * (a failed read proves nothing; the member says it is over with
 * `endedByMember`), while Call is starting a new one or the panel is still
 * looking for one to log against, and while this call's recording is being
 * deleted: the draft may still hold its transcript.
 */
export function saveHeld(
  call: Pick<CallRecordView, "status"> | null | undefined,
  opts: { starting: boolean; discarding?: boolean; checking?: boolean; endedByMember?: boolean },
): boolean {
  return (
    (isLive(call) && opts.endedByMember !== true) ||
    opts.starting ||
    opts.discarding === true ||
    opts.checking === true
  );
}

/** How long after a call ends the panel waits for its suggestion before it stops asking. */
const SUGGESTION_WAIT_MS = 30 * 60_000;

/**
 * The next read of this call: fast while live, slower for the transcript and
 * for a suggestion still being written from a ready one, then none.
 */
export function bridgePollMs(
  call:
    | Pick<
        CallRecordView,
        "status" | "transcriptStatus" | "transcript" | "suggestion" | "startedAt" | "durationSec"
      >
    | undefined,
  now: number = Date.now(),
): number | false {
  if (!call || isLive(call)) return LIVE_POLL_MS;
  if (call.transcriptStatus === "pending") return TRANSCRIPT_POLL_MS;
  const ended = Date.parse(call.startedAt) + (call.durationSec ?? 0) * 1000;
  const writing =
    call.transcriptStatus === "ready" &&
    call.suggestion == null &&
    (call.transcript?.length ?? 0) > 0 &&
    now - ended < SUGGESTION_WAIT_MS;
  return writing ? TRANSCRIPT_POLL_MS : false;
}

/** "Dana" from "Dana Reyes"; "them" when there is no name. */
export function firstName(name: string | null | undefined): string {
  return name?.trim().split(/\s+/)[0] || "them";
}

/** The one line the panel shows for where the call is, with the server's reason once it stops. */
export function bridgeStatusLine(
  status: BridgeStatus | undefined,
  first: string,
  reason?: string | null,
): string {
  const base = baseStatusLine(status, first);
  return (status === "ended" || status === "failed") && reason?.trim()
    ? `${base}: ${reason.trim()}`
    : base;
}

function baseStatusLine(status: BridgeStatus | undefined, first: string): string {
  switch (status) {
    case "ringing_prospect":
      return `Calling ${first}…`;
    case "connected":
      return "Connected";
    case "ended":
      return "Ended";
    case "failed":
      return "The call didn't go through";
    default:
      return "Ringing your phone…";
  }
}

/** "You" for the member's own side, "Them" for the prospect's. */
export function speakerLabel(speaker: "founder" | "prospect"): "You" | "Them" {
  return speaker === "founder" ? "You" : "Them";
}

type TranscriptTurn = NonNullable<CallRecordView["transcript"]>[number] & { indices: number[] };

/** Group adjacent speech for reading, retaining the exact source of each finding. */
export function transcriptTurns(
  transcript: NonNullable<CallRecordView["transcript"]>,
): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  for (const [index, s] of transcript.entries()) {
    const text = s.text.trim();
    if (!text) continue;
    const last = turns[turns.length - 1];
    if (
      last &&
      last.speaker === s.speaker &&
      last.text.length + text.length < 420 &&
      s.startSec - last.startSec < 40
    ) {
      last.text = `${last.text} ${text}`;
      last.indices.push(index);
    } else turns.push({ speaker: s.speaker, text, startSec: s.startSec, indices: [index] });
  }
  return turns;
}

/**
 * Who placed a call, as the history names them: "you" for the signed-in
 * member (or the install's owner, whose calls carry no email, on their own
 * install), the email for anyone else, "the owner" for the unlisted owner
 * seen by a member.
 */
export function callerLabel(member: string | null, me: CurrentMember | null | undefined): string {
  if (isOwnCall(member, me)) return "you";
  if (member == null) return "the owner";
  return member;
}

/**
 * Whether the signed-in member placed this call: `member: null` is the
 * install's unlisted local owner (whose /api/me email is null), anyone else
 * matches by email. Unknown before /api/me answers.
 */
export function isOwnCall(member: string | null, me: CurrentMember | null | undefined): boolean {
  return me != null && (me.email ?? null) === member;
}

/** A bridged call left unlogged this long ago is still picked up when the panel opens. */
const RESUME_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * The bridged call the panel picks up when it opens: the newest one this
 * member placed and hasn't logged, from the last few hours. That keeps Hang
 * up and the transcript after a reload, or after they opened someone else
 * mid-call. Another member's call is never picked up (nor any before
 * /api/me answers).
 */
export function resumableCall(
  calls: CallRecordView[] | undefined,
  me: CurrentMember | null | undefined,
  now: number = Date.now(),
): CallRecordView | null {
  const open = (calls ?? []).filter(
    (c) =>
      c.provider !== "tel" &&
      isOwnCall(c.member ?? null, me) &&
      c.outcome == null &&
      c.status !== "failed" &&
      now - Date.parse(c.startedAt) < RESUME_WINDOW_MS,
  );
  open.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return open[0] ?? null;
}

/**
 * The call the panel follows: the one Call started here, else the one it
 * resumed first (kept while a newer one appears, so the draft stays its),
 * else a resumable one, unless a tel: call started here ended resuming.
 */
export function panelCallId(
  panel: { startedId: number | null; pinnedId: number | null; noResume: boolean },
  calls: CallRecordView[] | undefined,
  me: CurrentMember | null | undefined,
  now: number = Date.now(),
): number | null {
  if (panel.startedId != null) return panel.startedId;
  if (panel.pinnedId != null) return panel.pinnedId;
  return panel.noResume ? null : (resumableCall(calls, me, now)?.id ?? null);
}

/**
 * Whether the panel is still finding out if a bridged call waits here to be
 * logged: the history and who is signed in must both be known, whether or
 * not bridging is on now. A call started here, or a tel: call, settles it.
 */
export function callLookupPending(input: {
  startedId: number | null;
  noResume: boolean;
  historyKnown: boolean;
  /** Who is signed in is known (always, in the demo, which has no members). */
  memberKnown: boolean;
}): boolean {
  if (input.startedId != null || input.noResume) return false;
  return !input.historyKnown || !input.memberKnown;
}

/** A bridged call with a recording not yet declined: its own state, whatever the workspace records now. */
export function recordingDeletable(c: CallRecordView): boolean {
  return c.provider !== "tel" && c.transcriptStatus !== "none" && c.discard == null;
}

/** What Delete tells the member: deleted, or asked for while the provider finishes it. */
export function discardToast(c: Pick<CallRecordView, "discard">): string {
  return c.discard === "done"
    ? "recording and transcript deleted"
    : "deletion requested; the provider's copy is removed in the background";
}

/** The confirmed notes privacy mode hides: the transcript's, and the call's saved ones not edited here. */
export function hiddenNotes(
  state: { confirmedFromCall?: CallConfirmedNote[]; confirmedSaved?: CallConfirmedNote[] },
  masked: boolean,
): CallConfirmedNote[] {
  return masked ? [...(state.confirmedFromCall ?? []), ...(state.confirmedSaved ?? [])] : [];
}

/** The draft Save sends: what privacy mode hides is left out, as nobody checked it. */
export function visibleDraft<
  T extends {
    note: string;
    noteFromCall?: boolean;
    noteSaved?: boolean;
    confirmedFromCall?: CallConfirmedNote[];
    confirmedSaved?: CallConfirmedNote[];
  },
>(state: T, masked: boolean): T {
  const hidden = hiddenNotes(state, masked);
  const hiddenNote = masked && (!!state.noteFromCall || !!state.noteSaved);
  if (!hiddenNote && hidden.length === 0) return state;
  return {
    ...state,
    ...(hiddenNote ? { note: "" } : {}),
    ...Object.fromEntries(hidden.map((f) => [f, ""])),
  };
}

/**
 * The promises the member kept: all of them but the ones they removed (by
 * position). From the suggestion, or from a logged call's stored list.
 */
export function keptCommitments(
  from: CallRecordView["suggestion"] | readonly string[],
  removed: readonly number[],
): { text: string; index: number }[] {
  return (Array.isArray(from) ? from : ((from as CallRecordView["suggestion"])?.commitments ?? []))
    .map((text: string, index: number) => ({ text: text.trim(), index }))
    .filter((c) => c.text && !removed.includes(c.index));
}

/**
 * The promises Save sends: the kept ones, or null (the stored ones stay)
 * when there were none to keep or privacy mode hid them from the member.
 */
export function commitmentsToSend(
  suggestion: CallRecordView["suggestion"],
  kept: readonly { text: string }[],
  masked: boolean,
): string[] | null {
  if (masked || !suggestion?.commitments.length) return null;
  return kept.map((c) => c.text);
}

/**
 * The suggestion's findings that prefill the confirmed notes (objection,
 * current process, next step). Only a prefill: the member saves what stands.
 */
export function suggestedNotes(
  suggestion: CallRecordView["suggestion"],
): Partial<Record<CallConfirmedNote, string>> {
  const out: Partial<Record<CallConfirmedNote, string>> = {};
  for (const { field, finding } of CALL_CONFIRMED_NOTES) {
    const text = suggestion?.findings?.find((f) => f.label === finding)?.text.trim();
    if (text) out[field] = text;
  }
  return out;
}

/** The confirmed notes a call has stored, null for each it has none of: what a panel opened on it reads. */
export function storedNotes(
  call: Pick<CallRecordView, CallConfirmedNote>,
): Record<CallConfirmedNote, string | null> {
  return {
    objection: call.objection?.trim() || null,
    currentProcess: call.currentProcess?.trim() || null,
    nextStep: call.nextStep?.trim() || null,
  };
}

/**
 * Whether the call a save was answered with holds what the save sent: its
 * outcome, its note and each confirmed note it submitted. Suggested text the
 * server leaves alone once the recording is discarded is not compared.
 */
export function savedAsSent(req: LogCallRequest, call: CallRecordView): boolean {
  if (call.outcome !== req.outcome || call.holdNotSet) return false;
  // A blank note keeps the stored one: only text is a note to find saved.
  const note = req.note?.trim() || null;
  const fenced = call.discard != null && req.noteSuggested === true;
  if (note && !fenced && note !== (call.note?.trim() || null)) return false;
  // The hold asked for, when a cadence took one. A date not in the future is
  // replaced by the server's default, so it is not compared.
  const held = call.holdUntil?.slice(0, 10);
  if (req.outcome === "not_now" && req.holdUntil && held && held !== req.holdUntil) {
    if (Date.parse(`${req.holdUntil}T00:00:00.000Z`) > Date.now()) return false;
  }
  const stored = storedNotes(call);
  return CALL_CONFIRMED_NOTES.every(({ field }) => {
    const sent = req[field];
    if (sent === undefined) return true;
    if (call.discard != null && req.suggestedNotes?.includes(field)) return true;
    return (sent?.trim() || null) === stored[field];
  });
}

/** What the suggestion puts in the panel: its outcome and note, untouched until the member changes them. */
export function suggestedPick(
  suggestion: CallRecordView["suggestion"],
): { outcome: CallOutcome; note: string } | null {
  return suggestion ? { outcome: suggestion.outcome, note: suggestion.note.trim() } : null;
}
