import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CALL_CHANGED_CODE,
  CALL_CONFIRMED_NOTES,
  CALL_READ_REQUIRED_CODE,
  CALL_TECHNIQUES,
  callTechniqueLabel,
  isCallConversation,
  type CallConfirmedNote,
  type CallListResponse,
  type CallListRow,
  type CallRecordMode,
  type CallRecordView,
  type CallTechnique,
  type CurrentMember,
  type LogCallRequest,
} from "@oneshot-gtm/shared-types";
import { Loader2, Phone, PhoneOff, RotateCw, X } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { api, ApiError } from "../../api/client.ts";
import { IS_DEMO } from "../../api/demo.ts";
import {
  bridgePollMs,
  bridgeStatusLine,
  callerLabel,
  callLookupPending,
  commitmentsToSend,
  CONSENT_LINE,
  firstName,
  discardToast,
  hiddenNotes,
  isLive,
  isOwnCall,
  keptCommitments,
  panelCallId,
  recordingDeletable,
  visibleDraft,
  savedAsSent,
  saveHeld,
  storedNotes,
  suggestedNotes,
  suggestedPick,
} from "../../lib/bridgeCall.ts";
import { cn, timeAgo } from "../../lib/cn.ts";
import {
  canDial,
  defaultHoldUntil,
  dialledOffer,
  dialKeyAction,
  dialReducer,
  formatDuration,
  holdKept,
  firstTouchRowOf,
  logCallRequest,
  OUTCOME_KEYS,
  beginCall,
  localTimeNow,
  outcomeTitle,
  bridgedStep,
  offerOfLog,
  stepOfLog,
  windowHint,
  type CallTimer,
  type DialledOffer,
  type DialState,
  type RowKey,
} from "../../lib/dialler.ts";
import { CallFollowupCard, followupHint } from "./CallFollowupCard.tsx";
import { CallOffer, offerSwitchKey } from "./CallOffer.tsx";
import { BeforeDial, CallScript, CallContext } from "./CallScript.tsx";
import { TranscriptView } from "./TranscriptView.tsx";
export { TranscriptView } from "./TranscriptView.tsx";
import {
  connectedAtMs,
  RECORDING_TONE_CLASS,
  recordingState,
  callBlock,
} from "../../lib/liveCall.ts";
import { useMask, usePrivacy } from "../../lib/privacy.tsx";
import { readOnly } from "../../lib/readOnly.ts";
import { SheetHeading } from "../ledger/SheetHeading.tsx";
import { PersonPane, PersonTouches } from "../person/PersonPane.tsx";
import { Button, buttonStyles } from "../primitives/Button.tsx";
import { Input, Textarea } from "../primitives/Field.tsx";
import { callsMeKey } from "../setup/YourPhone.tsx";
import { NoNumber } from "./NoNumber.tsx";
import { liveCallsKey, useLiveCalls } from "./useLiveCalls.ts";

export const briefKey = (row: Pick<CallListRow, "prospectId" | "playName">) => [
  "call-brief",
  row.prospectId,
  row.playName,
];
export const callKey = (id: number | null) => ["call", id];
/** A brief being written again for this prospect: the offer picker waits for it. */
export const briefRegenerateKey = (prospectId: number) => ["call-brief-regenerate", prospectId];
/** A start in flight for this prospect: shared, so a panel opened again meanwhile sees it. */
const startKey = (prospectId: number) => ["call-start", prospectId];

/**
 * Log one call and move on: posts the outcome, then opens the next row in
 * the same section (or closes the panel at its end). When the founder opened
 * someone else while the save ran, the page stays where they went. Kept
 * apart from the component so the keyboard path and the button path are the
 * same code.
 */
export async function saveCall(
  log: (prospectId: number, req: LogCallRequest) => Promise<unknown>,
  row: RowKey,
  req: LogCallRequest,
  next: RowKey | null,
  open: (row: RowKey | null) => void,
  isOpen: (row: RowKey) => boolean,
): Promise<void> {
  await log(row.prospectId, req);
  if (isOpen(row)) open(next);
}

/**
 * The number a log names: the one Call dialled, captured when it was pressed
 * (a refresh may have changed the row's since); the row's own when no call
 * was started here (dialled by hand from the number shown).
 */
export function dialledNumber(
  startedAt: number | null,
  dialledPhone: string | null,
  rowPhone: string | null,
): string | null {
  return startedAt != null ? dialledPhone : rowPhone;
}

/**
 * The open row: brief, Call, outcome keys, note, Save & next. Keyed per
 * prospect by the page, so nothing typed for one person carries over. With
 * the bridge, the panel follows the call live and pre-fills what the
 * transcript suggests; nothing is logged until Save.
 */
export function DialPanel({
  row,
  openCallId,
  next,
  dialMode,
  window: callWindow,
  now,
  onRefresh,
  started,
  saveKey,
  onStart,
  onOfferRead,
  onLogged,
  onOpen,
  isOpen,
  noDial = false,
}: {
  row: CallListRow;
  /** The call this panel opens on (a link to that call); else the one it resumes. */
  openCallId?: number;
  next: CallListRow | null;
  dialMode: CallListResponse["dialMode"];
  window: CallListResponse["window"];
  /** The page's clock, which the call window is read on. */
  now: Date;
  /** Re-read the clock: Call found the window closed. */
  onRefresh: () => void;
  /** Call pressed for this row: when, the number it dialled and the step the row was on; null before. */
  started: CallTimer | null;
  /** This row's next save id, held by the page: a retry, even from a remounted panel, sends the same. */
  saveKey: string;
  /** `offer`: the one on the brief read as Call was pressed (`CallTimer.offer`). */
  onStart: (
    phone: string | null,
    scriptTechnique?: CallTechnique | null,
    offer?: DialledOffer,
  ) => void;
  /**
   * The first brief settled on screen for a call dialled with none read yet
   * (`started.offer` absent): its offer, for the call started at `at`.
   */
  onOfferRead: (at: number, offer: DialledOffer) => void;
  /**
   * A call was logged for this row: the timer (`startedAt` then) and the
   * save id it was submitted with are spent, so a later log reuses neither.
   */
  onLogged: (row: RowKey, startedAt: number | null, saveKey: string) => void;
  onOpen: (row: RowKey | null) => void;
  /** Whether this row is still the open one. */
  isOpen: (row: RowKey) => boolean;
  /** The server is a demo install (CallListResponse.readOnly): never dial. */
  noDial?: boolean;
}) {
  const qc = useQueryClient();
  const mask = useMask();
  const { masked } = usePrivacy();
  const [state, dispatch] = useReducer(dialReducer, undefined, () => ({
    outcome: null,
    note: "",
    holdUntil: defaultHoldUntil(),
  }));
  const startedAt = started?.at ?? null;
  // The step the row was on when it was opened: what a log without a call
  // started here names, whatever a refresh shows since.
  const [opened] = useState(() => ({
    currentStep: row.currentStep,
    enrolledAt: row.enrolledAt,
  }));
  // The first-call row this panel was opened on: its calls settle that row and no other.
  const [firstTouchQueueId] = useState(() => firstTouchRowOf(row));
  const elapsed = useElapsed(startedAt);

  const brief = useQuery({
    queryKey: briefKey(row),
    queryFn: () => api.callBrief(row.prospectId, { playName: row.playName }).then((r) => r.brief),
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const regenerate = useMutation({
    mutationKey: briefRegenerateKey(row.prospectId),
    mutationFn: (opts: { regenerate?: boolean; technique?: CallTechnique } = {}) =>
      api.callBrief(row.prospectId, {
        playName: row.playName,
        ...(opts.regenerate ? { regenerate: true } : {}),
        ...(opts.technique ? { technique: opts.technique } : {}),
      }),
    onSuccess: (r) => qc.setQueryData(briefKey(row), r.brief),
    onError: (err) => toast.error(`couldn't write the brief · ${err.message}`),
  });
  const pendingTechnique = regenerate.isPending ? regenerate.variables?.technique : undefined;
  // An offer switch and a regeneration both rewrite the brief: one at a time.
  const switchingOffer = useIsMutating({ mutationKey: offerSwitchKey(row.prospectId) }) > 0;
  const regenerating = useIsMutating({ mutationKey: briefRegenerateKey(row.prospectId) }) > 0;
  // The brief on screen, as the Script tab renders it: none while one loads
  // or is being rewritten. A cached one still refetching is on screen.
  const shownBrief =
    brief.isLoading || regenerate.isPending || brief.error ? undefined : brief.data;
  // Dialled from the list: the panel did not see the press. The call takes
  // the brief on screen now, else the first to appear.
  const unread = started != null && started.offer === undefined ? started.at : null;
  const onScreen = dialledOffer(shownBrief);
  useEffect(() => {
    if (unread != null && onScreen !== undefined) onOfferRead(unread, onScreen);
    // Once per call: the page keeps the first one, so a later brief is not offered.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unread, onScreen === undefined]);
  const history = useQuery({
    queryKey: ["prospect-calls", row.prospectId],
    queryFn: () => api.prospectCalls(row.prospectId),
  });
  // Same key as the header's, so the history can say "you".
  const me = useQuery({ queryKey: ["me"], queryFn: api.me, enabled: !IS_DEMO });
  const callsMe = useQuery({
    queryKey: callsMeKey,
    queryFn: api.callsMe,
    retry: false,
    staleTime: 60_000,
    enabled: !IS_DEMO,
  });

  // The bridged call on this panel: the one Call started here, else an
  // unlogged one from the history (a reload, or someone opened mid-call),
  // even once new calls are tel: links.
  const bridged = dialMode === "bridge";
  const [startedId, setStartedId] = useState<number | null>(null);
  const [ringPhone, setRingPhone] = useState<string | null>(null);
  // The resumed call stays the one the draft is for, even when a newer one
  // shows up; a tel: call started here ends resuming for this panel.
  const [pinnedId, setPinnedId] = useState<number | null>(openCallId ?? null);
  const [noResume, setNoResume] = useState(false);
  const callId = panelCallId({ startedId, pinnedId, noResume }, history.data?.calls, me.data);
  useEffect(() => {
    if (startedId == null && pinnedId == null && callId != null) setPinnedId(callId);
  }, [callId, startedId, pinnedId]);
  const resumed =
    startedId == null && callId != null
      ? (history.data?.calls.find((c) => c.id === callId) ?? null)
      : null;
  const live = useQuery({
    queryKey: callKey(callId),
    queryFn: () => api.call(callId!),
    enabled: callId != null,
    refetchInterval: (q) => bridgePollMs(q.state.data),
  });
  const call = callId == null ? undefined : (live.data ?? resumed ?? undefined);
  // A tel: call started here is the panel's call from now: no bridged call
  // is resumed for it, even one the history has not shown yet. After a
  // bridged one, a blank draft, so a save never reuses its id or duration.
  const startTel = (phone: string | null) => {
    if (regenerate.isPending) return;
    setNoResume(true);
    if (call) {
      setStartedId(null);
      setPinnedId(null);
      dispatch({ kind: "reset", holdUntil: defaultHoldUntil() });
    }
    onStart(phone, brief.data?.technique ?? null, dialledOffer(shownBrief));
  };
  const callLive = isLive(call);
  // The server's connect time, the same clock the live bar shows; the
  // first read seen connected here when it has none.
  const seenConnectedAt = useConnectedAt(call);
  const connectedSec = useElapsed(connectedAtMs(call) ?? seenConnectedAt);
  // A teammate on a call with this prospect now: Call waits (the server refuses it too).
  const blockedReason = callBlock(useLiveCalls()?.calls, row.prospectId, masked);

  const ring = useMutation({
    mutationKey: startKey(row.prospectId),
    // The cache writes run here, not in onSuccess: they still happen when
    // this panel was closed meanwhile, so the one opened next resumes it.
    mutationFn: async () => {
      const c = await api.startCall({
        prospectId: row.prospectId,
        ...(row.playName ? { playName: row.playName } : {}),
        firstTouchQueueId,
        ...(brief.data?.technique ? { scriptTechnique: brief.data.technique } : {}),
        ...offerOfLog(null, shownBrief),
      });
      qc.setQueryData(callKey(c.id), c);
      void qc.invalidateQueries({ queryKey: ["prospect-calls", row.prospectId] });
      void qc.invalidateQueries({ queryKey: liveCallsKey });
      return c;
    },
    // A new call gets a blank draft. A refused start keeps the draft, so it
    // can still be saved for the call before.
    onSuccess: (c) => {
      setStartedId(c.id);
      setRingPhone(row.phone);
      // The page's started call: the row's step now, and a new save id.
      onStart(row.phone, c.scriptTechnique ?? brief.data?.technique ?? null);
      dispatch({ kind: "reset", holdUntil: defaultHoldUntil() });
    },
  });
  const startingElsewhere = useIsMutating({ mutationKey: startKey(row.prospectId) }) > 0;
  const starting = ring.isPending || startingElsewhere;
  // The member says the call is over while its state cannot be read.
  const [endedByMember, setEndedByMember] = useState<number | null>(null);
  const hangUp = useMutation({
    mutationFn: (id: number) => api.hangUpCall(id),
    onSuccess: (c) => {
      qc.setQueryData(callKey(c.id), c);
      void qc.invalidateQueries({ queryKey: liveCallsKey });
    },
    onError: (err) => toast.error(`couldn't hang up · ${err.message}`),
  });
  const recordMode: CallRecordMode = callsMe.data?.record ?? false;
  const startRecording = useMutation({
    mutationFn: (id: number) => api.recordCall(id),
    onSuccess: async (c) => {
      // A poll that read the call before this must not write the old state back.
      await qc.cancelQueries({ queryKey: callKey(c.id), exact: true });
      qc.setQueryData(callKey(c.id), c);
      void qc.invalidateQueries({ queryKey: liveCallsKey });
    },
    onError: (err) => toast.error(`couldn't start recording · ${err.message}`),
  });
  const stopRecording = useMutation({
    mutationFn: (id: number) => api.stopRecording(id),
    onSuccess: async (c) => {
      // A poll that read the call before this must not write the old state back.
      await qc.cancelQueries({ queryKey: callKey(c.id), exact: true });
      qc.setQueryData(callKey(c.id), c);
      void qc.invalidateQueries({ queryKey: liveCallsKey });
    },
    onError: (err) => toast.error(`couldn't stop recording · ${err.message}`),
  });
  // Its own action: no outcome needed, and open from the history after Save.
  const discard = useMutation({
    mutationFn: (id: number) => api.discardRecording(id),
    onSuccess: async (c) => {
      // A poll that read the transcript before the delete must not write it back.
      await qc.cancelQueries({ queryKey: callKey(c.id), exact: true });
      qc.setQueryData(callKey(c.id), c);
      if (c.id === call?.id) dispatch({ kind: "forget-call" });
      void qc.invalidateQueries({ queryKey: ["prospect-calls", row.prospectId] });
      void qc.invalidateQueries({ queryKey: liveCallsKey });
      await qc.cancelQueries({ queryKey: ["call-brief", row.prospectId] });
      void qc.invalidateQueries({ queryKey: ["call-brief", row.prospectId] });
      toast.success(discardToast(c));
    },
    onError: (err) => toast.error(`couldn't delete the recording · ${err.message}`),
  });
  // Once it ends, the history shows it; the suggestion fills an untouched panel once.
  useEffect(() => {
    if (call?.status === "ended" || call?.status === "failed")
      void qc.invalidateQueries({ queryKey: ["prospect-calls", row.prospectId] });
  }, [call?.status, qc, row.prospectId]);
  // The panel reads the call it logs against: its outcome and saved notes
  // show, and a save says what it read. Before the suggestion: saved words
  // win. Read again whenever what is stored changes.
  const callRead = call
    ? {
        callId: call.id,
        outcome: call.outcome,
        notes: storedNotes(call),
        note: call.note?.trim() || null,
        // Only the call's own read carries its hold; the history's row says nothing of it.
        ...(call === live.data ? { holdUntil: call.holdUntil ?? null } : {}),
      }
    : null;
  const callReadKey = callRead ? JSON.stringify(callRead) : null;
  useEffect(() => {
    if (callRead) dispatch({ kind: "loaded", ...callRead });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callReadKey]);
  const suggestedFor = useRef<number | null>(null);
  const suggestion = suggestedPick(call?.suggestion ?? null);
  // The promises the member removed before saving, for this call only. A
  // logged call lists the ones it has stored, as they stood at the first
  // removal (`from`): that is what a save says it read. Before that, the
  // transcript's.
  const [removed, setRemoved] = useState<{
    callId: number;
    indices: number[];
    from: string[];
  } | null>(null);
  const removedHere = removed && removed.callId === call?.id ? removed : null;
  const loggedCall = call != null && call.outcome != null;
  const promises = loggedCall
    ? (removedHere?.from ?? call.commitments ?? [])
    : (call?.suggestion?.commitments ?? []);
  const commitments = keptCommitments(promises, removedHere?.indices ?? []);
  const removeCommitment = (index: number) => {
    if (!call) return;
    setRemoved((r) => ({
      callId: call.id,
      indices: [...(r && r.callId === call.id ? r.indices : []), index],
      from: r && r.callId === call.id ? r.from : promises,
    }));
  };
  // The recording was discarded, here or elsewhere: what its transcript wrote leaves the panel.
  const discarded = call?.discard != null;
  useEffect(() => {
    if (discarded) dispatch({ kind: "forget-call" });
  }, [discarded, call?.id]);
  const suggestionCallId = call?.suggestion ? call.id : null;
  useEffect(() => {
    if (suggestionCallId == null || suggestedFor.current === suggestionCallId) return;
    const pick = suggestedPick(call?.suggestion ?? null);
    if (!pick || call?.suggestion?.partial) return;
    suggestedFor.current = suggestionCallId;
    dispatch({ kind: "suggest", ...pick, confirmed: suggestedNotes(call?.suggestion ?? null) });
    // Applied once per call, when its suggestion first arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestionCallId]);

  const save = useMutation({
    mutationFn: async ({ req }: { req: LogCallRequest; timer: number | null }) => {
      // A save sent again that had already landed is answered with the call
      // as stored: with another outcome or note, it was corrected since.
      const got: { already?: CallRecordView } = {};
      await saveCall(
        async (prospectId, body) => {
          const saved = await api.logCall(prospectId, body);
          // An existing call as it now stands: a panel still open reads it, not what it read before.
          if (body.callId != null) qc.setQueryData(callKey(saved.call.id), saved.call);
          if (!savedAsSent(body, saved.call)) got.already = saved.call;
          // What the save did not do (a queue row it left as it was), in the server's words.
          if (saved.call.notice) toast.warning(saved.call.notice, { duration: 15_000 });
          return saved;
        },
        row,
        req,
        next,
        onOpen,
        (r) => !got.already && isOpen(r),
      );
      return got.already ?? null;
    },
    onSuccess: (already, { req, timer }) => {
      onLogged(row, timer, req.clientKey ?? "");
      void qc.invalidateQueries({ queryKey: ["calls"] });
      void qc.invalidateQueries({ queryKey: ["prospect-calls", row.prospectId] });
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      // A first call settles its queue row (sent, back to email, or rejected).
      void qc.invalidateQueries({ queryKey: ["queue"] });
      void qc.invalidateQueries({ queryKey: ["person", row.prospectId] });
      void qc.invalidateQueries({ queryKey: ["measure", "calls"] });
      void qc.invalidateQueries({ queryKey: ["call-followup"] });
      // A logged call leaves the live bar.
      void qc.invalidateQueries({ queryKey: liveCallsKey });
      if (!already)
        return void toast.success(`logged · ${outcomeTitle(req.outcome)}${followupHint(req)}`);
      // The panel stays open on that call, showing what is stored: the next save corrects it.
      qc.setQueryData(callKey(already.id), already);
      setPinnedId(already.id);
      // The stored promises replace the list this panel was editing, as the notes do.
      setRemoved(null);
      dispatch({
        kind: "loaded",
        callId: already.id,
        outcome: already.outcome,
        notes: storedNotes(already),
        note: already.note?.trim() || null,
        holdUntil: already.holdUntil ?? null,
        replace: true,
      });
      if (already.holdNotSet) {
        return void toast.message("the hold date was not set · this call's sequence has ended", {
          description: already.holdNotSet.elsewhere
            ? "They are in another active sequence: hold that one from its own call or page."
            : "They are in no active sequence, so nothing is waiting on a date.",
        });
      }
      const logged = already.outcome ? outcomeTitle(already.outcome) : "no outcome";
      const held = already.holdUntil?.slice(0, 10);
      const hold =
        held && req.holdUntil && held !== req.holdUntil
          ? `Its hold runs to ${held}, not ${req.holdUntil}. `
          : "";
      toast.message(`this call was already logged · ${logged}`, {
        description: `${hold}It is shown as stored. Pick an outcome and save to correct it.`,
      });
    },
    onError: (err, { req }) => {
      toast.error(`couldn't log the call · ${err.message}`);
      if (req.callId == null) return;
      // The save may have landed with its answer lost: read the call again.
      // Refused as changed elsewhere: what is stored now replaces what this
      // panel was about to write over it.
      const code = err instanceof ApiError ? err.body["code"] : null;
      const changed = code === CALL_CHANGED_CODE || code === CALL_READ_REQUIRED_CODE;
      if (changed) void qc.invalidateQueries({ queryKey: ["prospect-calls", row.prospectId] });
      void live.refetch().then(({ data: c }) => {
        if (!c || !changed) return;
        setRemoved(null);
        dispatch({
          kind: "loaded",
          callId: c.id,
          outcome: c.outcome,
          notes: storedNotes(c),
          note: c.note?.trim() || null,
          holdUntil: c.holdUntil ?? null,
          replace: true,
        });
      });
    },
  });
  // A teammate's call, or the owner's (no member recorded): what they
  // confirmed is shown, not edited (the server refuses it), and neither is an
  // outcome that would clear it.
  const notesLocked =
    !IS_DEMO &&
    !!call &&
    me.data?.role !== "owner" &&
    !(call.member != null && isOwnCall(call.member, me.data));
  const clearsLocked =
    notesLocked &&
    !!call &&
    state.outcome != null &&
    !isCallConversation(state.outcome) &&
    Object.values(storedNotes(call)).some(Boolean);
  // A logged call keeps its length: only its first log names one.
  const bridgedOpts = call
    ? {
        durationSec: loggedCall ? null : call.durationSec,
        playName: row.playName,
        phone: ringPhone,
        callId: call.id,
        firstTouchQueueId,
      }
    : null;
  const request = logCallRequest(
    visibleDraft(state, masked),
    bridgedOpts
      ? {
          ...bridgedOpts,
          ...(call ? bridgedStep(call, row.playName, started, opened) : {}),
          clientKey: saveKey,
          scriptTechnique: call?.scriptTechnique ?? started?.scriptTechnique ?? null,
          // A logged call's promises go only when one was removed here, with the list read.
          ...(loggedCall
            ? removedHere && !masked
              ? { commitments: commitments.map((c) => c.text), readCommitments: removedHere.from }
              : {}
            : { commitments: commitmentsToSend(call?.suggestion ?? null, commitments, masked) }),
          notesLocked,
        }
      : {
          durationSec: startedAt != null ? elapsed : null,
          playName: row.playName,
          firstTouchQueueId,
          phone: dialledNumber(startedAt, started?.phone ?? null, row.phone),
          ...stepOfLog(started, opened),
          clientKey: saveKey,
          scriptTechnique: started?.scriptTechnique ?? brief.data?.technique ?? null,
          ...offerOfLog(started, shownBrief),
        },
  );
  // A save before that would log a separate tel: call next to a waiting
  // bridged one. A failed read of either holds too (Retry under calls).
  const checking = callLookupPending({
    startedId,
    noResume,
    historyKnown: history.data !== undefined,
    memberKnown: IS_DEMO || me.data !== undefined,
  });
  const holdSave =
    clearsLocked ||
    saveHeld(call, {
      starting,
      discarding: discard.isPending && discard.variables === call?.id,
      checking,
      endedByMember: call != null && endedByMember === call.id,
    });
  const submit = () => {
    if (request && !holdSave && !save.isPending) save.mutate({ req: request, timer: startedAt });
  };

  // Digits pick an outcome, Enter saves. The latest submit, without re-binding.
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = dialKeyAction(e);
      if (!action) return;
      e.preventDefault();
      if (action.kind === "save") submitRef.current();
      else dispatch(action);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const localTime = localTimeNow(row.local, now);
  const talking = callLive || (!call && startedAt != null);
  const review = !!call && !callLive;
  const [tab, setTab] = useState<"Script" | "Research" | "History">("Script");
  const root = useRef<HTMLDivElement>(null);
  const [takingNotes, setTakingNotes] = useState(false);
  useEffect(() => {
    if (talking) setTab("Script");
    else setTakingNotes(false);
    if (talking || review) root.current?.scrollIntoView?.({ block: "start" });
  }, [talking, review]);
  const notes = (
    <Textarea
      rows={talking ? 2 : 3}
      className={talking ? "min-h-12" : "mt-3"}
      placeholder={talking ? "Take notes while you talk…" : "Note"}
      aria-label="Note"
      value={state.note}
      onChange={(e) => dispatch({ kind: "note", note: e.target.value })}
    />
  );
  const noteSuggested = !!state.noteFromCall;
  const needsPhone =
    !bridged &&
    callsMe.data?.bridgeReady === true &&
    callsMe.data.phone.status !== "verified" &&
    row.phone != null;

  return (
    <div
      ref={root}
      className="flex min-w-0 flex-col gap-4 rounded-[var(--radius-md)] border border-ink-rule bg-ink-bg-deep/50 p-3 sm:p-5"
    >
      <PersonPane
        prospectId={row.prospectId}
        highlightPlay={row.playName}
        omit={["touches", "cadences", "bio"]}
        fallback={{ name: row.name, title: row.title, company: row.company }}
        aside={
          <>
            <div className="flex items-center gap-3">
              {startedAt != null && !call && (
                <span className="font-mono text-[13px] text-ink-cream" aria-label="call time">
                  {formatDuration(elapsed)}
                </span>
              )}
              {!callLive && (
                <CallControl
                  row={row}
                  dialMode={dialMode}
                  window={callWindow}
                  now={now}
                  onStart={startTel}
                  onRefresh={onRefresh}
                  onRing={() => {
                    if (!regenerate.isPending) ring.mutate();
                  }}
                  ringing={starting}
                  blockedReason={
                    blockedReason ??
                    (regenerate.isPending ? "Wait for the script to finish switching" : null)
                  }
                  noDial={noDial}
                  className="h-8 px-3 text-[13px]"
                />
              )}
            </div>
            <div className="font-mono text-[11.5px] text-ink-muted">
              {row.phone ? mask("phone", row.phone) : <NoNumber row={row} />}
              {localTime && (
                <span className="max-sm:block max-sm:text-right">
                  <span className="max-sm:hidden"> · </span>
                  {localTime} their time
                </span>
              )}
            </div>
          </>
        }
      />
      {needsPhone && (
        <div className="-mt-3 text-[12px] text-ink-faint">
          To have Call ring your own phone and record a transcript, verify it in{" "}
          <Link to="/setup" hash="calls" className="text-ink-cream underline underline-offset-2">
            Setup
          </Link>
          .
        </div>
      )}
      {bridged && ring.error && (
        <div className="-mt-3 text-[12px] text-[color:var(--ink-blocked-2)]" role="alert">
          {ring.error.message}
        </div>
      )}

      {(call || talking) && (
        <section
          className={cn(
            talking && "sticky top-0 z-10 border-b border-ink-rule bg-ink-bg-deep py-2",
          )}
        >
          {call && (
            <BridgeCallView
              call={call}
              first={firstName(mask("name", row.name))}
              record={recordMode}
              connectedSec={connectedSec}
              hangingUp={hangUp.isPending}
              onHangUp={() => hangUp.mutate(call.id)}
              pollError={live.error}
              masked={masked}
              commitments={commitments}
              onRemoveCommitment={removeCommitment}
              onRecord={() => startRecording.mutate(call.id)}
              recording={startRecording.isPending}
              onStopRecording={() => stopRecording.mutate(call.id)}
              stoppingRecording={stopRecording.isPending}
              onDeclineConsent={() => discard.mutate(call.id)}
              declineDisabled={discard.isPending}
              onEndedByMember={() => setEndedByMember(call.id)}
            />
          )}
          {talking && (
            <div className={cn("space-y-2", call && "mt-2")}>
              <Button
                size="sm"
                variant="secondary"
                aria-expanded={takingNotes}
                onClick={() => setTakingNotes((v) => !v)}
              >
                {takingNotes ? "Hide notes" : state.note ? "Show notes" : "Take notes"}
              </Button>
              {takingNotes && notes}
            </div>
          )}
        </section>
      )}

      <div className={cn("space-y-3", review && "order-last")}>
        <div className="flex flex-wrap items-center gap-x-3 border-b border-ink-rule">
          {(["Script", "Research", "History"] as const).map((name) => (
            <button
              type="button"
              key={name}
              aria-pressed={tab === name}
              className={cn(
                "cursor-pointer border-b-2 py-2 text-[14px] focus-visible:outline-2",
                tab === name
                  ? "border-ink-cream text-ink-cream"
                  : "border-transparent text-ink-muted hover:text-ink-cream",
              )}
              onClick={() => setTab(name)}
            >
              {name}
            </button>
          ))}
          {tab === "Script" && !talking && (
            <div className="ml-auto">
              <Button
                variant="ghost"
                size="sm"
                disabled={brief.isFetching || regenerate.isPending || starting || switchingOffer}
                onClick={() =>
                  regenerate.mutate({
                    regenerate: true,
                    ...(brief.data?.technique ? { technique: brief.data.technique } : {}),
                  })
                }
                title="Write the brief again (an LLM call)"
                {...readOnly}
              >
                <RotateCw size={11} /> Regenerate
              </Button>
            </div>
          )}
        </div>
        {tab === "Script" && (
          <section className="space-y-3">
            {!talking && !masked && <CallOffer row={row} disabled={starting || regenerating} />}
            {!talking && !masked && (
              <div
                className="flex flex-wrap items-center gap-1"
                role="group"
                aria-label="Call script technique"
              >
                <span className="mr-1 font-mono text-[11px] text-ink-muted">Technique</span>
                {CALL_TECHNIQUES.map((t) => {
                  const active = (pendingTechnique ?? brief.data?.technique) === t.id;
                  return (
                    <Button
                      key={t.id}
                      size="sm"
                      variant={active ? "primary" : "ghost"}
                      aria-pressed={active}
                      title={t.label}
                      disabled={
                        brief.isFetching || regenerate.isPending || starting || switchingOffer
                      }
                      onClick={() => {
                        if (brief.data?.technique === t.id) return;
                        regenerate.mutate({ technique: t.id });
                      }}
                      {...readOnly}
                    >
                      {t.shortLabel}
                    </Button>
                  );
                })}
              </div>
            )}
            {/* Before dialling only: not during a call, not on one being logged or corrected. */}
            {brief.data &&
              !brief.error &&
              !regenerate.isPending &&
              !talking &&
              !review &&
              !masked && <BeforeDial brief={brief.data} who={row} />}
            {brief.isLoading || regenerate.isPending ? (
              <div className="flex items-center gap-2 text-[12px] text-ink-muted">
                <Loader2 size={12} className="animate-spin" />{" "}
                {pendingTechnique
                  ? `Writing ${callTechniqueLabel(pendingTechnique)} brief…`
                  : "Writing the brief…"}
              </div>
            ) : brief.error ? (
              <div className="font-mono text-[12px] text-[color:var(--ink-blocked-2)]">
                couldn't load the brief · {brief.error.message}
              </div>
            ) : brief.data ? (
              masked ? (
                <PrivacyHidden />
              ) : (
                <CallScript
                  key={brief.data.contextKey}
                  brief={brief.data}
                  live={talking}
                  hideTechnique={!talking}
                  prospectFirstName={row.name?.trim() ? firstName(row.name) : null}
                  lastNote={
                    history.data?.calls.find(
                      (c) => c.outcome && !["wrong_number", "wrong_person"].includes(c.outcome),
                    )?.note
                  }
                />
              )
            ) : null}
          </section>
        )}
        {tab === "Research" && (
          <section className="space-y-4">
            {masked ? (
              <PrivacyHidden />
            ) : (
              <>
                {brief.data && <CallContext brief={brief.data} />}
                <PersonPane prospectId={row.prospectId} omit={["header", "touches", "cadences"]} />
              </>
            )}
          </section>
        )}
        {tab === "History" && (
          <div className="space-y-4">
            <section>
              <SheetHeading label="touches" />
              <PersonTouches prospectId={row.prospectId} highlightPlay={row.playName} omitCalls />
            </section>

            <section>
              <SheetHeading label="calls" />
              <CallHistory
                calls={history.data?.calls}
                isLoading={history.isLoading}
                error={history.error}
                onRetry={() => void history.refetch()}
                masked={masked}
                me={me.data}
                onDiscard={(id: number) => discard.mutate(id)}
                discarding={discard.isPending}
              />
            </section>
          </div>
        )}
      </div>

      <section>
        <SheetHeading label="outcome" />
        <div className="flex flex-wrap gap-1.5">
          {OUTCOME_KEYS.map((o) => (
            <Button
              key={o.outcome}
              size="sm"
              variant={state.outcome === o.outcome ? "primary" : "secondary"}
              aria-pressed={state.outcome === o.outcome}
              onClick={() => dispatch({ kind: "pick", outcome: o.outcome })}
            >
              <kbd className="font-mono text-[10px] opacity-60">{o.key}</kbd>
              {o.title}
              {suggestion?.outcome === o.outcome && (
                <span className="font-mono text-[9.5px] uppercase tracking-[0.1em] opacity-70">
                  suggested
                </span>
              )}
            </Button>
          ))}
        </div>
        {state.outcome === "not_now" && (
          <label className="mt-3 flex items-center gap-2 text-[12px] text-ink-muted">
            Call again from
            <Input
              type="date"
              className="w-auto"
              value={holdKept(state, call?.id) ? "" : state.holdUntil}
              onChange={(e) => dispatch({ kind: "hold", holdUntil: e.target.value })}
            />
            {holdKept(state, call?.id) && (
              <span>The hold date already set is kept unless you pick a new one.</span>
            )}
          </label>
        )}
        {!talking && !masked && !noteSuggested && suggestion?.note && (
          <p className="mt-2 text-[13px] text-ink-cream-2">Suggested note · {suggestion.note}</p>
        )}
        {!talking &&
          ((noteSuggested || state.noteSaved) && masked ? (
            <div className="mt-3 text-[12px] text-ink-faint">
              {noteSuggested ? "Suggested" : "Saved"} note hidden while privacy mode is on.
            </div>
          ) : (
            notes
          ))}
        {/* Open during a call dialled by hand: its log is the only save. A bridged call waits for the hang-up. */}
        {!callLive && (
          <ConfirmedNotes
            state={state}
            masked={masked}
            locked={notesLocked}
            onChange={(field, text) => dispatch({ kind: "confirm", field, text })}
          />
        )}
        {suggestion &&
          (state.outcome === suggestion.outcome ||
            noteSuggested ||
            !!state.confirmedFromCall?.length) && (
            <div className="mt-1.5 text-[11.5px] text-ink-spend-2">
              Suggested from the call. Check it, change anything that's wrong, then save.
            </div>
          )}
        <div className="mt-3 flex items-center justify-between gap-3">
          <span className="font-mono text-[11px] text-ink-faint">
            {starting
              ? "starting the call…"
              : checking
                ? history.error || me.error
                  ? "couldn't check for a call to log against; retry under calls"
                  : "checking for a call to log against…"
                : clearsLocked
                  ? "only the caller or an owner can pick an outcome that clears the confirmed notes"
                  : holdSave
                    ? "save once the call ends"
                    : "1–0 pick · ↵ save · ⌘↵ from the note"}
          </span>
          <Button
            size="sm"
            disabled={!request || holdSave || save.isPending}
            onClick={submit}
            title={next ? "Log this call and open the next one" : "Log this call"}
            {...readOnly}
          >
            {save.isPending && <Loader2 size={11} className="animate-spin" />}
            {next ? "Save & next" : "Save"}
          </Button>
        </div>
      </section>
    </div>
  );
}

/**
 * What the founder confirms of a conversation: the objection, the current
 * process and the next step, shown once the outcome says they spoke. One the
 * transcript filled is marked suggested, one the call already has is marked
 * saved; both are hidden in privacy mode. Nothing here is kept until Save.
 */
export function ConfirmedNotes({
  state,
  masked,
  locked = false,
  onChange,
}: {
  state: DialState;
  masked: boolean;
  /** A teammate's call: shown, not edited. */
  locked?: boolean;
  onChange: (field: CallConfirmedNote, text: string) => void;
}) {
  if (!isCallConversation(state.outcome)) return null;
  const hidden = hiddenNotes(state, masked);
  return (
    <div className="mt-2 grid gap-1.5">
      {CALL_CONFIRMED_NOTES.map(({ field, label }) => {
        const tag = state.confirmedFromCall?.includes(field)
          ? "suggested"
          : state.confirmedSaved?.includes(field)
            ? "saved"
            : null;
        return (
          <label key={field} className="flex items-center gap-2 text-[12px] text-ink-muted">
            <span className="w-32 shrink-0">
              {label}
              {tag && (
                <span className="ml-1 font-mono text-[9.5px] uppercase tracking-[0.1em] text-ink-spend-2">
                  {tag}
                </span>
              )}
            </span>
            {hidden.includes(field) ? (
              <span className="text-ink-faint">hidden while privacy mode is on</span>
            ) : (
              <Input
                aria-label={label}
                maxLength={1000}
                value={state[field] ?? ""}
                disabled={locked}
                onChange={(e) => onChange(field, e.target.value)}
              />
            )}
          </label>
        );
      })}
      {locked && (
        <div className="text-[11.5px] text-ink-faint">
          Only the member who placed this call, or an owner, can change these.
        </div>
      )}
    </div>
  );
}

/** A call whose brief could not be matched: the offer is the one in force when it was logged. */
const UNVERIFIED_OFFER_LABEL = "Offer when logged (not matched to a brief read)";

/** What privacy mode hides: the brief restates research and the offer. */
function PrivacyHidden() {
  return <div className="text-[12px] text-ink-faint">Hidden while privacy mode is on.</div>;
}

/**
 * The prospect's calls, newest first, with who placed each one. A failed
 * read with nothing cached says so with Retry; "No calls logged yet." only
 * after a read that found none. Notes and transcripts are about the person:
 * hidden in privacy mode. With `onDiscard`, a recorded call can still have
 * its recording deleted after it was logged.
 */
export function CallHistory({
  calls,
  isLoading,
  error,
  onRetry,
  masked,
  me,
  onDiscard,
  discarding = false,
}: {
  calls: CallRecordView[] | undefined;
  isLoading: boolean;
  error: Error | null;
  onRetry: () => void;
  masked: boolean;
  /** The signed-in member, so their own calls read "you"; undefined before /api/me answers. */
  me?: CurrentMember | null;
  onDiscard?: (callId: number) => void;
  discarding?: boolean;
}) {
  const mask = useMask();
  if (calls && calls.length > 0)
    return (
      <ul className="flex flex-col gap-1.5 text-[12px] text-ink-cream-2">
        {calls.map((c) => {
          const who = callerLabel(c.member ?? null, me);
          const hasTranscript = c.transcriptStatus === "ready" && (c.transcript?.length ?? 0) > 0;
          const shownWho = who === c.member ? mask("email", who) : who;
          // The placing member, or an owner, may delete it, as the server allows.
          const canDiscard =
            onDiscard != null &&
            recordingDeletable(c) &&
            (isOwnCall(c.member ?? null, me) || me?.role === "owner");
          return (
            <li key={c.id}>
              <span className="font-mono text-[11px] text-ink-muted">{timeAgo(c.startedAt)}</span>{" "}
              {c.outcome == null && c.provider !== "tel"
                ? "Not logged yet"
                : outcomeTitle(c.outcome)}
              {c.durationSec != null && (
                <span className="text-ink-muted"> · {formatDuration(c.durationSec)}</span>
              )}
              <span className="text-ink-muted"> · by {shownWho}</span>
              {c.note && !masked && <span className="text-ink-muted"> · {c.note}</span>}
              {!masked && c.offer && (
                <div className="ml-4 text-ink-muted">
                  {c.offer.unverified ? UNVERIFIED_OFFER_LABEL : "Offer"} · {c.offer.offer}
                </div>
              )}
              {!masked &&
                CALL_CONFIRMED_NOTES.map(({ field, label }) =>
                  c[field] ? (
                    <div key={field} className="ml-4">
                      <span className="text-ink-muted">{label} · </span>
                      {c[field]}
                    </div>
                  ) : null,
                )}
              {!masked && !!c.commitments?.length && (
                <ul className="ml-4 list-disc">
                  {c.commitments.map((text) => (
                    <li key={text}>{text}</li>
                  ))}
                </ul>
              )}
              {hasTranscript &&
                (masked ? (
                  <span className="text-ink-faint"> · transcript hidden</span>
                ) : (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-[11.5px] text-ink-muted">
                      Transcript
                    </summary>
                    <TranscriptView
                      transcript={c.transcript!}
                      suggestion={c.suggestion}
                      className="mt-2"
                      caller={who === "you" ? undefined : (shownWho.split("@")[0] ?? shownWho)}
                    />
                  </details>
                ))}
              {!masked && <CallFollowupCard call={c} me={me} />}
              {canDiscard && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={discarding}
                  onClick={() => onDiscard(c.id)}
                  title="Delete the recording and its transcript"
                  {...readOnly}
                >
                  Delete recording
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    );
  if (!calls && error)
    return (
      <div className="flex items-center gap-2 font-mono text-[12px] text-[color:var(--ink-blocked-2)]">
        couldn't load the calls · {error.message}
        <Button variant="ghost" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  return (
    <div className="text-[12px] text-ink-faint">
      {calls ? "No calls logged yet." : isLoading ? "…" : ""}
    </div>
  );
}

/**
 * Call, as the member can place it: a tel: link, or with their phone
 * verified, the button that rings it and then the prospect (the panel only:
 * it needs `onRing`). Outside their call window it is replaced by the hint.
 */
export function CallControl({
  row,
  dialMode,
  window: callWindow,
  now,
  onStart,
  onRefresh,
  onRing,
  ringing = false,
  blockedReason,
  noDial = false,
  className,
}: {
  row: Pick<CallListRow, "phone" | "local">;
  dialMode: CallListResponse["dialMode"];
  window: CallListResponse["window"];
  now: Date;
  onStart: (phone: string | null, scriptTechnique?: CallTechnique | null) => void;
  onRefresh: () => void;
  /** Bridge mode: ring the member's phone, then this number. */
  onRing?: () => void;
  ringing?: boolean;
  /** Why Call waits ("Mia is on a call with them"): shown disabled, with this as its title. */
  blockedReason?: string | null;
  /** The server is a demo install (CallListResponse.readOnly): never dial. */
  noDial?: boolean;
  className?: string;
}) {
  if (!row.phone) return null;
  // `readOnly` is empty outside a demo build, so a demo server read by a
  // normal build is disabled here; the demo build keeps its own wording.
  if (IS_DEMO || noDial)
    return (
      <Button
        size="sm"
        variant="receipt"
        className={className}
        disabled
        title="Read-only demo: calls are off"
        {...readOnly}
      >
        <Phone size={11} /> Call
      </Button>
    );
  const hint = windowHint(row, callWindow, now);
  if (hint) return <span className="font-mono text-[11px] text-ink-faint">{hint}</span>;
  if (blockedReason && (dialMode === "tel" || onRing))
    return (
      <Button size="sm" variant="receipt" disabled title={blockedReason} className={className}>
        <Phone size={11} /> Call
      </Button>
    );
  if (dialMode === "bridge") {
    if (!onRing) return null;
    return (
      <Button
        size="sm"
        variant="receipt"
        disabled={ringing}
        // Checked again on the clock as it is now, as the tel: link is.
        onClick={() => (canDial(row, callWindow, new Date()) ? onRing() : onRefresh())}
        title="Rings your phone, then theirs"
        className={className}
        {...readOnly}
      >
        {ringing ? <Loader2 size={11} className="animate-spin" /> : <Phone size={11} />} Call
      </Button>
    );
  }
  return (
    <a
      href={`tel:${row.phone}`}
      // Checked again on the clock as it is now: the page's clock ticks only every 30s.
      onClick={(e) => beginCall(e, row, callWindow, { start: onStart, refresh: onRefresh })}
      className={cn(buttonStyles({ variant: "receipt", size: "sm" }), className)}
    >
      <Phone size={11} /> Call
    </a>
  );
}

/**
 * A bridged call as it happens: where it is, a timer once connected, Hang
 * up, and the consent line: in "ask" mode with Record, pressed once they
 * agree; in "always" mode as the call is already recorded. After it ends:
 * the transcript once it lands, and what the call suggests (its outcome and
 * note are already picked in the panel below, for the member to confirm).
 */
export function BridgeCallView({
  call,
  first,
  record,
  connectedSec,
  hangingUp,
  onHangUp,
  pollError,
  masked,
  commitments,
  onRemoveCommitment,
  onRecord,
  recording,
  onStopRecording,
  stoppingRecording,
  onDeclineConsent,
  declineDisabled,
  onEndedByMember,
}: {
  call: CallRecordView;
  /** The prospect's first name, as the page shows it (masked in privacy mode). */
  first: string;
  record: CallRecordMode;
  connectedSec: number;
  hangingUp: boolean;
  onHangUp: () => void;
  pollError: Error | null;
  masked: boolean;
  /** The suggested promises still kept; Save sends these. */
  commitments: { text: string; index: number }[];
  onRemoveCommitment: (index: number) => void;
  /** "ask" mode: the prospect agreed, record from now. */
  onRecord: () => void;
  recording: boolean;
  /** Stop recording the connected call; `onRecord` resumes it. */
  onStopRecording: () => void;
  stoppingRecording: boolean;
  /** "always" mode: delete the recording, the prospect refused it. */
  onDeclineConsent: () => void;
  declineDisabled: boolean;
  /** The call's state cannot be read: the member says it is over, so Save may go. */
  onEndedByMember?: () => void;
}) {
  const live = isLive(call);
  const s = call.suggestion;
  // What this call records is its own: the workspace's mode only decides
  // whether a call not recorded yet offers Record.
  // A connected call that is recorded can be stopped and started again;
  // what was recorded before Stop is kept.
  const recorded = call.status === "connected" && call.transcriptStatus === "pending";
  // Whether it records, then where its transcript is: one line, live and after.
  const rec = recordingState(call, record);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-[13.5px] text-ink-cream" aria-live="polite">
          {live && call.status !== "connected" && (
            <Loader2 size={12} className="animate-spin text-ink-muted" />
          )}
          {bridgeStatusLine(call.status, first, call.statusReason)}
          {call.status === "connected" && (
            <span className="font-mono text-[13px] text-ink-cream" aria-label="call time">
              {formatDuration(connectedSec)}
            </span>
          )}
          {call.status === "ended" && call.durationSec != null && (
            <span className="font-mono text-[12px] text-ink-muted">
              {formatDuration(call.durationSec)}
            </span>
          )}
          <span className={cn("font-mono text-[11.5px]", RECORDING_TONE_CLASS[rec.tone])}>
            {rec.label}
          </span>
        </div>
        {live && (
          <div className="flex items-center gap-2">
            {recorded &&
              (call.recordingPaused ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={recording}
                  onClick={onRecord}
                  title="Record the rest of the call again"
                  {...readOnly}
                >
                  {recording && <Loader2 size={11} className="animate-spin" />}
                  Record
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={stoppingRecording}
                  onClick={onStopRecording}
                  title="Stop recording; the call goes on, and what was recorded so far is kept"
                  {...readOnly}
                >
                  {stoppingRecording && <Loader2 size={11} className="animate-spin" />}
                  Stop recording
                </Button>
              ))}
            <Button
              size="sm"
              variant="danger"
              disabled={hangingUp}
              onClick={onHangUp}
              {...readOnly}
            >
              {hangingUp ? <Loader2 size={11} className="animate-spin" /> : <PhoneOff size={11} />}{" "}
              Hang up
            </Button>
          </div>
        )}
      </div>
      {pollError && (
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11.5px] text-[color:var(--ink-blocked-2)]">
          couldn't read the call · {pollError.message}
          {live && onEndedByMember && (
            <Button variant="ghost" size="sm" onClick={onEndedByMember}>
              I've hung up — let me save
            </Button>
          )}
        </div>
      )}
      {call.status === "connected" && record === "ask" && call.transcriptStatus === "none" && (
        <ConsentLine label="Ask first; nothing is recorded until you press Record">
          <Button
            size="sm"
            variant="secondary"
            className="mt-2"
            disabled={recording}
            onClick={onRecord}
            title="Record the rest of the call, both sides"
            {...readOnly}
          >
            {recording && <Loader2 size={11} className="animate-spin" />}
            They agreed — record
          </Button>
        </ConsentLine>
      )}
      {!live && call.transcriptStatus === "pending" && (
        <div className="flex items-center gap-2 text-[12px] text-ink-muted">
          <Loader2 size={12} className="animate-spin" /> Transcript on its way. You can pick the
          outcome now, or wait for the suggestion.
        </div>
      )}
      {!live && call.transcriptStatus === "failed" && (
        <div className="text-[12px] text-ink-muted">
          The transcript didn't come through. Pick the outcome yourself.
        </div>
      )}
      {!live && s && (
        <div className="text-[12.5px] text-ink-cream-2">
          <span className="text-ink-spend-2">Suggested:</span> {outcomeTitle(s.outcome)}
          {!masked && commitments.length > 0 && (
            <div className="mt-1.5">
              <span className="text-ink-muted">Commitments:</span>
              <ul className="mt-1 flex flex-col gap-1">
                {commitments.map((c) => (
                  <li key={c.index} className="flex items-start gap-1.5">
                    <span className="flex-1">{c.text}</span>
                    <button
                      type="button"
                      onClick={() => onRemoveCommitment(c.index)}
                      className="mt-0.5 text-ink-faint hover:text-ink-cream"
                      aria-label={`Remove: ${c.text}`}
                      title="Not a promise: leave it out"
                    >
                      <X size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {masked && commitments.length > 0 && (
            <div className="mt-1.5 text-[12px] text-ink-faint">
              Promises hidden while privacy mode is on; turn it off to check and keep them.
            </div>
          )}
        </div>
      )}
      {!live &&
        call.transcriptStatus === "ready" &&
        call.transcript &&
        (masked ? (
          <PrivacyHidden />
        ) : (
          <TranscriptView
            key={call.id}
            transcript={call.transcript}
            suggestion={s}
            prospect={first === "them" ? undefined : first}
          />
        ))}
      {call.status === "ended" && recordingDeletable(call) && (
        <div>
          <Button
            size="sm"
            variant="ghost"
            disabled={declineDisabled}
            onClick={onDeclineConsent}
            title="Delete the recording and transcript; log the outcome as usual"
            {...readOnly}
          >
            {call.recordedFrom === "consent"
              ? "Delete recording"
              : "They didn't agree to recording — delete it"}
          </Button>
        </div>
      )}
    </div>
  );
}

function ConsentLine({ label, children }: { label: string; children?: React.ReactNode }) {
  return (
    <div className="rounded-[var(--radius-sm)] border border-ink-rule px-3 py-2 text-[12.5px] text-ink-cream-2">
      <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-ink-faint">
        {label}
      </div>
      <div className="mt-1 font-prose text-[13.5px] text-ink-cream">“{CONSENT_LINE}”</div>
      {children}
    </div>
  );
}

/** When this call was first seen connected (ms); null until then and after it ends. */
function useConnectedAt(call: Pick<CallRecordView, "id" | "status"> | undefined): number | null {
  const [seen, setSeen] = useState<{ id: number; at: number } | null>(null);
  const connected = call?.status === "connected";
  useEffect(() => {
    if (connected && call && seen?.id !== call.id) setSeen({ id: call.id, at: Date.now() });
  }, [connected, call, seen]);
  return connected && seen?.id === call?.id ? (seen?.at ?? null) : null;
}

/** Seconds since `startedAt`, ticking once a second; 0 before a call starts. */
function useElapsed(startedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt == null) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [startedAt]);
  return startedAt == null ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
}
