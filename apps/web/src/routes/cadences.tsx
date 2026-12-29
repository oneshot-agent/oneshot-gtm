import { DirectMailPanel, DirectMailHistory } from "../components/DirectMailPanel.tsx";
import { CallStepActions } from "../components/calls/CallStepActions.tsx";
import { InviteQuotaLine } from "../components/InviteQuotaLine.tsx";
import { ConnectOnLinkedIn } from "../components/ConnectOnLinkedIn.tsx";
import { PersonPane } from "../components/person/PersonPane.tsx";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ChevronDown,
  CircleStop,
  Eye,
  Loader2,
  MailX,
  MessageCircle,
  Phone,
  RotateCw,
  Send,
  Trophy,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  type CadenceCounts,
  type CadenceStopReason,
  DEAL_OUTCOMES,
  type OutcomeRequest,
  parseCountryEntry,
  prioritizeCountrySlots,
  TITLE_COMPANY_FLAG,
} from "@oneshot-gtm/shared-types";
import { api, ApiError, type EmployerConfirmation } from "../api/client.ts";
import { prefetchCadencesRoute } from "../api/queries.ts";
import { Badge } from "../components/primitives/Badge.tsx";
import { Button } from "../components/primitives/Button.tsx";
import { EmptyNote } from "../components/primitives/EmptyNote.tsx";
import { Pii } from "../components/primitives/Pii.tsx";
import { useMask, usePrivacy } from "../lib/privacy.tsx";
import { Field, Input, Select, Textarea } from "../components/primitives/Field.tsx";
import { Modal } from "../components/primitives/Modal.tsx";
import { SkeletonRow } from "../components/primitives/Skeleton.tsx";
import { StepProgress } from "../components/primitives/StepProgress.tsx";
import { cn, formatSendsToday, timeAgo } from "../lib/cn.ts";
import { readOnly } from "../lib/readOnly.ts";
import {
  END_REASON_LABELS,
  STOP_REASON_LABELS,
  autoReasonBadge,
  awayLabel,
  heldLabel,
  isAway,
  isHeldElsewhere,
  senderHoldLabel,
  mailWaitingRows,
  sendErrorLabel,
} from "../lib/cadenceState.ts";
import { appendReason, REJECT_REASON_CHIPS } from "../lib/rejectReason.ts";
import {
  cadenceKey as rowKey,
  cadenceSelection,
  stopCadences,
  type CadenceStopTarget,
  type CadenceStopInput,
  type CadenceStopFailure,
} from "../lib/cadenceStop.ts";
import { fitReasonFor } from "../lib/queueRationale.ts";
import { queueEvidence } from "../lib/queueEvidence.ts";
import { IdentityCell, SignalLabel } from "../components/ledger/IdentityCell.tsx";
import { CaseSection, Rule, Sheet } from "../components/ledger/Sheet.tsx";
import { CaseList, type CaseListRow } from "../components/ledger/CaseList.tsx";
import { DraftStateLine, LetterCard, LetterEmpty } from "../components/ledger/LetterCard.tsx";
import { DraftHistory } from "../components/ledger/DraftHistory.tsx";
import {
  LinkedInThreadLoader,
  WaitingLetterLoader,
} from "../components/ledger/LinkedInSequence.tsx";
import { SequenceOffer, sequenceOfferActivityId } from "../components/queue/SequenceOffer.tsx";
import { CadenceFilters } from "../components/ledger/CadenceFilters.tsx";
import {
  cadenceFilterCounts,
  filterCadences,
  isOverdueCadence,
  parseCadenceFilterSearch,
  type CadenceFilter,
} from "../lib/cadenceFilter.ts";
import { rowActivityOf, useRowActivityChanges } from "../lib/rowActivity.ts";
import { heldSummary, type HeldOptions } from "../lib/flagLabels.ts";

/** Tailwind can't build class names dynamically: enumerate the tile-count variants. */
const TILE_GRID_COLS: Record<number, string> = {
  4: "md:grid-cols-4",
  5: "md:grid-cols-5",
  6: "md:grid-cols-6",
  7: "md:grid-cols-7",
  8: "md:grid-cols-8",
};

export const Route = createFileRoute("/cadences")({
  staticData: { title: "Cadences" },
  // ?sinceRun=N deep-link from /run/<play>?runId=N done-mode: filters the
  // listing to cadences whose prospect email is in the run's prospect_emails
  // set. The page shows a clear banner with a [clear filter] CTA.
  // ?step= and ?due= are the step and due chips (lib/cadenceFilter.ts).
  // The router parses `?sinceRun=5` to a number; a hand-typed link may stay a string.
  validateSearch: (search: Record<string, unknown>) => ({
    sinceRun:
      typeof search["sinceRun"] === "number" && Number.isInteger(search["sinceRun"])
        ? search["sinceRun"]
        : typeof search["sinceRun"] === "string" && /^\d+$/.test(search["sinceRun"])
          ? Number.parseInt(search["sinceRun"], 10)
          : undefined,
    ...parseCadenceFilterSearch(search),
  }),
  loaderDeps: ({ search }) => ({ sinceRun: search.sinceRun }),
  loader: ({ context: { queryClient }, deps }) => {
    prefetchCadencesRoute(queryClient, deps.sinceRun);
  },
  component: CadencesPage,
});

/** Human-readable "in N days/hours/minutes": used in the send-early warning. */
function earlyByCopy(iso: string | null | undefined): string {
  if (!iso) return "now";
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m early`;
  const hours = Math.round(ms / 3_600_000);
  if (hours < 36) return `${hours}h early`;
  const days = Math.round(ms / 86_400_000);
  return `${days}d early`;
}

function statusTone(status: string): "receipt" | "signal" | "spend" | "blocked" | "neutral" {
  switch (status) {
    case "active":
      return "receipt";
    case "replied":
      return "signal";
    case "breakup":
      return "spend";
    case "completed":
      return "neutral";
    case "stopped":
      return "blocked";
    case "bounced":
      return "blocked";
    case "off-icp":
      return "blocked";
    case "unsubscribed":
      return "blocked";
    default:
      return "neutral";
  }
}

interface OutcomeModalState {
  email: string;
  prospectName: string | null;
  playName: string;
}

interface StopModalState {
  items: CadenceStopTarget[];
}

interface LinkedInReplyModalState {
  prospectId: number;
  prospectName: string | null;
}

function CadencesPage() {
  const [mailKey, setMailKey] = useState<string | null>(null);
  const qc = useQueryClient();
  const [showAll, setShowAll] = useState(false);
  const [outcomeModal, setOutcomeModal] = useState<OutcomeModalState | null>(null);
  const [outcomeKind, setOutcomeKind] = useState<OutcomeRequest["outcome"]>("meeting_booked");
  const [outcomeAmount, setOutcomeAmount] = useState("");
  const [outcomeNotes, setOutcomeNotes] = useState("");
  const [stopModal, setStopModal] = useState<StopModalState | null>(null);
  const [linkedinReplyModal, setLinkedinReplyModal] = useState<LinkedInReplyModalState | null>(
    null,
  );
  const [linkedinReplyBody, setLinkedinReplyBody] = useState("");
  // Every close path must clear the body. Cancel used to bypass the onClose
  // cleanup, so reopening the modal for a DIFFERENT prospect showed the
  // previous one's text: one stray click from filing person A's message
  // against person B.
  const closeLinkedinReplyModal = (): void => {
    setLinkedinReplyModal(null);
    setLinkedinReplyBody("");
  };
  const [stopReason, setStopReason] = useState<CadenceStopReason>("bad_timing");
  const [stopNote, setStopNote] = useState("");
  const [stopFailures, setStopFailures] = useState<CadenceStopFailure[]>([]);
  const openStopModal = (items: CadenceStopTarget[]): void => {
    setStopModal({ items });
    setStopReason("bad_timing");
    setStopNote("");
    setStopFailures([]);
  };
  const closeStopModal = (): void => {
    if (stop.isPending) return;
    setStopModal(null);
    setStopReason("bad_timing");
    setStopNote("");
    setStopFailures([]);
  };

  // Offer work on a card (rowActivity.ts) locks its letter: re-render on any change.
  useRowActivityChanges();
  const { sinceRun, step: stepSearch, due: dueSearch } = Route.useSearch();
  const filter: CadenceFilter = { step: stepSearch ?? "all", due: dueSearch ?? "any" };
  const cadences = useQuery({
    queryKey: ["cadences", showAll, sinceRun],
    queryFn: () => api.cadences({ all: showAll, ...(sinceRun != null ? { sinceRun } : {}) }),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
  });
  const setup = useQuery({ queryKey: ["setup"], queryFn: api.setupStatus });
  const firstCountries = useMemo(() => {
    const raw: unknown = setup.data?.cfg.countries?.first;
    const entries = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
    const codes: string[] = [];
    for (const entry of entries) {
      const code = parseCountryEntry(entry);
      if (code && !codes.includes(code)) codes.push(code);
    }
    return codes;
  }, [setup.data?.cfg.countries?.first]);
  const cadenceNavigate = Route.useNavigate();
  const navigate = useNavigate();
  const clearSinceRun = (): void => {
    // validateSearch's return type makes `sinceRun` a required (if undefined)
    // key, so `{}` doesn't typecheck: spell the cleared filter out.
    void cadenceNavigate({ search: (prev) => ({ ...prev, sinceRun: undefined }) });
  };
  const setFilter = (next: CadenceFilter): void => {
    void cadenceNavigate({
      search: (prev) => ({
        ...prev,
        step: next.step === "all" ? undefined : next.step,
        due: next.due === "any" ? undefined : next.due,
      }),
      replace: true,
    });
  };

  const stop = useMutation({
    mutationFn: (vars: { items: CadenceStopTarget[]; input: CadenceStopInput }) =>
      stopCadences(vars.items, vars.input, api.stopCadence),
    onSuccess: ({ stopped, failed }) => {
      for (const queryKey of ["cadences", "prospects", "queue", "person"]) {
        void qc.invalidateQueries({ queryKey: [queryKey] });
      }
      setSelected((previous) => {
        const next = new Set(previous);
        for (const item of stopped) next.delete(rowKey(item));
        return next;
      });
      if (stopped.length > 0)
        toast.success(`Stopped ${stopped.length} cadence${stopped.length === 1 ? "" : "s"}`);
      if (failed.length > 0) {
        setStopModal({ items: failed.map((failure) => failure.target) });
        setStopFailures(failed);
        toast.error(
          `${failed.length} cadence${failed.length === 1 ? "" : "s"} could not be stopped`,
        );
      } else {
        setStopModal(null);
        setStopReason("bad_timing");
        setStopNote("");
        setStopFailures([]);
      }
    },
    onError: (err) => toast.error(`couldn't stop cadences: ${err.message}`),
  });

  // Skip a pending letter and move on to the next email (#611). No reason
  // field: the cadence simply continues, and the skip is recorded as
  // "letter skipped" in its history.
  const skipMail = useMutation({
    mutationFn: (vars: { prospectId: number; playName: string }) =>
      api.skipCadenceMail(vars.prospectId, vars.playName),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      void qc.invalidateQueries({ queryKey: ["person"] });
      void qc.invalidateQueries({ queryKey: ["direct-mail"] });
      toast.success(`letter skipped · ${vars.playName}`);
    },
    onError: (err) => toast.error(`couldn't skip the letter: ${err.message}`),
  });
  const skipMailBatch = useMutation({
    mutationFn: (items: Array<{ prospectId: number; playName: string }>) =>
      api.skipCadenceMailBatch(items),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      void qc.invalidateQueries({ queryKey: ["person"] });
      void qc.invalidateQueries({ queryKey: ["direct-mail"] });
      setSkipMailConfirmOpen(false);
      const tail = data.failed > 0 ? ` · ${data.failed} need attention in the mail review` : "";
      toast.success(`skipped ${data.skipped} letter${data.skipped === 1 ? "" : "s"}${tail}`);
    },
    onError: (err) => toast.error(`couldn't skip the letters: ${err.message}`),
  });

  const markLinkedInReply = useMutation({
    mutationFn: (vars: { prospectId: number; body?: string }) =>
      api.markLinkedInReply(vars.prospectId, vars.body),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      void qc.invalidateQueries({ queryKey: ["person"] });
      setLinkedinReplyModal(null);
      setLinkedinReplyBody("");
      const warning = data.inFlightSends > 0 ? " · an in-flight email may still complete" : "";
      toast.success(
        `LinkedIn reply recorded · ${data.cadencesStopped} cadence(s) stopped${warning}`,
      );
    },
    onError: (err) => toast.error(`couldn't record LinkedIn reply: ${err.message}`),
  });

  const previewNext = useMutation({
    mutationFn: (vars: { prospectId: number; playName: string; rotateAngle?: boolean }) =>
      api.previewCadenceNext(vars.prospectId, vars.playName, vars.rotateAngle === true),
    onSuccess: (data, vars) => {
      if (data.waiting) {
        toast.info(data.message);
        return;
      }
      if (data.skipped) {
        // The cadence is complete now: the row leaves the active list.
        void qc.invalidateQueries({ queryKey: ["cadences"] });
        void qc.invalidateQueries({ queryKey: ["person"] });
        toast.info(data.message);
        return;
      }
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      void qc.invalidateQueries({ queryKey: ["person"] });
      setExpandedKeys((prev) => new Set([...prev, `${vars.prospectId}|${vars.playName}`]));
      // A call step's preview is its brief, which may carry no lint flags.
      const flagCount = data.flags?.length ?? 0;
      toast.success(
        `drafted next step · ${vars.playName}${flagCount > 0 ? ` (${flagCount} flag(s))` : ""}`,
      );
    },
    onError: (err) => toast.error(`preview failed: ${err.message}`),
  });

  const sendNext = useMutation({
    mutationFn: (vars: {
      prospectId: number;
      playName: string;
      confirmHold?: boolean;
      confirmStale?: boolean;
      confirmEmployer?: EmployerConfirmation;
      /** The step on the page when Send was clicked: what a confirmation is for. */
      step: number;
    }) =>
      api.sendCadenceNext(
        vars.prospectId,
        vars.playName,
        vars.confirmHold === true,
        vars.confirmStale === true,
        vars.confirmEmployer,
      ),
    onSuccess: (_data, vars) => {
      // Server returned 202: actual SDK email send is fire-and-forget in the
      // background (~2 min). We close the modal + clear expansion immediately
      // so the founder isn't stuck staring at a "Sending…" button; the next
      // refetch will show the row's preview cleared once the send completes.
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      void qc.invalidateQueries({ queryKey: ["person"] });
      void qc.invalidateQueries({ queryKey: ["receipts"] });
      setExpandedKeys((prev) => {
        const next = new Set(prev);
        next.delete(`${vars.prospectId}|${vars.playName}`);
        return next;
      });
      toast.success(`sending · ${vars.playName} — refreshes when complete`);
    },
    onError: (err, vars) => {
      // The server refused a held row the page did not know was held yet:
      // ask, as the button would have.
      if (/^away\b/.test(err.message) && !vars.confirmHold) {
        void qc.invalidateQueries({ queryKey: ["cadences"] });
        void qc.invalidateQueries({ queryKey: ["person"] });
        setAwayConfirm({
          prospectId: vars.prospectId,
          playName: vars.playName,
          note: err.message,
          step: vars.step,
        });
        return;
      }
      // Written under an older setup: ask, as the button would have.
      if (/^stale-config\b/.test(err.message) && !vars.confirmStale) {
        void qc.invalidateQueries({ queryKey: ["cadences"] });
        void qc.invalidateQueries({ queryKey: ["person"] });
        setStaleConfirm({
          prospectId: vars.prospectId,
          playName: vars.playName,
          confirmHold: vars.confirmHold === true,
          confirmEmployer: vars.confirmEmployer,
          step: vars.step,
        });
        return;
      }
      // Their title names another employer, or another than the one just
      // confirmed: ask where they work.
      const employerKey = err instanceof ApiError ? err.body["employerKey"] : undefined;
      if (typeof employerKey === "string") {
        void qc.invalidateQueries({ queryKey: ["cadences"] });
        void qc.invalidateQueries({ queryKey: ["person"] });
        setEmployerConfirm({
          prospectId: vars.prospectId,
          playName: vars.playName,
          confirmHold: vars.confirmHold === true,
          confirmStale: vars.confirmStale === true,
          employer: { step: vars.step, key: employerKey },
          note: err.message.replace(/^[a-z-]+: /, ""),
        });
        return;
      }
      toast.error(`send failed: ${err.message}`);
    },
  });
  // Send next on a row an out-of-office holds asks first.
  const [awayConfirm, setAwayConfirm] = useState<{
    prospectId: number;
    playName: string;
    note: string;
    step: number;
  } | null>(null);
  // Send next on a draft written under an older setup asks first, too.
  const [staleConfirm, setStaleConfirm] = useState<{
    prospectId: number;
    playName: string;
    confirmHold: boolean;
    confirmEmployer?: EmployerConfirmation;
    step: number;
  } | null>(null);
  // So does one to someone whose title names another employer.
  const [employerConfirm, setEmployerConfirm] = useState<{
    prospectId: number;
    playName: string;
    confirmHold: boolean;
    confirmStale: boolean;
    employer: EmployerConfirmation;
    note: string;
  } | null>(null);
  const sendOrConfirm = (c: {
    prospectId: number;
    playName: string;
    currentStep: number;
    heldUntil?: string | null;
    returnDate?: string | null;
    nextStepDraft?: { stale?: boolean } | null;
  }): void => {
    const step = c.currentStep + 1;
    if (isAway(c)) {
      setAwayConfirm({ prospectId: c.prospectId, playName: c.playName, note: awayLabel(c), step });
      return;
    }
    if (c.nextStepDraft?.stale === true) {
      setStaleConfirm({
        prospectId: c.prospectId,
        playName: c.playName,
        confirmHold: false,
        step,
      });
      return;
    }
    sendNext.mutate({ prospectId: c.prospectId, playName: c.playName, step });
  };

  const previewBatch = useMutation({
    mutationFn: (items: Array<{ prospectId: number; playName: string }>) =>
      api.previewCadenceBatch(items),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      void qc.invalidateQueries({ queryKey: ["person"] });
      const okItems = data.results.filter((r) => r.ok);
      const held = data.results.filter((r) => r.heldBack);
      const errCount = data.results.length - okItems.length - held.length;
      // Auto-expand every successfully-previewed row.
      setExpandedKeys(
        (prev) => new Set([...prev, ...okItems.map((r) => `${r.prospectId}|${r.playName}`)]),
      );
      const tail = errCount > 0 ? ` · ${errCount} skipped` : "";
      // Connection requests past today's invites: not drafted, and the reason says why.
      const heldTail =
        held.length > 0
          ? ` · ${held.length} connection request${held.length === 1 ? "" : "s"} ${held[0]!.error ?? "held back"}`
          : "";
      toast.success(`previewed ${okItems.length}${tail}${heldTail}`);
    },
    onError: (err) => toast.error(`bulk preview failed: ${err.message}`),
  });

  const sendBatch = useMutation({
    mutationFn: (items: Array<{ prospectId: number; playName: string }>) =>
      api.sendCadenceBatch(items),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      void qc.invalidateQueries({ queryKey: ["person"] });
      setSelected(new Set());
      setBulkSendConfirmOpen(false);
      const skipped = data.skipped ?? [];
      const stale = skipped.filter((s) => s.reason.includes("older setup")).length;
      const employer = skipped.filter((s) => s.reason.startsWith(TITLE_COMPANY_FLAG)).length;
      const mailbox = skipped.filter((s) => /daily cap/.test(s.reason)).length;
      const away = skipped.length - stale - employer - mailbox;
      toast.success(
        `started send of ${data.accepted} — drafts will clear as each completes${
          away > 0 ? ` · ${away} away, skipped` : ""
        }${mailbox > 0 ? ` · ${mailbox} waiting on their mailbox` : ""}${
          stale > 0 ? ` · ${stale} stale, re-preview` : ""
        }${employer > 0 ? ` · ${employer} held, title names another employer` : ""}`,
      );
    },
    onError: (err) => toast.error(`bulk send failed: ${err.message}`),
  });

  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkSendConfirmOpen, setBulkSendConfirmOpen] = useState(false);
  const [skipMailConfirmOpen, setSkipMailConfirmOpen] = useState(false);
  const toggleExpanded = (key: string): void =>
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const toggleSelected = (key: string): void =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const pendingPreviewKey =
    previewNext.isPending && previewNext.variables
      ? `${previewNext.variables.prospectId}|${previewNext.variables.playName}`
      : null;
  const pendingSendKey =
    sendNext.isPending && sendNext.variables
      ? `${sendNext.variables.prospectId}|${sendNext.variables.playName}`
      : null;

  const logOutcome = useMutation({
    mutationFn: async () => {
      if (!outcomeModal) throw new Error("no modal open");
      const req: OutcomeRequest = {
        email: outcomeModal.email,
        outcome: outcomeKind,
        playName: outcomeModal.playName,
        ...(outcomeAmount ? { amountUsd: Number.parseFloat(outcomeAmount) } : {}),
        ...(outcomeNotes ? { notes: outcomeNotes } : {}),
      };
      return await api.recordOutcome(req);
    },
    onSuccess: () => {
      setOutcomeModal(null);
      setOutcomeAmount("");
      setOutcomeNotes("");
      void qc.invalidateQueries({ queryKey: ["measure"] });
      toast.success(`outcome logged · ${outcomeKind}`);
    },
    onError: (err) => toast.error(`couldn't log outcome: ${err.message}`),
  });

  // Memo on cadences.data directly: `list` would be a fresh reference each
  // render because of the `?? []` fallback, which would thrash useMemo's
  // cache.
  const list = useMemo(() => cadences.data?.cadences ?? [], [cadences.data]);
  const mailProspect = useMemo(
    () => list.find((c) => rowKey(c) === mailKey) ?? null,
    [list, mailKey],
  );
  // Tiles read the server's full-status counts (scoped only by sinceRun), NOT
  // the table rows, so REPLIED/BREAKUP/COMPLETED stay accurate even while the
  // table is filtered to active.
  const counts = cadences.data?.counts ?? EMPTY_COUNTS;
  const mask = useMask();
  const { masked } = usePrivacy();
  // An unchanged 15s poll keeps the same data and draws nothing, so the clock
  // ticks on its own: rows turn overdue, and into the Overdue view, on time.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(tick);
  }, []);
  const nowIso = now.toISOString();
  // The chips read the same clock as each row's "overdue" note, so a row
  // labelled overdue is always in the Overdue view.
  const visible = useMemo(
    () => filterCadences(list, { step: filter.step, due: filter.due }, nowIso),
    [list, filter.step, filter.due, nowIso],
  );
  const filterCounts = useMemo(
    () => cadenceFilterCounts(list, { step: filter.step, due: filter.due }, nowIso),
    [list, filter.step, filter.due, nowIso],
  );
  const filterTotals = useMemo(
    () => cadenceFilterCounts(list, { step: "all", due: "any" }, nowIso),
    [list, nowIso],
  );
  const filtering = filter.step !== "all" || filter.due !== "any";

  // Selection includes mail cadences for stopping; email actions use their own subset.
  // It reads the filtered rows: a batch never acts on a row the chips hide.
  const {
    selectable: selectableActive,
    chosen: selectedRows,
    stoppable: stoppableRows,
    previewable: previewableRows,
    sendable: sendableRows,
    away: awayRows,
    stale: staleRows,
    mailboxHeld: mailboxHeldRows,
  } = useMemo(() => cadenceSelection(visible, selected), [visible, selected]);
  // Like the selection, the letter batch skips only the rows the chips show.
  const mailWaiting = useMemo(() => mailWaitingRows(visible), [visible]);
  const allActiveSelected =
    selectableActive.length > 0 && selectableActive.every((c) => selected.has(rowKey(c)));
  const someActiveSelected =
    selectableActive.some((c) => selected.has(rowKey(c))) && !allActiveSelected;
  const earlySendableCount = sendableRows.filter(
    (c) => c.nextDueAt != null && c.nextDueAt > nowIso,
  ).length;
  const breakupSendableCount = sendableRows.filter((c) => c.nextStepIsBreakup).length;

  const toggleSelectAllActive = (): void => {
    setSelected((prev) => {
      if (allActiveSelected) {
        const next = new Set(prev);
        for (const c of selectableActive) next.delete(rowKey(c));
        return next;
      }
      return new Set([...prev, ...selectableActive.map(rowKey)]);
    });
  };

  // Quick-select presets. Active rows are already returned most-overdue-first
  // (server: ORDER BY next_due_at ASC NULLS LAST), but re-sort a copy so the
  // ordering is correct even in the "All" view where rows are status-grouped.
  // Nulls (no schedule) sort last. Replaces the current selection.
  const activeByDue = useMemo(() => {
    const byDue = selectableActive.toSorted((a, b) => {
      if (a.nextDueAt === b.nextDueAt) return 0;
      if (a.nextDueAt === null) return 1;
      if (b.nextDueAt === null) return -1;
      return a.nextDueAt < b.nextDueAt ? -1 : 1;
    });
    return prioritizeCountrySlots(byDue, firstCountries, {
      isPrioritized: (c) => c.status === "active" && c.nextStepId === "linkedin:invite",
      countryOf: (c) => c.prospectCountry,
      dueAtOf: (c) => c.nextDueAt,
    });
  }, [selectableActive, firstCountries]);
  const selectNextN = (n: number): void =>
    setSelected(new Set(activeByDue.slice(0, n).map(rowKey)));

  return (
    <div className="-mx-6 -my-6 flex flex-col">
      <DirectMailHistory />
      {mailProspect && (
        <DirectMailPanel
          key={`${mailProspect.prospectId}|${mailProspect.playName}`}
          prospect={mailProspect}
          onClose={() => setMailKey(null)}
        />
      )}
      <section className="flex items-end justify-between gap-4 border-b border-ink-rule px-6 pb-5 pt-6">
        <div>
          <div className="ln-eyebrow">The Ledger · Cadences</div>
          <h1
            className="mt-1 text-ink-cream"
            style={{
              fontFamily: "var(--font-display)",
              fontSize: 44,
              fontWeight: 600,
              letterSpacing: "-0.025em",
              lineHeight: 0.98,
            }}
          >
            Prospects, in flight.
          </h1>
        </div>
        <div className="flex items-center gap-3">
          <InviteQuotaLine />
          <div className="flex items-center gap-1.5">
            <Button
              variant={showAll ? "secondary" : "primary"}
              size="sm"
              onClick={() => setShowAll(false)}
            >
              Active
            </Button>
            <Button
              variant={showAll ? "primary" : "secondary"}
              size="sm"
              onClick={() => setShowAll(true)}
            >
              All
            </Button>
          </div>
        </div>
      </section>

      {/* sinceRun filter banner: deep-link from /run/<play>?runId=N done mode. */}
      {sinceRun != null && (
        <section className="flex items-center justify-between border-b border-ink-rule bg-ink-surface/60 px-6 py-2.5">
          <div className="text-[12px] text-ink-muted">
            Filtering to {list.length} cadence{list.length === 1 ? "" : "s"} just enrolled by
            <span className="ml-1 font-mono text-ink-cream">run #{sinceRun}</span>
          </div>
          <Button variant="ghost" size="sm" onClick={clearSinceRun}>
            clear filter
          </Button>
        </section>
      )}

      {/* The bounced tile appears only once any cadence has bounced. A permanent 0
          would read as reassurance on installs that never ran bounce detection.
          The invite-timeout tile likewise appears once an invite has timed out. */}
      <section
        className={cn(
          "grid grid-cols-2 divide-x divide-ink-rule border-b border-ink-rule",
          TILE_GRID_COLS[
            5 +
              (counts.bounced > 0 ? 1 : 0) +
              (counts.inviteTimedOut > 0 ? 1 : 0) +
              (cadences.data?.sendsToday ? 1 : 0)
          ],
        )}
      >
        <CadenceSummary
          label="Active"
          value={counts.active}
          caption={counts.overdue > 0 ? `${counts.overdue} overdue` : "awaiting reply"}
          tone={counts.overdue > 0 ? "spend" : "receipt"}
          {...(counts.overdue > 0
            ? {
                onCaptionClick: () => setFilter({ step: "all", due: "overdue" }),
                captionTitle: "Show the overdue cadences",
              }
            : {})}
        />
        <CadenceSummary
          label="Replied"
          value={counts.replied}
          caption="signal over noise"
          tone="signal"
        />
        <CadenceSummary
          label="Breakup"
          value={counts.breakup}
          caption="final touch sent"
          tone="spend"
        />
        <CadenceSummary label="Completed" value={counts.completed} caption="full cadence done" />
        <CadenceSummary
          label="Stopped"
          value={counts.stopped}
          caption="manually ended"
          tone="blocked"
        />
        {counts.inviteTimedOut > 0 && (
          <CadenceSummary
            label="Invite timed out"
            value={counts.inviteTimedOut}
            caption="not accepted · withdrawn"
            tone="neutral"
          />
        )}
        {cadences.data?.sendsToday && (
          <CadenceSummary
            label="Sends today"
            value={formatSendsToday(cadences.data.sendsToday)}
            caption="across all senders"
            tone={
              cadences.data.sendsToday.cap != null &&
              cadences.data.sendsToday.sent >= cadences.data.sendsToday.cap
                ? "spend"
                : "neutral"
            }
          />
        )}
        {counts.bounced > 0 && (
          <CadenceSummary
            label="Bounced"
            value={counts.bounced}
            caption="address dead · suppressed"
            tone="blocked"
          />
        )}
      </section>

      {list.length > 0 && (
        <CadenceFilters
          filter={filter}
          counts={filterCounts}
          totals={filterTotals}
          onChange={setFilter}
        />
      )}

      <section className="flex items-baseline justify-between border-b border-ink-rule px-6 py-2.5">
        <div className="ln-eyebrow">
          {cadences.data ? (
            <>
              {filtering && (
                <>
                  {visible.length} <span className="text-ink-faint">of</span>{" "}
                </>
              )}
              {list.length} <span className="text-ink-faint">{showAll ? "total" : "active"}</span>
            </>
          ) : (
            <span className="text-ink-faint">…</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {selectableActive.length > 0 && (
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[11px] text-ink-faint">select next</span>
              {[10, 20, 30].map((n) => (
                <Button key={n} variant="secondary" size="sm" onClick={() => selectNextN(n)}>
                  {n}
                </Button>
              ))}
            </div>
          )}
          {mailWaiting.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              title="Skip the letter on every cadence waiting on one and continue each with its next email"
              onClick={() => setSkipMailConfirmOpen(true)}
              {...readOnly}
            >
              <MailX size={12} />
              Skip mail for the {mailWaiting.length} cadence{mailWaiting.length === 1 ? "" : "s"}{" "}
              waiting on a letter
            </Button>
          )}
          <div className="font-mono text-[11px] text-ink-faint">refresh · 15s</div>
        </div>
      </section>

      {selectedRows.length > 0 && (
        <section className="flex flex-wrap items-center justify-between gap-3 border-b border-ink-rule bg-ink-surface/40 px-6 py-2.5">
          <div className="font-mono text-[12px] text-ink-cream-2">
            <span className="text-ink-cream">{selectedRows.length}</span> selected
            {sendableRows.length !== selectedRows.length && (
              <span className="ml-2 text-[color:var(--ink-spend-2)]">
                · {sendableRows.length} ready to send
              </span>
            )}
            {awayRows.length > 0 && (
              <span
                className="ml-2 text-ink-muted"
                title="An out-of-office reply holds these; send each on its own to confirm"
              >
                · {awayRows.length} away, skipped
              </span>
            )}
            {mailboxHeldRows.length > 0 && (
              <span
                className="ml-2 text-ink-muted"
                title="Their mailbox is paused or at today's cap; they stay due and keep their drafts"
              >
                · {mailboxHeldRows.length} waiting on their mailbox
              </span>
            )}
            {staleRows.length > 0 && (
              <span
                className="ml-2 text-ink-muted"
                title="Drafted under an older setup; preview these again before sending"
              >
                · {staleRows.length} stale, re-preview
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="secondary"
              size="sm"
              disabled={
                previewableRows.length === 0 ||
                previewBatch.isPending ||
                sendBatch.isPending ||
                stop.isPending
              }
              onClick={() =>
                previewBatch.mutate(
                  previewableRows.map((c) => ({
                    prospectId: c.prospectId,
                    playName: c.playName,
                  })),
                )
              }
              {...readOnly}
            >
              {previewBatch.isPending
                ? `Previewing ${previewableRows.length}…`
                : `Preview ${previewableRows.length}`}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={sendableRows.length === 0 || sendBatch.isPending || stop.isPending}
              onClick={() => setBulkSendConfirmOpen(true)}
            >
              {sendBatch.isPending
                ? "Sending…"
                : `Send ${sendableRows.length}${sendableRows.length !== selectedRows.length ? ` of ${selectedRows.length}` : ""}`}
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={stoppableRows.length === 0 || stop.isPending || sendBatch.isPending}
              onClick={() => openStopModal(stoppableRows)}
              {...readOnly}
            >
              <CircleStop size={12} /> Stop {stoppableRows.length}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={stop.isPending}
              onClick={() => setSelected(new Set())}
            >
              Clear
            </Button>
          </div>
        </section>
      )}

      <section>
        {cadences.isLoading ? (
          <div>
            {Array.from({ length: 5 }, (_, i) => (
              <SkeletonRow key={i} />
            ))}
          </div>
        ) : list.length === 0 ? (
          <div className="px-6 py-8">
            <EmptyNote
              note="No cadences in flight. Find prospects from /queue's finder flow, or run the watcher; approved sends appear here."
              cli="oneshot-gtm find watch"
            />
          </div>
        ) : (
          <table className="w-full text-[13px]">
            <thead className="sticky top-0 z-10 bg-ink-bg">
              <tr className="border-b border-ink-rule text-[10px] uppercase tracking-[0.14em] text-ink-faint">
                <th
                  className="pl-4 pr-0 py-2 text-left font-medium"
                  style={{ width: 64, minWidth: 64 }}
                >
                  <input
                    type="checkbox"
                    aria-label={
                      allActiveSelected
                        ? "deselect all active cadences"
                        : "select all active cadences"
                    }
                    title={
                      selectableActive.length === 0
                        ? "no active rows to select"
                        : allActiveSelected
                          ? "deselect all active"
                          : "select all active"
                    }
                    disabled={selectableActive.length === 0 || stop.isPending}
                    checked={allActiveSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = someActiveSelected;
                    }}
                    onChange={toggleSelectAllActive}
                    className="cursor-pointer"
                  />
                </th>
                <th className="py-2 text-left font-medium">prospect</th>
                <th className="py-2 text-left font-medium">play</th>
                <th className="py-2 text-left font-medium">status</th>
                <th className="py-2 text-right font-medium">enrolled</th>
                <th className="px-6 py-2 text-right font-medium">actions</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-6 py-8 text-[12px] text-ink-muted">
                    No cadences match ·{" "}
                    <button
                      type="button"
                      className="underline decoration-ink-rule underline-offset-2 hover:text-ink-cream"
                      onClick={() => setFilter({ step: "all", due: "any" })}
                    >
                      clear filters
                    </button>
                  </td>
                </tr>
              )}
              {visible.map((c, i) => {
                const totalSteps = c.followupCount + 1;
                const key = rowKey(c);
                const knownCompany =
                  c.prospectCompany && !/^\(?unknown\)?$/i.test(c.prospectCompany.trim())
                    ? c.prospectCompany
                    : null;
                const isOverdue = isOverdueCadence(c, nowIso);
                // Keep timing in the row; the sheet adds progress and history.
                const dotsTone =
                  c.status === "replied"
                    ? "signal"
                    : c.status === "breakup"
                      ? "spend"
                      : c.status === "bounced" ||
                          c.status === "unsubscribed" ||
                          c.status === "stopped"
                        ? "blocked"
                        : "receipt";
                const held = c.status === "active" && isHeldElsewhere(c, now.getTime());
                const rowNote = c.isSending
                  ? { text: "sending…", cls: "text-[color:var(--ink-receipt-2)]" }
                  : c.status === "active" && c.linkedinWaitingSince
                    ? {
                        text: `waiting for acceptance · invite sent ${c.linkedinWaitingSince}`,
                        cls: "text-ink-muted",
                      }
                    : held && c.heldElsewhere
                      ? { text: heldLabel(c.heldElsewhere, now.getTime()), cls: "text-ink-muted" }
                      : c.status === "active" && isAway(c, now.getTime())
                        ? { text: awayLabel(c), cls: "text-ink-muted" }
                        : c.senderHold
                          ? { text: senderHoldLabel(c.senderHold), cls: "text-ink-muted" }
                          : c.status === "active" && c.lastSendError
                            ? { text: sendErrorLabel(c.lastSendError), cls: "text-ink-blocked-2" }
                            : isOverdue && c.nextDueAt
                              ? {
                                  text: `${timeAgo(c.nextDueAt).replace(/ ago$/, "")} overdue`,
                                  cls: "text-ink-spend-2",
                                }
                              : c.status === "active" && c.nextDueAt
                                ? { text: `Due ${timeAgo(c.nextDueAt)}`, cls: "text-ink-muted" }
                                : null;
                const open = expandedKeys.has(key);
                const draft = c.nextStepDraft;
                const previewPending = pendingPreviewKey === key;
                const rotatingAngle = previewPending && previewNext.variables?.rotateAngle === true;
                const sendPending = c.isSending || pendingSendKey === key;
                // Changing the sequence's offer drops and redrafts the preview.
                const offerWork = c.offer ? rowActivityOf(sequenceOfferActivityId(c)) : null;
                // The one flag Send can answer: it asks where they work first.
                const employerHeld =
                  draft != null &&
                  draft.flags.length > 0 &&
                  draft.flags.every((f) => f === TITLE_COMPANY_FLAG);
                const sendDisabled =
                  !draft ||
                  offerWork != null ||
                  held ||
                  c.senderHold != null ||
                  (draft.flags.length > 0 && !employerHeld) ||
                  pendingSendKey != null ||
                  pendingPreviewKey != null ||
                  c.isSending;
                // Send fires immediately (no confirm modal), so the
                // early/breakup warnings live in the button tooltip.
                const earlyNote =
                  c.nextDueAt != null && c.nextDueAt > nowIso
                    ? ` · ${earlyByCopy(c.nextDueAt)} ahead of schedule — remaining steps recompute from today`
                    : "";
                // Sending a held step only logs a skip, so the button says why it is off.
                const heldTitle =
                  held && c.heldElsewhere
                    ? `held — ${c.heldElsewhere.workspace} emailed this person ${timeAgo(c.heldElsewhere.sentAt)}; the shared 7-day contact window ends ${new Date(c.heldElsewhere.until).toLocaleString()}`
                    : null;
                // A flagged step never sends here (the server refuses it too,
                // except one whose only flag is their title, which Send asks about),
                // so every fix names a button: the offer block's for an offer
                // flag, Regenerate draft for the rest.
                const holdOptions: HeldOptions = {
                  offerSkipped: !masked && !!c.offer?.skip,
                  offerHeld: c.offer?.weak === true,
                  review: "regenerate",
                };
                const draftHeld = draft ? heldSummary(draft.flags, holdOptions) : null;
                const sendTitle = heldTitle
                  ? heldTitle
                  : c.senderHold
                    ? c.senderHold.reason
                    : draft && !draftHeld && isAway(c, now.getTime())
                      ? `${awayLabel(c)} — their out-of-office holds this step; Send asks to confirm`
                      : draft && !draftHeld && draft.stale === true
                        ? "stale — drafted under an older setup; regenerate it, or Send asks to confirm"
                        : !draft
                          ? "generate a draft first"
                          : employerHeld
                            ? "held · their title names another employer; Send asks to confirm"
                            : draftHeld
                              ? `held · ${draftHeld.next}`
                              : c.nextStepIsBreakup
                                ? `send breakup (final touch) — sends now, no more emails after this${earlyNote}`
                                : `send next step — sends now${earlyNote}`;
                const skipMailButton =
                  c.status === "active" && c.nextStepChannel === "direct_mail" ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      title="Skip the letter and continue with the next step"
                      disabled={c.isSending || skipMail.isPending}
                      onClick={() =>
                        skipMail.mutate({ prospectId: c.prospectId, playName: c.playName })
                      }
                      {...readOnly}
                    >
                      <MailX size={11} /> Skip mail
                    </Button>
                  ) : null;
                // Only build the expanded Sheet, LetterCard, DraftHistory, and
                // action buttons when this row is actually open (avoids
                // allocating full detail JSX for every collapsed row on every
                // 15s poll / 30s clock tick / checkbox click).
                const renderExpandedSheet = () => {
                  // The reminder: why this person was written to in the first
                  // place. The intro's signal and fit sentence, off the sent
                  // queue row (#599). Freeform, so it drops under privacy mode.
                  const reminderSignal =
                    !masked && c.queuePayload ? queueEvidence(c.playName, c.queuePayload) : null;
                  const fitReason = masked ? null : fitReasonFor(c.queuePayload);
                  const caseRows: CaseListRow[] = [
                    {
                      key: "progress",
                      value: `Step ${Math.min(c.currentStep + 1, totalSteps)} of ${totalSteps}`,
                    },
                    ...(c.status === "replied"
                      ? [
                          {
                            key: "replied",
                            value: [
                              c.replyChannel ? `on ${c.replyChannel}` : null,
                              c.replyAt ? timeAgo(c.replyAt) : null,
                            ]
                              .filter(Boolean)
                              .join(" · "),
                          },
                        ]
                      : []),
                    ...(c.status === "stopped"
                      ? [
                          {
                            key: "stopped",
                            value: `${c.stopReason ? END_REASON_LABELS[c.stopReason] : "reason unavailable"}${
                              c.stoppedAt ? ` · ${timeAgo(c.stoppedAt)}` : ""
                            }`,
                            tone: "blocked" as const,
                          },
                        ]
                      : []),
                    ...(c.stopNote ? [{ key: "note", value: c.stopNote }] : []),
                    ...(c.lastSendError && !c.isSending
                      ? [
                          {
                            key: sendErrorLabel(c.lastSendError),
                            value: `${c.lastSendError}${
                              c.lastSendErrorAt ? ` · ${timeAgo(c.lastSendErrorAt)}` : ""
                            }`,
                            tone: "blocked" as const,
                          },
                        ]
                      : []),
                  ];
                  const stopButton =
                    c.status === "active" ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        title={
                          c.isSending
                            ? "wait for the in-flight send to finish before stopping"
                            : "stop cadence"
                        }
                        disabled={stop.isPending || c.isSending}
                        onClick={() => openStopModal([c])}
                      >
                        <CircleStop size={11} /> Stop
                      </Button>
                    ) : null;
                  const regenerateButton =
                    c.status === "active" &&
                    c.nextStepLabel != null &&
                    c.nextStepChannel !== "direct_mail" ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pendingPreviewKey != null || offerWork != null}
                        title={
                          draft
                            ? `regenerate next step (drafted ${timeAgo(draft.draftedAt)})`
                            : "generate next-step draft — dry-run LLM, never sends"
                        }
                        onClick={() =>
                          previewNext.mutate({ prospectId: c.prospectId, playName: c.playName })
                        }
                        {...readOnly}
                      >
                        {previewPending && !rotatingAngle ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <RotateCw size={11} />
                        )}
                        {previewPending && !rotatingAngle
                          ? draft
                            ? "Regenerating…"
                            : "Generating…"
                          : c.nextStepChannel === "call"
                            ? draft
                              ? "Regenerate brief"
                              : "Preview brief"
                            : draft
                              ? "Regenerate draft"
                              : "Generate draft"}
                      </Button>
                    ) : null;
                  const sendButton =
                    c.status === "active" &&
                    c.nextStepLabel != null &&
                    c.nextStepChannel !== "direct_mail" &&
                    c.nextStepChannel !== "call" ? (
                      <Button
                        variant={sendDisabled ? "ghost" : "receipt"}
                        size="sm"
                        title={sendTitle}
                        disabled={sendDisabled}
                        onClick={() => {
                          if (!draft) return;
                          sendOrConfirm(c);
                        }}
                        {...readOnly}
                      >
                        {sendPending ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <Send size={11} />
                        )}
                        {sendPending
                          ? "Sending…"
                          : c.nextStepIsBreakup
                            ? "Send breakup"
                            : c.nextStepChannel === "linkedin" &&
                                draft?.subject === "LinkedIn: already connected"
                              ? "Skip request"
                              : c.nextStepChannel === "linkedin" &&
                                  (c.nextStepLabel?.includes("request") ||
                                    draft?.subject.startsWith("LinkedIn connection request"))
                                ? "Send invite"
                                : "Send now"}
                      </Button>
                    ) : null;
                  const sequenceKey = ["cadence-sequence", c.prospectId, c.playName, c.currentStep];
                  const loadSequence = () => api.cadenceSequence(c.prospectId, c.playName);
                  const letter =
                    c.status === "active" && c.nextStepChannel === "direct_mail" ? (
                      <LetterEmpty
                        note={`Next step goes by post${c.nextStepLabel ? ` · ${c.nextStepLabel}` : ""}.`}
                        actions={
                          <>
                            <Button
                              size="sm"
                              disabled={c.isSending}
                              onClick={() => setMailKey(key)}
                            >
                              {c.businessAddress ? "Review mail" : "Add business address"}
                            </Button>
                            {skipMailButton}
                            {stopButton}
                          </>
                        }
                      />
                    ) : c.status === "active" && c.nextStepChannel === "call" ? (
                      // The founder places the call: no Send. The brief and the
                      // outcome live on /calls.
                      <LetterEmpty
                        note={`Next step is a call${c.nextStepLabel ? ` · ${c.nextStepLabel}` : ""}.${draft ? " Brief ready." : ""}`}
                        actions={
                          <>
                            <Button
                              size="sm"
                              onClick={() =>
                                void navigate({
                                  to: "/calls",
                                  search: { prospect: c.prospectId, play: c.playName },
                                })
                              }
                            >
                              <Phone size={11} /> Open call
                            </Button>
                            {regenerateButton}
                            {stopButton}
                          </>
                        }
                      />
                    ) : c.status === "active" && c.nextStepLabel != null ? (
                      c.linkedinWaitingSince ? (
                        // Nothing to draft until they accept: the note that went, and what follows.
                        <WaitingLetterLoader
                          queryKey={sequenceKey}
                          load={loadSequence}
                          waitingSince={c.linkedinWaitingSince}
                          actions={stopButton}
                        />
                      ) : draft ? (
                        <LetterCard
                          meta={<span title={`Drafted ${timeAgo(draft.draftedAt)}`}>Draft</span>}
                          subject={draft.subject}
                          stateLine={
                            draft.flags.length > 0 || draft.stale === true ? (
                              <DraftStateLine
                                sent={false}
                                flags={draft.flags}
                                hold={holdOptions}
                                stale={draft.stale === true}
                                staleNext="re-preview"
                              />
                            ) : undefined
                          }
                          body={draft.body}
                          working={
                            offerWork ??
                            (rotatingAngle
                              ? "Rotating to the next angle…"
                              : previewPending
                                ? "Rewriting the draft…"
                                : null)
                          }
                          afterBody={
                            <>
                              {draft.angle && (
                                <details className="mt-3 text-xs text-ink-muted">
                                  <summary className="cursor-pointer">
                                    {`Angle ${draft.angle.index + 1} of ${draft.angle.count} · ${draft.angle.sameAsIntro ? "the intro's angle" : draft.angle.usedAtStep != null ? `used in step ${draft.angle.usedAtStep}` : "a different one from earlier emails"}`}
                                  </summary>
                                  <p className="mt-2">{draft.angle.text}</p>
                                </details>
                              )}
                              <DraftHistory
                                queryKey={[
                                  "cadence-drafts",
                                  c.prospectId,
                                  c.playName,
                                  c.currentStep,
                                ]}
                                load={() => api.cadenceDrafts(c.prospectId, c.playName)}
                              />
                              {c.nextStepChannel === "linkedin" && (
                                <LinkedInThreadLoader
                                  queryKey={sequenceKey}
                                  load={loadSequence}
                                  nextStep={c.currentStep + 1}
                                />
                              )}
                            </>
                          }
                          foot={{
                            left: (
                              <>
                                {regenerateButton}
                                {regenerateButton && draft.angle && draft.angle.count > 1 && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={pendingPreviewKey != null || offerWork != null}
                                    title="Try another angle from the current edge and generate a new preview"
                                    onClick={() =>
                                      previewNext.mutate({
                                        prospectId: c.prospectId,
                                        playName: c.playName,
                                        rotateAngle: true,
                                      })
                                    }
                                    {...readOnly}
                                  >
                                    {rotatingAngle ? (
                                      <Loader2 size={11} className="animate-spin" />
                                    ) : (
                                      <RotateCw size={11} />
                                    )}
                                    {rotatingAngle ? "Rotating…" : "Rotate angle"}
                                  </Button>
                                )}
                              </>
                            ),
                            right: (
                              <>
                                {sendButton}
                                {stopButton}
                              </>
                            ),
                          }}
                          sendable={!sendDisabled}
                        />
                      ) : (
                        <LetterEmpty
                          note={`No draft yet for the ${c.nextStepLabel}.`}
                          actions={
                            <>
                              {regenerateButton}
                              {stopButton}
                            </>
                          }
                        />
                      )
                    ) : (
                      <LetterEmpty
                        note={
                          c.status === "replied"
                            ? "They replied — the conversation lives on /inbox."
                            : c.status === "active"
                              ? "No steps left in this cadence."
                              : "Nothing left to send."
                        }
                      />
                    );
                  return (
                    <Sheet
                      colSpan={6}
                      theCase={
                        <CaseSection>
                          <SequenceOffer cadence={c} locked={previewPending} />
                          {reminderSignal && (
                            <SignalLabel className="leading-5">{reminderSignal}</SignalLabel>
                          )}
                          {fitReason && (
                            <p className="m-0 text-[13px] leading-5 text-ink-cream-2 [text-wrap:pretty]">
                              {fitReason}
                            </p>
                          )}
                          {(reminderSignal || fitReason) && <Rule />}
                          <CaseList rows={caseRows} />
                          <ConnectOnLinkedIn prospectId={c.prospectId} />
                          <Rule />
                          <PersonPane prospectId={c.prospectId} highlightPlay={c.playName} />
                        </CaseSection>
                      }
                      theLetter={letter}
                    />
                  );
                };
                return (
                  <Fragment key={`${c.prospectId}-${c.playName}`}>
                    <tr
                      onClick={(e) => {
                        // Interactive row controls must not also toggle expansion.
                        const t = e.target as HTMLElement;
                        if (t.closest("button, input, a, label, [role='button']")) return;
                        toggleExpanded(key);
                      }}
                      className={cn(
                        "cursor-pointer border-b border-ink-rule/60 transition-colors duration-[var(--dur-stamp)]",
                        "hover:bg-ink-surface/60",
                        i % 2 === 1 && "bg-ink-surface/20",
                        open && "bg-ink-surface",
                      )}
                    >
                      <td className="pl-4 pr-0 py-[10px]" style={{ width: 64, minWidth: 64 }}>
                        <input
                          type="checkbox"
                          aria-label={`select ${c.prospectName ?? c.prospectEmail ?? "row"}`}
                          title={
                            c.status === "active"
                              ? c.isSending
                                ? "wait for the in-flight send to finish"
                                : c.linkedinWaitingSince
                                  ? "waiting for the invite to be accepted: nothing to send yet"
                                  : "select for batch actions"
                              : `only active cadences can be selected (status: ${c.status})`
                          }
                          disabled={
                            c.status !== "active" ||
                            c.isSending ||
                            c.linkedinWaitingSince != null ||
                            stop.isPending
                          }
                          checked={selected.has(rowKey(c))}
                          onChange={() => toggleSelected(rowKey(c))}
                          className="cursor-pointer disabled:cursor-not-allowed disabled:opacity-30"
                        />
                      </td>
                      <IdentityCell
                        identity={{
                          name: c.prospectName,
                          email: c.prospectEmail,
                          title: c.prospectTitle,
                          company: knownCompany,
                          linkedinUrl: c.prospectLinkedinUrl,
                        }}
                        line2Privacy="show"
                        line2={
                          <span className="inline-flex max-w-full items-center gap-2">
                            <StepProgress
                              current={Math.min(c.currentStep + 1, totalSteps)}
                              total={totalSteps}
                              tone={dotsTone}
                            />
                            {rowNote && (
                              <span className={cn("truncate font-mono text-[11px]", rowNote.cls)}>
                                {rowNote.text}
                              </span>
                            )}
                          </span>
                        }
                      />
                      <td className="whitespace-nowrap py-[10px] pr-6 text-ink-cream-2">
                        {c.playName}
                      </td>
                      <td className="whitespace-nowrap py-[10px] pr-6">
                        {/* Sending, reply and send-failed now live on line 2;
                            the failure's message keeps its tooltip here. */}
                        <span
                          title={
                            !c.isSending && c.status === "active" && c.lastSendError
                              ? `${c.lastSendError}${
                                  c.lastSendErrorAt ? ` · ${timeAgo(c.lastSendErrorAt)}` : ""
                                }${sendErrorLabel(c.lastSendError) === "send failed" ? " — click Send to retry" : ""}`
                              : undefined
                          }
                        >
                          <Badge tone={statusTone(c.status)}>{c.status}</Badge>
                        </span>
                        {(() => {
                          const auto = autoReasonBadge(c, now.getTime());
                          return auto ? (
                            <span className="ml-1.5">
                              <Badge tone={auto.tone}>{auto.text}</Badge>
                            </span>
                          ) : null;
                        })()}
                      </td>
                      <td className="whitespace-nowrap py-[10px] text-right font-mono text-[11px] text-ink-faint">
                        {timeAgo(c.enrolledAt)}
                      </td>
                      <td className="whitespace-nowrap px-6 py-[10px] text-right">
                        <div className="flex items-center justify-end gap-1">
                          {(c.status === "active" || c.status === "paused") && (
                            <Button
                              variant="ghost"
                              size="sm"
                              title="mark that this prospect replied on LinkedIn"
                              onClick={() =>
                                setLinkedinReplyModal({
                                  prospectId: c.prospectId,
                                  prospectName: c.prospectName,
                                })
                              }
                            >
                              <MessageCircle size={12} />
                            </Button>
                          )}
                          {c.status === "active" &&
                            (() => {
                              // A call is placed from /calls, never sent from here.
                              if (c.nextStepChannel === "call")
                                return (
                                  <CallStepActions
                                    expanded={expandedKeys.has(key)}
                                    stopDisabled={stop.isPending || c.isSending}
                                    onOpenCall={() =>
                                      void navigate({
                                        to: "/calls",
                                        search: { prospect: c.prospectId, play: c.playName },
                                      })
                                    }
                                    onToggle={() => toggleExpanded(key)}
                                    onStop={() => openStopModal([c])}
                                  />
                                );
                              if (c.nextStepChannel === "direct_mail")
                                return (
                                  <>
                                    <Button
                                      size="sm"
                                      disabled={c.isSending}
                                      onClick={() => setMailKey(rowKey(c))}
                                    >
                                      {c.businessAddress ? "Review mail" : "Add business address"}
                                    </Button>
                                    {skipMailButton}
                                    {c.priorSteps.length > 0 && (
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        title="View cadence history"
                                        onClick={() => toggleExpanded(key)}
                                      >
                                        <ChevronDown size={12} />
                                      </Button>
                                    )}
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      title="Stop cadence"
                                      disabled={stop.isPending || c.isSending}
                                      onClick={() => openStopModal([c])}
                                    >
                                      <CircleStop size={12} />
                                    </Button>
                                  </>
                                );
                              return (
                                <>
                                  {/* Waiting on acceptance: nothing to preview or send yet. */}
                                  {!open && c.linkedinWaitingSince == null && (
                                    <>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        title={
                                          draft
                                            ? `re-preview next step (current preview drafted ${timeAgo(draft.draftedAt)})`
                                            : "preview next step (LLM draft, no send)"
                                        }
                                        disabled={pendingPreviewKey != null}
                                        onClick={() =>
                                          previewNext.mutate({
                                            prospectId: c.prospectId,
                                            playName: c.playName,
                                          })
                                        }
                                        {...readOnly}
                                      >
                                        <Eye size={12} />
                                      </Button>
                                      <Button
                                        variant={!sendDisabled ? "primary" : "ghost"}
                                        size="sm"
                                        title={sendTitle}
                                        disabled={sendDisabled}
                                        onClick={() => {
                                          if (!draft) return;
                                          sendOrConfirm(c);
                                        }}
                                        {...readOnly}
                                      >
                                        <Send size={12} />
                                      </Button>
                                    </>
                                  )}
                                  {(draft || c.priorSteps.length > 0 || c.linkedinWaitingSince) && (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      title={
                                        expandedKeys.has(key)
                                          ? "collapse"
                                          : c.linkedinWaitingSince
                                            ? "view the invite sent and the messages that follow"
                                            : c.priorSteps.length > 0 && draft
                                              ? `view ${c.priorSteps.length} sent + next-step preview`
                                              : c.priorSteps.length > 0
                                                ? `view ${c.priorSteps.length} sent so far`
                                                : "view next-step preview"
                                      }
                                      onClick={() => toggleExpanded(key)}
                                    >
                                      <ChevronDown
                                        size={12}
                                        className={cn(
                                          "transition-transform",
                                          expandedKeys.has(key) && "rotate-180",
                                        )}
                                      />
                                    </Button>
                                  )}
                                  {(!open || c.nextStepLabel == null) && (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      title={
                                        c.isSending
                                          ? "wait for the in-flight send to finish before stopping"
                                          : "stop cadence"
                                      }
                                      disabled={stop.isPending || c.isSending}
                                      onClick={() => openStopModal([c])}
                                    >
                                      <CircleStop size={12} />
                                    </Button>
                                  )}
                                </>
                              );
                            })()}
                          {/* Chevron for non-active rows with history. The active-status
                            block renders its own above. */}
                          {c.status !== "active" &&
                            (c.priorSteps.length > 0 || c.status === "stopped") &&
                            (() => {
                              return (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  title={
                                    expandedKeys.has(key)
                                      ? "collapse"
                                      : `view ${c.priorSteps.length} sent so far`
                                  }
                                  onClick={() => toggleExpanded(key)}
                                >
                                  <ChevronDown
                                    size={12}
                                    className={cn(
                                      "transition-transform",
                                      expandedKeys.has(key) && "rotate-180",
                                    )}
                                  />
                                </Button>
                              );
                            })()}
                          {c.prospectEmail && (
                            <Button
                              variant="ghost"
                              size="sm"
                              title="log outcome"
                              onClick={() =>
                                setOutcomeModal({
                                  email: c.prospectEmail as string,
                                  prospectName: c.prospectName,
                                  playName: c.playName,
                                })
                              }
                            >
                              <Trophy size={12} />
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {open && renderExpandedSheet()}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <Modal
        open={skipMailConfirmOpen}
        onClose={() => setSkipMailConfirmOpen(false)}
        title={`Skip the letter for ${mailWaiting.length} cadence${mailWaiting.length === 1 ? "" : "s"}`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSkipMailConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() =>
                skipMailBatch.mutate(
                  mailWaiting.map((c) => ({ prospectId: c.prospectId, playName: c.playName })),
                )
              }
              disabled={skipMailBatch.isPending || mailWaiting.length === 0}
              {...readOnly}
            >
              {skipMailBatch.isPending ? "Skipping…" : `Skip ${mailWaiting.length}`}
            </Button>
          </>
        }
      >
        <div className="text-[12px] text-ink-muted">
          Each cadence moves past the letter: on to its next email on the normal delay, or to
          completed when the letter was the last step. The skip is recorded as “letter skipped” in
          its history. A mailpiece already submitted to the printer is left alone; recover it in the
          mail review.
        </div>
      </Modal>

      <Modal
        open={awayConfirm != null}
        onClose={() => setAwayConfirm(null)}
        title="This person is away"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAwayConfirm(null)}>
              Wait
            </Button>
            <Button
              onClick={() => {
                if (!awayConfirm) return;
                sendNext.mutate({
                  prospectId: awayConfirm.prospectId,
                  playName: awayConfirm.playName,
                  step: awayConfirm.step,
                  confirmHold: true,
                });
                setAwayConfirm(null);
              }}
              disabled={sendNext.isPending}
              {...readOnly}
            >
              Send anyway
            </Button>
          </>
        }
      >
        <div className="text-[12px] text-ink-muted">
          Their out-of-office reply holds this step ({awayConfirm?.note}). The step goes out on its
          own once they are back; a batch send skips it until then.
        </div>
      </Modal>

      <Modal
        open={staleConfirm != null}
        onClose={() => setStaleConfirm(null)}
        title="This draft is stale"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                if (staleConfirm) {
                  previewNext.mutate({
                    prospectId: staleConfirm.prospectId,
                    playName: staleConfirm.playName,
                  });
                }
                setStaleConfirm(null);
              }}
              disabled={previewNext.isPending}
              {...readOnly}
            >
              Re-preview
            </Button>
            <Button
              onClick={() => {
                if (!staleConfirm) return;
                sendNext.mutate({
                  prospectId: staleConfirm.prospectId,
                  playName: staleConfirm.playName,
                  ...(staleConfirm.confirmHold ? { confirmHold: true } : {}),
                  ...(staleConfirm.confirmEmployer
                    ? { confirmEmployer: staleConfirm.confirmEmployer }
                    : {}),
                  step: staleConfirm.step,
                  confirmStale: true,
                });
                setStaleConfirm(null);
              }}
              disabled={sendNext.isPending}
              {...readOnly}
            >
              Send as written
            </Button>
          </>
        }
      >
        <div className="text-[12px] text-ink-muted">
          This step was drafted before the setup last changed (voice, offer settings, product brief,
          exclusions or learned preferences), so it may not follow them. Re-preview to draft it
          again under the current setup; a batch send skips it until then.
        </div>
      </Modal>

      <Modal
        open={employerConfirm != null}
        onClose={() => setEmployerConfirm(null)}
        title="Check where they work"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEmployerConfirm(null)}>
              Hold
            </Button>
            <Button
              onClick={() => {
                if (!employerConfirm) return;
                sendNext.mutate({
                  prospectId: employerConfirm.prospectId,
                  playName: employerConfirm.playName,
                  ...(employerConfirm.confirmHold ? { confirmHold: true } : {}),
                  ...(employerConfirm.confirmStale ? { confirmStale: true } : {}),
                  confirmEmployer: employerConfirm.employer,
                  step: employerConfirm.employer.step,
                });
                setEmployerConfirm(null);
              }}
              disabled={sendNext.isPending}
              {...readOnly}
            >
              Send anyway
            </Button>
          </>
        }
      >
        <div className="text-[12px] text-ink-muted">
          {masked ? "Their title names another employer than their company" : employerConfirm?.note}
          . The title may be old, or they may have moved. Send anyway covers this step only; the
          runner and a batch send skip them. If they have left, stop the sequence.
        </div>
      </Modal>

      <Modal
        open={bulkSendConfirmOpen}
        onClose={() => setBulkSendConfirmOpen(false)}
        title={`Send ${sendableRows.length} cadence step${sendableRows.length === 1 ? "" : "s"}`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setBulkSendConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() =>
                sendBatch.mutate(
                  sendableRows.map((c) => ({
                    prospectId: c.prospectId,
                    playName: c.playName,
                  })),
                )
              }
              disabled={sendBatch.isPending || sendableRows.length === 0}
              {...readOnly}
            >
              {sendBatch.isPending ? "Sending…" : `Send ${sendableRows.length}`}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {breakupSendableCount > 0 && (
            <div className="rounded border border-ink-rule bg-ink-surface/40 px-3 py-2 text-[12px] text-[color:var(--ink-spend-2)]">
              {breakupSendableCount === sendableRows.length
                ? "All selected steps are breakups — the final touch in their cadences. After this, no more emails will go to these prospects."
                : `${breakupSendableCount} of ${sendableRows.length} selected steps are breakups — the final touch in their cadences. After this, no more emails will go to those prospects.`}
            </div>
          )}
          {earlySendableCount > 0 && (
            <div className="rounded border border-ink-rule bg-ink-surface/40 px-3 py-2 text-[12px] text-ink-cream-2">
              {earlySendableCount === sendableRows.length
                ? "All selected steps are scheduled for a future date. Sending now fires them ahead of schedule; remaining cadence steps will recompute from today."
                : `${earlySendableCount} of ${sendableRows.length} selected steps are scheduled for a future date and will fire ahead of schedule.`}
            </div>
          )}
          <div className="ln-eyebrow text-[10px] text-ink-faint">
            Targets ({sendableRows.length})
          </div>
          <div className="max-h-72 overflow-auto rounded border border-ink-rule">
            <table className="w-full text-[11px]">
              <thead className="bg-ink-surface/30">
                <tr className="text-ink-faint">
                  <th className="px-2 py-1 text-left font-medium">To</th>
                  <th className="px-2 py-1 text-left font-medium">Play</th>
                  <th className="px-2 py-1 text-left font-medium">Subject</th>
                </tr>
              </thead>
              <tbody>
                {sendableRows.map((c) => (
                  <tr key={rowKey(c)} className="border-t border-ink-rule/40">
                    <td className="px-2 py-1 font-mono text-ink-cream-2">
                      {c.nextStepChannel === "linkedin" ? (
                        <>
                          <Pii kind="name">{c.prospectName ?? "(no name)"}</Pii> · LinkedIn
                        </>
                      ) : c.prospectEmail ? (
                        <Pii kind="email">{c.prospectEmail}</Pii>
                      ) : (
                        "(no email)"
                      )}
                    </td>
                    <td className="px-2 py-1 text-ink-cream-2">{c.playName}</td>
                    <td className="px-2 py-1 text-ink-cream-2">
                      {c.nextStepDraft?.subject ?? "(no subject)"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="ln-eyebrow text-[10px] text-ink-faint">
            Server processes serially; an email takes about 2 min. The UI refreshes every 15s and
            rows clear their preview as each completes.
          </div>
        </div>
      </Modal>

      <Modal
        open={linkedinReplyModal != null}
        onClose={closeLinkedinReplyModal}
        title={`Mark LinkedIn reply${linkedinReplyModal?.prospectName ? ` — ${mask("name", linkedinReplyModal.prospectName)}` : ""}`}
        footer={
          <>
            <Button variant="ghost" onClick={closeLinkedinReplyModal}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (linkedinReplyModal) {
                  markLinkedInReply.mutate({
                    prospectId: linkedinReplyModal.prospectId,
                    body: linkedinReplyBody,
                  });
                }
              }}
              disabled={markLinkedInReply.isPending}
              {...readOnly}
            >
              {markLinkedInReply.isPending ? "Recording…" : "Mark replied"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          <div className="text-[12px] text-ink-muted">
            This records a LinkedIn reply and stops every active or paused cadence for this
            prospect, email and LinkedIn. A send already in flight cannot be recalled and may still
            complete.
          </div>
          <label className="text-[12px] text-ink-muted" htmlFor="linkedin-reply-body">
            What they said (optional) — stored so a reply can be drafted from it later.
          </label>
          <textarea
            id="linkedin-reply-body"
            className="min-h-[96px] w-full rounded border border-line bg-surface p-2 text-[12px]"
            value={linkedinReplyBody}
            onChange={(e) => setLinkedinReplyBody(e.currentTarget.value)}
            placeholder="Paste their message…"
          />
        </div>
      </Modal>

      <Modal
        open={stopModal != null}
        onClose={closeStopModal}
        title={
          stopModal && stopModal.items.length > 1
            ? `Stop ${stopModal.items.length} cadences`
            : `Stop cadence${stopModal?.items[0]?.prospectName ? ` — ${mask("name", stopModal.items[0].prospectName)}` : ""}`
        }
        footer={
          <>
            <Button variant="ghost" disabled={stop.isPending} onClick={closeStopModal}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (!stopModal) return;
                stop.mutate({
                  items: stopModal.items,
                  input: {
                    reason: stopReason,
                    ...(stopNote.trim() ? { note: stopNote.trim() } : {}),
                  },
                });
              }}
              disabled={
                stop.isPending ||
                !stopModal?.items.length ||
                stopNote.trim().length > 500 ||
                (stopReason === "other" && !stopNote.trim())
              }
              {...readOnly}
            >
              {stop.isPending
                ? "Stopping…"
                : stopModal && stopModal.items.length > 1
                  ? `Stop ${stopModal.items.length} cadences`
                  : "Stop cadence"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <p className="m-0 text-[12px] text-ink-muted">
            {stopModal && stopModal.items.length > 1 ? (
              "Apply the same reason and note to these cadences."
            ) : (
              <>
                This stops only <code>{stopModal?.items[0]?.playName}</code>.
              </>
            )}{" "}
            Stopped prospects get no further outreach on any channel. Bad timing and Other may
            return through breakup-revive after 60–90 days; permanent reasons will not.
          </p>
          {stopModal && stopModal.items.length > 1 && (
            <ul className="max-h-32 overflow-y-auto space-y-1 text-[12px] text-ink-cream-2">
              {stopModal.items.map((item) => (
                <li key={rowKey(item)} className="flex justify-between gap-3">
                  <span>
                    {item.prospectName
                      ? mask("name", item.prospectName)
                      : `Prospect #${item.prospectId}`}
                  </span>
                  <span className="text-ink-muted">{item.playName}</span>
                </li>
              ))}
            </ul>
          )}
          {stopFailures.length > 0 && (
            <div role="alert" className="text-[12px] text-ink-blocked-2">
              <p className="mb-2">Only these unsuccessful stops remain. Retry them or close.</p>
              <ul className="space-y-1">
                {stopFailures.map(({ target, message }) => (
                  <li key={rowKey(target)}>
                    {target.prospectName
                      ? mask("name", target.prospectName)
                      : `Prospect #${target.prospectId}`}{" "}
                    · {target.playName}: {masked ? "Could not stop this cadence." : message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <fieldset className="flex flex-col gap-2">
            <legend className="ln-eyebrow mb-2">Reason</legend>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Stop reason">
              {(Object.entries(STOP_REASON_LABELS) as Array<[CadenceStopReason, string]>).map(
                ([value, label]) => (
                  <Button
                    key={value}
                    variant={stopReason === value ? "secondary" : "ghost"}
                    size="sm"
                    aria-pressed={stopReason === value}
                    disabled={stop.isPending}
                    onClick={() => setStopReason(value)}
                  >
                    {label}
                  </Button>
                ),
              )}
            </div>
          </fieldset>
          <Field
            label={stopReason === "other" ? "Notes (required)" : "Notes (optional)"}
            hint="Stored with each cadence for future context."
          >
            <Textarea
              value={stopNote}
              maxLength={500}
              disabled={stop.isPending}
              onChange={(e) => setStopNote(e.target.value)}
              placeholder="Why are you stopping?"
            />
          </Field>
          <div>
            <p className="mb-2 text-[12px] text-ink-muted">
              Quick rejection reasons — selects “not a fit”
            </p>
            <div className="flex flex-wrap gap-1">
              {REJECT_REASON_CHIPS.map((chip) => (
                <Button
                  key={chip}
                  variant="ghost"
                  size="sm"
                  disabled={stop.isPending || appendReason(stopNote, chip).length > 500}
                  onClick={() => {
                    setStopReason("not_a_fit");
                    setStopNote((current) => appendReason(current, chip));
                  }}
                >
                  {chip}
                </Button>
              ))}
            </div>
          </div>
        </div>
      </Modal>

      <Modal
        open={outcomeModal != null}
        onClose={() => setOutcomeModal(null)}
        title={`Log outcome${outcomeModal?.prospectName ? ` — ${mask("name", outcomeModal.prospectName)}` : ""}`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setOutcomeModal(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => logOutcome.mutate()}
              disabled={logOutcome.isPending}
              {...readOnly}
            >
              {logOutcome.isPending ? "Saving…" : "Save outcome"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="font-mono text-[12px] text-ink-muted">
            Prospect: <span className="text-ink-cream-2">{mask("email", outcomeModal?.email)}</span>
            <br />
            Play: <span className="text-ink-cream-2">{outcomeModal?.playName}</span>
          </div>
          <Field label="Outcome">
            <Select
              value={outcomeKind}
              onChange={(e) => setOutcomeKind(e.target.value as OutcomeRequest["outcome"])}
            >
              {DEAL_OUTCOMES.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </Select>
          </Field>
          {outcomeKind === "deal_won" && (
            <Field label="Amount (USD)">
              <Input
                type="number"
                value={outcomeAmount}
                onChange={(e) => setOutcomeAmount(e.target.value)}
                placeholder="5000"
              />
            </Field>
          )}
          <Field label="Notes (optional)">
            <Textarea
              rows={3}
              value={outcomeNotes}
              onChange={(e) => setOutcomeNotes(e.target.value)}
            />
          </Field>
        </div>
      </Modal>
    </div>
  );
}

function CadenceSummary({
  label,
  value,
  caption,
  tone = "neutral",
  onCaptionClick,
  captionTitle,
}: {
  label: string;
  value: number | string;
  caption?: string;
  tone?: "neutral" | "receipt" | "signal" | "spend" | "blocked";
  /** Makes the caption a button (the Active tile's "N overdue" opens that filter). */
  onCaptionClick?: () => void;
  captionTitle?: string;
}) {
  const captionColor =
    tone === "spend"
      ? "var(--ink-spend-2)"
      : tone === "receipt"
        ? "var(--ink-receipt-2)"
        : tone === "signal"
          ? "var(--ink-signal-2)"
          : tone === "blocked"
            ? "var(--ink-blocked-2)"
            : "var(--ink-faint)";
  return (
    <div className="px-5 py-4">
      <div className="ln-eyebrow">{label}</div>
      <div
        className="mt-1 truncate text-ink-cream ln-numeral"
        style={{ fontSize: 32, lineHeight: 1 }}
      >
        {value}
      </div>
      {caption &&
        (onCaptionClick ? (
          <button
            type="button"
            title={captionTitle}
            onClick={onCaptionClick}
            className="mt-2 block max-w-full truncate font-mono text-[11px] underline decoration-dotted underline-offset-2"
            style={{ color: captionColor }}
          >
            {caption}
          </button>
        ) : (
          <div className="mt-2 truncate font-mono text-[11px]" style={{ color: captionColor }}>
            {caption}
          </div>
        ))}
    </div>
  );
}

const EMPTY_COUNTS: CadenceCounts = {
  active: 0,
  replied: 0,
  breakup: 0,
  completed: 0,
  paused: 0,
  stopped: 0,
  inviteTimedOut: 0,
  bounced: 0,
  overdue: 0,
};
