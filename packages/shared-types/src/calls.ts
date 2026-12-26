/**
 * The dialler: the founder calls prospects from the dashboard. A cadence can
 * carry a call step (never run unattended), and the Calls page lists everyone
 * in the workspace with a number. Outcomes reuse the reply labels where they
 * mean the same thing, so replies and the funnel count a call like an email.
 */
import type { NamedOfferRef } from "./named-offers.ts";
import type { RoleGroup } from "./prospect-metrics.ts";

/** What the founder logs after a call. */
export const CALL_OUTCOMES = [
  { outcome: "no_answer", title: "No answer", advances: true, stops: false },
  { outcome: "voicemail", title: "Left voicemail", advances: true, stops: false },
  { outcome: "gatekeeper", title: "Gatekeeper", advances: true, stops: false },
  { outcome: "wrong_person", title: "Wrong person", advances: true, stops: false },
  { outcome: "wrong_number", title: "Wrong number", advances: true, stops: false },
  { outcome: "interested", title: "Interested", advances: false, stops: true },
  { outcome: "meeting_booked", title: "Meeting booked", advances: false, stops: true },
  { outcome: "not_now", title: "Not now", advances: false, stops: false },
  { outcome: "not_interested", title: "Not interested", advances: false, stops: true },
  { outcome: "do_not_contact", title: "Do not contact", advances: false, stops: true },
] as const;

export type CallOutcome = (typeof CALL_OUTCOMES)[number]["outcome"];

export function isCallOutcome(value: unknown): value is CallOutcome {
  return CALL_OUTCOMES.some((o) => o.outcome === value);
}

/**
 * The outcomes where the caller spoke with the prospect. The ledger's
 * `calls_refuse_notes_without_conversation` trigger was built from this list: a change
 * here needs a migration that rebuilds it.
 */
export const CALL_CONVERSATION_OUTCOMES = [
  "interested",
  "meeting_booked",
  "not_now",
  "not_interested",
  "do_not_contact",
] as const satisfies readonly CallOutcome[];

const CONVERSATION_OUTCOMES: ReadonlySet<CallOutcome> = new Set(CALL_CONVERSATION_OUTCOMES);

/** The caller spoke with the prospect. Any other outcome is an attempt, or reached someone else. */
export function isCallConversation(outcome: CallOutcome | null | undefined): boolean {
  return outcome != null && CONVERSATION_OUTCOMES.has(outcome);
}

/** What the founder confirms of a conversation, each with the transcript finding that prefills it. */
export const CALL_CONFIRMED_NOTES = [
  { field: "objection", label: "Objection", finding: "Concern" },
  { field: "currentProcess", label: "Current process", finding: "Current solution" },
  { field: "nextStep", label: "Next step", finding: "Next step" },
] as const;
export type CallConfirmedNote = (typeof CALL_CONFIRMED_NOTES)[number]["field"];

/** The offer a brief was written from, as it read then. A call keeps a copy. */
export interface CallOfferSnapshot {
  /** The offer's version key: the same for the same offer, steps and return. */
  key: string;
  /** This snapshot's own id: the key plus the evidence and the fit, so one offer read with other evidence or fitted differently differs. */
  ref: string;
  offer: string;
  steps: string;
  return?: string;
  /** Verified facts: quotes the offer rests on, checked against the research. */
  evidence: string[];
  /** The named offer version it was fitted from; absent when it was fitted from none. */
  named?: NamedOfferRef;
  /** What the buyer could recover: a hypothesis until they confirm it. */
  value?: string;
  /** Why the work may have stalled at this firm: a hypothesis. */
  stall?: string;
  /** How the buyer would verify success. */
  verify?: string;
  /** The approved term it would run under, as the founder wrote it. */
  terms?: string;
  /** What is assumed and still to be tested. */
  hypotheses?: string[];
  /**
   * On a call only: the brief the caller named was not found, or none was
   * named, so this is the offer in force when the call was logged, not
   * proven to be the one read.
   */
  unverified?: true;
}

/**
 * The offer a call would be made with, the others written for the same
 * person, and where they are kept: a queue row before any cadence exists
 * (change it with POST /api/queue/:id/offer), else the cadence (POST
 * /api/cadences/:id/offer?play=). `fixed`: it can no longer change.
 */
export interface CallOfferView {
  at: "queue" | "cadence";
  /** The queue row that holds it, when `at` is "queue". */
  queueId: number | null;
  playName: string;
  /** The active offer's version key and text; null when none is written yet. */
  offer: Pick<CallOfferSnapshot, "key" | "offer" | "steps" | "return"> | null;
  /** The ranked offers, the active one among them; `{ select: index }` picks one. */
  candidates: { offer: string; return?: string; active: boolean }[];
  fixed: boolean;
  /** The offer is on the queue row their first call closed: read from there, fixed. */
  closed?: true;
}

/**
 * Cold-call opener and flow techniques. `split` assigns one deterministically
 * per prospect so `/measure` can compare conversion rates and talk time side by
 * side; a single key pins that style for every call.
 */
export const CALL_TECHNIQUES = [
  { id: "dos", label: "Door opener (DOS)", shortLabel: "DOS" },
  { id: "pbo", label: "Permission opener", shortLabel: "Permission" },
  { id: "context", label: "Context-led", shortLabel: "Context" },
  { id: "value", label: "Value drop", shortLabel: "Value" },
  { id: "question", label: "Question-first", shortLabel: "Question" },
  { id: "callout", label: "Cold call out", shortLabel: "Call out" },
] as const;

export type CallTechnique = (typeof CALL_TECHNIQUES)[number]["id"];
export type CallScriptStyle = "split" | CallTechnique;

/** Default randomized arm pool when `calls.scriptArms` is unset: all six techniques. */
export const DEFAULT_SPLIT_CALL_TECHNIQUES: readonly CallTechnique[] = CALL_TECHNIQUES.map(
  (t) => t.id,
);

export function isCallTechnique(value: unknown): value is CallTechnique {
  return CALL_TECHNIQUES.some((t) => t.id === value);
}

export function isCallScriptStyle(value: unknown): value is CallScriptStyle {
  return value === "split" || isCallTechnique(value);
}

export function callTechniqueLabel(technique: CallTechnique | "unrecorded"): string {
  if (technique === "unrecorded") return "Unrecorded";
  return CALL_TECHNIQUES.find((t) => t.id === technique)?.label ?? technique;
}

/** What the founder reads before and during a call. Advisory: flags warn, never block. */
export interface CallBrief {
  /** Fingerprint of the prompt and the evidence used to write this version. */
  contextKey?: string;
  /** The opener/flow technique assigned for this prospect (set by code, never by the model). */
  technique?: CallTechnique;
  /** True when the caller manually switched to this technique instead of the workspace default. */
  techniqueOverride?: boolean;
  /** Saved workspace evidence. Never generated by the model. */
  context?: { label: string; text: string }[];
  /**
   * The offer this brief was written from (set by code): null when it was
   * written with none. Absent only on a brief stored before briefs kept this.
   */
  offerSnapshot?: CallOfferSnapshot | null;
  /**
   * The offer's evidence, set by code only for an offer written from research
   * (`researched`): its quotes were checked against the research. Absent for
   * any other offer, whose evidence was not.
   */
  facts?: string[];
  proof?: string;
  objective?: string;
  hypothesis?: string;
  /** DOS pattern-interrupt question spoken right after permission (swim-lane or familiarity check). */
  interrupt?: string;
  /** DOS upfront contract giving the prospect an explicit green light to cut off if irrelevant. */
  contract?: string;
  /** One-sentence spoken credibility / quick background grounded in the product brief. */
  background?: string;
  relevance?: string;
  problem?: string;
  close?: string;
  confirmation?: string;
  /** One short discovery question asked right after they agree to meet. */
  postBookQuestion?: string;
  /** The one short question to ask before pitching: it tests the offer's problem at this firm. */
  discovery?: string;
  /** The concrete offer to make if they confirm the problem, and how success is agreed before starting. */
  ifConfirmed?: string;
  /** A graceful exit if they do not have the problem. */
  exit?: string;
  /** What to say if asked about price: an approved term as written, or a line deferring terms. */
  pricing?: string;
  /** Who you are and why you're calling, shaped by the assigned technique or prior exchange. */
  opener: string;
  /** The offer, one plain sentence. */
  offer: string;
  questions: string[];
  objections: { objection: string; answer: string; followUp?: string }[];
  /** At most ~20 seconds spoken. */
  voicemail: string;
  /** Who to ask for when the number is a main line; null when it is a direct number. */
  gatekeeper: string | null;
  /** Writing lint flags on the brief text (advisory). */
  flags?: string[];
}

/** The prospect's local clock, from their number. */
export interface CallLocalTime {
  /** IANA zones the number may be in; empty when unknown. */
  zones: string[];
  /** "14:05" in the first zone; null when unknown. */
  localTime: string | null;
  /** True when it is inside the workspace's call window in every zone (true when unknown). */
  inWindow: boolean;
  /** ISO time the window next opens, when outside it; null when its zones never share an opening. */
  opensAt: string | null;
}

/** One row on the Calls page. */
export interface CallListRow {
  prospectId: number;
  name: string | null;
  title: string | null;
  company: string | null;
  /** The job function the title names (`roleGroupOf`). */
  roleGroup: RoleGroup;
  /** Company staff count from person research, when known. */
  staff?: number;
  /** Company location count from the local-business finder, when known. */
  sites?: number;
  /** E.164, or null when no usable number (the row then offers Find phone). */
  phone: string | null;
  /** The prospect's queue row, for #1034's Find phone button; null when none. */
  queueId: number | null;
  local: CallLocalTime;
  /** The cadence this call belongs to, when it is a due call step. */
  playName: string | null;
  /** That cadence's `current_step` when the row was read: a log completes only this step. Null on the call list. */
  currentStep: number | null;
  /** That cadence's enrolment (`enrolled_at`) when the row was read; null on the call list. */
  enrolledAt: string | null;
  /**
   * "due" = a cadence call step is due now; "first" = an approved queue row
   * whose first touch is this call (`queueId` names it, `playName` its play);
   * "list" = anyone else with a number.
   */
  section: "due" | "first" | "list";
  /** Why this row ranks where it does ("replied: interested", "LinkedIn connected", …). */
  reason: string;
  /** ISO of the last touch on any channel; null when none. */
  lastTouchAt: string | null;
  lastCall: { outcome: CallOutcome | null; at: string } | null;
}

export interface CallListResponse {
  enabled: boolean;
  /** Whether "Call" rings the founder's phone (bridge configured) or is a tel: link. */
  dialMode: "tel" | "bridge";
  window: { start: string; end: string; weekdays: boolean };
  due: CallListRow[];
  /** First calls: approved queue rows on the call channel, not called yet. Absent from a server without them. */
  first?: CallListRow[];
  list: CallListRow[];
  /** A role or size filter stopped at its read limit before the candidates ran out: the list may miss later matches. */
  listScanCapped?: boolean;
  /** The same for `first`: its read stopped at the limit before the first calls ran out. */
  firstScanCapped?: boolean;
  /** A demo install: Call never dials, whichever build of the dashboard reads this. */
  readOnly?: boolean;
}

export const CALL_FINDINGS = [
  "Situation",
  "Current solution",
  "Concern",
  "Opportunity",
  "Interest",
  "Next step",
  "To confirm",
  "Discovery",
  "Outcome",
] as const;
export type CallFinding = {
  label: (typeof CALL_FINDINGS)[number];
  text: string;
  /** Zero-based source index in the original recording transcript. */
  line: number;
};

/** A logged call (the `calls` table). */
export interface CallRecordView {
  id: number;
  prospectId: number;
  playName: string | null;
  /** The member who placed or logged it (email); null for the install's unlisted local owner. */
  member: string | null;
  startedAt: string;
  durationSec: number | null;
  outcome: CallOutcome | null;
  note: string | null;
  /** New calls are manual or OneShot. Older rows retain their original provider. */
  provider: "tel" | "oneshot" | "bridge" | "twilio";
  /** Phase 2: the bridged call's live state. */
  status?: "ringing_founder" | "ringing_prospect" | "connected" | "ended" | "failed";
  /** Why a bridged call failed or ended early, in plain words ("it went to your voicemail"). */
  statusReason?: string;
  /** The promises the member confirmed when logging it (`LogCallRequest.commitments`). */
  commitments?: string[];
  /**
   * A call logged not now, on its own read and a save's answer only: when
   * the not-now hold on its prospect's cadence ends (ISO). A hold never
   * moves earlier, so it may be later than the date the log asked for.
   */
  holdUntil?: string;
  /**
   * A save's answer only: the date it sent was set on no sequence, because
   * the call's own has ended. `elsewhere`: the person is in another active one.
   */
  holdNotSet?: { elsewhere: boolean };
  /** A save's answer only: what the save did not do, in words for the caller (a queue row it left as it was). */
  notice?: string;
  /** A bridged call's recording: from the prospect's answer, or from the member's Record press. */
  recordedFrom?: "answer" | "consent";
  /** A recording the prospect declined: still being deleted, or deleted. */
  discard?: "pending" | "done";
  /** When a bridged call was first read connected (ISO): the call's clock, the same on every page. */
  connectedAt?: string;
  /** When the recording started (ISO): Record pressed, or the call connecting for one recorded from the answer. */
  recordingSince?: string;
  /** The member pressed Stop recording; Record resumes it. What was recorded before is kept. */
  recordingPaused?: true;
  /** The script technique shown on the brief when the call was placed/logged. */
  scriptTechnique?: CallTechnique | null;
  /** The offer the call was made with, as it read then: a later offer change leaves it. */
  offer?: Pick<CallOfferSnapshot, "key" | "offer" | "unverified">;
  /** What the founder confirmed when logging a conversation. Never the transcript's suggestion. */
  objection?: string;
  currentProcess?: string;
  nextStep?: string;
  /** The queue row this call settled as its first touch, when it settled one. */
  firstTouchQueueId?: number;
  transcriptStatus: "none" | "pending" | "ready" | "failed";
  transcript: { speaker: "founder" | "prospect"; text: string; startSec: number }[] | null;
  /** Phase 2: the model's proposal from the transcript; the founder confirms it. */
  suggestion: {
    outcome: CallOutcome;
    note: string;
    commitments: string[];
    findings?: CallFinding[];
    /** Some of the call could not be analyzed. */
    partial?: boolean;
  } | null;
}

/** What a dashboard read of a call before saving over it: null for nothing stored. */
export type CallReadState = {
  outcome?: CallOutcome | null;
  note?: string | null;
  /** The confirmed promises as read; compared when the save sends `commitments`. */
  commitments?: string[];
  /** `CallRecordView.holdUntil` as read (null: none); compared when the save sends `holdUntil`. */
  holdUntil?: string | null;
} & Partial<Record<CallConfirmedNote, string | null>>;

/** The `code` of the 409 that answers a save over a call changed since it was read. */
export const CALL_CHANGED_CODE = "call_changed";
/** The `code` of the 409 for a correction that would clear or replace a saved note it sent no `read` for. */
export const CALL_READ_REQUIRED_CODE = "call_read_required";

/** POST /api/prospects/:id/call */
export interface LogCallRequest {
  outcome: CallOutcome;
  note?: string;
  durationSec?: number;
  /** An existing `calls` row (a bridged call) to log against; a new row otherwise. */
  callId?: number;
  playName?: string;
  /**
   * The queue row the call was opened from, when it is a first call
   * (`CallListRow.queueId` of a "first" row): the log settles that row and
   * no other, and a `playName` other than the row's is refused. Null or
   * absent: no row. Not read for a bridged call (`callId`): its start said
   * which row, and only that counts.
   */
  firstTouchQueueId?: number | null;
  /** For `not_now`: ISO date the cadence resumes. */
  holdUntil?: string;
  /** The number the founder dialled (a new call): a wrong_number lands on it, not on a number stored since. */
  phone?: string;
  /** A bridged call: the suggested promises the member kept when saving. */
  commitments?: string[];
  /**
   * The step `playName`'s cadence was on when the row was opened: the call
   * completes that step only while it is still current. Null: no step was
   * due then, so none is completed. Absent: whichever call step is next.
   */
  currentStep?: number | null;
  /** The enrolment that step belongs to: a log after a stop and re-enrol completes nothing. */
  enrolledAt?: string;
  /** The dashboard's id for this save, the same on a retry: the server writes one call for it. */
  clientKey?: string;
  /** The script technique shown on the brief for this call, for `/measure` attribution. */
  scriptTechnique?: CallTechnique;
  /** The key of the brief's offer the dashboard showed (`CallBrief.offerSnapshot.key`), for a new call. */
  offerKey?: string;
  /** That brief's own snapshot (`CallBrief.offerSnapshot.ref`), as read when the call was dialled. */
  offerRef?: string;
  /** The brief read was written with no offer: the call keeps none. Never with `offerRef` or `offerKey`. */
  noOffer?: true;
  /** The brief read kept no record of its offer: the current one is recorded, marked unverified. Sent alone. */
  offerUnrecorded?: true;
  /** `note` started from the transcript's suggestion: not written once the recording is deleted. */
  noteSuggested?: true;
  /**
   * An existing call: what the dashboard had read of it, for the outcome
   * and each confirmed note this save changes. A value stored since that is
   * neither the one read nor the one sent refuses the save (409,
   * `CALL_CHANGED_CODE`). A logged call's saved note is cleared or replaced
   * only with its `read` (`CALL_READ_REQUIRED_CODE`). `read.note`,
   * `.commitments` and `.holdUntil` put those under the first check too.
   */
  read?: CallReadState;
  /**
   * Confirmed by the founder, for an outcome where they spoke with the
   * prospect. Absent keeps what the call has, null or blank clears it, text
   * replaces it.
   */
  objection?: string | null;
  currentProcess?: string | null;
  nextStep?: string | null;
  /**
   * Which of those three started from the transcript's suggestion, edited or
   * not. Once the recording is deleted the server does not write them.
   */
  suggestedNotes?: CallConfirmedNote[];
}

/**
 * Whether bridged calls are recorded (`calls.bridge.record`). "ask": only
 * once the member presses Record, after the prospect agreed. "always": from
 * the prospect's answer, for places where one party's consent is enough.
 * false: never.
 */
export type CallRecordMode = "ask" | "always" | false;

/** A call on the live bar: no transcript body, so a poll every few seconds stays small. */
export interface LiveCallView extends Omit<CallRecordView, "transcript"> {
  prospectName: string | null;
  prospectCompany: string | null;
  /** Placed by the member reading it: they may hang it up, record it and log it. */
  mine: boolean;
}

/**
 * `GET /api/calls/live`: every bridged call in this workspace not over yet,
 * whoever placed it, then the reader's own calls that ended in the last six
 * hours with no outcome logged. Reading it moves the reader's own live calls
 * on, as the dial panel's poll does.
 */
export interface LiveCallsResponse {
  /** Calls on, with the bridge set up; false means the bar has nothing to show. */
  enabled: boolean;
  /** How the workspace records (`calls.bridge.record`): what a call not recorded yet is waiting on. */
  record: CallRecordMode;
  calls: LiveCallView[];
}

/**
 * A member's own phone for bridged calls. It rings first, and the prospect
 * sees it as the caller ID, so a callback reaches the person who called.
 * Shared across this member's workspaces on the same OneShot wallet.
 */
export interface MemberPhoneView {
  /** E.164; null when none is set. */
  phone: string | null;
  /** "verifying": the provider is ringing the phone with `validationCode` to type. */
  status: "none" | "verifying" | "verified" | "failed";
  /** While verifying: the code the member types when the phone rings. */
  validationCode: string | null;
  verifiedAt: string | null;
  /** Why the last verification failed, in plain words. */
  error: string | null;
}

/** GET /api/calls/me: what this member's Call button can do. */
export interface CallsMeResponse {
  /** The workspace has an enabled bridge and a OneShot wallet. */
  bridgeReady: boolean;
  phone: MemberPhoneView;
  /** How bridged calls are recorded (calls.bridge.record, default "ask"). */
  record: CallRecordMode;
}

/** POST /api/calls/me/phone: start verifying this number (answers with the code). */
export interface VerifyPhoneRequest {
  phone: string;
}

/** POST /api/calls/start */
export interface StartCallRequest {
  prospectId: number;
  playName?: string;
  /** The first-call row the call is placed from, null for none: stored with the call. */
  firstTouchQueueId?: number | null;
  /** The script technique shown on the brief when Call was pressed. */
  scriptTechnique?: CallTechnique;
  /** The key of that brief's offer (`CallBrief.offerSnapshot.key`). */
  offerKey?: string;
  /** That brief's own snapshot (`CallBrief.offerSnapshot.ref`). */
  offerRef?: string;
  /** That brief was written with no offer: the call keeps none. Never with `offerRef` or `offerKey`. */
  noOffer?: true;
  /** That brief kept no record of its offer: the current one is recorded, marked unverified. Sent alone. */
  offerUnrecorded?: true;
}

/** Funnel metrics for one call script technique (or all calls / legacy unrecorded calls). */
export interface CallTechniqueArmStats {
  technique: CallTechnique | "unrecorded";
  label: string;
  /** Total logged calls (excluding unlogged in-flight calls). */
  dials: number;
  /** Human answered: ICP conversations plus gatekeeper and wrong-person pickups. */
  pickups: number;
  pickupRate: number | null;
  /** Live ICP conversations (interested, meeting_booked, not_now, not_interested, do_not_contact). */
  reached: number;
  interested: number;
  meetings: number;
  /** Interested + meetings booked. */
  positive: number;
  /** positive / reached. */
  positiveRate: number | null;
  /** meetings / reached (true conversion rate). */
  meetingRate: number | null;
  /** dials / meetings, null when no meetings booked. */
  dialsPerMeeting: number | null;
  notNow: number;
  /** not_interested + do_not_contact. */
  rejected: number;
  /** rejected / reached. */
  rejectRate: number | null;
  /** Median duration (seconds) across reached calls with positive duration. */
  medianReachedDurationSec: number | null;
  /** How many reached calls carried a positive duration. */
  durationKnown: number;
}

/** `GET /api/measure/calls`: side-by-side comparison of call script techniques. */
export interface CallTechniqueMeasureView {
  workspace: string;
  plays: string[];
  total: CallTechniqueArmStats;
  arms: CallTechniqueArmStats[];
}

/** OneShot quote ceiling for both legs, at 5 and 10 cents per started minute. */
export function estimateBridgeCost(maxMinutes: number): number {
  return (15 * maxMinutes) / 100;
}
