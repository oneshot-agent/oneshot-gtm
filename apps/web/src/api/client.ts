import type {
  DomainQuoteRequest,
  DomainBuyRequest,
  DomainQuoteView,
  DomainPurchaseView,
} from "@oneshot-gtm/shared-types";
import type { OnboardingStatus } from "@oneshot-gtm/shared-types";
import type { RoleGroup, SizeBucket } from "@oneshot-gtm/shared-types";
import type {
  CallBrief,
  CallFollowupResponse,
  CallListResponse,
  CallOfferView,
  CallRecordView,
  CallScriptStyle,
  CallTechnique,
  CallTechniqueMeasureView,
  LiveCallsResponse,
  CallsMeResponse,
  LogCallRequest,
  MemberPhoneView,
  SaveCallFollowupRequest,
  StartCallRequest,
} from "@oneshot-gtm/shared-types";
import type { CodeAnswer, SourceRepoTestResult } from "@oneshot-gtm/shared-types";
import type { LinkedInMeasureView } from "@oneshot-gtm/shared-types";
import type { LinkedInReadsView, ReadProfileResult } from "@oneshot-gtm/shared-types";
import type { FindPhonesPreview } from "@oneshot-gtm/shared-types";
import type {
  LinkedInFriendDraftView,
  LinkedInFriendSendView,
  LinkedInFriendView,
  LinkedInInviteQuotaView,
  LinkedInTemplateStep,
  LinkedInTouchedImportView,
  LinkedInTouchedView,
} from "@oneshot-gtm/shared-types";
import type {
  RepliesResult,
  UnmatchedRepliesResult,
  ReplyLearningStatus,
  ReplyLearningUpdate,
  ReplyDraftSet,
  ReplyGenerateResult,
  ReplyThread,
  ReplyStateRequest,
  ReplyVariant,
  ReplySendState,
} from "@oneshot-gtm/shared-types";
import type { InboxArchiveRequest, InboxArchiveResult } from "@oneshot-gtm/shared-types";
import type {
  AddProspectResult,
  QueueDossierView,
  QueueRowView,
  PersonView,
  BusinessMailAddress,
  CadenceOfferView,
  CadenceSequenceView,
  CadencesResult,
  CadenceStopReason,
  CadenceView,
  CalendarPickerEntry,
  CancelRunResponse,
  ConfirmMeetingMatchRequest,
  DismissMeetingMatchRequest,
  DoctorCheck,
  DrainRequest,
  DrainResult,
  EventsByPlay,
  HomeMetrics,
  InboxDraftReplyRequest,
  InboxDraftReplyResult,
  InboxResult,
  LinkedInReplyResult,
  InboxSaveDraftRequest,
  InboxSaveDraftResult,
  InboxSendReplyRequest,
  InboxSendReplyResult,
  InboxSteerRequest,
  InboxSteerResult,
  DraftVersionView,
  LastDraft,
  MoveQueueRowResult,
  LogMeetingOutcomeRequest,
  MeetingsResult,
  NavSummary,
  Audience,
  AudienceMeasureView,
  NamedOffer,
  OfferMeasureView,
  OutcomeByPlay,
  OutcomeRequest,
  PackApplyResult,
  PackView,
  PlayDescriptor,
  ProspectSearchResponse,
  QueueRowDetail,
  WorkspaceInfo,
  CurrentMember,
  MembersView,
  WorkspaceCreateResult,
  DomainActionResult,
  DomainPoolView,
  QueueListResponse,
  QueueOrder,
  QueueShow,
  QueueStatusView,
  DeriveBriefResult,
  DeriveIcpResult,
  ReceiptDetail,
  ReceiptView,
  RocsGoalView,
  RunRecord,
  RunTriggerResult,
  SenderIdentityView,
  LlmProvider,
  LlmReasoningEffort,
  SetupRequest,
  SmartleadAccountView,
  SpendByPlay,
  SpendSeries,
  FunnelView,
  TriggerView,
  IcpProposalDecisionResult,
  IcpProposalsResult,
  AngleSuggestionResult,
  DecisionReason,
  LearningDecisionResult,
  LearningGuidanceResult,
  LearningKind,
  LearningProposalsResult,
} from "@oneshot-gtm/shared-types";
import { matchesProspectMetrics } from "@oneshot-gtm/shared-types";
import { demoGet, demoWrite, IS_DEMO } from "./demo.ts";
import {
  applyProspectFilters,
  toApiQuery,
  type ProspectsSearch,
} from "../lib/prospects-helpers.ts";
import { DEMO_QUEUE_LIMIT, demoQueuePage } from "../lib/queue-helpers.ts";

const BASE = "/api";

/*
 * Demo mode swaps the transport and nothing else.
 *
 * Every read in this file goes through getJson and every write through
 * postJson, so these two branches are the entire seam: the api object below,
 * every mutation site behind it and every route stay untouched. That is
 * why the seam is worth keeping narrow.
 */
/**
 * Error message for a non-2xx response: the server's `{ error }` string when
 * the body carries one (every 4xx we emit does: e.g. the /setup 400s that a
 * section form shows inline), else `status statusText: fallback`.
 */
async function errorMessage(res: Response, fallback: string): Promise<string> {
  let message = `${res.status} ${res.statusText}: ${fallback}`;
  try {
    const text = await res.text();
    if (text) {
      const body = JSON.parse(text) as { error?: unknown; requestId?: unknown; code?: unknown };
      if (typeof body.error === "string" && body.error) message = body.error;
      else message = `${res.status} ${res.statusText}: ${text.slice(0, 200)}`;
      if (typeof body.code === "string") message += ` (${body.code})`;
      if (typeof body.requestId === "string") message += ` · request ${body.requestId}`;
    }
  } catch {
    // body absent, empty, or not JSON. Keep the fallback message
  }
  return message;
}

export async function getJson<T>(path: string, init?: { signal?: AbortSignal }): Promise<T> {
  if (IS_DEMO) return demoGet<T>(path);
  const res = await fetch(BASE + path, init);
  if (!res.ok) throw new Error(await errorMessage(res, path));
  return (await res.json()) as T;
}

/** A Replies read waits for the one before it (`refreshReplies`), so none may hang. */
const repliesRead = () => ({ signal: AbortSignal.timeout(60_000) });

/** A refused request, with the fields the server sent beside its `error`. */
export class ApiError extends Error {
  readonly body: Record<string, unknown>;
  constructor(message: string, body: Record<string, unknown>) {
    super(message);
    this.body = body;
  }
}

/** The step and the title-at-company pair confirmed for one send. */
export interface EmployerConfirmation {
  step: number;
  key: string;
}

export async function postJson<T>(
  path: string,
  body: unknown,
  method: "POST" | "PUT" = "POST",
): Promise<T> {
  if (IS_DEMO) demoWrite(path);
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const fields = (await res
      .clone()
      .json()
      .catch(() => null)) as Record<string, unknown> | null;
    throw new ApiError(await errorMessage(res, path), fields ?? {});
  }
  return (await res.json()) as T;
}

/** A DELETE; refused in demo mode like any other write. The body is read when there is one. */
export async function deleteJson<T>(path: string): Promise<T | null> {
  if (IS_DEMO) demoWrite(path);
  const res = await fetch(BASE + path, { method: "DELETE" });
  if (!res.ok) throw new Error(await errorMessage(res, path));
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : null;
}

export interface LinkedInSessionOutcome {
  ok: boolean;
  loggedIn: boolean;
  name: string | null;
  profileId: string;
  costUsd: number;
  /** Why the session is not usable, when it is not. */
  reason: string | null;
  checkedAt: string;
}

/** A single-use LinkedIn sign-in link: opens once, stops opening at `setupUrlExpiresAt`. */
export interface LinkedInLoginLink {
  ok: boolean;
  profileId: string;
  setupUrl: string;
  setupUrlExpiresAt: string | null;
  status: string;
  expiresAt: string | null;
}

/** The dialler's settings as /api/setup reports them. */
export interface CallsSettingsView {
  enabled: boolean;
  /** Where the call step goes in new email cadences; null = Calls page only. */
  cadenceStep: { position: number; delayDays: number; holdDays?: number } | null;
  window: { start: string; end: string; weekdays?: boolean };
  /**
   * OneShot rings the member's own phone (verified per wallet and member, see
   * `api.callsMe`). Null = tel: links only.
   */
  bridge: {
    provider: "oneshot";
    record?: "ask" | "always" | boolean;
    maxMinutes?: number;
  } | null;
  scriptStyle?: CallScriptStyle;
  scriptArms?: CallTechnique[];
  /** Set when a row with a phone starts as a first call; absent, every row starts with the email. */
  firstTouch?: "call";
}

export const api = {
  onboarding: () => getJson<OnboardingStatus>("/onboarding"),
  deferOnboarding: () => postJson<OnboardingStatus>("/onboarding/defer", {}),
  verifyOnboardingAI: () => postJson<OnboardingStatus>("/onboarding/verify-ai", {}),
  home: () => getJson<HomeMetrics>("/home"),
  navSummary: () => getJson<NavSummary>("/nav-summary"),
  cadences: (opts: { all?: boolean; sinceRun?: number } = {}) => {
    const qs: string[] = [];
    if (opts.all) qs.push("all=1");
    if (opts.sinceRun != null) qs.push(`sinceRun=${opts.sinceRun}`);
    return getJson<CadencesResult>(`/cadences${qs.length > 0 ? `?${qs.join("&")}` : ""}`);
  },
  run: (id: number) => getJson<RunRecord>(`/runs/${id}`),
  cancelRun: (id: number, reason?: string) =>
    postJson<CancelRunResponse>(`/run/${id}/cancel`, reason ? { reason } : {}),
  cadenceForProspect: (id: number) => getJson<{ cadences: CadenceView[] }>(`/cadences/${id}`),
  stopCadence: (
    id: number,
    playName: string,
    input: { reason: CadenceStopReason; note?: string },
  ) =>
    postJson<{ stopped: number }>(
      `/cadences/${id}/stop?play=${encodeURIComponent(playName)}`,
      input,
    ),
  /** Skip a cadence's pending letter and continue with its next step (#611). */
  skipCadenceMail: (id: number, playName: string) =>
    postJson<{
      ok: boolean;
      currentStep: number;
      status: string;
      nextStepChannel: string | null;
    }>(`/cadences/${id}/skip-mail?play=${encodeURIComponent(playName)}`, {}),
  skipCadenceMailBatch: (items: Array<{ prospectId: number; playName: string }>) =>
    postJson<{
      results: Array<{ prospectId: number; playName: string; ok: boolean; error?: string }>;
      skipped: number;
      failed: number;
    }>(`/cadences/skip-mail-batch`, { items }),
  markLinkedInReply: (id: number, body?: string) =>
    postJson<LinkedInReplyResult>(
      `/prospects/${id}/linkedin-reply`,
      body?.trim() ? { body: body.trim() } : {},
    ),
  previewCadenceNext: (id: number, playName: string, rotateAngle = false) =>
    postJson<
      | {
          waiting?: undefined;
          skipped?: undefined;
          subject: string;
          body: string;
          flags: string[];
          draftedAt: string;
          stepLabel: string | null;
          isBreakup: boolean;
        }
      | { waiting: true; skipped?: undefined; since: string; message: string }
      | { skipped: true; waiting?: undefined; message: string }
    >(
      `/cadences/${id}/preview-next?play=${encodeURIComponent(playName)}`,
      rotateAngle ? { rotateAngle: true } : {},
    ),
  // Change the offer a cadence's follow-ups restate: same body as setQueueOffer.
  // The stored preview is dropped; the caller redrafts it around the new offer.
  setCadenceOffer: (
    id: number,
    playName: string,
    body:
      | { offer: string; steps?: string; return?: string }
      | { regenerate: true }
      | { select: number }
      | { approveWeak: true },
  ) =>
    postJson<{ offer: CadenceOfferView; previewDiscarded: boolean }>(
      `/cadences/${id}/offer?play=${encodeURIComponent(playName)}`,
      body,
    ),
  sendCadenceNext: (
    id: number,
    playName: string,
    confirmHold = false,
    confirmStale = false,
    confirmEmployer?: EmployerConfirmation,
  ) =>
    postJson<{ accepted: true }>(`/cadences/${id}/send-next?play=${encodeURIComponent(playName)}`, {
      ...(confirmHold ? { confirmHold: true } : {}),
      ...(confirmStale ? { confirmStale: true } : {}),
      ...(confirmEmployer ? { confirmEmployer } : {}),
    }),
  previewCadenceBatch: (items: Array<{ prospectId: number; playName: string }>) =>
    postJson<{
      results: Array<{
        prospectId: number;
        playName: string;
        ok: boolean;
        preview?: { subject: string; body: string; flags: string[]; draftedAt: string };
        error?: string;
        /** A connection request not drafted: today's invites ran out before it. */
        heldBack?: boolean;
      }>;
    }>(`/cadences/preview-batch`, { items }),
  sendCadenceBatch: (items: Array<{ prospectId: number; playName: string }>) =>
    postJson<{
      accepted: number;
      skipped?: Array<{ prospectId: number; playName: string; reason: string }>;
    }>(`/cadences/send-batch`, { items }),
  receipts: (opts?: { play?: string; sinceDays?: number; limit?: number }) => {
    const q = new URLSearchParams();
    if (opts?.play) q.set("play", opts.play);
    if (opts?.sinceDays != null) q.set("sinceDays", String(opts.sinceDays));
    if (opts?.limit != null) q.set("limit", String(opts.limit));
    const qs = q.toString();
    return getJson<{ receipts: ReceiptView[] }>(`/receipts${qs ? `?${qs}` : ""}`);
  },
  replies: () => getJson<RepliesResult>("/replies", repliesRead()),
  unmatchedReplies: () => getJson<UnmatchedRepliesResult>("/replies/unmatched", repliesRead()),
  replyThread: (key: string) =>
    getJson<ReplyThread>(`/replies/thread?key=${encodeURIComponent(key)}`, repliesRead()),
  replyLearning: () => getJson<ReplyLearningStatus>("/replies/learning"),
  updateReplyLearning: (change: ReplyLearningUpdate) =>
    postJson<ReplyLearningStatus>("/replies/learning", change),
  replyState: (request: ReplyStateRequest) => postJson<ReplyThread>("/replies/state", request),
  saveReplyOptions: (key: string, drafts: ReplyDraftSet, expectedRevision: number | null) =>
    postJson<ReplyDraftSet>("/replies/drafts", { key, drafts, expectedRevision }),
  generateReplyOptions: (key: string, force = false, steer = "") =>
    postJson<ReplyGenerateResult>("/replies/generate", { key, force, steer }),
  improveReplyOption: (key: string, variant: ReplyVariant, text: string, feedback: string) =>
    postJson<{ text: string; improvementId?: string }>("/replies/improve", {
      key,
      variant,
      text,
      feedback,
    }),
  sendReplyOption: (key: string, sendId: string, revision: number) =>
    postJson<ReplySendState>("/replies/send", { key, sendId, revision }),
  checkReplySend: (key: string) => postJson<ReplySendState>("/replies/send", { key, check: true }),
  linkedinAction: (request: { action: string; accountKey?: string; intentId?: string }) =>
    postJson<{
      url?: string;
      intent_id?: string;
      status?: string;
      failure_reason?: string;
      upstreamDeleted?: boolean;
    }>("/replies/linkedin", request),
  replyProspects: (q: string) =>
    getJson<{
      prospects: Array<{ workspace: string; id: number; name: string; email: string | null }>;
    }>(`/replies/prospects?q=${encodeURIComponent(q)}`),
  assignReply: (key: string, workspace: string, prospectId: number) =>
    postJson<{ ok: boolean }>("/replies/assign", { key, workspace, prospectId }),
  inbox: () => getJson<InboxResult>("/inbox"),
  mailboxState: (req: import("@oneshot-gtm/shared-types").MailboxStateRequest) =>
    postJson<{ ok: boolean }>("/inbox/thread-state", req),
  mailboxMatch: (threadKey: string, email: string) =>
    postJson<{ ok: boolean }>("/inbox/thread-match", { threadKey, email }),
  mailboxHistory: (threadKey: string) =>
    postJson<{ ok: boolean }>("/inbox/thread-history", { threadKey }),
  mailboxRefresh: () =>
    postJson<Pick<InboxResult, "mailboxThreads" | "mailboxes">>("/inbox/mailbox-refresh", {}),
  mailboxConnect: (req: import("@oneshot-gtm/shared-types").MailboxConnectionRequest) =>
    postJson<{ ok: boolean }>("/inbox/mailbox-connect", req),
  archiveInboxConversation: (req: InboxArchiveRequest) =>
    postJson<InboxArchiveResult>("/inbox/archive", req),
  draftInboxReply: (req: InboxDraftReplyRequest) =>
    postJson<InboxDraftReplyResult>("/inbox/draft-reply", req),
  saveInboxDraft: (req: InboxSaveDraftRequest) =>
    postJson<InboxSaveDraftResult>("/inbox/draft", req),
  sendInboxReply: (req: InboxSendReplyRequest) =>
    postJson<InboxSendReplyResult>("/inbox/reply", req),
  steerInboxReply: (req: InboxSteerRequest) => postJson<InboxSteerResult>("/inbox/steer", req),
  receipt: (id: number) => getJson<{ receipt: ReceiptDetail }>(`/receipts/${id}`),
  plays: () => getJson<{ plays: PlayDescriptor[] }>("/plays"),
  // Timing only (cumulative days from send); null resets to code defaults. Step structure is fixed.
  setDirectMail: (
    name: string,
    directMail: { position: number; delayDays: number; mode?: "automatic" | "always" } | null,
  ) => postJson<{ ok: boolean }>(`/plays/${name}/cadence`, { directMail }),
  setCadence: (name: string, days: number[] | null) =>
    postJson<{ ok: boolean }>(`/plays/${name}/cadence`, { days }),
  measureCac: (sinceDays?: number) =>
    getJson<{ spend: SpendByPlay[]; events: EventsByPlay[] }>(
      `/measure/cac${sinceDays != null ? `?sinceDays=${sinceDays}` : ""}`,
    ),
  measureRocs: (sinceDays?: number) =>
    getJson<{ spend: SpendByPlay[]; events: EventsByPlay[]; outcomes: OutcomeByPlay[] }>(
      `/measure/rocs${sinceDays != null ? `?sinceDays=${sinceDays}` : ""}`,
    ),
  rocsByGoal: (sinceDays?: number) =>
    getJson<{ goals: RocsGoalView[] }>(
      `/measure/rocs-by-goal${sinceDays != null ? `?sinceDays=${sinceDays}` : ""}`,
    ),
  measureLinkedIn: (opts: { sinceDays?: number; play?: string; stepKind?: string } = {}) => {
    const q = new URLSearchParams();
    if (opts.sinceDays != null) q.set("sinceDays", String(opts.sinceDays));
    if (opts.play) q.set("play", opts.play);
    if (opts.stepKind) q.set("stepKind", opts.stepKind);
    const qs = q.toString();
    return getJson<LinkedInMeasureView>(`/measure/linkedin${qs ? `?${qs}` : ""}`);
  },
  measureCalls: (opts: { sinceDays?: number; play?: string } = {}) => {
    const q = new URLSearchParams();
    if (opts.sinceDays != null) q.set("sinceDays", String(opts.sinceDays));
    if (opts.play) q.set("play", opts.play);
    const qs = q.toString();
    return getJson<CallTechniqueMeasureView>(`/measure/calls${qs ? `?${qs}` : ""}`);
  },
  measureOffers: (sinceDays?: number) =>
    getJson<OfferMeasureView>(
      `/measure/offers${sinceDays != null ? `?sinceDays=${sinceDays}` : ""}`,
    ),
  measureAudiences: (sinceDays?: number) =>
    getJson<AudienceMeasureView>(
      `/measure/audiences${sinceDays != null ? `?sinceDays=${sinceDays}` : ""}`,
    ),
  measureSpendSeries: (sinceDays?: number) =>
    getJson<SpendSeries>(
      `/measure/spend-series${sinceDays != null ? `?sinceDays=${sinceDays}` : ""}`,
    ),
  measureFunnel: (days: number) => getJson<FunnelView>(`/measure/funnel?days=${days}`),
  recordOutcome: (req: OutcomeRequest) => postJson<{ id: number }>("/measure/outcome", req),
  doctor: () => getJson<{ checks: DoctorCheck[] }>("/doctor"),
  // Same checks, but the wallet balance is re-read instead of served from
  // the day-old cache. The masthead pill's refresh control after a top-up.
  // The vendored demo has a fixture for /doctor only; there a "refresh" is
  // just the same read again, never a 404 on an uncaptured query variant.
  doctorRefreshBalance: () =>
    getJson<{ checks: DoctorCheck[] }>(IS_DEMO ? "/doctor" : "/doctor?refresh=1"),
  // Who this browser is signed in as: the owner on the host machine, or the
  // member Tailscale named.
  me: () => getJson<CurrentMember>("/me"),
  members: () => getJson<MembersView>("/members"),
  addMember: (email: string) => postJson<{ ok: boolean }>("/members", { email }),
  removeMember: (email: string) => postJson<{ ok: boolean }>("/members/remove", { email }),
  setMemberRole: (email: string, role: CurrentMember["role"]) =>
    postJson<{ ok: boolean }>("/members/role", { email, role }),
  workspace: () => getJson<WorkspaceInfo>("/workspace"),
  // The roster for a caller with a deadline: aborting `signal` ends a stalled request.
  workspaceWithin: (signal: AbortSignal) => getJson<WorkspaceInfo>("/workspace", { signal }),
  workspaceCreate: (name: string) => postJson<WorkspaceCreateResult>("/workspaces", { name }),
  workspaceLaunch: (name: string) =>
    postJson<{ status: "starting" | "already-running"; port: number }>("/workspace/launch", {
      name,
    }),
  quoteDomain: (input: DomainQuoteRequest) => postJson<DomainQuoteView>("/domains/quote", input),
  buyDomain: (input: DomainBuyRequest) => postJson<DomainPurchaseView>("/domains/buy", input),
  resumeDomain: (domain: string) => postJson<DomainActionResult>("/domains/resume", { domain }),
  pauseDomain: (domain: string) => postJson<DomainActionResult>("/domains/pause", { domain }),
  // POST so a just-pasted (not yet saved) key rides the body, never a URL.
  smartleadAccounts: (apiKey?: string) =>
    postJson<{ accounts: SmartleadAccountView[] }>(
      "/smartlead/accounts",
      apiKey?.trim() ? { apiKey: apiKey.trim() } : {},
    ),
  setupStatus: () =>
    getJson<{
      identities: SenderIdentityView[];
      provisionedDomains: DomainPoolView[];
      cfg: {
        founderName: string | null;
        founderEmail: string | null;
        productOneLiner: string | null;
        productDomain: string | null;
        sendingDomain: string | null;
        emailProvider: "oneshot" | "gmail";
        icpOneLiner: string | null;
        countries?: { first?: string[]; skip?: string[] };
        founderCredentials: string | null;
        productPortfolio: string | null;
        partners: string | null;
        founderCohort: string | null;
        founderAdmission: string | null;
        pilotOffer?: string | null;
        commitment?: string | null;
        productBrief: string | null;
        sourceRepo?: { url?: string; path?: string; ref?: string };
        codeAnswerDisclosure?: string;
        founderVoice?: string | null;
        mobileSignature: boolean;
        dailySpendCeilingUsd: number | null;
        llmProvider: LlmProvider;
        llmModel: string;
        /** The proxy origin; absent until a proxy is set up. */
        llmBaseUrl?: string | null;
        llmFallback?: { provider: LlmProvider; model: string } | null;
        llmReasoningEffort?: LlmReasoningEffort;
        telemetryEnabled: boolean;
        walletMode: "cdp" | "private-key";
        slackWebhookUrl: string | null;
        // Optional: older servers / the demo fixture may omit them; the
        // server has always returned them (publicCfg spreads the whole cfg).
        queueReviewOrder?: "ranked" | "newest";
        phoneOnApprove?: boolean;
        replyClassifier?: {
          engine: "llm" | "decisions";
          model?: string;
          minConfidence?: number;
        };
        offerJudge?: {
          engine: "llm" | "decisions";
          model?: string;
          minConfidence?: number;
        };
        /** The named offers an audience can be given; absent when there are none. */
        offers?: NamedOffer[];
        audiences?: Audience[];
        offerWriter?: {
          rounds?: number;
          fallbackModel?: string;
          fallbackOnWeak?: boolean;
        } | null;
        timezone?: string | null;
        calendarIdentityId?: string | null;
        calendarId?: string;
        linkedinBrowserProfileId?: string | null;
        linkedinPendingProfileId?: string | null;
        linkedinSessionCheckedAt?: string | null;
        linkedinSessionName?: string | null;
        linkedinSessionInvalidAt?: string | null;
        linkedinReadsPerDay?: number;
        linkedin?: {
          accountKey?: string;
          invitesPerDay?: number;
          writer?: "template" | "model" | "model-last";
          templates?: Partial<Record<LinkedInTemplateStep, string>>;
        };
        calls?: Partial<CallsSettingsView>;
      };
      /** The dialler's settings with defaults filled in; absent on older servers. */
      calls?: CallsSettingsView;
      secretsPath: string;
      sources: Record<string, "env" | "file" | null>;
      // Optional: older servers and the demo fixture predate it; the card
      // then keeps the browser-session flow.
      linkedinReads?: LinkedInReadsView;
    }>("/setup"),
  /**
   * The provisioned OneShot domain pool alone. Off the /setup critical path:
   * the platform's listDomains has been seen taking 60-80s, so the status
   * call above carries only a ~2.5s best-effort copy and the sender picker
   * refines it from this route.
   */
  refreshSetupDomains: () =>
    getJson<{ provisionedDomains: DomainPoolView[] }>(
      IS_DEMO ? "/setup/domains" : "/setup/domains?refresh=1",
    ),
  setupDomains: () => getJson<{ provisionedDomains: DomainPoolView[] }>("/setup/domains"),
  // `warnings`: saved, but worth a look (a LinkedIn template that can run
  // past its step's limit once filled).
  setup: (req: SetupRequest) => postJson<{ ok: boolean; warnings?: string[] }>("/setup", req),
  // The models a proxy serves. POST so a just-pasted key rides the body, never a URL;
  // a value left out falls back to the saved one.
  llmModels: (body: { baseUrl?: string; key?: string }) =>
    postJson<{ models: string[] }>("/setup/llm-models", body),
  setupCalendars: (identityId: string) =>
    getJson<{ calendars: CalendarPickerEntry[] }>(
      `/setup/calendars?identityId=${encodeURIComponent(identityId)}`,
    ),
  deriveIcp: (domain: string) => postJson<DeriveIcpResult>("/setup/derive-icp", { domain }),
  deriveBrief: (urls: string[]) => postJson<DeriveBriefResult>("/setup/derive-brief", { urls }),
  testSourceRepo: (repo: { url?: string; path?: string; ref?: string }) =>
    postJson<SourceRepoTestResult>("/setup/source-repo/test", repo),
  /**
   * Connect LinkedIn for live profile reads. Two ways in: import the stored
   * li_at cookie into a fresh OneShot browser profile, or open a hosted
   * browser on the login page behind a single-use sign-in link (a
   * credential: shown to the founder, never logged). The founder presses
   * Done on that page; the state poll sees `completedAt`, then finish
   * verifies. `newLinkedInLoginLink` replaces a link that expired or was used.
   */
  connectLinkedInSession: () => postJson<LinkedInSessionOutcome>("/setup/linkedin-session", {}),
  startLinkedInLogin: () => postJson<LinkedInLoginLink>("/setup/linkedin-login/start", {}),
  newLinkedInLoginLink: () => postJson<LinkedInLoginLink>("/setup/linkedin-login/link", {}),
  finishLinkedInLogin: () => postJson<LinkedInSessionOutcome>("/setup/linkedin-login/finish", {}),
  cancelLinkedInLogin: () =>
    postJson<{ ok: boolean; cancelled: boolean }>("/setup/linkedin-login/cancel", {}),
  linkedinLoginState: () =>
    getJson<
      | { ok: boolean; pending: false }
      | {
          ok: boolean;
          pending: true;
          profileId: string;
          status: string;
          completedAt: string | null;
          /** A check already ran for this Done (on any page); only "Check sign-in" runs another. */
          checked: boolean;
          expiresAt: string | null;
        }
    >("/setup/linkedin-login/state"),
  meetings: () => getJson<MeetingsResult>("/meetings"),
  // The dialler: who to call, the brief to read, and the outcome the founder logs.
  calls: async (filter: { role?: RoleGroup; size?: SizeBucket } = {}) => {
    // The demo has one capture of the page: its filter is cut from that here.
    if (IS_DEMO) {
      const doc = await getJson<CallListResponse>("/calls");
      const keep = (r: CallListResponse["list"][number]) =>
        matchesProspectMetrics(filter, r.title, { staff: r.staff, sites: r.sites });
      return {
        ...doc,
        due: doc.due.filter(keep),
        ...(doc.first ? { first: doc.first.filter(keep) } : {}),
        list: doc.list.filter(keep),
      };
    }
    const q = new URLSearchParams();
    if (filter.role) q.set("role", filter.role);
    if (filter.size) q.set("size", filter.size);
    const qs = q.toString();
    return getJson<CallListResponse>(qs ? `/calls?${qs}` : "/calls");
  },
  callBrief: (
    prospectId: number,
    opts: { playName?: string | null; regenerate?: boolean; technique?: CallTechnique } = {},
  ) => {
    if (IS_DEMO && !opts.regenerate && !opts.technique) {
      const q = new URLSearchParams({ prospectId: String(prospectId) });
      if (opts.playName) q.set("playName", opts.playName);
      return demoGet<{ brief: CallBrief }>(`/calls/brief?${q}`);
    }
    return postJson<{ brief: CallBrief }>("/calls/brief", {
      prospectId,
      ...(opts.playName ? { playName: opts.playName } : {}),
      ...(opts.regenerate ? { regenerate: true } : {}),
      ...(opts.technique ? { technique: opts.technique } : {}),
    });
  },
  // The offer a call would be made with, the others written for them, and which route changes it.
  callOffer: (prospectId: number, playName?: string | null) =>
    IS_DEMO
      ? Promise.resolve<{ offer: CallOfferView | null }>({ offer: null })
      : getJson<{ offer: CallOfferView | null }>(
          `/prospects/${prospectId}/call-offer${playName ? `?play=${encodeURIComponent(playName)}` : ""}`,
        ),
  logCall: (prospectId: number, req: LogCallRequest) =>
    postJson<{ call: CallRecordView }>(`/prospects/${prospectId}/call`, req),
  prospectCalls: (prospectId: number) =>
    getJson<{ calls: CallRecordView[] }>(`/prospects/${prospectId}/calls`),
  // Bridged calls: this member's own phone rings first, then the prospect's.
  callsMe: () => getJson<CallsMeResponse>("/calls/me"),
  verifyPhone: (phone: string) => postJson<MemberPhoneView>("/calls/me/phone", { phone }),
  checkPhone: () => postJson<MemberPhoneView>("/calls/me/phone/check", {}),
  removePhone: () => deleteJson<MemberPhoneView>("/calls/me/phone"),
  startCall: (req: StartCallRequest) => postJson<CallRecordView>("/calls/start", req),
  call: (id: number) => getJson<CallRecordView>(`/calls/${id}`),
  /**
   * The live bar: every call in flight in this workspace, plus your own ended
   * ones still waiting on an outcome. Reading it moves your own calls on. The
   * demo has no live calls, so it reads as off there.
   */
  callsLive: (): Promise<LiveCallsResponse> =>
    IS_DEMO
      ? Promise.resolve({ enabled: false, record: false, calls: [] })
      : getJson<LiveCallsResponse>("/calls/live"),
  hangUpCall: (id: number) => postJson<CallRecordView>(`/calls/${id}/hangup`, {}),
  /** Record the connected call from now, or resume it after Stop recording. */
  recordCall: (id: number) => postJson<CallRecordView>(`/calls/${id}/record`, {}),
  /** Stop recording a connected call; `recordCall` resumes it. */
  stopRecording: (id: number) => postJson<CallRecordView>(`/calls/${id}/stop-recording`, {}),
  /** The prospect declined recording: delete it and its transcript. */
  discardRecording: (id: number) => postJson<CallRecordView>(`/calls/${id}/discard-recording`, {}),
  /** The follow-up email of a logged call: read, draft (or regenerate `revision`), edit, send. */
  callFollowup: (id: number) => getJson<CallFollowupResponse>(`/calls/${id}/followup`),
  draftCallFollowup: (id: number, revision?: number) =>
    postJson<CallFollowupResponse>(`/calls/${id}/followup`, revision ? { revision } : {}),
  saveCallFollowup: (id: number, req: SaveCallFollowupRequest) =>
    postJson<CallFollowupResponse>(`/calls/${id}/followup`, req, "PUT"),
  sendCallFollowup: (id: number, revision: number, acknowledgeUnconfirmed = false) =>
    postJson<CallFollowupResponse>(`/calls/${id}/followup/send`, {
      revision,
      ...(acknowledgeUnconfirmed ? { acknowledgeUnconfirmed } : {}),
    }),
  logMeetingOutcome: (req: LogMeetingOutcomeRequest) =>
    postJson<{ ok: boolean }>("/meetings/outcome", req),
  confirmMeetingMatch: (req: ConfirmMeetingMatchRequest) =>
    postJson<{ ok: boolean }>("/meetings/confirm", req),
  dismissMeetingMatch: (req: DismissMeetingMatchRequest) =>
    postJson<{ ok: boolean }>("/meetings/dismiss", req),
  // Manual add-prospect from a LinkedIn/X URL. Returns 202 immediately; the
  // researched + drafted row appears on /queue when the background job finishes.
  addProspect: (url: string, email?: string, businessAddress?: BusinessMailAddress) =>
    postJson<AddProspectResult>("/prospects/add", {
      url,
      ...(email ? { email } : {}),
      ...(businessAddress ? { businessAddress } : {}),
    }),
  linkedInInvites: () => getJson<LinkedInInviteQuotaView>("/linkedin/invites"),
  linkedInFriend: (prospectId: number) =>
    getJson<LinkedInFriendView>(`/prospects/${prospectId}/linkedin-friend`),
  linkedInFriendDraft: (prospectId: number) =>
    postJson<LinkedInFriendDraftView>(`/prospects/${prospectId}/linkedin-friend/draft`, {}),
  linkedInFriendSend: (prospectId: number, note: string) =>
    postJson<LinkedInFriendSendView>(`/prospects/${prospectId}/linkedin-friend/send`, { note }),
  linkedInTouched: () => getJson<LinkedInTouchedView>("/linkedin/touched"),
  importLinkedInTouched: (content: string) =>
    postJson<LinkedInTouchedImportView>("/linkedin/touched", { content }),
  queue: (opts?: {
    forRun?: boolean;
    play?: string;
    status?: QueueStatusView;
    /** With `status: "pending"`: leave out (`exclude`) or list only (`only`) rows with no strong offer. */
    offerSkip?: "only" | "exclude";
    limit?: number;
    /** Rows to skip: the next page of the same filters. */
    offset?: number;
    /** Order override; omit to use the configured default. */
    order?: QueueOrder;
    /** The Show filter, applied before the page is cut. */
    show?: QueueShow;
    channel?: "email" | "linkedin";
    /** Role group and company size, applied before the page is cut. */
    role?: RoleGroup;
    size?: SizeBucket;
    /** Explicit row pick. The "drain selected" path. */
    ids?: number[];
  }) => {
    // The demo holds one captured document per status/order/play view; a
    // page, Show or Channel filter of it is cut from that document here, as
    // the prospects browse is, so no combination needs a capture of its own.
    if (IS_DEMO && !opts?.forRun && opts?.ids == null) {
      const { show, channel, role, size, offset, limit, ...view } = opts ?? {};
      const q = new URLSearchParams();
      if (view.play) q.set("play", view.play);
      if (view.status) q.set("status", view.status);
      if (view.offerSkip) q.set("offerSkip", view.offerSkip);
      q.set("limit", String(DEMO_QUEUE_LIMIT));
      if (view.order) q.set("order", view.order);
      return demoGet<QueueListResponse>(`/queue?${q.toString()}`).then((doc) =>
        demoQueuePage(doc, {
          ...(show ? { show } : {}),
          ...(channel ? { channel } : {}),
          ...(role ? { role } : {}),
          ...(size ? { size } : {}),
          ...(offset ? { offset } : {}),
          ...(limit != null ? { limit } : {}),
        }),
      );
    }
    const q = new URLSearchParams();
    if (opts?.forRun) q.set("forRun", "1");
    if (opts?.play) q.set("play", opts.play);
    if (opts?.status) q.set("status", opts.status);
    if (opts?.offerSkip) q.set("offerSkip", opts.offerSkip);
    if (opts?.limit != null) q.set("limit", String(opts.limit));
    if (opts?.offset) q.set("offset", String(opts.offset));
    if (opts?.order) q.set("order", opts.order);
    if (opts?.show) q.set("show", opts.show);
    if (opts?.channel) q.set("channel", opts.channel);
    if (opts?.role) q.set("role", opts.role);
    if (opts?.size) q.set("size", opts.size);
    // Note the `!= null`, not a length check: an empty array is an explicit
    // "nothing picked" and must reach the server as `ids=`, or the server would
    // read it as absent and return the unscoped batch instead of no rows.
    if (opts?.ids != null) q.set("ids", opts.ids.join(","));
    const qs = q.toString();
    return getJson<QueueListResponse>(`/queue${qs ? `?${qs}` : ""}`);
  },
  /**
   * /prospects browse. In the demo the search runs client-side over ONE
   * captured document (the whole seeded ledger, `limit=500`): a free-text
   * `q` has no bounded fixture space, and refusing to search would leave the
   * page a mockup of itself. Live installs hand the filters to SQL.
   */
  prospectSearch: (search: ProspectsSearch) =>
    IS_DEMO
      ? demoGet<ProspectSearchResponse>("/queue/search?limit=500").then((r) =>
          applyProspectFilters(r.rows, search),
        )
      : getJson<ProspectSearchResponse>(`/queue/search?${toApiQuery(search)}`),
  queueRowDetail: (id: number) => getJson<QueueRowDetail>(`/queue/${id}`),
  queueDossier: (id: number) => getJson<QueueDossierView>(`/queue/${id}/dossier`),
  /** One person, by prospect or by queue row: bio, research, flags, cadences and every touch. */
  person: (key: { prospectId: number } | { queueId: number }) =>
    getJson<PersonView>(
      "prospectId" in key ? `/person?prospect=${key.prospectId}` : `/person?queue=${key.queueId}`,
    ),
  // Read the row's LinkedIn profile now, when it has a seed and no fresh live
  // read; may re-judge the row and rewrite its offer and draft. The demo
  // reads nothing: a silent skip, not a read-only error on opening a row.
  readQueueProfile: (id: number): Promise<ReadProfileResult> =>
    IS_DEMO
      ? Promise.resolve({
          read: false,
          skipped: "not-live",
          roleChanged: false,
          redrafted: false,
          outcome: "skipped",
        })
      : postJson<ReadProfileResult>(`/queue/${id}/read-profile`, {}),
  resolveQueueContact: (id: number) =>
    postJson<{ ok: boolean; payload: Record<string, unknown> }>(`/queue/${id}/resolve-contact`, {}),
  // A paid lookup that runs in the background: the row's `phoneLookup` says
  // when it ends. `force` looks again over a stored number.
  findQueuePhone: (id: number, opts: { force?: boolean } = {}) =>
    postJson<{ ok: boolean; status: "running"; at: string }>(
      `/queue/${id}/find-phone`,
      opts.force ? { force: true } : {},
    ),
  // How many approved rows the bulk lookup would take, and why the rest would not.
  findQueuePhonesPreview: (): Promise<FindPhonesPreview> =>
    IS_DEMO
      ? Promise.resolve({ eligible: 0, ids: [], skipped: {} })
      : getJson("/queue/find-phones"),
  // The ids the founder confirmed (from the preview); no ids: every approved row without a number.
  findQueuePhones: (ids?: number[]) =>
    postJson<{ started: number; skipped: FindPhonesPreview["skipped"] }>(
      "/queue/find-phones",
      ids ? { ids } : {},
    ),
  // `reason` is the structured fit judgment (#813): `fit` on a deliberate
  // single-row approve; absent on a bulk pass, which judges nothing.
  // `revision` is the row's as the page read it (`QueueRowView.revision`): the
  // server refuses the approval when the row has changed since, or names none.
  approveQueue: (
    id: number,
    revision: number | undefined,
    reason?: DecisionReason,
    reviewedReservation?: string | null,
  ) =>
    postJson<{ ok: boolean }>(`/queue/${id}/approve`, {
      ...(revision === undefined ? {} : { revision }),
      ...(reviewedReservation === undefined ? {} : { reviewedReservation }),
      ...(reason ? { reason } : {}),
    }),
  // `reason` undefined → the row's note is left alone; a string: including
  // "": is written, so a founder can clear a prefilled reason.
  // `decisionReason` is the structured why; only fit-kind ones teach the ICP.
  rejectQueue: (id: number, reason?: string, decisionReason?: DecisionReason) =>
    postJson<{ ok: boolean }>(`/queue/${id}/reject`, {
      ...(reason === undefined ? {} : { reason }),
      ...(decisionReason ? { decisionReason } : {}),
    }),
  // The reject box's LLM fallback: one sentence on why this row might not
  // fit, or null when the model sees no mismatch. Never sends, never decides.
  // `hint` is what the founder already said (a tapped category, a few typed
  // words): the model then states their reason and picks its category.
  suggestRejectReason: (id: number, hint?: { hint?: string; decisionReason?: DecisionReason }) =>
    postJson<{
      reason: string | null;
      decisionReason: DecisionReason | null;
      source: "llm" | null;
    }>(`/queue/${id}/reject-reason`, {
      ...(hint?.hint ? { hint: hint.hint } : {}),
      ...(hint?.decisionReason ? { decisionReason: hint.decisionReason } : {}),
    }),
  /**
   * Approve pending rows (of one play); `show`/`channel`/`role`/`size` narrow it to the filtered rows.
   * `queueRevision` is the one the page read: rows changed or found since stay pending (`changed`).
   */
  approveAllQueue: (
    queueRevision: number | undefined,
    play?: string,
    filters: {
      show?: QueueShow;
      channel?: "email" | "linkedin";
      role?: RoleGroup;
      size?: SizeBucket;
    } = {},
  ) =>
    postJson<{ approved: number; changed?: number }>("/queue/approve-all", {
      ...(queueRevision === undefined ? {} : { queueRevision }),
      ...(play ? { play } : {}),
      ...(filters.show ? { show: filters.show } : {}),
      ...(filters.channel ? { channel: filters.channel } : {}),
      ...(filters.role ? { role: filters.role } : {}),
      ...(filters.size ? { size: filters.size } : {}),
    }),
  // Re-draft a row in preview (dry-run, never sends); overwrites the persisted last_draft_json.
  regenerateDraft: (id: number, rotateAngle = false) =>
    postJson<LastDraft>(`/queue/${id}/regenerate`, { rotateAngle }),
  // Save the founder's own offer for a row, or ask for a fresh one from its research.
  // `approveWeak` approves the active weak-fit offer as it stands, releasing its send hold.
  setQueueOffer: (
    id: number,
    body:
      | { offer: string; steps?: string; return?: string }
      | { regenerate: true }
      | { select: number }
      | { approveWeak: true },
  ) => postJson<{ offer: { offer: string; steps: string } }>(`/queue/${id}/offer`, body),
  // Send to the row's address although it lands at none of the companies person
  // research says they work at now; the approval names that exact address.
  // `key` is the title and company shown (`sendHold.key`); 409 when the row's differ by now.
  approveTitleCompany: (id: number, key: string) =>
    postJson<{ ok: true; approved: string }>(`/queue/${id}/title-company`, { approve: true, key }),
  approveEmailMismatch: (id: number) =>
    postJson<{ ok: true; approved: string }>(`/queue/${id}/email-mismatch`, { approve: true }),
  // Send the row's already-reviewed draft verbatim (no LLM re-roll). Requires
  // a clean, not-yet-sent persisted draft; marks the row sent on success.
  // An email answers `sent`/`receiptIds`; a LinkedIn row answers its `status`
  // (`already_connected` when a known connection was recorded and no invite went out).
  // A draft written under an older setup needs `confirmStale` (409 otherwise).
  sendDraft: (id: number, confirmStale = false) =>
    postJson<{
      sent?: boolean;
      receiptIds?: number[];
      ok?: boolean;
      prospectId?: number;
      invitationId?: string;
      status?: string;
    }>(`/queue/${id}/send-draft`, confirmStale ? { confirmStale: true } : {}),
  // Record a hand-sent manual-play draft (x-amplify-dm): writes the channel:"x"
  // sequence event + prospect and flips the row to sent. No transport.
  markSent: (id: number) =>
    postJson<{ ok: boolean; prospectId: number }>(`/queue/${id}/mark-sent`, {}),
  // Withdraw the LinkedIn invite a sent row went out with (OneShot's withdraw route).
  withdrawInvite: (id: number) =>
    postJson<{ ok: boolean; status: string | null }>(`/queue/${id}/withdraw-invite`, {}),
  // Move an unsent row to another channel; its draft is dropped for a redraft.
  // `call` makes the founder's call the first touch (calls on, a phone on the row).
  setQueueChannel: (id: number, channel: QueueRowView["channel"]) =>
    postJson<{ ok: boolean; channel: string }>(`/queue/${id}/channel`, { channel }),
  // Put a pending row in another audience, or in none; its offer and draft are dropped.
  setQueueAudience: (id: number, audience: string | null) =>
    postJson<{ ok: boolean; audience: string | null }>(`/queue/${id}/audience`, { audience }),
  // Hand the row to another workspace's queue (started if needed); the row
  // here is rejected with a "moved to" note once the destination holds it.
  moveQueueRow: (id: number, workspace: string) =>
    postJson<MoveQueueRowResult>(`/queue/${id}/move`, { workspace }),
  // Ask the destination how the row's unreported move ended; its answer is final.
  checkQueueMove: (id: number) =>
    postJson<{ ok: true; unreported: number }>(`/queue/${id}/move/check`, {}),
  // Web UI no longer calls this. The drain modal navigates to /run/$playName
  // so drafts + lint flags are visible per row. Kept for the CLI's HTTP path
  // (`oneshot-gtm find drain`) and any external scripted callers.
  drainQueue: (req: DrainRequest) => postJson<DrainResult>("/queue/drain", req),
  // Every draft a queue row went through (regenerated, rotated, sent), newest first.
  queueDrafts: (id: number) => getJson<{ versions: DraftVersionView[] }>(`/queue/${id}/drafts`),
  // Same for a cadence's next step.
  cadenceDrafts: (id: number, playName: string) =>
    getJson<{ versions: DraftVersionView[] }>(
      `/cadences/${id}/drafts?play=${encodeURIComponent(playName)}`,
    ),
  // A cadence's LinkedIn touches sent, the invite it waits on, and the steps left.
  cadenceSequence: (id: number, playName: string) =>
    getJson<CadenceSequenceView>(`/cadences/${id}/sequence?play=${encodeURIComponent(playName)}`),
  triggers: () => getJson<{ triggers: TriggerView[] }>("/triggers"),
  setTriggerEnabled: (name: string, enabled: boolean) =>
    postJson<{ ok: boolean }>(`/triggers/${encodeURIComponent(name)}/enabled`, { enabled }),
  setTriggerConfig: (name: string, config: unknown) =>
    postJson<{ ok: boolean; warnings?: string[] }>(`/triggers/${encodeURIComponent(name)}/config`, {
      config,
    }),
  runTrigger: (name: string) =>
    postJson<RunTriggerResult>(`/triggers/${encodeURIComponent(name)}/run`, {}),
  // Explicit founder action (#813): ask for keep/retire/add on the play's
  // angles; the answer lands as a pending proposal on /queue, never applied here.
  suggestAngles: (name: string) =>
    postJson<AngleSuggestionResult>(`/triggers/${encodeURIComponent(name)}/suggest-angles`, {}),
  packs: () => getJson<{ packs: PackView[] }>("/packs"),
  applyPack: (id: string) =>
    postJson<PackApplyResult>(`/packs/${encodeURIComponent(id)}/apply`, {}),
  icpProposals: () => getJson<IcpProposalsResult>("/icp-proposals"),
  approveIcpProposal: (id: string) =>
    postJson<IcpProposalDecisionResult>(`/icp-proposals/${encodeURIComponent(id)}/approve`, {}),
  dismissIcpProposal: (id: string) =>
    postJson<IcpProposalDecisionResult>(`/icp-proposals/${encodeURIComponent(id)}/dismiss`, {}),
  // Unified learning review (#813): every learned change waits here for approval.
  learningProposals: async (
    filter: { kind?: LearningKind; prospectId?: number; status?: string } = {},
  ) => {
    const q = new URLSearchParams();
    if (filter.kind) q.set("kind", filter.kind);
    // The demo serves captured documents only, one per kind; a prospect deep
    // link filters that document here instead of asking for one that was
    // never captured.
    if (filter.prospectId != null && !IS_DEMO) q.set("prospectId", String(filter.prospectId));
    q.set("status", filter.status ?? "all");
    const result = await getJson<LearningProposalsResult>(`/learning/proposals?${q.toString()}`);
    if (filter.prospectId != null && IS_DEMO)
      return {
        ...result,
        proposals: result.proposals.filter((p) => p.scope.prospectId === filter.prospectId),
      };
    return result;
  },
  approveLearningProposal: (id: string, value?: unknown) =>
    postJson<LearningDecisionResult>(
      `/learning/proposals/${encodeURIComponent(id)}/approve`,
      value === undefined ? {} : { value },
    ),
  dismissLearningProposal: (id: string) =>
    postJson<LearningDecisionResult>(`/learning/proposals/${encodeURIComponent(id)}/dismiss`, {}),
  rollbackLearningProposal: (id: string) =>
    postJson<LearningDecisionResult>(`/learning/proposals/${encodeURIComponent(id)}/rollback`, {}),
  learningGuidance: () => getJson<LearningGuidanceResult>("/learning/guidance"),
  setLearningGuidance: (id: string, enabled: boolean) =>
    postJson<{ ok: true }>(`/learning/guidance/${encodeURIComponent(id)}`, { enabled }),
  rollbackLearningGuidance: (id: string) =>
    postJson<{ ok: true }>(`/learning/guidance/${encodeURIComponent(id)}/rollback`, {}),
  // Answers from your code: questions prospects asked, read against the source repo.
  codeAnswers: (filter: { threadKey?: string; id?: string } = {}) => {
    const q = new URLSearchParams();
    if (filter.threadKey) q.set("threadKey", filter.threadKey);
    if (filter.id) q.set("id", filter.id);
    const query = q.toString();
    return getJson<{ answers: CodeAnswer[] }>(`/code-answers${query ? `?${query}` : ""}`);
  },
  approveCodeAnswer: (id: string, text?: string) =>
    postJson<{ ok: true; answer: CodeAnswer }>(
      `/code-answers/${encodeURIComponent(id)}/approve`,
      text === undefined ? {} : { text },
    ),
  dismissCodeAnswer: (id: string) =>
    postJson<{ ok: true; answer: CodeAnswer }>(
      `/code-answers/${encodeURIComponent(id)}/dismiss`,
      {},
    ),
  deriveCodeAnswer: (id: string) =>
    postJson<{ ok: true; answer: CodeAnswer }>(
      `/code-answers/${encodeURIComponent(id)}/derive`,
      {},
    ),
  sweepCodeAnswers: () => postJson<{ ok: true }>("/code-answers/sweep", {}),
};
