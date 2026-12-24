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
  return row.section === "due" ? data.due : data.list;
}

/**
 * The row to open: the Due row of this play when one is named (a cadence's
 * "Open call"), and none when that play's row is gone, so the panel never
 * logs against another play; else the person's first row, Due first.
 */
export function findRow(
  data: CallListResponse,
  prospectId: number,
  playName?: string,
): CallListRow | null {
  const rows = [...data.due, ...data.list].filter((r) => r.prospectId === prospectId);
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

export interface DialState {
  outcome: CallOutcome | null;
  note: string;
  holdUntil: string;
  /** The note was filled from the call's transcript; edits keep it so. */
  noteFromCall?: boolean;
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
  /** The ones showing what the call already has saved, not edited here: hidden in privacy mode. */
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
   * member hasn't touched; each confirmed note fills only while it is empty.
   */
  | {
      kind: "suggest";
      outcome: CallOutcome;
      note: string;
      confirmed?: Partial<Record<CallConfirmedNote, string>>;
    }
  /** The notes already saved on the call the panel opened on: each fills only an untouched field. */
  | { kind: "saved"; confirmed: Partial<Record<CallConfirmedNote, string>> }
  /** A new call started: a blank draft for it. */
  | { kind: "reset"; holdUntil: string }
  /**
   * The prospect declined recording: drop what the transcript wrote. Each
   * suggested field goes back to what the call has saved (`saved`), else to
   * untouched, so the next Save leaves the stored note alone.
   */
  | { kind: "forget-call"; saved?: Partial<Record<CallConfirmedNote, string>> };

export function dialReducer(state: DialState, action: DialAction): DialState {
  if (action.kind === "pick") return { ...state, outcome: action.outcome };
  if (action.kind === "suggest") {
    const untouched = state.outcome == null && !state.note.trim();
    const filled = CALL_CONFIRMED_NOTES.map((n) => n.field).filter(
      (f) => !state[f]?.trim() && !!action.confirmed?.[f]?.trim(),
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
      ...(filled.length > 0 && state.confirmedEmptied
        ? { confirmedEmptied: state.confirmedEmptied.filter((f) => !filled.includes(f)) }
        : {}),
    };
  }
  if (action.kind === "saved") {
    const fields = CALL_CONFIRMED_NOTES.map((n) => n.field).filter(
      (f) => state[f] === undefined && !!action.confirmed[f]?.trim(),
    );
    if (fields.length === 0) return state;
    return {
      ...state,
      ...Object.fromEntries(fields.map((f) => [f, action.confirmed[f]!.trim()])),
      confirmedSaved: [...(state.confirmedSaved ?? []), ...fields],
    };
  }
  if (action.kind === "reset") return { outcome: null, note: "", holdUntil: action.holdUntil };
  if (action.kind === "forget-call") {
    const fromCall = state.confirmedFromCall ?? [];
    if (!state.noteFromCall && fromCall.length === 0) return state;
    return {
      ...state,
      ...(state.noteFromCall ? { note: "", noteFromCall: false } : {}),
      ...Object.fromEntries(fromCall.map((f) => [f, action.saved?.[f]?.trim() || undefined])),
      confirmedFromCall: [],
      confirmedSaved: [
        ...(state.confirmedSaved ?? []),
        ...fromCall.filter((f) => action.saved?.[f]?.trim()),
      ],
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
    return { ...state, note: action.note, noteFromCall: !!state.noteFromCall && !!action.note };
  return { ...state, holdUntil: action.holdUntil };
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

/**
 * The body Save posts: the note trimmed, the hold date only for Not now. Of
 * a conversation's confirmed notes: text is sent, one the member emptied
 * goes as null (the server clears it), and one never filled in this panel
 * is left out, so the server keeps what the call has.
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
    /** The row's `currentStep`: null on the call list, where no step is due. */
    currentStep?: number | null;
    enrolledAt?: string | null;
    clientKey?: string;
    scriptTechnique?: CallTechnique | null;
    /** The offer on the brief read when the call was dialled (a new call; a bridged one took it at start). */
    offerKey?: string | null;
    offerRef?: string | null;
  },
): LogCallRequest | null {
  if (!state.outcome) return null;
  const note = state.note.trim();
  // Confirmed notes are about a conversation: a missed call sends none.
  const spoke = isCallConversation(state.outcome);
  const fromCall = spoke ? (state.confirmedFromCall ?? []) : [];
  const emptied = state.confirmedEmptied ?? [];
  const confirmed: Array<[CallConfirmedNote, string | null]> = [];
  for (const { field } of spoke ? CALL_CONFIRMED_NOTES : []) {
    const text = state[field]?.trim();
    // Blank without being emptied: never filled, or hidden by privacy mode
    // (`visibleDraft`). Left out, so nothing stored is cleared.
    if (text) confirmed.push([field, text]);
    else if (emptied.includes(field)) confirmed.push([field, null]);
  }
  const suggested = fromCall.filter((field) => state[field]?.trim());
  return {
    outcome: state.outcome,
    ...(opts.callId != null ? { callId: opts.callId } : {}),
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
    ...Object.fromEntries(confirmed),
    ...(suggested.length > 0 ? { suggestedNotes: suggested } : {}),
    ...(state.outcome === "not_now" && state.holdUntil ? { holdUntil: state.holdUntil } : {}),
  };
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
   * The offer on the brief read when Call was pressed: null when that brief
   * had none. Absent while no brief has been read for this call: the first
   * one to load fills it (`timersWithOfferRead`).
   */
  offer?: DialledOffer | null;
}

/** A brief's offer as a call's log names it (`CallOfferSnapshot.ref`, `.key`). */
export type DialledOffer = Pick<CallOfferSnapshot, "ref" | "key">;

/** The offer on a brief as loaded: null for a brief with none, absent while no brief is loaded. */
export function dialledOffer(
  brief: Pick<CallBrief, "offerSnapshot"> | null | undefined,
): DialledOffer | null | undefined {
  if (!brief) return undefined;
  return brief.offerSnapshot
    ? { ref: brief.offerSnapshot.ref, key: brief.offerSnapshot.key }
    : null;
}

/**
 * A call dialled with no brief on screen (the list's Call, or the panel's
 * before its brief loaded) takes the offer of the first brief read after
 * the dial, once: a later brief never replaces it, nor one captured at the
 * dial. `at` names the call, so a brief read for an earlier one is ignored.
 */
export function timersWithOfferRead(
  timers: Readonly<Record<string, CallTimer>>,
  read: { row: RowKey; at: number; offer: DialledOffer | null },
): Record<string, CallTimer> {
  const id = rowId(read.row);
  const timer = timers[id];
  if (!timer || timer.at !== read.at || timer.offer !== undefined)
    return timers as Record<string, CallTimer>;
  return { ...timers, [id]: { ...timer, offer: read.offer } };
}

/**
 * The offer a hand-dialled call's log names: the one on the brief read at
 * the dial (or first read after it), whatever brief is on screen at Save.
 * Only a log with no Call press, or before any brief loaded, names the one
 * shown.
 */
export function offerOfLog(
  timer: Pick<CallTimer, "offer"> | null | undefined,
  shown: Pick<CallBrief, "offerSnapshot"> | null | undefined,
): { offerRef?: string; offerKey?: string } {
  const offer = timer?.offer !== undefined ? timer.offer : dialledOffer(shown);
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
