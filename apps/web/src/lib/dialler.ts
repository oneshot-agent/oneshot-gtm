import {
  CALL_CONFIRMED_NOTES,
  CALL_OUTCOMES,
  isCallConversation,
  matchesProspectMetrics,
  type CallBrief,
  type CallConfirmedNote,
  type CallListResponse,
  type CallListRow,
  type CallOfferSnapshot,
  type CallOutcome,
  type CallTechnique,
  type LogCallRequest,
  type ProspectMetricFilter,
} from "@oneshot-gtm/shared-types";

/**
 * The Calls page's logic, kept out of the components so it can be read and
 * tested without a browser: outcome keys, the call window, Save & next.
 */

/** Each outcome with its key: 1–9 then 0, in list order. */
export const OUTCOME_KEYS: ReadonlyArray<{ outcome: CallOutcome; title: string; key: string }> =
  CALL_OUTCOMES.map((o, i) => ({ outcome: o.outcome, title: o.title, key: String((i + 1) % 10) }));

export function outcomeTitle(outcome: CallOutcome | null): string {
  return CALL_OUTCOMES.find((o) => o.outcome === outcome)?.title ?? "—";
}

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The clock in one IANA zone: "14:05" and the weekday (0 = Sunday); null for a zone Intl doesn't know. */
export function zoneClock(zone: string, now: Date): { hhmm: string; weekday: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    }).formatToParts(now);
    const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const weekday = WEEKDAY[part("weekday")];
    if (weekday === undefined) return null;
    return { hhmm: `${part("hour")}:${part("minute")}`, weekday };
  } catch {
    return null;
  }
}

/**
 * Inside the call window in every zone the number may be in, read from the
 * browser's clock so it never waits on the next poll. An unknown zone (or
 * none at all) counts as inside, as the server counts it.
 */
export function inCallWindow(
  zones: readonly string[],
  window: CallListResponse["window"],
  now: Date,
): boolean {
  return zones.every((zone) => {
    const clock = zoneClock(zone, now);
    if (!clock) return true;
    if (window.weekdays && (clock.weekday === 0 || clock.weekday === 6)) return false;
    return clock.hhmm >= window.start && clock.hhmm < window.end;
  });
}

/** Their local time now, from the first zone; the server's reading when the zone is unknown. */
export function localTimeNow(local: CallListRow["local"], now: Date): string | null {
  const zone = local.zones[0];
  return (zone ? zoneClock(zone, now)?.hhmm : null) ?? local.localTime;
}

/** A number that can be called now: it has one and it is inside their call window. */
export function canDial(
  row: Pick<CallListRow, "phone" | "local">,
  window: CallListResponse["window"],
  now: Date,
): boolean {
  return row.phone != null && inCallWindow(row.local.zones, window, now);
}

/** "calls at 09:00 their time", outside the window; null inside it. */
export function windowHint(
  row: Pick<CallListRow, "local">,
  window: CallListResponse["window"],
  now: Date,
): string | null {
  return inCallWindow(row.local.zones, window, now) ? null : `calls at ${window.start} their time`;
}

/**
 * Call was clicked: check the window once more on the clock as it is now.
 * Outside it, the tel: link is stopped and the page re-reads the clock.
 */
export function beginCall(
  e: { preventDefault: () => void },
  row: Pick<CallListRow, "phone" | "local">,
  window: CallListResponse["window"],
  handlers: { start: (phone: string | null) => void; refresh: () => void },
  now: Date = new Date(),
): boolean {
  if (canDial(row, window, now)) {
    // The number the link dials, as it reads now: the log names this one.
    handlers.start(row.phone);
    return true;
  }
  e.preventDefault();
  handlers.refresh();
  return false;
}

/** Which row: a person due in two plays has a Due row for each. */
export type RowKey = Pick<CallListRow, "prospectId" | "playName">;

export function sameRow(a: RowKey, b: RowKey): boolean {
  return a.prospectId === b.prospectId && (a.playName ?? null) === (b.playName ?? null);
}

/** A row as a string, for React keys and maps. */
export function rowId(row: RowKey): string {
  return `${row.prospectId}|${row.playName ?? ""}`;
}

/** The row after this one in its own section; null at the end. */
export function nextRow(rows: CallListRow[], row: RowKey): CallListRow | null {
  const i = rows.findIndex((r) => sameRow(r, row));
  return i === -1 ? null : (rows[i + 1] ?? null);
}

/** The section that holds this row. */
export function sectionRows(
  data: CallListResponse,
  row: Pick<CallListRow, "section">,
): CallListRow[] {
  return row.section === "due"
    ? data.due
    : row.section === "first"
      ? (data.first ?? [])
      : data.list;
}

/**
 * The row to open: the Due or first-call row of this play when one is named
 * (a cadence's "Open call", the queue's "Open on Calls"), and none when that
 * play's row is gone, so the panel never logs against another play; else the
 * person's first row: Due, then first calls, then the call list.
 */
export function findRow(
  data: CallListResponse,
  prospectId: number,
  playName?: string,
): CallListRow | null {
  const rows = [...data.due, ...(data.first ?? []), ...data.list].filter(
    (r) => r.prospectId === prospectId,
  );
  return (playName ? rows.find((r) => r.playName === playName) : rows[0]) ?? null;
}

/**
 * The open row a Role or Size filter has just left out: kept on screen (with
 * its panel and unsaved note) while the founder works it. Only a row the
 * active filter excludes is kept; a row that left the list for any other
 * reason closes as before.
 */
export function rowKeptOutOfFilter(
  kept: CallListRow | null,
  prospectId: number | undefined,
  playName: string | undefined,
  filter: ProspectMetricFilter,
): CallListRow | null {
  if (!kept || prospectId == null || kept.prospectId !== prospectId) return null;
  if (playName && kept.playName !== playName) return null;
  if (!filter.role && !filter.size) return null;
  const size = {
    ...(kept.staff ? { staff: kept.staff } : {}),
    ...(kept.sites ? { sites: kept.sites } : {}),
  };
  return matchesProspectMetrics(filter, kept.title, size) ? null : kept;
}

/** "4:07" */
export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A week from today, as the date input reads it: seven calendar days, not 168 hours (a clock change sits between). */
export function defaultHoldUntil(now: Date = new Date()): string {
  const d = new Date(now);
  d.setDate(d.getDate() + 7);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** What the panel last read of the call it logs against: `null` for nothing stored. */
export interface CallRead {
  callId: number;
  outcome: CallOutcome | null;
  notes: Record<CallConfirmedNote, string | null>;
  /** The call's free-text note; undefined when the read did not carry it. */
  note?: string | null;
  /** When its not-now hold ends (`CallRecordView.holdUntil`), null for none; undefined when not carried. */
  holdUntil?: string | null;
}

export interface DialState {
  outcome: CallOutcome | null;
  /** The member picked the outcome here: the call's saved one never replaces it. */
  outcomePicked?: boolean;
  note: string;
  holdUntil: string;
  /** The member set the date here: an untouched one is not sent over a hold already saved. */
  holdPicked?: boolean;
  /**
   * The call as last read (`loaded`): what a save says it is changing from,
   * so the server refuses one made over a change from elsewhere. Absent for
   * a new call.
   */
  read?: CallRead;
  /** The note was filled from the call's transcript; edits keep it so. */
  noteFromCall?: boolean;
  /** The note shows what the call has saved, not edited here: left out of a save, hidden in privacy mode. */
  noteSaved?: boolean;
  /**
   * What the founder confirms of a conversation; saved only with an outcome
   * where they spoke. Undefined is untouched: Save leaves it out, so the
   * call keeps what it has.
   */
  objection?: string;
  currentProcess?: string;
  nextStep?: string;
  /** The ones that held text in this panel and were emptied by the member: Save clears them. */
  confirmedEmptied?: CallConfirmedNote[];
  /**
   * The ones showing what the call already has saved, not edited here: left
   * out of a save, and hidden in privacy mode.
   */
  confirmedSaved?: CallConfirmedNote[];
  /**
   * The ones filled from the call's transcript: shown as suggested, and named
   * to the server as such (`LogCallRequest.suggestedNotes`), until emptied.
   */
  confirmedFromCall?: CallConfirmedNote[];
}

export type DialAction =
  | { kind: "pick"; outcome: CallOutcome }
  | { kind: "note"; note: string }
  | { kind: "hold"; holdUntil: string }
  | { kind: "confirm"; field: CallConfirmedNote; text: string }
  /**
   * The transcript's suggestion: the outcome and note fill only a panel the
   * member hasn't touched; each confirmed note fills only while it is empty
   * and was not emptied by the member.
   */
  | {
      kind: "suggest";
      outcome: CallOutcome;
      note: string;
      confirmed?: Partial<Record<CallConfirmedNote, string>>;
    }
  /**
   * The call as just read. A note the member has not changed here shows the
   * stored one; the outcome is taken unless they picked one. A note they did
   * change keeps their text and what was read before, so the save is refused
   * rather than merged. `replace`: after such a refusal, stored notes win.
   */
  | ({ kind: "loaded"; replace?: boolean } & CallRead)
  /** A new call started: a blank draft for it. */
  | { kind: "reset"; holdUntil: string }
  /**
   * The prospect declined recording: drop what the transcript wrote. Each
   * suggested field goes back to what the call has saved, else to untouched,
   * so the next Save leaves the stored note alone.
   */
  | { kind: "forget-call" };

/** The `loaded` action: the stored call laid under what the member has done in the panel. */
function withCallRead(state: DialState, action: CallRead & { replace?: boolean }): DialState {
  const before = state.read?.callId === action.callId ? state.read : null;
  const saved = new Set(state.confirmedSaved);
  const fromCall = new Set(state.confirmedFromCall);
  const emptied = new Set(state.confirmedEmptied);
  const next: DialState = { ...state };
  const notes = {} as CallRead["notes"];
  for (const { field } of CALL_CONFIRMED_NOTES) {
    const stored = action.notes[field]?.trim() || null;
    const was = before?.notes[field];
    notes[field] = stored;
    if (!action.replace) {
      if (was !== undefined && stored === was) continue;
      const mine = state[field] !== undefined && !saved.has(field);
      // Changed here to something else than what is stored now: theirs to
      // keep, with what was read, so the save is refused. Changed to the
      // very same (this panel's own save, read back) falls through as saved.
      // A picked outcome holds every note at what was read when it was picked.
      const held = mine || (state.outcomePicked && was !== undefined);
      if (held && (state[field]?.trim() || null) !== stored) {
        if (was !== undefined) notes[field] = was;
        continue;
      }
    }
    next[field] = stored ?? undefined;
    if (stored) saved.add(field);
    else saved.delete(field);
    fromCall.delete(field);
    emptied.delete(field);
  }
  // The free-text note, as a confirmed one: the stored text shows unless the
  // member wrote their own here, which stays with what was read before.
  let readNote = before?.note;
  if (action.note !== undefined) {
    const stored = action.note?.trim() || null;
    const typed = state.note.trim() && !state.noteSaved ? state.note.trim() : null;
    if (action.replace || !(before?.note !== undefined && stored === before.note)) {
      if (action.replace || !typed || typed === stored) {
        next.note = stored ?? "";
        next.noteSaved = !!stored;
        next.noteFromCall = false;
        readNote = stored;
      } else if (readNote === undefined) readNote = stored;
    }
  }
  // A refused save puts the stored outcome back too: the member picks again
  // with the stored notes in view.
  const restore = action.outcome != null && (action.replace || !state.outcomePicked);
  // A date or an outcome picked here stays with the hold read before it.
  const picked = state.holdPicked || state.outcomePicked;
  const holdRead =
    action.holdUntil === undefined || (picked && !action.replace && before?.holdUntil !== undefined)
      ? before?.holdUntil
      : action.holdUntil;
  return {
    ...next,
    outcome: restore ? action.outcome : state.outcome,
    outcomePicked: restore ? false : state.outcomePicked,
    holdPicked: action.replace ? false : state.holdPicked,
    read: {
      callId: action.callId,
      // A picked outcome keeps what was read with it, as a changed note does.
      outcome:
        state.outcomePicked && before && !action.replace && state.outcome !== action.outcome
          ? before.outcome
          : action.outcome,
      notes,
      ...(readNote !== undefined ? { note: readNote } : {}),
      ...(holdRead !== undefined ? { holdUntil: holdRead } : {}),
    },
    confirmedSaved: [...saved],
    confirmedFromCall: [...fromCall],
    confirmedEmptied: [...emptied],
  };
}

export function dialReducer(state: DialState, action: DialAction): DialState {
  if (action.kind === "pick") {
    // The outcome the call already has, shown and untouched: picking it changes nothing.
    const asLogged = state.read?.outcome === action.outcome && state.outcome === action.outcome;
    if (asLogged && !state.outcomePicked) return state;
    return { ...state, outcome: action.outcome, outcomePicked: true };
  }
  if (action.kind === "suggest") {
    // A call already logged shows what is stored: no suggestion fills it.
    if (state.read?.outcome != null) return state;
    const untouched = state.outcome == null && !state.note.trim();
    // A field the member emptied stays cleared: the save still sends null.
    const filled = CALL_CONFIRMED_NOTES.map((n) => n.field).filter(
      (f) =>
        !state[f]?.trim() &&
        !state.confirmedEmptied?.includes(f) &&
        !!action.confirmed?.[f]?.trim(),
    );
    if (!untouched && filled.length === 0) return state;
    return {
      ...state,
      ...(untouched
        ? { outcome: action.outcome, note: action.note, noteFromCall: !!action.note }
        : {}),
      ...Object.fromEntries(filled.map((f) => [f, action.confirmed![f]!.trim()])),
      ...(filled.length > 0
        ? { confirmedFromCall: [...(state.confirmedFromCall ?? []), ...filled] }
        : {}),
    };
  }
  if (action.kind === "loaded") return withCallRead(state, action);
  if (action.kind === "reset") return { outcome: null, note: "", holdUntil: action.holdUntil };
  if (action.kind === "forget-call") {
    const fromCall = state.confirmedFromCall ?? [];
    if (!state.noteFromCall && fromCall.length === 0) return state;
    const stored = state.read?.notes;
    return {
      ...state,
      ...(state.noteFromCall ? { note: "", noteFromCall: false } : {}),
      ...Object.fromEntries(fromCall.map((f) => [f, stored?.[f] ?? undefined])),
      confirmedFromCall: [],
      confirmedSaved: [...(state.confirmedSaved ?? []), ...fromCall.filter((f) => stored?.[f])],
    };
  }
  if (action.kind === "confirm") {
    const { field, text } = action;
    const blank = !text.trim();
    const without = (list: CallConfirmedNote[]) => list.filter((f) => f !== field);
    const emptied = state.confirmedEmptied ?? [];
    // Emptied only if it held text here: a field never filled stays untouched.
    const nowEmptied = blank && (emptied.includes(field) || !!state[field]?.trim());
    return {
      ...state,
      [field]: text,
      // As the note: text the transcript wrote stays marked until the field is emptied.
      ...(blank && state.confirmedFromCall
        ? { confirmedFromCall: without(state.confirmedFromCall) }
        : {}),
      ...(state.confirmedSaved ? { confirmedSaved: without(state.confirmedSaved) } : {}),
      ...(nowEmptied !== emptied.includes(field)
        ? { confirmedEmptied: nowEmptied ? [...emptied, field] : without(emptied) }
        : {}),
    };
  }
  if (action.kind === "note")
    return {
      ...state,
      note: action.note,
      noteFromCall: !!state.noteFromCall && !!action.note,
      noteSaved: false,
    };
  return { ...state, holdUntil: action.holdUntil, holdPicked: true };
}

export interface DialKeyEvent {
  key: string;
  target: EventTarget | null;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

function tagOf(
  target: EventTarget | null,
): { tag: string; editable: boolean; role: string | null } | null {
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
  } | null;
  if (!el || typeof el.tagName !== "string") return null;
  return {
    tag: el.tagName,
    editable: el.isContentEditable === true,
    role: el.getAttribute?.("role") ?? null,
  };
}

function inEditable(target: EventTarget | null): boolean {
  const t = tagOf(target);
  if (!t) return false;
  return t.editable || t.tag === "INPUT" || t.tag === "TEXTAREA" || t.tag === "SELECT";
}

/** A control that does its own thing on Enter: a button, link, field or switch. */
function isInteractive(target: EventTarget | null): boolean {
  const t = tagOf(target);
  if (!t) return false;
  return (
    inEditable(target) ||
    t.tag === "BUTTON" ||
    t.tag === "A" ||
    t.tag === "SUMMARY" ||
    t.role === "button" ||
    t.role === "switch" ||
    t.role === "link"
  );
}

/**
 * A key on the dial panel: a digit picks its outcome, Enter saves and moves
 * on. Typing in the note keeps its keys, and a focused button or link keeps
 * its own Enter; ⌘/Ctrl+Enter saves from anywhere.
 */
export function dialKeyAction(
  e: DialKeyEvent,
): Extract<DialAction, { kind: "pick" }> | { kind: "save" } | null {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return { kind: "save" };
  if (inEditable(e.target) || e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.key === "Enter") return isInteractive(e.target) ? null : { kind: "save" };
  const hit = OUTCOME_KEYS.find((o) => o.key === e.key);
  return hit ? { kind: "pick", outcome: hit.outcome } : null;
}

/** The call was read as "not now" and neither that nor its date was set here: Save keeps its hold date. */
export function holdKept(state: DialState, callId: number | null | undefined): boolean {
  return (
    callId != null &&
    state.read?.callId === callId &&
    state.read.outcome === "not_now" &&
    !state.outcomePicked &&
    !state.holdPicked
  );
}

/**
 * The body Save posts: the note trimmed, the hold date only for Not now. Of
 * a conversation's confirmed notes, only what the member changed here: text
 * is sent, one they emptied goes as null (the server clears it), and one
 * never filled, or still showing what the call has saved, is left out. For
 * an existing call it also says what was read of each thing it changes.
 */
export function logCallRequest(
  state: DialState,
  opts: {
    durationSec?: number | null;
    playName?: string | null;
    phone?: string | null;
    /** The bridged call this logs against. */
    callId?: number | null;
    /** A bridged call: the suggested promises kept; null when there were none to keep. */
    commitments?: string[] | null;
    /** A logged call: the stored promises `commitments` was edited from, for `read`. */
    readCommitments?: string[];
    /** The row's `currentStep`: null on the call list, where no step is due. */
    currentStep?: number | null;
    enrolledAt?: string | null;
    clientKey?: string;
    scriptTechnique?: CallTechnique | null;
    /** The offer on the brief read when the call was dialled (a new call; a bridged one took it at start). */
    offerKey?: string | null;
    offerRef?: string | null;
    /** That brief was written with no offer. */
    noOffer?: boolean;
    /** That brief kept no record of its offer. */
    offerUnrecorded?: boolean;
    /** A teammate's call: its confirmed notes are not this member's to write, so none is sent. */
    notesLocked?: boolean;
    /** The first-call row the panel is open on (`firstTouchRowOf`); null for a Due or Call-list row. */
    firstTouchQueueId?: number | null;
  },
): LogCallRequest | null {
  if (!state.outcome) return null;
  // The call's own note, shown and not edited here, is not this save's to send back.
  const note = state.noteSaved ? "" : state.note.trim();
  // Confirmed notes are about a conversation: a missed call sends none.
  const spoke = isCallConversation(state.outcome);
  const fromCall = spoke ? (state.confirmedFromCall ?? []) : [];
  const emptied = state.confirmedEmptied ?? [];
  const confirmed: Array<[CallConfirmedNote, string | null]> = [];
  for (const { field } of spoke && !opts.notesLocked ? CALL_CONFIRMED_NOTES : []) {
    // Still what the call has saved: not this save's to send back.
    if (state.confirmedSaved?.includes(field)) continue;
    const text = state[field]?.trim();
    // Blank without being emptied: never filled, or hidden by privacy mode
    // (`visibleDraft`). Left out, so nothing stored is cleared.
    if (text) confirmed.push([field, text]);
    else if (emptied.includes(field)) confirmed.push([field, null]);
  }
  const suggested = opts.notesLocked ? [] : fromCall.filter((field) => state[field]?.trim());
  const was = opts.callId != null && state.read?.callId === opts.callId ? state.read : null;
  const heldAsRead = holdKept(state, opts.callId);
  const hold = state.outcome === "not_now" && state.holdUntil && !heldAsRead;
  return {
    outcome: state.outcome,
    ...(opts.callId != null ? { callId: opts.callId } : {}),
    ...(opts.firstTouchQueueId !== undefined ? { firstTouchQueueId: opts.firstTouchQueueId } : {}),
    ...(note ? { note } : {}),
    ...(opts.durationSec != null ? { durationSec: Math.round(opts.durationSec) } : {}),
    ...(opts.playName ? { playName: opts.playName } : {}),
    ...(opts.phone ? { phone: opts.phone } : {}),
    ...(opts.commitments ? { commitments: opts.commitments } : {}),
    ...(opts.currentStep !== undefined ? { currentStep: opts.currentStep } : {}),
    ...(opts.enrolledAt ? { enrolledAt: opts.enrolledAt } : {}),
    ...(opts.clientKey ? { clientKey: opts.clientKey } : {}),
    ...(opts.scriptTechnique ? { scriptTechnique: opts.scriptTechnique } : {}),
    ...(opts.offerKey ? { offerKey: opts.offerKey } : {}),
    ...(opts.offerRef ? { offerRef: opts.offerRef } : {}),
    ...(opts.noOffer ? { noOffer: true as const } : {}),
    ...(opts.offerUnrecorded ? { offerUnrecorded: true as const } : {}),
    ...(note && state.noteFromCall ? { noteSuggested: true as const } : {}),
    ...Object.fromEntries(confirmed),
    ...(suggested.length > 0 ? { suggestedNotes: suggested } : {}),
    ...(was
      ? {
          read: {
            outcome: was.outcome,
            ...(note && was.note !== undefined ? { note: was.note } : {}),
            ...(opts.commitments && opts.readCommitments
              ? { commitments: opts.readCommitments }
              : {}),
            ...(hold && was.holdUntil !== undefined ? { holdUntil: was.holdUntil } : {}),
            // An outcome where nobody spoke clears all three: it says what it read of each.
            ...(spoke
              ? Object.fromEntries(confirmed.map(([field]) => [field, was.notes[field]]))
              : was.notes),
          },
        }
      : {}),
    ...(hold ? { holdUntil: state.holdUntil } : {}),
  };
}

/**
 * The queue row a call opened from this row is the first touch of: a
 * first-call row's own queue row; null for a Due or Call-list row, whose
 * call settles no waiting row.
 */
export function firstTouchRowOf(row: Pick<CallListRow, "section" | "queueId">): number | null {
  return row.section === "first" ? row.queueId : null;
}

/**
 * A row's save id: the one its last unfinished save used (a retry sends it
 * again), else a new one. `keys` is the page's, by `rowId`.
 */
export function saveKeyOf(keys: Map<string, string>, row: RowKey): string {
  const key = keys.get(rowId(row)) ?? newSaveKey();
  keys.set(rowId(row), key);
  return key;
}

/**
 * A new id for one save. `getRandomValues`, not `randomUUID`: the dashboard
 * may be served over plain http on a tailnet, where only the former exists.
 */
export function newSaveKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * When Call was pressed, for whom, the number it dialled and the cadence
 * step the row was on then: the dial panel's timer, and what its log names.
 */
export interface CallTimer {
  prospectId: number;
  at: number;
  phone: string | null;
  currentStep?: number | null;
  enrolledAt?: string | null;
  scriptTechnique?: CallTechnique | null;
  /**
   * The offer on the brief on screen when Call was pressed. Absent while no
   * brief has been read for this call: the first one to appear fills it
   * (`timersWithOfferRead`).
   */
  offer?: DialledOffer;
}

/**
 * What a brief says of its offer, as a call's log names it: its snapshot's
 * `ref` and `key`; null when it was written with no offer; "unrecorded" for
 * a brief stored before briefs said either.
 */
export type DialledOffer = Pick<CallOfferSnapshot, "ref" | "key"> | null | "unrecorded";

/** The offer on a brief (`DialledOffer`); absent when there is no brief. */
export function dialledOffer(
  brief: Pick<CallBrief, "offerSnapshot"> | null | undefined,
): DialledOffer | undefined {
  if (!brief) return undefined;
  const offer = brief.offerSnapshot;
  if (offer === undefined) return "unrecorded";
  return offer ? { ref: offer.ref, key: offer.key } : null;
}

/**
 * A call dialled from outside the panel (the list's Call) takes the offer
 * of the brief on screen then, else of the first to appear, once: a later
 * brief never replaces it, nor one captured at the dial. `at` names the
 * call, so a brief read for an earlier one is ignored.
 */
export function timersWithOfferRead(
  timers: Readonly<Record<string, CallTimer>>,
  read: { row: RowKey; at: number; offer: DialledOffer },
): Record<string, CallTimer> {
  const id = rowId(read.row);
  const timer = timers[id];
  if (!timer || timer.at !== read.at || timer.offer !== undefined)
    return timers as Record<string, CallTimer>;
  return { ...timers, [id]: { ...timer, offer: read.offer } };
}

/**
 * The offer a call's log names: the one on the brief read at the dial (or
 * first read after it), whatever brief is on screen at Save; the one shown
 * only for a log with no Call press. A brief written with no offer says so
 * (`noOffer`), as does one with no record of its offer (`offerUnrecorded`);
 * with no brief nothing is named.
 */
export function offerOfLog(
  timer: Pick<CallTimer, "offer"> | null | undefined,
  shown: Pick<CallBrief, "offerSnapshot"> | null | undefined,
): { offerRef?: string; offerKey?: string; noOffer?: true; offerUnrecorded?: true } {
  const offer = timer?.offer !== undefined ? timer.offer : dialledOffer(shown);
  if (offer === null) return { noOffer: true };
  if (offer === "unrecorded") return { offerUnrecorded: true };
  return offer ? { offerRef: offer.ref, offerKey: offer.key } : {};
}

/**
 * The step a bridged call's log names: none for a call placed from the call
 * list (whatever is due by now); the row's (`stepOfLog`) when the call is
 * this row's play; nothing for another play's, so the server judges it by
 * the call's own play.
 */
export function bridgedStep(
  call: { playName: string | null },
  rowPlay: string | null,
  timer: Pick<CallTimer, "currentStep" | "enrolledAt"> | null | undefined,
  opened: Pick<CallListRow, "currentStep" | "enrolledAt">,
): { currentStep?: number | null; enrolledAt?: string | null } {
  if (call.playName == null) return { currentStep: null };
  return call.playName === rowPlay ? stepOfLog(timer, opened) : {};
}

/**
 * The step a log names: the one the row was on when Call was pressed, else
 * the one it was on when the panel opened (a refresh may have moved it since).
 */
export function stepOfLog(
  timer: Pick<CallTimer, "currentStep" | "enrolledAt"> | null | undefined,
  opened: Pick<CallListRow, "currentStep" | "enrolledAt">,
): { currentStep: number | null; enrolledAt: string | null } {
  const from = timer ?? opened;
  return { currentStep: from.currentStep ?? null, enrolledAt: from.enrolledAt ?? null };
}

/**
 * The timer once a save finishes: spent when it is still the one the save
 * was submitted with. A newer one (Call pressed again while the save ran,
 * for the same person or another) is kept.
 */
export function timerAfterLog(
  timer: CallTimer | null,
  logged: { prospectId: number; at: number | null },
): CallTimer | null {
  return timer && timer.prospectId === logged.prospectId && timer.at === logged.at ? null : timer;
}

/** Each row's started call (`rowId`): a log spends only that row's (`timerAfterLog`). */
export function timersAfterLog(
  timers: Readonly<Record<string, CallTimer>>,
  logged: { row: RowKey; at: number | null },
): Record<string, CallTimer> {
  const id = rowId(logged.row);
  const timer = timers[id];
  if (!timer || timerAfterLog(timer, { prospectId: logged.row.prospectId, at: logged.at }))
    return timers as Record<string, CallTimer>;
  const rest = { ...timers };
  delete rest[id];
  return rest;
}
