import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CallListResponse,
  CallListRow,
  CallRecordView,
  CallsMeResponse,
  LiveCallView,
  LiveCallsResponse,
  MemberPhoneView,
} from "@oneshot-gtm/shared-types";
import { api } from "../src/api/client.ts";
import {
  BridgeCallView,
  briefKey,
  callKey,
  CallHistory,
  ConfirmedNotes,
  TranscriptView,
} from "../src/components/calls/DialPanel.tsx";
import { callsMeKey, YourPhoneView } from "../src/components/setup/YourPhone.tsx";
import { liveCallsKey } from "../src/components/calls/useLiveCalls.ts";
import { CallsSection } from "../src/components/setup/CallsSection.tsx";
import { CallsView } from "../src/routes/calls.tsx";
import {
  bridgePollMs,
  bridgeStatusLine,
  callerLabel,
  callLookupPending,
  commitmentsToSend,
  CONSENT_LINE,
  discardToast,
  panelCallId,
  recordingDeletable,
  visibleDraft,
  firstName,
  isLive,
  LIVE_POLL_MS,
  keptCommitments,
  resumableCall,
  saveHeld,
  savedAsSent,
  storedNotes,
  suggestedNotes,
  suggestedPick,
  TRANSCRIPT_POLL_MS,
  transcriptTurns,
} from "../src/lib/bridgeCall.ts";
import {
  bridgedStep,
  dialledOffer,
  dialReducer,
  holdKept,
  logCallRequest,
  offerOfLog,
  rowId,
  timersWithOfferRead,
  type DialAction,
  type DialState,
} from "../src/lib/dialler.ts";
import {
  phoneInputError,
  pollVerification,
  verifyFailure,
  yourPhoneScreen,
} from "../src/lib/memberPhone.ts";

// Phase 2 of the dialler in the browser: each member's own phone, and the
// bridged call (live state, transcript, suggested outcome) in the dial panel.

const privacy = vi.hoisted(() => ({ masked: false }));
vi.mock("../src/lib/privacy.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/privacy.tsx")>();
  const { applyMask } = await import("../src/lib/mask.ts");
  return {
    ...actual,
    usePrivacy: () => ({ masked: privacy.masked, setMasked: () => {} }),
    useMask: () => (kind: Parameters<typeof applyMask>[1], value: string | null | undefined) =>
      applyMask(privacy.masked, kind, value),
  };
});
vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({
      to,
      hash,
      children,
      className,
    }: {
      to: string;
      hash?: string;
      children: ReactNode;
      className?: string;
    }) => (
      <a href={`${to}${hash ? `#${hash}` : ""}`} className={className}>
        {children}
      </a>
    ),
  };
});

const NOW = new Date("2026-11-18T16:05:00Z");
let client = new QueryClient();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  client.clear();
  client = new QueryClient();
  privacy.masked = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const render = (node: ReactElement) =>
  renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);

const phone = (over: Partial<MemberPhoneView> = {}): MemberPhoneView => ({
  phone: null,
  status: "none",
  validationCode: null,
  verifiedAt: null,
  error: null,
  ...over,
});
const me = (over: Partial<CallsMeResponse> = {}): CallsMeResponse => ({
  bridgeReady: true,
  phone: phone(),
  record: "always",
  ...over,
});
const call = (over: Partial<CallRecordView> = {}): CallRecordView => ({
  id: 7,
  prospectId: 1,
  playName: "post-funding",
  member: "jo@example.com",
  startedAt: "2026-11-18T16:00:00Z",
  durationSec: null,
  outcome: null,
  note: null,
  provider: "bridge",
  status: "connected",
  transcriptStatus: "none",
  transcript: null,
  suggestion: null,
  ...over,
});
const transcript: NonNullable<CallRecordView["transcript"]> = [
  { speaker: "founder", text: "Hi Dana, it's Jo.", startSec: 0 },
  { speaker: "founder", text: "Is now a bad time?", startSec: 2 },
  { speaker: "prospect", text: "I have two minutes.", startSec: 4 },
  { speaker: "prospect", text: "  ", startSec: 6 },
  { speaker: "founder", text: "I'll send the pilot terms Thursday.", startSec: 8 },
];
const suggestion = {
  outcome: "interested" as const,
  note: "Wants the pilot terms. ",
  commitments: ["Send the pilot terms Thursday"],
};
const row = (over: Partial<CallListRow> = {}): CallListRow => ({
  prospectId: 1,
  name: "Dana Reyes",
  title: "COO",
  company: "Acme Dental",
  phone: "+15125551234",
  queueId: 10,
  local: { zones: ["America/Chicago"], localTime: "10:05", inWindow: true, opensAt: null },
  playName: "post-funding",
  section: "due",
  reason: "replied: interested",
  lastTouchAt: null,
  lastCall: null,
  ...over,
});
const data = (over: Partial<CallListResponse> = {}): CallListResponse => ({
  enabled: true,
  dialMode: "bridge",
  window: { start: "09:00", end: "17:00", weekdays: true },
  due: [row()],
  list: [],
  ...over,
});
const page = (d: CallListResponse, selected = 1) =>
  render(<CallsView data={d} selected={selected} onOpen={() => {}} />);
const signedIn = { email: "jo@example.com", name: "Jo", role: "member" as const };
/** The panel with this member's unlogged bridged call in the history, as a reload finds it. */
const panelWith = (c: CallRecordView, calls: CallsMeResponse = me()) => {
  client.setQueryData(["me"], signedIn);
  client.setQueryData(callsMeKey, calls);
  client.setQueryData(["prospect-calls", 1], { calls: [c] });
  client.setQueryData(callKey(c.id), c);
  return page(data());
};

describe("bridged call logic", () => {
  it("reads live, polls fast while live, slower for the transcript, then stops", () => {
    expect(isLive(call({ status: "ringing_founder" }))).toBe(true);
    expect(isLive(call({ status: "ringing_prospect" }))).toBe(true);
    expect(isLive(call({ status: "ended" }))).toBe(false);
    expect(isLive(undefined)).toBe(false);
    expect(bridgePollMs(undefined)).toBe(LIVE_POLL_MS);
    expect(bridgePollMs(call())).toBe(LIVE_POLL_MS);
    expect(bridgePollMs(call({ status: "ended", transcriptStatus: "pending" }))).toBe(
      TRANSCRIPT_POLL_MS,
    );
    expect(bridgePollMs(call({ status: "ended", transcriptStatus: "ready" }))).toBe(false);
    expect(bridgePollMs(call({ status: "failed" }))).toBe(false);
  });

  it("says where the call is in plain words", () => {
    expect(firstName("Dana Reyes")).toBe("Dana");
    expect(firstName(null)).toBe("them");
    expect(bridgeStatusLine("ringing_founder", "Dana")).toBe("Ringing your phone…");
    expect(bridgeStatusLine("ringing_prospect", "Dana")).toBe("Calling Dana…");
    expect(bridgeStatusLine("connected", "Dana")).toBe("Connected");
    expect(bridgeStatusLine("ended", "Dana")).toBe("Ended");
    expect(bridgeStatusLine(undefined, "Dana")).toBe("Ringing your phone…");
    expect(
      bridgeStatusLine("failed", "Dana", "it went to your voicemail, so nobody was dialled"),
    ).toBe("The call didn't go through: it went to your voicemail, so nobody was dialled");
    expect(bridgeStatusLine("connected", "Dana", "ignored while live")).toBe("Connected");
  });

  it("joins a side's sentences into one turn and drops empty ones", () => {
    expect(transcriptTurns(transcript)).toMatchObject([
      { speaker: "founder", text: "Hi Dana, it's Jo. Is now a bad time?", startSec: 0 },
      { speaker: "prospect", text: "I have two minutes.", startSec: 4 },
      { speaker: "founder", text: "I'll send the pilot terms Thursday.", startSec: 8 },
    ]);
  });

  it("names who called: you, another member's email, or the owner", () => {
    const jo = { email: "jo@example.com", name: "Jo", role: "member" as const };
    const owner = { email: null, name: null, role: "owner" as const };
    expect(callerLabel("jo@example.com", jo)).toBe("you");
    expect(callerLabel("sam@example.com", jo)).toBe("sam@example.com");
    expect(callerLabel(null, jo)).toBe("the owner");
    expect(callerLabel(null, owner)).toBe("you");
    expect(callerLabel("jo@example.com", undefined)).toBe("jo@example.com");
  });

  it("picks up the newest unlogged bridged call from the last few hours", () => {
    const now = NOW.getTime();
    const older = call({ id: 5, startedAt: "2026-11-18T15:00:00Z" });
    const newest = call({ id: 6, startedAt: "2026-11-18T16:00:00Z" });
    expect(resumableCall([older, newest], signedIn, now)?.id).toBe(6);
    expect(resumableCall([call({ provider: "twilio" })], signedIn, now)?.id).toBe(7);
    expect(resumableCall([call({ outcome: "no_answer" })], signedIn, now)).toBeNull();
    expect(resumableCall([call({ provider: "tel" })], signedIn, now)).toBeNull();
    expect(resumableCall([call({ status: "failed" })], signedIn, now)).toBeNull();
    expect(resumableCall([call({ startedAt: "2026-11-18T08:00:00Z" })], signedIn, now)).toBeNull();
    expect(resumableCall(undefined, signedIn, now)).toBeNull();
  });

  it("never picks up another member's call, nor any before /api/me answers", () => {
    const now = NOW.getTime();
    const sams = call({ id: 5, member: "sam@example.com", startedAt: "2026-11-18T16:01:00Z" });
    const jos = call({ id: 6 });
    expect(resumableCall([sams, jos], signedIn, now)?.id).toBe(6);
    expect(resumableCall([sams], signedIn, now)).toBeNull();
    expect(resumableCall([jos], undefined, now)).toBeNull();
    // `member: null` is the unlisted local owner: theirs on their own install only.
    const owner = { email: null, name: null, role: "owner" as const };
    const ownersCall = call({ member: null });
    expect(resumableCall([ownersCall], owner, now)?.id).toBe(7);
    expect(resumableCall([ownersCall], signedIn, now)).toBeNull();
    expect(resumableCall([jos], owner, now)).toBeNull();
  });

  it("holds Save while this call's recording is being deleted", () => {
    const ended = call({ status: "ended" });
    expect(saveHeld(ended, { starting: false, discarding: true })).toBe(true);
    expect(saveHeld(ended, { starting: false, discarding: false })).toBe(false);
    // Still looking for a call to log against.
    expect(saveHeld(undefined, { starting: false, checking: true })).toBe(true);
  });

  it("waits for the history and the signed-in member before Save, bridging on or not", () => {
    const base = { startedId: null, noResume: false, historyKnown: true, memberKnown: true };
    expect(callLookupPending(base)).toBe(false);
    expect(callLookupPending({ ...base, historyKnown: false })).toBe(true);
    expect(callLookupPending({ ...base, memberKnown: false })).toBe(true);
    // A call started here, or a tel: call, needs no lookup.
    expect(callLookupPending({ ...base, memberKnown: false, startedId: 3 })).toBe(false);
    expect(callLookupPending({ ...base, historyKnown: false, noResume: true })).toBe(false);
  });

  it("keeps Save held on a live call whose read fails, until the member says it is over", () => {
    const live = call({ status: "connected" });
    expect(saveHeld(live, { starting: false })).toBe(true);
    expect(saveHeld(live, { starting: false, endedByMember: true })).toBe(false);
  });

  it("polls a ready transcript until its suggestion arrives, for a while", () => {
    const ready = call({
      status: "ended",
      transcriptStatus: "ready",
      transcript,
      durationSec: 60,
      startedAt: "2026-11-18T16:00:00Z",
    });
    const at = Date.parse("2026-11-18T16:05:00Z");
    expect(bridgePollMs(ready, at)).toBe(TRANSCRIPT_POLL_MS);
    expect(bridgePollMs({ ...ready, suggestion }, at)).toBe(false);
    expect(bridgePollMs({ ...ready, transcript: [] }, at)).toBe(false);
    expect(bridgePollMs(ready, at + 60 * 60_000)).toBe(false);
  });

  it("logs a call placed from the call list against no step, and another play's against none named", () => {
    const opened = { currentStep: 2, enrolledAt: "e1" };
    expect(bridgedStep({ playName: null }, "renewals", null, opened)).toEqual({
      currentStep: null,
    });
    expect(bridgedStep({ playName: "renewals" }, "renewals", null, opened)).toEqual(opened);
    expect(bridgedStep({ playName: "renewals" }, "other", null, opened)).toEqual({});
  });

  it("keeps the resumed call while a newer one shows up, and stops resuming after a tel: call", () => {
    const older = call({ id: 1, startedAt: "2026-11-18T15:00:00Z" });
    const newer = call({ id: 2, startedAt: "2026-11-18T16:00:00Z" });
    const at = NOW.getTime();
    const none = { startedId: null, pinnedId: null, noResume: false };
    expect(panelCallId(none, [older], signedIn, at)).toBe(1);
    expect(panelCallId({ ...none, pinnedId: 1 }, [older, newer], signedIn, at)).toBe(1);
    expect(panelCallId({ ...none, startedId: 9, pinnedId: 1 }, [older], signedIn, at)).toBe(9);
    expect(panelCallId({ ...none, noResume: true }, [older, newer], signedIn, at)).toBeNull();
  });

  it("never sends a note privacy mode hid because the transcript wrote it", () => {
    const seeded = {
      outcome: "interested" as const,
      note: "From the call",
      holdUntil: "",
      noteFromCall: true,
    };
    expect(visibleDraft(seeded, true).note).toBe("");
    expect(visibleDraft(seeded, false).note).toBe("From the call");
    const typed = { ...seeded, note: "mine", noteFromCall: false };
    expect(visibleDraft(typed, true).note).toBe("mine");
  });

  it("holds Save while the call is live or Call is starting one", () => {
    const idle = { starting: false };
    expect(saveHeld(call({ status: "connected" }), idle)).toBe(true);
    expect(saveHeld(call({ status: "ended" }), idle)).toBe(false);
    expect(saveHeld(call({ status: "ended" }), { ...idle, starting: true })).toBe(true);
    expect(saveHeld(undefined, { ...idle, starting: true })).toBe(true);
    expect(saveHeld(undefined, idle)).toBe(false);
  });

  it("a new call starts from a blank draft", () => {
    const draft: DialState = { outcome: "voicemail", note: "left one", holdUntil: "2026-12-01" };
    expect(dialReducer(draft, { kind: "reset", holdUntil: "2026-11-25" })).toEqual({
      outcome: null,
      note: "",
      holdUntil: "2026-11-25",
    });
  });

  it("keeps the promises the member didn't remove", () => {
    const s = { ...suggestion, commitments: ["Send the terms", " ", "Call back Friday"] };
    expect(keptCommitments(s, [])).toEqual([
      { text: "Send the terms", index: 0 },
      { text: "Call back Friday", index: 2 },
    ]);
    expect(keptCommitments(s, [0])).toEqual([{ text: "Call back Friday", index: 2 }]);
    expect(keptCommitments(null, [])).toEqual([]);
  });

  it("fills the suggestion only into a panel the member hasn't touched", () => {
    const blank: DialState = { outcome: null, note: "", holdUntil: "2026-11-25" };
    const pick = suggestedPick(suggestion)!;
    expect(pick).toEqual({ outcome: "interested", note: "Wants the pilot terms." });
    expect(dialReducer(blank, { kind: "suggest", ...pick })).toMatchObject(pick);
    const picked = { ...blank, outcome: "voicemail" as const };
    expect(dialReducer(picked, { kind: "suggest", ...pick })).toBe(picked);
    const typed = { ...blank, note: "call back at 3" };
    expect(dialReducer(typed, { kind: "suggest", ...pick })).toBe(typed);
    expect(suggestedPick(null)).toBeNull();
  });

  it("logs against the bridged call with its id and the kept promises", () => {
    const state: DialState = { outcome: "interested", note: "", holdUntil: "2026-11-25" };
    expect(
      logCallRequest(state, { callId: 7, durationSec: 184, playName: "post-funding" }),
    ).toEqual({ outcome: "interested", callId: 7, durationSec: 184, playName: "post-funding" });
    expect(logCallRequest(state, { callId: 7, commitments: ["Send the terms"] })).toEqual({
      outcome: "interested",
      callId: 7,
      commitments: ["Send the terms"],
    });
    // All removed: an empty list still goes, so the server keeps none.
    expect(logCallRequest(state, { callId: 7, commitments: [] })).toEqual({
      outcome: "interested",
      callId: 7,
      commitments: [],
    });
    expect(logCallRequest(state, { callId: 7, commitments: null })).toEqual({
      outcome: "interested",
      callId: 7,
    });
  });

  it("never sends a promise privacy mode hid from the member", () => {
    const kept = keptCommitments(suggestion, []);
    expect(commitmentsToSend(suggestion, kept, false)).toEqual(["Send the pilot terms Thursday"]);
    expect(commitmentsToSend(suggestion, [], false)).toEqual([]);
    expect(commitmentsToSend(suggestion, kept, true)).toBeNull();
    expect(commitmentsToSend(null, [], false)).toBeNull();
  });

  it("knows a note the transcript wrote, even edited, and drops it when consent is declined", () => {
    const blank: DialState = { outcome: null, note: "", holdUntil: "2026-11-25" };
    const seeded = dialReducer(blank, { kind: "suggest", ...suggestedPick(suggestion)! });
    expect(seeded.noteFromCall).toBe(true);
    const edited = dialReducer(seeded, { kind: "note", note: "Wants the pilot terms!" });
    expect(edited.noteFromCall).toBe(true);
    expect(dialReducer(edited, { kind: "forget-call" })).toMatchObject({
      note: "",
      noteFromCall: false,
      outcome: "interested",
    });
    // The member's own note stays.
    const typed = dialReducer(blank, { kind: "note", note: "call back at 3" });
    expect(dialReducer(typed, { kind: "forget-call" })).toBe(typed);
    const cleared = dialReducer(edited, { kind: "note", note: "" });
    expect(dialReducer(cleared, { kind: "note", note: "mine" }).noteFromCall).toBe(false);
  });
});

/** A brief as far as its offer goes (`CallBrief.offerSnapshot`). */
const briefWithOffer = (ref: string, key: string) => ({
  offerSnapshot: { ref, key, offer: "o", steps: "s", evidence: [] },
});

describe("confirmed notes after a call", () => {
  const blank: DialState = { outcome: null, note: "", holdUntil: "2026-11-25" };
  const withFindings = {
    ...suggestion,
    findings: [
      { label: "Concern" as const, text: " Budget is frozen ", line: 2 },
      { label: "Current solution" as const, text: "A shared spreadsheet", line: 2 },
      { label: "Next step" as const, text: "Send two examples", line: 4 },
      { label: "Situation" as const, text: "Runs operations", line: 2 },
    ],
  };
  const notes = {
    objection: "Budget is frozen",
    currentProcess: "A shared spreadsheet",
    nextStep: "Send two examples",
  };
  const suggest = (state: DialState) =>
    dialReducer(state, {
      kind: "suggest",
      ...suggestedPick(withFindings)!,
      confirmed: suggestedNotes(withFindings),
    });
  /** The panel reads call 7 (or `over.callId`): nothing stored unless `over` says so. */
  const load = (
    state: DialState,
    over: Partial<Omit<Extract<DialAction, { kind: "loaded" }>, "notes">> & {
      notes?: Partial<Record<"objection" | "currentProcess" | "nextStep", string | null>>;
    },
  ) =>
    dialReducer(state, {
      kind: "loaded",
      callId: 7,
      outcome: null,
      ...over,
      notes: { objection: null, currentProcess: null, nextStep: null, ...over.notes },
    });

  it("reads the objection, current process and next step off the transcript's findings", () => {
    expect(suggestedNotes(withFindings)).toEqual(notes);
    expect(suggestedNotes(suggestion)).toEqual({});
    expect(suggestedNotes(null)).toEqual({});
  });

  it("prefills each empty field and marks it as from the call", () => {
    const seeded = suggest(blank);
    expect(seeded).toMatchObject({ ...notes, outcome: "interested" });
    expect(seeded.confirmedFromCall).toEqual(["objection", "currentProcess", "nextStep"]);
    // An outcome picked first keeps it; a field the member typed keeps their words.
    const typed = dialReducer(
      { ...blank, outcome: "not_now" },
      { kind: "confirm", field: "objection", text: "Mine" },
    );
    const mixed = suggest(typed);
    expect(mixed).toMatchObject({ ...notes, objection: "Mine", outcome: "not_now", note: "" });
    expect(mixed.confirmedFromCall).toEqual(["currentProcess", "nextStep"]);
  });

  it("keeps a field marked while it has text, and forgets the call's on a declined recording", () => {
    const edited = dialReducer(suggest(blank), {
      kind: "confirm",
      field: "nextStep",
      text: "Send three examples",
    });
    expect(edited.confirmedFromCall).toContain("nextStep");
    const emptied = dialReducer(edited, { kind: "confirm", field: "nextStep", text: "" });
    expect(emptied.confirmedFromCall).toEqual(["objection", "currentProcess"]);
    const own = dialReducer(emptied, { kind: "confirm", field: "nextStep", text: "Call Friday" });
    // The suggested fields go back to untouched, not to blank: nothing of them is sent.
    const forgotten = dialReducer(own, { kind: "forget-call" });
    expect(forgotten).toMatchObject({ nextStep: "Call Friday", confirmedFromCall: [] });
    expect(forgotten.objection).toBeUndefined();
    expect(forgotten.currentProcess).toBeUndefined();
    expect(logCallRequest(forgotten, { callId: 7 })).toEqual({
      outcome: "interested",
      callId: 7,
      nextStep: "Call Friday",
    });
    // What the call had saved before the deletion shows again in its place.
    const overSaved = suggest(load(blank, { notes: { nextStep: "Send terms" } }));
    expect(overSaved).toMatchObject({ objection: notes.objection, nextStep: "Send terms" });
    const afterDelete = dialReducer(overSaved, { kind: "forget-call" });
    expect(afterDelete).toMatchObject({ nextStep: "Send terms", confirmedSaved: ["nextStep"] });
    expect(afterDelete.objection).toBeUndefined();
    expect(dialReducer(own, { kind: "reset", holdUntil: "x" })).toEqual({
      outcome: null,
      note: "",
      holdUntil: "x",
    });
  });

  it("leaves a note the panel never held out of the save, and clears only one the member emptied", () => {
    const picked: DialState = { ...blank, outcome: "not_now" };
    // A panel opened on a call, nothing typed: the stored notes are not named.
    expect(logCallRequest(picked, { callId: 7 })).toEqual({
      outcome: "not_now",
      callId: 7,
      holdUntil: "2026-11-25",
    });
    // One field edited: the other two stay out, so the server keeps them.
    const one = dialReducer(picked, { kind: "confirm", field: "nextStep", text: "Call in March" });
    const sent = logCallRequest(one, { callId: 7 })!;
    expect(sent).toMatchObject({ nextStep: "Call in March" });
    expect(sent).not.toHaveProperty("objection");
    expect(sent).not.toHaveProperty("currentProcess");
    // Emptied after it held text here: that one is cleared.
    const cleared = dialReducer(one, { kind: "confirm", field: "nextStep", text: "" });
    expect(cleared.confirmedEmptied).toEqual(["nextStep"]);
    expect(logCallRequest(cleared, { callId: 7 })).toMatchObject({ nextStep: null });
    // Typed again: sent as text, no longer a clear.
    const again = dialReducer(cleared, { kind: "confirm", field: "nextStep", text: "Friday" });
    expect(again.confirmedEmptied).toEqual([]);
    expect(logCallRequest(again, { callId: 7 })).toMatchObject({ nextStep: "Friday" });
    // A stray space in a field that never held text is not a clear.
    const spaced = dialReducer(picked, { kind: "confirm", field: "objection", text: " " });
    expect(logCallRequest(spaced, { callId: 7 })).not.toHaveProperty("objection");
  });

  it("a suggestion that arrives late does not refill a field the member emptied", () => {
    const typed = dialReducer(
      { ...blank, outcome: "not_now" },
      { kind: "confirm", field: "nextStep", text: "Call in March" },
    );
    const emptied = dialReducer(typed, { kind: "confirm", field: "nextStep", text: "" });
    const late = suggest(emptied);
    // The cleared field stays cleared, and the save still clears it; untouched ones are filled.
    expect(late).toMatchObject({ nextStep: "", objection: notes.objection });
    expect(late.confirmedEmptied).toEqual(["nextStep"]);
    expect(late.confirmedFromCall).toEqual(["objection", "currentProcess"]);
    expect(logCallRequest(late, { callId: 7 })).toMatchObject({ nextStep: null });
  });

  it("shows a logged call's note, and sends it only when edited, with what was read of it", () => {
    const logged = call({ status: "ended", outcome: "not_now", note: "Call back in March" });
    const read = { outcome: "not_now" as const, notes: storedNotes(logged) };
    const opened = load(blank, { ...read, note: "Call back in March" });
    expect(opened).toMatchObject({ note: "Call back in March", noteSaved: true });
    // Saved with no edit, or with another field changed: the note is not sent back.
    expect(logCallRequest(opened, { callId: 7 })).toEqual({
      outcome: "not_now",
      callId: 7,
      read: { outcome: "not_now" },
    });
    const other = dialReducer(opened, { kind: "confirm", field: "nextStep", text: "Call" });
    expect(logCallRequest(other, { callId: 7 })).not.toHaveProperty("note");
    // Privacy mode hides it, as a saved field.
    expect(visibleDraft(opened, true).note).toBe("");
    // Edited: it goes, with the note the panel read.
    const edited = dialReducer(opened, { kind: "note", note: "Call back in April" });
    expect(logCallRequest(edited, { callId: 7 })).toEqual({
      outcome: "not_now",
      callId: 7,
      note: "Call back in April",
      read: { outcome: "not_now", note: "Call back in March" },
    });
    // Changed elsewhere meanwhile: their text stays, with what was read, so the save is refused.
    const moved = load(edited, { ...read, note: "Call back in May" });
    expect(moved.note).toBe("Call back in April");
    expect(logCallRequest(moved, { callId: 7 })).toMatchObject({
      read: { note: "Call back in March" },
    });
    // After that refusal the stored note shows, and is again not this save's to send.
    const replaced = dialReducer(moved, {
      kind: "loaded",
      callId: 7,
      ...read,
      note: "Call back in May",
      replace: true,
    });
    expect(replaced).toMatchObject({ note: "Call back in May", noteSaved: true });
    expect(logCallRequest(replaced, { callId: 7 })).not.toHaveProperty("note");
    // A note typed before the call was read (a new call) is theirs, read against none.
    const typed = load(dialReducer(blank, { kind: "note", note: "Typed first" }), {
      ...read,
      note: null,
    });
    expect(logCallRequest(typed, { callId: 7 })).toMatchObject({
      note: "Typed first",
      read: { note: null },
    });
  });

  it("says what it read of the hold and the promises when it sends them", () => {
    const held = "2026-12-10T00:00:00.000Z";
    const opened = load(blank, { outcome: "not_now", holdUntil: held });
    // Neither touched: neither is sent, nor said to be read.
    expect(logCallRequest(opened, { callId: 7 })).toEqual({
      outcome: "not_now",
      callId: 7,
      read: { outcome: "not_now" },
    });
    const dated = dialReducer(opened, { kind: "hold", holdUntil: "2027-01-10" });
    expect(logCallRequest(dated, { callId: 7 })).toMatchObject({
      holdUntil: "2027-01-10",
      read: { holdUntil: held },
    });
    // The hold moved elsewhere after the date was picked: the old read stays, so the save is refused.
    const moved = load(dated, { outcome: "not_now", holdUntil: "2026-12-20T00:00:00.000Z" });
    expect(moved.read?.holdUntil).toBe(held);
    // After that refusal the stored hold is read, and the date is no longer this panel's.
    const replaced = load(moved, {
      outcome: "not_now",
      holdUntil: "2026-12-20T00:00:00.000Z",
      replace: true,
    });
    expect(holdKept(replaced, 7)).toBe(true);
    expect(logCallRequest(replaced, { callId: 7 })).not.toHaveProperty("holdUntil");
    // An outcome picked here holds it too: a pick that leaves the hold alone keeps what was read.
    const repicked = dialReducer(dialReducer(opened, { kind: "pick", outcome: "interested" }), {
      kind: "pick",
      outcome: "not_now",
    });
    const after = load(repicked, { outcome: "not_now", holdUntil: "2026-12-20T00:00:00.000Z" });
    expect(after.read?.holdUntil).toBe(held);
    expect(logCallRequest(after, { callId: 7 })).toMatchObject({ read: { holdUntil: held } });
    // A read that carries no hold (the history's row) leaves the one read before.
    expect(load(opened, { outcome: "not_now" }).read?.holdUntil).toBe(held);
    // Promises go with the list they were edited from, when the panel has one.
    const both = ["Send terms", "Call Friday"];
    expect(
      logCallRequest(opened, { callId: 7, commitments: ["Send terms"], readCommitments: both }),
    ).toMatchObject({ commitments: ["Send terms"], read: { commitments: both } });
    expect(logCallRequest(opened, { callId: 7, commitments: both }).read).not.toHaveProperty(
      "commitments",
    );
    expect(keptCommitments(both, [1])).toEqual([{ text: "Send terms", index: 0 }]);
  });

  it("takes a not-now answer held to another date as not what was sent", () => {
    const req = { outcome: "not_now" as const, holdUntil: "2026-12-10" };
    const stored = call({ status: "ended", outcome: "not_now" });
    expect(savedAsSent(req, { ...stored, holdUntil: "2026-12-10T00:00:00.000Z" })).toBe(true);
    expect(savedAsSent(req, { ...stored, holdUntil: "2027-01-05T00:00:00.000Z" })).toBe(false);
    // No cadence took a hold: nothing to compare.
    expect(savedAsSent(req, stored)).toBe(true);
    // The answer says the date was set nowhere: not what was sent.
    expect(savedAsSent(req, { ...stored, holdNotSet: { elsewhere: true } })).toBe(false);
    // A date not in the future is replaced by the server's default: not compared.
    const past = { ...req, holdUntil: "2026-11-01" };
    expect(savedAsSent(past, { ...stored, holdUntil: "2026-11-25T16:05:00.000Z" })).toBe(true);
  });

  it("shows a logged call's outcome and saved notes, and sends back only what was changed", () => {
    const logged = call({ status: "ended", outcome: "not_now", ...notes, nextStep: undefined });
    expect(storedNotes(logged)).toEqual({ ...notes, nextStep: null });
    const opened = load(blank, { outcome: "not_now", notes: storedNotes(logged) });
    // The outcome is the call's, so the notes are on screen without a pick.
    expect(opened).toMatchObject({ outcome: "not_now", ...notes, nextStep: undefined });
    expect(opened.confirmedSaved).toEqual(["objection", "currentProcess"]);
    const form = (state: DialState, masked = false) =>
      render(<ConfirmedNotes state={state} masked={masked} onChange={() => {}} />);
    expect(form(opened)).toContain(`value="${notes.objection}"`);
    expect(form(opened).match(/saved/g)).toHaveLength(2);
    // Saved with no edit: nothing the call has is sent back, not even its hold date.
    expect(logCallRequest(opened, { callId: 7 })).toEqual({
      outcome: "not_now",
      callId: 7,
      read: { outcome: "not_now" },
    });
    // One note edited: that one goes, with what was read of it; the other stays out.
    const edited = dialReducer(opened, {
      kind: "confirm",
      field: "objection",
      text: "Budget is frozen until March",
    });
    expect(edited.confirmedSaved).toEqual(["currentProcess"]);
    expect(logCallRequest(edited, { callId: 7 })).toEqual({
      outcome: "not_now",
      callId: 7,
      objection: "Budget is frozen until March",
      read: { outcome: "not_now", objection: notes.objection },
    });
    // A field with nothing stored says so; an emptied one clears what it read.
    const more = dialReducer(
      dialReducer(edited, { kind: "confirm", field: "nextStep", text: "Call in March" }),
      { kind: "confirm", field: "currentProcess", text: "" },
    );
    expect(logCallRequest(more, { callId: 7 })).toMatchObject({
      nextStep: "Call in March",
      currentProcess: null,
      read: { nextStep: null, currentProcess: notes.currentProcess },
    });
    // Privacy mode hides a saved note; one the member edited is theirs and shows.
    expect(form(edited, true)).not.toContain(notes.currentProcess);
    expect(form(edited, true)).toContain('value="Budget is frozen until March"');
    // A date the member sets is sent.
    const dated = dialReducer(opened, { kind: "hold", holdUntil: "2027-01-10" });
    expect(logCallRequest(dated, { callId: 7 })).toMatchObject({ holdUntil: "2027-01-10" });
    // Picking the outcome the call already has is no new choice: its hold date is kept.
    const repicked = dialReducer(opened, { kind: "pick", outcome: "not_now" });
    expect(repicked).toBe(opened);
    expect(holdKept(repicked, 7)).toBe(true);
    expect(logCallRequest(repicked, { callId: 7 })).not.toHaveProperty("holdUntil");
    // Changed to another outcome and back is one: the date in the box goes.
    const back = dialReducer(dialReducer(opened, { kind: "pick", outcome: "interested" }), {
      kind: "pick",
      outcome: "not_now",
    });
    expect(holdKept(back, 7)).toBe(false);
    expect(logCallRequest(back, { callId: 7 })).toMatchObject({ holdUntil: "2026-11-25" });
    // Corrected to an outcome where nobody spoke: the notes go, so it says what it read of all three.
    const missed = dialReducer(opened, { kind: "pick", outcome: "voicemail" });
    expect(logCallRequest(missed, { callId: 7 })).toEqual({
      outcome: "voicemail",
      callId: 7,
      read: { outcome: "not_now", ...notes, nextStep: null },
    });
    // A new call reads nothing, so says nothing of what it read.
    expect(logCallRequest(edited, {})).not.toHaveProperty("read");
  });

  it("never replaces an outcome or a note the member set here, and saved words beat the suggestion", () => {
    const typed = dialReducer(dialReducer(blank, { kind: "pick", outcome: "meeting_booked" }), {
      kind: "confirm",
      field: "objection",
      text: "Mine",
    });
    const opened = load(typed, { outcome: "not_now", notes: { ...notes, nextStep: null } });
    expect(opened).toMatchObject({
      outcome: "meeting_booked",
      objection: "Mine",
      currentProcess: notes.currentProcess,
    });
    // The save says what was stored when the member's own words went over it.
    expect(logCallRequest(opened, { callId: 7 })!.read).toEqual({
      outcome: "not_now",
      objection: notes.objection,
    });
    // The call is logged: the suggestion fills nothing, not even the note it has none of.
    expect(suggest(opened)).toBe(opened);
    const cleared = load(blank, { outcome: "not_now", notes: { objection: notes.objection } });
    expect(suggest(cleared)).toBe(cleared);
    expect(cleared.nextStep).toBeUndefined();
    // Not logged yet, it fills what is still empty.
    expect(suggest(load(typed, { notes: { currentProcess: "Stored" } }))).toMatchObject({
      outcome: "meeting_booked",
      objection: "Mine",
      currentProcess: "Stored",
      nextStep: notes.nextStep,
      confirmedFromCall: ["nextStep"],
    });
    // The suggested outcome on an unlogged call stays; the call's own, once logged, replaces it.
    const suggested = suggest(load(blank, {}));
    expect(suggested.outcome).toBe("interested");
    expect(load(suggested, { outcome: "not_interested" }).outcome).toBe("not_interested");
  });

  it("a note changed elsewhere: unedited ones follow it, an edited one is refused and then replaced", () => {
    const opened = load(blank, { outcome: "interested", notes: { ...notes, nextStep: null } });
    const edited = dialReducer(opened, { kind: "confirm", field: "objection", text: "Mine" });
    // Another tab rewrites the objection and the current process, and changes the outcome.
    const elsewhere = {
      outcome: "not_now" as const,
      notes: { objection: "Theirs", currentProcess: "A CRM" },
    };
    const synced = load(edited, elsewhere);
    // The unedited note and the unpicked outcome show what is stored now.
    expect(synced).toMatchObject({
      outcome: "not_now",
      currentProcess: "A CRM",
      objection: "Mine",
    });
    // The edited one still says what it read, so the server refuses the save.
    expect(logCallRequest(synced, { callId: 7 })).toMatchObject({
      objection: "Mine",
      read: { outcome: "not_now", objection: notes.objection },
    });
    // After the refusal the stored note replaces the edit, and the next save reads it.
    const reloaded = load(synced, { ...elsewhere, replace: true });
    expect(reloaded).toMatchObject({
      objection: "Theirs",
      confirmedSaved: ["currentProcess", "objection"],
    });
    expect(logCallRequest(reloaded, { callId: 7 })).toEqual({
      outcome: "not_now",
      callId: 7,
      read: { outcome: "not_now" },
    });
    // The forced reload puts back every stored note, one edited here with nothing new stored too.
    const both = dialReducer(synced, { kind: "confirm", field: "nextStep", text: "Mine as well" });
    const restored = load(both, { ...elsewhere, replace: true });
    expect(restored.nextStep).toBeUndefined();
    expect(logCallRequest(restored, { callId: 7 })).not.toHaveProperty("nextStep");
    // An ordinary refresh keeps it.
    expect(load(both, elsewhere).nextStep).toBe("Mine as well");
    // A picked outcome survives an ordinary refresh, with what was read when it was picked.
    const picked = dialReducer(edited, { kind: "pick", outcome: "voicemail" });
    expect(load(picked, elsewhere).outcome).toBe("voicemail");
    expect(logCallRequest(load(picked, elsewhere), { callId: 7 })!.read!.outcome).toBe(
      "interested",
    );
    // The forced reload puts the stored outcome back with the notes: the next
    // save clears nothing the member has not seen, until they pick again.
    const after = load(picked, { ...elsewhere, replace: true });
    expect(after).toMatchObject({ outcome: "not_now", outcomePicked: false, objection: "Theirs" });
    expect(logCallRequest(after, { callId: 7 })).toEqual({
      outcome: "not_now",
      callId: 7,
      read: { outcome: "not_now" },
    });
    // This panel's own save read back (its answer was lost, or it stayed open): what it
    // holds is what is stored, so it is saved, and a later edit reads from there.
    const landed = load(edited, { outcome: "interested", notes: { ...notes, objection: "Mine" } });
    expect(landed.confirmedSaved).toContain("objection");
    expect(logCallRequest(landed, { callId: 7 })).not.toHaveProperty("objection");
    const again = dialReducer(landed, { kind: "confirm", field: "objection", text: "Mine, still" });
    expect(logCallRequest(again, { callId: 7 })!.read).toEqual({
      outcome: "interested",
      objection: "Mine",
    });
    // An outcome picked that clears the notes: a refresh after the pick does not move
    // what the save says it read, so notes written elsewhere since are not cleared unseen.
    const clearing = dialReducer(opened, { kind: "pick", outcome: "voicemail" });
    const refreshed = load(clearing, { outcome: "interested", notes: elsewhere.notes });
    expect(refreshed).toMatchObject({ objection: notes.objection });
    expect(logCallRequest(refreshed, { callId: 7 })!.read).toEqual({
      outcome: "interested",
      ...notes,
      nextStep: null,
    });
    // Before any pick, the same refresh moves both.
    expect(logCallRequest(load(opened, elsewhere), { callId: 7 })!.read).toEqual({
      outcome: "not_now",
    });
    // Another call in the same panel starts from its own read.
    const other = load(edited, { callId: 8, notes: { objection: "Other" } });
    expect(other).toMatchObject({ objection: "Mine", currentProcess: undefined });
    expect(logCallRequest(other, { callId: 8 })!.read).toEqual({
      outcome: null,
      objection: "Other",
    });
  });

  it("sends only what stands at Save, and none for a call that reached nobody", () => {
    const seeded = suggest(blank);
    expect(logCallRequest(seeded, { callId: 7 })).toEqual({
      outcome: "interested",
      callId: 7,
      note: "Wants the pilot terms.",
      ...notes,
      // Each started from the transcript, the note too: the server drops them if the recording is gone.
      noteSuggested: true,
      suggestedNotes: ["objection", "currentProcess", "nextStep"],
    });
    // The member's own note says nothing of the kind.
    const ownNote = dialReducer(dialReducer(seeded, { kind: "note", note: "" }), {
      kind: "note",
      note: "Mine",
    });
    expect(logCallRequest(ownNote, { callId: 7 })).not.toHaveProperty("noteSuggested");
    const trimmed = dialReducer(
      dialReducer(seeded, { kind: "confirm", field: "objection", text: "  Timing  " }),
      { kind: "confirm", field: "currentProcess", text: "  " },
    );
    // Edited, the objection still started from the suggestion. The emptied
    // field goes as null, so a saved one is cleared, and is no suggestion.
    expect(logCallRequest(trimmed, {})).toMatchObject({
      objection: "Timing",
      currentProcess: null,
      suggestedNotes: ["objection", "nextStep"],
    });
    // Emptied, then typed again: the member's own words.
    const retyped = dialReducer(trimmed, {
      kind: "confirm",
      field: "currentProcess",
      text: "A weekly export",
    });
    expect(logCallRequest(retyped, {})).toMatchObject({
      currentProcess: "A weekly export",
      suggestedNotes: ["objection", "nextStep"],
    });
    // The member picks No answer over the suggestion: nothing of a conversation goes.
    const missed = dialReducer(seeded, { kind: "pick", outcome: "no_answer" });
    expect(logCallRequest(missed, {})).toEqual({
      outcome: "no_answer",
      note: "Wants the pilot terms.",
      noteSuggested: true,
    });
    // Privacy mode hid the suggested fields: unchecked, so unsent; the member's own goes.
    const own = dialReducer(
      { ...blank, outcome: "interested" },
      { kind: "confirm", field: "objection", text: "Mine" },
    );
    // Left out, not null: a hidden field never clears what the call already has.
    const hidden = visibleDraft(suggest(own), true);
    expect(logCallRequest(hidden, {})).toEqual({ outcome: "interested", objection: "Mine" });
    // The member's own field, emptied in privacy mode, is still cleared.
    const emptied = dialReducer(suggest(own), { kind: "confirm", field: "objection", text: "" });
    expect(logCallRequest(visibleDraft(emptied, true), {})).toEqual({
      outcome: "interested",
      objection: null,
    });
  });

  it("names the brief's offer on a new call's log", () => {
    const state: DialState = { ...blank, outcome: "voicemail" };
    expect(
      logCallRequest(state, { offerKey: "0123456789abcdef", offerRef: "fedcba9876543210" }),
    ).toEqual({
      outcome: "voicemail",
      offerKey: "0123456789abcdef",
      offerRef: "fedcba9876543210",
    });
    expect(logCallRequest(state, { offerKey: null, offerRef: null })).toEqual({
      outcome: "voicemail",
    });
  });

  it("a hand-dialled call names the offer read at the dial, not the brief on screen at Save", () => {
    const read = briefWithOffer("a".repeat(16), "b".repeat(16));
    const later = briefWithOffer("c".repeat(16), "d".repeat(16));
    expect(dialledOffer(read)).toEqual({
      ref: read.offerSnapshot.ref,
      key: read.offerSnapshot.key,
    });
    // Written with no offer, stored before briefs said so, and no brief at all.
    expect(dialledOffer({ offerSnapshot: null })).toBeNull();
    expect(dialledOffer({})).toBe("unrecorded");
    expect(dialledOffer(undefined)).toBeUndefined();
    const named = { offerRef: read.offerSnapshot.ref, offerKey: read.offerSnapshot.key };
    // The brief was rewritten (an offer edit, Regenerate) while they talked.
    expect(offerOfLog({ offer: dialledOffer(read) }, later)).toEqual(named);
    // The brief read at the dial had no offer: the log says so, whatever shows now.
    expect(offerOfLog({ offer: null }, later)).toEqual({ noOffer: true });
    expect(offerOfLog(null, { offerSnapshot: null })).toEqual({ noOffer: true });
    // An older brief keeps no record of its offer: the log says so, and a later brief's is not taken.
    expect(offerOfLog({ offer: "unrecorded" }, later)).toEqual({ offerUnrecorded: true });
    expect(offerOfLog(null, {})).toEqual({ offerUnrecorded: true });
    expect(logCallRequest({ ...blank, outcome: "voicemail" }, { offerUnrecorded: true })).toEqual({
      outcome: "voicemail",
      offerUnrecorded: true,
    });
    // Dialled before any brief loaded, or logged with no Call press: the one shown.
    expect(offerOfLog({}, read)).toEqual(named);
    expect(offerOfLog(null, read)).toEqual(named);
    expect(offerOfLog(null, undefined)).toEqual({});
  });

  it("a call dialled with no brief on screen takes the first one read, once", () => {
    const row = { prospectId: 1, playName: "post-funding" };
    const timer = { prospectId: 1, at: 100, phone: "+15125551234" };
    const first = dialledOffer(briefWithOffer("a".repeat(16), "b".repeat(16)))!;
    const later = dialledOffer(briefWithOffer("c".repeat(16), "d".repeat(16)))!;
    const dialled = { [rowId(row)]: timer };
    const read = timersWithOfferRead(dialled, { row, at: 100, offer: first });
    expect(read[rowId(row)]).toEqual({ ...timer, offer: first });
    // A brief that loads later never replaces it, nor one captured at the dial.
    expect(timersWithOfferRead(read, { row, at: 100, offer: later })).toBe(read);
    // The first brief had no offer: that is what was read, and it stays so.
    const none = timersWithOfferRead(dialled, { row, at: 100, offer: null });
    expect(none[rowId(row)]!.offer).toBeNull();
    expect(timersWithOfferRead(none, { row, at: 100, offer: later })).toBe(none);
    // A brief read for an earlier call on the row, or for another row, is not this call's.
    expect(timersWithOfferRead(dialled, { row, at: 99, offer: first })).toBe(dialled);
    const other = { prospectId: 2, playName: null };
    expect(timersWithOfferRead(dialled, { row: other, at: 100, offer: first })).toBe(dialled);
  });

  it("shows the three fields once they spoke, the transcript's marked as suggested", () => {
    const form = (state: DialState) =>
      render(<ConfirmedNotes state={state} masked={privacy.masked} onChange={() => {}} />);
    expect(form(blank)).toBe("");
    expect(form({ ...blank, outcome: "voicemail" })).toBe("");
    const own = form({ ...blank, outcome: "not_interested", objection: "Mine" });
    for (const label of ["Objection", "Current process", "Next step"])
      expect(own).toContain(`aria-label="${label}"`);
    expect(own).toContain('value="Mine"');
    expect(own).not.toContain("suggested");
    const seeded = form(suggest(blank));
    expect(seeded.match(/suggested/g)).toHaveLength(3);
    expect(seeded).toContain('value="Budget is frozen"');
    privacy.masked = true;
    const masked = form(suggest(blank));
    expect(masked).not.toContain("Budget is frozen");
    expect(masked.match(/hidden while privacy mode is on/g)).toHaveLength(3);
  });

  it("the history shows what was confirmed and the offer the call was made with", () => {
    const logged = call({
      status: "ended",
      outcome: "not_now",
      offer: { key: "0123456789abcdef", offer: "Audit your renewals" },
      objection: "Budget is frozen",
      nextStep: "Call again in March",
      // Never shown as confirmed: only what was saved is.
      suggestion: withFindings,
    });
    const history = () =>
      render(
        <CallHistory
          calls={[logged]}
          isLoading={false}
          error={null}
          onRetry={() => {}}
          masked={privacy.masked}
        />,
      );
    const html = history();
    expect(html).toContain("Offer · Audit your renewals");
    // A call whose brief could not be matched says its offer is only the one then in force.
    const guessed = { ...logged, offer: { ...logged.offer!, unverified: true as const } };
    const unmatched = render(
      <CallHistory
        calls={[guessed]}
        isLoading={false}
        error={null}
        onRetry={() => {}}
        masked={false}
      />,
    );
    expect(unmatched).toContain(
      "Offer when logged (not matched to a brief read) · Audit your renewals",
    );
    expect(unmatched).not.toContain("Offer · Audit");
    expect(html).toContain("Budget is frozen");
    expect(html).toContain("Call again in March");
    expect(html).not.toContain("Current process");
    expect(html).not.toContain("A shared spreadsheet");
    privacy.masked = true;
    expect(history()).not.toMatch(/Audit your renewals|Budget is frozen|Call again in March/);
  });
});

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
describe("bridged call API", () => {
  it("starts, reads and hangs up a call", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok(call()));
    await api.startCall({ prospectId: 1, playName: "post-funding" });
    await api.call(7);
    await api.hangUpCall(7);
    const [start, read, hangUp] = fetch.mock.calls;
    expect(start![0]).toBe("/api/calls/start");
    expect(JSON.parse(String(start![1]?.body))).toEqual({
      prospectId: 1,
      playName: "post-funding",
    });
    expect(read![0]).toBe("/api/calls/7");
    expect(hangUp![0]).toBe("/api/calls/7/hangup");
    expect(hangUp![1]?.method).toBe("POST");
  });

  it("a refused start carries the server's plain message", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "It's 6:10pm for Dana. Calls open at 9:00." }), {
        status: 409,
        statusText: "Conflict",
      }),
    );
    await expect(api.startCall({ prospectId: 1 })).rejects.toThrow(
      "It's 6:10pm for Dana. Calls open at 9:00.",
    );
  });

  it("verifies, checks and removes the member's phone", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => ok(phone({ status: "verifying" })));
    await api.verifyPhone("+15125550100");
    await api.checkPhone();
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(api.removePhone()).resolves.toBeNull();
    const [verify, check, remove] = fetch.mock.calls;
    expect(verify![0]).toBe("/api/calls/me/phone");
    expect(JSON.parse(String(verify![1]?.body))).toEqual({ phone: "+15125550100" });
    expect(check![0]).toBe("/api/calls/me/phone/check");
    expect(remove![0]).toBe("/api/calls/me/phone");
    expect(remove![1]?.method).toBe("DELETE");
  });
});

describe("Your phone", () => {
  const view = (
    screen: Parameters<typeof YourPhoneView>[0]["screen"],
    p = phone(),
    inputError: string | null = null,
  ) =>
    render(
      <YourPhoneView
        screen={screen}
        phone={p}
        failure="The code wasn't typed in within two minutes."
        draft=""
        inputError={inputError}
        busy={false}
        removeError={null}
        onDraft={() => {}}
        onVerify={() => {}}
        onRetry={() => {}}
        onRemove={() => {}}
      />,
    );

  it("picks the screen from the server's state", () => {
    const idle = { timedOut: false };
    expect(yourPhoneScreen(me({ bridgeReady: false }), idle)).toBe("no_keys");
    expect(yourPhoneScreen(me(), idle)).toBe("enter");
    const verifying = me({ phone: phone({ status: "verifying", validationCode: "123456" }) });
    expect(yourPhoneScreen(verifying, idle)).toBe("verifying");
    expect(yourPhoneScreen(verifying, { timedOut: true })).toBe("failed");
    const verified = me({ phone: phone({ status: "verified", phone: "+15125550100" }) });
    expect(yourPhoneScreen(verified, idle)).toBe("verified");
    expect(yourPhoneScreen(me({ phone: phone({ status: "failed" }) }), idle)).toBe("failed");
  });

  it("explains a failure in plain words", () => {
    const verifying = me({ phone: phone({ status: "verifying" }) });
    expect(verifyFailure(verifying, { timedOut: true })).toMatch(/two minutes/);
    const failed = me({ phone: phone({ status: "failed", error: "The call wasn't answered." }) });
    expect(verifyFailure(failed, { timedOut: false })).toBe("The call wasn't answered.");
    expect(verifyFailure(me({ phone: phone({ status: "failed" }) }), { timedOut: false })).toBe(
      "Your phone couldn't be verified.",
    );
  });

  it("checks a typed number loosely; the server normalises it", () => {
    expect(phoneInputError("")).toBe("Type your mobile number.");
    expect(phoneInputError("+1 (512) 555-0100")).toBeNull();
    expect(phoneInputError("call me")).toBe("Only digits, spaces and +.");
    expect(phoneInputError("12345")).toMatch(/doesn't look like/);
  });

  it("checks every 3s until verified, and gives up after two minutes", async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    const check = vi
      .fn<() => Promise<MemberPhoneView>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(phone({ status: "verifying" }))
      .mockResolvedValue(phone({ status: "verified", phone: "+15125550100" }));
    const onPhone = vi.fn();
    const onTimeout = vi.fn();
    pollVerification(check, { onPhone, onTimeout });
    await vi.advanceTimersByTimeAsync(3000);
    expect(onPhone).not.toHaveBeenCalled(); // a failed check waits for the next tick
    await vi.advanceTimersByTimeAsync(3000);
    expect(onPhone).toHaveBeenLastCalledWith(phone({ status: "verifying" }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(onPhone).toHaveBeenLastCalledWith(phone({ status: "verified", phone: "+15125550100" }));
    await vi.advanceTimersByTimeAsync(200_000);
    expect(check).toHaveBeenCalledTimes(3);
    expect(onTimeout).not.toHaveBeenCalled();

    const slow = vi.fn(async () => phone({ status: "verifying" }));
    const late = vi.fn();
    pollVerification(slow, { onPhone: () => {}, onTimeout: late });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(late).toHaveBeenCalledTimes(1);
    expect(slow).toHaveBeenCalledTimes(40);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(slow).toHaveBeenCalledTimes(40);
  });

  it("without a wallet, says Call opens the phone app meanwhile", () => {
    const html = view("no_keys");
    expect(html).toContain("Connect a OneShot wallet");
    expect(html).toContain("Call opens your phone app");
    expect(html).not.toContain("Verify");
  });

  it("asks for the mobile with a Verify button that never submits the section", () => {
    const html = view("enter");
    expect(html).toContain('type="tel"');
    expect(html).toMatch(/<button[^>]*type="button"[^>]*> Verify<\/button>/);
    expect(html).toContain("workspaces that use this OneShot wallet");
  });

  it("shows the code big while the phone rings", () => {
    const html = view(
      "verifying",
      phone({ status: "verifying", phone: "+15125550100", validationCode: "482913" }),
    );
    expect(html).toContain("Your phone is ringing. Answer and type this code.");
    expect(html).toContain("Remove number");
    expect(html).toMatch(/text-\[32px\][^>]*>482913</);
  });

  it("requires explicit removal before replacing the verified number", () => {
    const html = view("verified", phone({ status: "verified", phone: "+15125550100" }));
    expect(html).toContain("+15125550100");
    expect(html).toContain("Verified");
    expect(html).not.toContain("Change");
    expect(html).toContain("Remove number");
    expect(html).toContain("workspaces that use this OneShot wallet");
  });

  it("shows the plain error and Try again when it failed", () => {
    const html = view("failed", phone({ status: "failed", phone: "+15125550100" }));
    expect(html).toContain("The code wasn&#x27;t typed in within two minutes.");
    expect(html).toContain("Try again");
    // A retry the server just refused says why, not the older failure.
    const refused = view(
      "failed",
      phone({ status: "failed", phone: "+15125550100" }),
      "OneShot could not verify this phone number.",
    );
    expect(refused).toContain("OneShot could not verify this phone number.");
    expect(refused).not.toContain("within two minutes");
  });

  it("sits in Setup → Calls, read from /api/calls/me", () => {
    client.setQueryData(
      callsMeKey,
      me({ phone: phone({ status: "verified", phone: "+15125550100" }) }),
    );
    const html = render(
      <CallsSection
        calls={{
          enabled: true,
          cadenceStep: null,
          window: { start: "09:00", end: "17:00", weekdays: true },
          bridge: { provider: "oneshot", record: true },
        }}
        onDirtyChange={() => {}}
      />,
    );
    expect(html).toContain("Your phone");
    expect(html).toContain("+15125550100");
    expect(html).toContain("Verified");
  });
});

describe("the dial panel in bridge mode", () => {
  it("shows the before-you-dial block only before a call, never on one live or being logged", () => {
    const guided = {
      opener: "Hi Dana.",
      offer: "An offer.",
      questions: ["Who reads a renewal first?"],
      objections: [],
      voicemail: "v",
      gatekeeper: null,
      offerSnapshot: { ref: "r", key: "k", offer: "o", steps: "s", evidence: ["forty vendors"] },
    };
    const withBrief = (c?: CallRecordView, opened = false) => {
      client.setQueryData(briefKey(row()), guided);
      client.setQueryData(["me"], signedIn);
      client.setQueryData(callsMeKey, me());
      client.setQueryData(["prospect-calls", 1], { calls: c ? [c] : [] });
      if (c) client.setQueryData(callKey(c.id), c);
      return render(
        <CallsView
          data={data()}
          selected={1}
          onOpen={() => {}}
          {...(c && opened ? { selectedCall: c.id } : {})}
        />,
      );
    };
    expect(withBrief()).toContain("Before you dial");
    expect(withBrief(call({ id: 31, status: "connected" }))).not.toContain("Before you dial");
    // Hung up and waiting for its outcome.
    expect(withBrief(call({ id: 32, status: "ended" }))).not.toContain("Before you dial");
    // Logged: a new call may follow, but the logged one opened to correct shows none.
    const logged = call({ id: 33, status: "ended", outcome: "not_now", note: "March" });
    expect(withBrief(logged)).toContain("Before you dial");
    expect(withBrief(logged, true)).not.toContain("Before you dial");
  });

  it("while connected: the timer, Hang up, Stop recording, and Save waits", () => {
    const html = panelWith(call({ status: "connected", transcriptStatus: "pending" }));
    expect(html).toContain("Connected");
    expect(html).toContain('aria-label="call time"');
    expect(html).toContain("Hang up");
    expect(html).toContain("Stop recording");
    // Recorded from the answer: nothing to ask first.
    expect(html).not.toContain(CONSENT_LINE);
    expect(html).toContain("save once the call ends");
    // Call is hidden while one is live.
    expect(html).not.toContain('title="Rings your phone, then theirs"');
  });

  it("asks first in ask mode: the consent line and Record, then that it records", () => {
    const ask = me({ record: "ask" });
    const html = panelWith(call({ status: "connected" }), ask);
    expect(html).toContain(CONSENT_LINE);
    expect(html).toContain("nothing is recorded until you press Record");
    expect(html).toContain("They agreed — record");
    const recording = panelWith(
      call({ id: 8, status: "connected", transcriptStatus: "pending", recordedFrom: "consent" }),
      ask,
    );
    expect(recording).toContain("● Recording");
    expect(recording).not.toContain("They agreed — record");
    // Before they answer, nothing to agree to yet; after, a plain delete for one they agreed to.
    expect(panelWith(call({ id: 9, status: "ringing_prospect" }), ask)).not.toContain(
      "They agreed",
    );
    const agreed = panelWith(
      call({
        id: 10,
        status: "ended",
        transcriptStatus: "ready",
        transcript,
        recordedFrom: "consent",
      }),
      ask,
    );
    expect(agreed).not.toContain("agree to recording");
    expect(agreed).toContain("Delete recording");
  });

  it("shows what the call itself records, whatever the workspace records now", () => {
    // Recorded from the answer, then the workspace switched to ask, or off.
    const fromAnswer = call({
      status: "connected",
      transcriptStatus: "pending",
      recordedFrom: "answer",
    });
    const live = panelWith(fromAnswer, me({ record: "ask" }));
    expect(live).toContain("● Recording");
    expect(live).toContain("Stop recording");
    expect(live).not.toContain("They agreed — record");
    const ended = panelWith(
      call({
        id: 11,
        status: "ended",
        transcriptStatus: "ready",
        transcript,
        recordedFrom: "answer",
      }),
      me({ record: false }),
    );
    expect(ended).toContain("They didn&#x27;t agree to recording — delete it");
    expect(recordingDeletable(call({ transcriptStatus: "ready", discard: "pending" }))).toBe(false);
    expect(recordingDeletable(call({ transcriptStatus: "none" }))).toBe(false);
    expect(recordingDeletable(call({ transcriptStatus: "failed" }))).toBe(true);
  });

  it("stops a recording without hanging up, and offers Record again once stopped", () => {
    const recording = panelWith(
      call({ status: "connected", transcriptStatus: "pending", recordedFrom: "answer" }),
    );
    expect(recording).toContain("Stop recording");
    expect(recording).not.toContain("hang up and delete it");
    const stopped = panelWith(
      call({
        id: 12,
        status: "connected",
        transcriptStatus: "pending",
        recordedFrom: "answer",
        recordingPaused: true,
      }),
    );
    expect(stopped).toContain("Recording stopped");
    expect(stopped).toMatch(/title="Record the rest of the call again"[^>]*>(<[^>]*>)*Record</);
    expect(stopped).not.toContain("Stop recording");
    // Nothing to stop while it only rings, or once it ended.
    expect(panelWith(call({ id: 13, status: "ringing_prospect" }))).not.toContain("Stop recording");
  });

  it("opens on the call a link names, not the newest unlogged one", () => {
    client.setQueryData(["me"], signedIn);
    client.setQueryData(callsMeKey, me());
    // Only the older call has a suggestion, which shows only in the panel's call view.
    const older = call({
      id: 21,
      status: "ended",
      transcriptStatus: "ready",
      transcript,
      suggestion: { outcome: "interested", note: "", commitments: [] },
      startedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    });
    const newer = call({ id: 22, status: "ended", transcriptStatus: "pending" });
    client.setQueryData(["prospect-calls", 1], { calls: [newer, older] });
    client.setQueryData(callKey(21), older);
    client.setQueryData(callKey(22), newer);
    expect(page(data())).not.toContain("Suggested:");
    const linked = render(
      <CallsView data={data()} selected={1} selectedCall={21} onOpen={() => {}} />,
    );
    expect(linked).toContain("Suggested:");
  });

  it("says a deletion still finishing was requested, not done", () => {
    expect(discardToast({ discard: "done" })).toBe("recording and transcript deleted");
    expect(discardToast({ discard: "pending" })).toBe(
      "deletion requested; the provider's copy is removed in the background",
    );
  });

  it("picks up an unlogged bridged call even once new calls are tel: links", () => {
    client.setQueryData(["me"], signedIn);
    client.setQueryData(callsMeKey, me());
    const c = call({ status: "connected" });
    client.setQueryData(["prospect-calls", 1], { calls: [c] });
    client.setQueryData(callKey(c.id), c);
    const html = page(data({ dialMode: "tel" }));
    expect(html).toContain("Hang up");
    expect(html).toContain("Connected");
  });

  it("names the prospect while their phone rings, and skips the consent line when not recording", () => {
    const html = panelWith(call({ status: "ringing_prospect" }), me({ record: false }));
    expect(html).toContain("Calling Dana…");
    expect(html).not.toContain(CONSENT_LINE);
  });

  it("after it ends: the transcript on its way, and Call again", () => {
    const html = panelWith(
      call({ status: "ended", durationSec: 184, transcriptStatus: "pending" }),
    );
    expect(html).toContain("Ended");
    expect(html).toContain("3:04");
    expect(html).toContain("Transcript on its way");
    expect(html).not.toContain("Hang up");
    expect(html).toContain('title="Rings your phone, then theirs"');
  });

  it("shows the transcript as You and the prospect, and the suggestion clearly marked", () => {
    const html = panelWith(
      call({ status: "ended", transcriptStatus: "ready", transcript, suggestion }),
    );
    expect(html).toContain(">You</dt>");
    expect(html).toContain(">Dana</dt>");
    expect(html).toContain("I have two minutes.");
    expect(html).toContain("Suggested:</span> Interested");
    expect(html).toContain("Send the pilot terms Thursday");
  });

  it("links discovery findings to the source sentence and masks the entire review", () => {
    const ended = call({
      status: "ended",
      transcriptStatus: "ready",
      transcript,
      suggestion: {
        ...suggestion,
        findings: [{ label: "Situation", text: "Limited time today", line: 2 }],
      },
    });
    const html = panelWith(ended);
    expect(html).toContain("Limited time today");
    expect(html).toContain("Show evidence for Situation at 0:04");
    expect(html).toContain('data-line="2"');
    expect(html).toContain("Search transcript");
    expect(html).toContain("Copy notes");
    privacy.masked = true;
    try {
      expect(panelWith(ended)).not.toMatch(/Limited time today|Copy notes|Search transcript/);
    } finally {
      privacy.masked = false;
    }
  });

  it("lists the promises with a remove button each, and offers to delete a refused recording (always)", () => {
    const html = panelWith(
      call({ status: "ended", transcriptStatus: "ready", transcript, suggestion }),
    );
    expect(html).toContain('aria-label="Remove: Send the pilot terms Thursday"');
    expect(html).toContain("They didn&#x27;t agree to recording — delete it");
    // Live, or not recorded: no such button.
    expect(panelWith(call({ status: "connected" }))).not.toContain("agree to recording");
    expect(panelWith(call({ id: 8, status: "ended" }), me({ record: false }))).not.toContain(
      "agree to recording",
    );
  });

  it("never picks up another member's call in the panel", () => {
    const html = panelWith(call({ member: "sam@example.com", status: "connected" }));
    expect(html).not.toContain("Hang up");
    expect(html).toContain('title="Rings your phone, then theirs"');
  });

  it("privacy mode hides the transcript and what the suggestion says", () => {
    privacy.masked = true;
    const html = panelWith(
      call({ status: "ended", transcriptStatus: "ready", transcript, suggestion }),
    );
    expect(html).not.toContain("I have two minutes.");
    expect(html).not.toContain("Send the pilot terms Thursday");
    expect(html).toContain("Hidden while privacy mode is on.");
    expect(html).toContain("Promises hidden while privacy mode is on");
  });

  it("says when the transcript didn't come through", () => {
    const html = panelWith(call({ status: "ended", transcriptStatus: "failed" }));
    expect(html).toContain("The transcript didn&#x27;t come through.");
  });

  it("in tel: mode, points a member with an unverified phone to Setup", () => {
    client.setQueryData(callsMeKey, me());
    const html = page(data({ dialMode: "tel" }));
    expect(html).toContain('href="tel:+15125551234"');
    expect(html).toContain("verify it in");
    expect(html).toContain('href="/setup#calls"');
    client.setQueryData(callsMeKey, me({ bridgeReady: false }));
    expect(page(data({ dialMode: "tel" }))).not.toContain("verify it in");
  });

  it("BridgeCallView shows the plain line while your own phone rings", () => {
    const html = render(
      <BridgeCallView
        call={call({ status: "ringing_founder" })}
        first="Dana"
        record="always"
        connectedSec={0}
        hangingUp={false}
        onHangUp={() => {}}
        pollError={null}
        masked={false}
        commitments={[]}
        onRemoveCommitment={() => {}}
        onRecord={() => {}}
        recording={false}
        onDeclineConsent={() => {}}
        declineDisabled={false}
      />,
    );
    expect(html).toContain("Ringing your phone…");
    expect(html).toContain("Hang up");
  });
});

describe("the dial panel and the live bar", () => {
  const teammateCall = (over: Partial<LiveCallView> = {}): LiveCallView => {
    const { transcript: _t, ...rest } = call({ id: 21, member: "mia@example.com" });
    return {
      ...rest,
      prospectName: "Dana Reyes",
      prospectCompany: "Acme Dental",
      mine: false,
      ...over,
    };
  };

  it("times a connected call from the server's connect time", () => {
    const html = panelWith(call({ connectedAt: "2026-11-18T16:02:50Z" }));
    expect(html).toMatch(/aria-label="call time">2:10</);
  });

  it("always says whether the call records, and plainly when recording is off", () => {
    expect(panelWith(call(), me({ record: false }))).toContain("Not recorded · recording is off");
    expect(panelWith(call({ id: 12 }), me({ record: "ask" }))).toContain(
      "Not recording · ask first",
    );
    const ended = panelWith(call({ id: 13, status: "ended", transcriptStatus: "pending" }));
    expect(ended).toContain("Transcribing…");
    expect(ended).toContain("Transcript on its way");
  });

  it("holds Call while a teammate is on a call with them", () => {
    client.setQueryData(liveCallsKey, {
      enabled: true,
      record: "ask",
      calls: [teammateCall()],
    } satisfies LiveCallsResponse);
    client.setQueryData(["me"], signedIn);
    client.setQueryData(callsMeKey, me());
    client.setQueryData(["prospect-calls", 1], { calls: [] });
    const html = page(data());
    expect(html).toContain('title="Mia is on a call with them"');
    expect(html).toContain("Mia on a call");
    privacy.masked = true;
    const masked = page(data());
    expect(masked).toContain('title="a teammate is on a call with them"');
    expect(masked).not.toContain("Mia");
  });

  it("the call list names your own live call", () => {
    client.setQueryData(liveCallsKey, {
      enabled: true,
      record: "ask",
      calls: [teammateCall({ mine: true, status: "ringing_prospect" })],
    } satisfies LiveCallsResponse);
    const html = render(<CallsView data={data()} selected={undefined} onOpen={() => {}} />);
    expect(html).toContain("you&#x27;re calling");
    expect(html).not.toContain("is on a call with them");
  });
});

describe("call history", () => {
  const jo = { email: "jo@example.com", name: "Jo", role: "member" as const };
  const history = (calls: CallRecordView[], masked = false, onDiscard?: (id: number) => void) =>
    render(
      <CallHistory
        calls={calls}
        isLoading={false}
        error={null}
        onRetry={() => {}}
        masked={masked}
        me={jo}
        {...(onDiscard ? { onDiscard } : {})}
      />,
    );
  const logged = call({
    status: "ended",
    outcome: "interested",
    durationSec: 184,
    transcriptStatus: "ready",
    transcript,
  });

  it("says who called and folds the transcript away", () => {
    const html = history([
      logged,
      call({ id: 8, member: "sam@example.com", outcome: "no_answer", provider: "tel" }),
      call({ id: 9, member: null, status: "ended" }),
    ]);
    expect(html).toContain("by you");
    expect(html).toContain("by sam@example.com");
    expect(html).toContain("by the owner");
    expect(html).toContain("Not logged yet");
    expect(html).toMatch(/<details[^>]*><summary[^>]*>Transcript<\/summary>/);
    expect(html).toContain("I have two minutes.");
  });

  it("privacy mode masks the caller's email and hides the transcript", () => {
    privacy.masked = true;
    const html = history(
      [logged, call({ id: 8, member: "sam@example.com", outcome: "no_answer" })],
      true,
    );
    expect(html).not.toContain("sam@example.com");
    expect(html).toContain("sam•••@example.com");
    expect(html).not.toContain("I have two minutes.");
    expect(html).toContain("transcript hidden");
  });

  it("offers to delete a logged call's recording to its caller or an owner", () => {
    const unrecorded = call({ id: 8, status: "ended", outcome: "no_answer" });
    expect(history([logged, unrecorded])).not.toContain("Delete recording");
    const html = history([logged, unrecorded], false, () => {});
    expect(html.match(/Delete recording/g)).toHaveLength(1);
    const sams = call({
      id: 9,
      member: "sam@example.com",
      status: "ended",
      transcriptStatus: "ready",
      transcript,
    });
    expect(history([sams], false, () => {})).not.toContain("Delete recording");
    const asOwner = render(
      <CallHistory
        calls={[sams]}
        isLoading={false}
        error={null}
        onRetry={() => {}}
        masked={false}
        me={{ ...jo, role: "owner" }}
        onDiscard={() => {}}
      />,
    );
    expect(asOwner).toContain("Delete recording");
  });

  it("labels another member's side of a transcript with their name, not You", () => {
    const sams = call({
      id: 9,
      member: "sam@example.com",
      status: "ended",
      outcome: "interested",
      transcriptStatus: "ready",
      transcript,
    });
    const html = history([sams]);
    expect(html).toContain(">sam</dt>");
    expect(html).not.toContain(">You</dt>");
    expect(history([logged])).toContain(">You</dt>");
  });

  it("an empty recording says so", () => {
    expect(render(<TranscriptView transcript={[]} />)).toContain("Nothing was said");
  });
});
