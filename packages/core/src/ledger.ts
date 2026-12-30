import { recoverLearningApplications } from "./learning-decisions.ts";
import type { CadenceEndReason, DecisionReason } from "@oneshot-gtm/shared-types";
import {
  linkFirstCallProspect,
  recordFirstCallReached,
  recordManualQueueSend,
  type ManualQueueSend,
} from "./ledger-manual.ts";
import { extractBusinessAddress } from "./mail-address.ts";
import type { DirectMailDraft, PostalAddress } from "./direct-mail.ts";
import { Database } from "bun:sqlite";

import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { demoMode } from "./demo.ts";
import { openStateDatabase } from "./sqlite-open.ts";
import type { OutreachChannel } from "./channels.ts";
import { workspaceNameForHome, workspacesDir } from "./workspaces.ts";
import { callIsDefaultFirstTouch, configDir, currentCountries } from "./config.ts";
import {
  type CountryOf,
  countryOfFoundRow,
  type CountryRead,
  saveCountry,
  savedCountry,
} from "./ledger-country.ts";
import {
  applyReadonlyBusyTimeout,
  freePages as adminFreePages,
  LEDGER_BUSY_TIMEOUT_MS,
  optimizeOnClose,
  truncateWal,
  vacuum as adminVacuum,
} from "./ledger-admin.ts";
import { claimMarker, clearMarker } from "./ledger-markers.ts";
import {
  bounceStatsByIdentity as delivBounceStatsByIdentity,
  contactSuppressionFor as delivContactSuppressionFor,
  countAutoPermanentBounces as delivCountAutoPermanentBounces,
  countBounces as delivCountBounces,
  latestCanaryResult as delivLatestCanaryResult,
  latestSentEmailCopy as delivLatestSentEmailCopy,
  listRecentBounces as delivListRecentBounces,
  listBouncesSince as delivListBouncesSince,
  recordBounce as delivRecordBounce,
  recordCanaryResult as delivRecordCanaryResult,
  suppressionFor as delivSuppressionFor,
} from "./delivery-health.ts";
import {
  advanceCadence as cadAdvanceCadence,
  breakupReviveHoldFor as cadBreakupReviveHoldFor,
  cadencePlansFor as cadCadencePlansFor,
  cadenceOfferKey as cadCadenceOfferKey,
  cadenceOfferKeyOf as cadCadenceOfferKeyOf,
  offerVersionKey as cadOfferVersionKey,
  cadenceQueueRow as cadCadenceQueueRow,
  cadencesForQueueRows as cadCadencesForQueueRows,
  type CadenceOfferJson,
  type CadenceWithProspect,
  type QueueRowCadence,
  clearCadenceDraft as cadClearCadenceDraft,
  countActiveCadences as cadCountActiveCadences,
  countSends as cadCountSends,
  hasAnySends as cadHasAnySends,
  discardCadenceDraft as cadDiscardCadenceDraft,
  enrollCadence as cadEnrollCadence,
  eventsByPlay as cadEventsByPlay,
  hasOutreachHistory as cadHasOutreachHistory,
  lastOutreachAt as cadLastOutreachAt,
  listAllSequenceEventsForProspect as cadListAllSequenceEventsForProspect,
  listChannelEventsForProspect as cadListChannelEventsForProspect,
  listSequenceEventsForProspect as cadListSequenceEventsForProspect,
  listSequenceEventsForProspects as cadListSequenceEventsForProspects,
  postponeCadence as cadPostponeCadence,
  holdCadence as cadHoldCadence,
  setCadenceHoldReason as cadSetCadenceHoldReason,
  listLinkedInInviteEvents as cadListLinkedInInviteEvents,
  listLinkedInInviteEventsForProspects as cadListLinkedInInviteEventsForProspects,
  listLinkedInInviteCadences as cadListLinkedInInviteCadences,
  expireUnsentLinkedInInvites as cadExpireUnsentLinkedInInvites,
  updateLinkedInInviteEvent as cadUpdateLinkedInInviteEvent,
  recordLinkedInInviteEvent as cadRecordLinkedInInviteEvent,
  getCadence as cadGetCadence,
  getCadenceDraft as cadGetCadenceDraft,
  getCadencePlan as cadGetCadencePlan,
  hasSentSequenceEvent as cadHasSentSequenceEvent,
  latestSentPlayForProspect as cadLatestSentPlayForProspect,
  listActiveCadences as cadListActiveCadences,
  listAllCadences as cadListAllCadences,
  listCadencesForProspect as cadListCadencesForProspect,
  listSequenceEventsForCadences as cadListSequenceEventsForCadences,
  listSequenceEventsForProspectPlay as cadListSequenceEventsForProspectPlay,
  markLatestStepReplied as cadMarkLatestStepReplied,
  prospectHasFirstTouch as cadProspectHasFirstTouch,
  recentSentEmailBodies as cadRecentSentEmailBodies,
  recordCadenceReply as cadRecordCadenceReply,
  recordCadenceSendError as cadRecordCadenceSendError,
  clearCadenceSendError as cadClearCadenceSendError,
  recordLinkedInReply as cadRecordLinkedInReply,
  setLinkedInReplyIntent as cadSetLinkedInReplyIntent,
  setChannelEventIntent as cadSetChannelEventIntent,
  recordLinkedInOptOut as cadRecordLinkedInOptOut,
  suppressCadencesForReply,
  recordProspectReply as cadRecordProspectReply,
  recordSequenceEvent as cadRecordSequenceEvent,
  saveCadencePlan as cadSaveCadencePlan,
  setCadenceDraft as cadSetCadenceDraft,
  setCadenceCloseOffer as cadSetCadenceCloseOffer,
  setCadenceOffer as cadSetCadenceOffer,
  setCadenceOfferSkip as cadSetCadenceOfferSkip,
  setCadenceStatus as cadSetCadenceStatus,
  stopCadence as cadStopCadence,
  sweepStaleCadenceSends as cadSweepStaleCadenceSends,
} from "./ledger-cadence.ts";
import { LedgerCache } from "./ledger-cache.ts";
import { readLinkedInFunnelSource, type LinkedInFunnelSource } from "./ledger-linkedin-funnel.ts";
import {
  approvedByDecisionDaySince,
  insertFinderRun,
  listFinderRunsSince,
  queueFunnelSince,
  type FinderRunInput,
  type FinderRunRow,
  type QueueFunnelRow,
} from "./ledger-finder-funnel.ts";
import {
  DraftVersionStore,
  type AngleOutcomeRow,
  type AngleUsageRow,
  type DraftDiscardReason,
  type DraftSlot,
  type DraftUsage,
  type DraftUsageByStep,
  type DraftVersionRow,
} from "./ledger-drafts.ts";
import {
  deleteDirectMail as dmDeleteDirectMail,
  findDirectMail as dmFindDirectMail,
  getDirectMail as dmGetDirectMail,
  getMailAddress as dmGetMailAddress,
  getMailAddressMetadata as dmGetMailAddressMetadata,
  getMailPreparation as dmGetMailPreparation,
  listDirectMail as dmListDirectMail,
  recordMailReceipt as dmRecordMailReceipt,
  saveDirectMail as dmSaveDirectMail,
  saveMailPreparation as dmSaveMailPreparation,
  deleteMailPreparation as dmDeleteMailPreparation,
  setMailAddress as dmSetMailAddress,
  setMailAddresses as dmSetMailAddresses,
  setMailAddressMetadata as dmSetMailAddressMetadata,
} from "./ledger-direct-mail.ts";
import { InboxStore } from "./ledger-inbox.ts";
import {
  confirmMeetingMatch as mtgConfirmMeetingMatch,
  dismissMeetingMatch as mtgDismissMeetingMatch,
  getMeeting as mtgGetMeeting,
  latestMeetingOutcomeFor as mtgLatestMeetingOutcomeFor,
  listMeetingsForReview as mtgListMeetingsForReview,
  listPendingOutcomeMeetings as mtgListPendingOutcomeMeetings,
  markMeetingPrompted as mtgMarkMeetingPrompted,
  setMeetingOutcome as mtgSetMeetingOutcome,
  touchMeetingLastSeen as mtgTouchMeetingLastSeen,
  upsertMeeting as mtgUpsertMeeting,
} from "./ledger-meetings.ts";
import {
  countOutcomes as outCountOutcomes,
  listDealOutcomesForProspect as outListDealOutcomesForProspect,
  listLatestOutcomeRecordedAtByProspect as outListLatestOutcomeRecordedAtByProspect,
  outcomesByPlay as outOutcomesByPlay,
  recordOutcome as outRecordOutcome,
} from "./ledger-outcomes.ts";
import {
  callAllowed as callsCallAllowed,
  callByClientKey as callsCallByClientKey,
  callTechniqueStats as callsCallTechniqueStats,
  updateCallStepEvent as callsUpdateCallStepEvent,
  callAllowedIds as callsCallAllowedIds,
  clearProspectPhone as callsClearProspectPhone,
  callPhone as callsCallPhone,
  claimBridge as callsClaimBridge,
  reserveBridgeStart as callsReserveBridgeStart,
  finishBridgeStart as callsFinishBridgeStart,
  claimBridgeCleanup as callsClaimBridgeCleanup,
  hasPendingCallsFromOtherWallet as callsHasPendingCallsFromOtherWallet,
  pendingBridgeStarts as callsPendingBridgeStarts,
  untrackedBridgeStart as callsUntrackedBridgeStart,
  claimRecording as callsClaimRecording,
  updateUnclaimedCall as callsUpdateUnclaimedCall,
  deferDiscard as callsDeferDiscard,
  releaseRecording as callsReleaseRecording,
  failStaleTranscripts as callsFailStaleTranscripts,
  finishRecordingDiscard as callsFinishRecordingDiscard,
  markRecordingDiscard as callsMarkRecordingDiscard,
  getBridgedCall as callsGetBridgedCall,
  listBridgedCallsToAdvance as callsListBridgedCallsToAdvance,
  updateBridgedCall as callsUpdateBridgedCall,
  getCall as callsGetCall,
  getCallOffer as callsGetCallOffer,
  offerShown as callsOfferShown,
  recordOfferShown as callsRecordOfferShown,
  getCallBrief as callsGetCallBrief,
  insertCall as callsInsertCall,
  lastCallsFor as callsLastCallsFor,
  lastTouchFor as callsLastTouchFor,
  listCallCandidates as callsListCallCandidates,
  listCallsForProspect as callsListCallsForProspect,
  listFirstCallRows as callsListFirstCallRows,
  firstCallsForRows as callsFirstCallsForRows,
  setCallFirstTouchRow as callsSetCallFirstTouchRow,
  callFirstTouchChoice as callsCallFirstTouchChoice,
  listLiveCalls as callsListLiveCalls,
  phoneForCall as callsPhoneForCall,
  wrongNumbersFor as callsWrongNumbersFor,
  recordCallChannelEvent as callsRecordCallChannelEvent,
  saveCallBrief as callsSaveCallBrief,
  setCallOutcome as callsSetCallOutcome,
  type CallCandidate,
  type FirstCallRow,
} from "./ledger-calls.ts";
import {
  ensureNamedOfferVersion as namedEnsureVersion,
  getNamedOfferVersion as namedGetVersion,
} from "./ledger-named-offers.ts";
import { audienceStats as readAudienceStats } from "./ledger-audience-stats.ts";
import { offerVersionStats as offersVersionStats } from "./ledger-offer-stats.ts";
import type { CallRecordView, DealOutcome } from "@oneshot-gtm/shared-types";
import { normalizePhone } from "./phone-timezone.ts";
import { IcpProposalStore } from "./icp-proposal-store.ts";
import { LearningStore } from "./learning-store.ts";
import { CodeAnswerStore } from "./code-answers-store.ts";
import { SendDeliveryStore } from "./ledger-delivery.ts";
import { OutboundSendStore } from "./ledger-outbound.ts";
import { CallFollowupStore } from "./ledger-call-followups.ts";
import { LinkedInPendingSendStore } from "./ledger-linkedin-pending.ts";
import { LinkedInSendAttemptStore } from "./ledger-linkedin-attempts.ts";
import { canonicalLinkedInProfileKey, ProspectStore } from "./ledger-prospects.ts";
import {
  type PendingQueueMove,
  prospectHasReplied as queueProspectHasReplied,
  QueueStore,
  type DequeueOpts,
  queueShowIsExact,
} from "./ledger-queue.ts";
import {
  type ContactIdentity,
  mergeContactIdentities,
  queuePayloadIdentity,
} from "./do-not-contact.ts";
import {
  appendRunEvent as runAppendRunEvent,
  cancelRun as runCancelRun,
  createRun as runCreateRun,
  getRun as runGetRun,
  listRuns as runListRuns,
  markRunComplete as runMarkRunComplete,
  setRunSentEmails as runSetRunSentEmails,
  sweepStaleRuns as runSweepStaleRuns,
} from "./ledger-runs.ts";
import {
  adoptLegacyWriteCount,
  assertLegacyWriteCount,
  LEDGER_MIGRATIONS,
  LedgerBunReleaseError,
  refuseUnrecordedLedger,
  runLedgerMigrations,
} from "./ledger-schema.ts";
import {
  applyTriggerConfigs as trgApplyTriggerConfigs,
  clearTriggerClaim as trgClearTriggerClaim,
  getTrigger as trgGetTrigger,
  listTriggers as trgListTriggers,
  markTriggerRunning as trgMarkTriggerRunning,
  setTriggerConfig as trgSetTriggerConfig,
  setTriggerEnabled as trgSetTriggerEnabled,
  sweepStaleRunningTriggers as trgSweepStaleRunningTriggers,
  updateTriggerLastPoll as trgUpdateTriggerLastPoll,
  upsertTrigger as trgUpsertTrigger,
} from "./ledger-triggers.ts";
import {
  assignSender as sendAssignSender,
  countEmailSendsSince as sendCountEmailSendsSince,
  firstEmailSendAt as sendFirstEmailSendAt,
  getSenderAssignment as sendGetSenderAssignment,
  hasPriorEmailSend as sendHasPriorEmailSend,
  liveSendReservations as sendLiveSendReservations,
  releaseSendReservation as sendReleaseSendReservation,
  reserveSendSlot as sendReserveSendSlot,
} from "./ledger-sending.ts";
import {
  releaseSpendReservation as spendReleaseSpendReservation,
  reserveSpend as spendReserveSpend,
  reserveSpendIfUnderCeiling as spendReserveSpendIfUnderCeiling,
  reservedSpendUsd as spendReservedSpendUsd,
  sweepStaleSpendReservations as spendSweepStaleSpendReservations,
} from "./ledger-spend.ts";
import { MailboxStore } from "./mailbox-store.ts";
import { type ReceiptCompaction, ReceiptStore } from "./ledger-receipts.ts";
import {
  recordConfigChange as sysRecordConfigChange,
  clearWebhookReplays as sysClearWebhookReplays,
  consumeWebhookReplay as sysConsumeWebhookReplay,
  deletePendingResolution as sysDeletePendingResolution,
  getPollWatermark as sysGetPollWatermark,
  isPendingResolution as sysIsPendingResolution,
  listColdProspects as sysListColdProspects,
  listPendingResolution as sysListPendingResolution,
  markPendingResolutionAttempted as sysMarkPendingResolutionAttempted,
  recentXHarvestedTweetIds as sysRecentXHarvestedTweetIds,
  recordInterview as sysRecordInterview,
  recordXHarvestedTweets as sysRecordXHarvestedTweets,
  releaseWebhookReplay as sysReleaseWebhookReplay,
  setPollWatermark as sysSetPollWatermark,
  sweepStalePendingResolution as sysSweepStalePendingResolution,
  upsertPendingResolution as sysUpsertPendingResolution,
} from "./ledger-system.ts";
import { currentWorkspaceName, getSharedDb, SharedDb, sharedDbPath } from "./shared-db.ts";
import { readCadencePresence } from "./ledger-cadence-presence.ts";
import { logEvent } from "./events.ts";
import { linkedInGuardFacts, linkedInInviteHistory } from "./ledger-linkedin-guard.ts";
import type { LinkedInGuardFacts } from "./linkedin-guard.ts";
import { SharedPeople } from "./shared-people.ts";
import type { ReplyKind } from "./reply-classify.ts";
import type { AutoReplySuccessor } from "./auto-reply.ts";
import type {
  AuthVerdict,
  BounceKind,
  BounceRecord,
  CanaryResultRecord,
  ChannelEventRecord,
  DealOutcomeRecord,
  GmailPlacement,
  InboxReplyIntentDetails,
  InboxReplyRecord,
  IcpDecisionExample,
  InterviewRecord,
  MeetingMatchMethod,
  MeetingMatchStatus,
  MeetingOutcome,
  MeetingRecord,
  ProspectPriority,
  ProspectRecord,
  SentOutcomeRawRow,
  QueueListFilters,
  QueuePhoneLookup,
  QueueRow,
  QueueSearchOpts,
  QueueSearchRow,
  QueueStatus,
  ReceiptRecord,
  SequenceEventRecord,
  TriggerRow,
  QualifiedOutcomeExample,
} from "./types.ts";

const DEFAULT_DB_PATH = join(configDir(), "ledger.sqlite");

/**
 * The workspace a named workspace's ledger belongs to, for one this process
 * opened on another's behalf (LinkedIn reply delivery): its registered name,
 * else its folder's.
 */
function ledgerWorkspaceName(path: string): string {
  const home = dirname(resolve(path));
  try {
    return workspaceNameForHome(home) ?? basename(home);
  } catch {
    return basename(home);
  }
}

// Re-export cache constants for the Ledger public API.
export {
  ENRICH_DEADLINE_MS,
  LINKEDIN_CACHE_TTL_MS,
  LINKEDIN_MISS_TTL_MS,
  RESEARCH_DEADLINE_MS,
} from "./ledger-cache.ts";

// Re-export the profile-key helper for the Ledger public API.
export { canonicalLinkedInProfileKey };

// Re-export the /queue show-filter split (which filters the caller finishes in JS).
export { queueShowIsExact };

// Re-export cadence types for the Ledger public API.
export type { CadenceOfferJson, CadenceWithProspect, QueueRowCadence } from "./ledger-cadence.ts";

// Re-export the daily funnel's row types for the Ledger public API.
export type { FinderRunInput, FinderRunRow, QueueFunnelRow };

// Re-export the busy-timeout constant and truncateWal for the Ledger
// public API (ledger-admin.ts); several call sites import these directly
// off ledger.ts rather than the module they actually live in now.
export { LEDGER_BUSY_TIMEOUT_MS, truncateWal };

/**
 * A plain connection to a ledger file, for code that reads (or, like LinkedIn
 * delivery, rewrites) another workspace's ledger without building a `Ledger`.
 * A bare `new Database()` has no busy timeout, so it fails with "database is
 * locked" the instant that workspace's server is writing; this one waits like
 * `Ledger` does. It runs no migrations.
 */
export function openLedgerDatabase(path: string, opts: { readonly?: boolean } = {}): Database {
  if (!opts.readonly) {
    // A write handle opens like Ledger does: owner-only file (healing an old
    // 0644 one and its -wal/-shm), and the same foreign keys.
    return openStateDatabase(path, { busyTimeoutMs: LEDGER_BUSY_TIMEOUT_MS, foreignKeys: true });
  }
  const db = new Database(path, { readonly: true });
  applyReadonlyBusyTimeout(db, LEDGER_BUSY_TIMEOUT_MS);
  return db;
}

export { LedgerBunReleaseError } from "./ledger-schema.ts";

/**
 * Migrate a ledger and record this Bun release's change counting in it, so
 * the current build opens it after an upgrade or a Bun change. Every process
 * using the ledger must be stopped first. `from` is null for a ledger that
 * recorded none; the result is null when there is no ledger yet.
 */
export function adoptLedgerBunRelease(
  path: string = DEFAULT_DB_PATH,
): { from: boolean | null; to: boolean } | null {
  if (!existsSync(path)) return null;
  const db = openLedgerDatabase(path);
  try {
    return adoptLegacyWriteCount(db);
  } finally {
    db.close();
  }
}

export class Ledger {
  readonly mailboxes: MailboxStore;
  recordManualQueueSend(input: ManualQueueSend): { prospectId: number } {
    return recordManualQueueSend(this.db, this, input);
  }

  /** @see ledger-manual.ts#linkFirstCallProspect */
  linkFirstCallProspect(input: Parameters<typeof linkFirstCallProspect>[2]): number | null {
    return linkFirstCallProspect(this.db, this, input);
  }

  /** @see ledger-manual.ts#recordFirstCallReached */
  recordFirstCallReached(input: Parameters<typeof recordFirstCallReached>[2]): boolean {
    return recordFirstCallReached(this.db, this, input);
  }

  /** @see ledger-calls.ts#callFirstTouchChoice */
  callFirstTouchChoice(callId: number): number | null | undefined {
    return callsCallFirstTouchChoice(this.db, callId);
  }

  /** @see ledger-calls.ts#setCallFirstTouchRow */
  setCallFirstTouchRow(callId: number, queueId: number): void {
    callsSetCallFirstTouchRow(this.db, callId, queueId);
  }

  /** @see ledger-calls.ts#firstCallsForRows */
  firstCallsForRows(queueIds: readonly number[]): ReturnType<typeof callsFirstCallsForRows> {
    return callsFirstCallsForRows(this.db, queueIds);
  }

  private db: Database;
  private path: string;
  /** `path` resolved when the ledger opened, whatever the working directory becomes. */
  private readonly absolutePath: string;
  private receipts: ReceiptStore;
  private cache: LedgerCache;
  private inbox: InboxStore;
  private queue: QueueStore;
  /** Unified learning proposals, approved guidance and job leases (learning-store.ts, #813). */
  readonly learning: LearningStore;
  /** Compatibility surface over `learning` for the #750 ICP proposal job and routes. */
  readonly icpProposals: IcpProposalStore;
  /** How-it-works questions answered from the source repo (code-answers-store.ts). */
  readonly codeAnswers: CodeAnswerStore;
  /** Sent-folder delivery checks for sends with no idempotency key (ledger-delivery.ts). */
  readonly sendDelivery: SendDeliveryStore;
  /** One row per intended outbound email, keyed by a semantic idempotency key (ledger-outbound.ts). */
  readonly outboundSends: OutboundSendStore;
  /** The follow-up email of each logged call (ledger-call-followups.ts). */
  readonly callFollowups: CallFollowupStore;
  /** LinkedIn sends whose outcome is still pending (ledger-linkedin-pending.ts). */
  readonly linkedInPending: LinkedInPendingSendStore;
  /** Failed LinkedIn sends per key: the key a retry sends under (ledger-linkedin-attempts.ts). */
  readonly linkedInSendAttempts: LinkedInSendAttemptStore;
  /**
   * Draft versions for cadence follow-ups (ledger-drafts.ts). Intro drafts
   * are versioned by `QueueStore` through its own instance. The table is the
   * same, the handle is the same, and neither store keeps state.
   */
  private drafts: DraftVersionStore;
  private prospects: ProspectStore;
  private people: SharedPeople | null = null;
  /**
   * Where this ledger mirrors its cadences for other workspaces
   * (`cadence_presence`), and under which workspace name. Null for fixture
   * and demo databases, as for the person registry.
   */
  private presence: { workspace: string; sharedPath: string; own: SharedDb | null } | null = null;

  constructor(path: string = DEFAULT_DB_PATH, options: { sharedPeoplePath?: string } = {}) {
    this.path = path;
    this.absolutePath = resolve(path);
    // Owner-only file, WAL, synchronous=NORMAL, enforced foreign keys, and a
    // busy timeout so a concurrent writer (a background send and a request
    // both opening the ledger, or parallel test workers migrating a shared
    // file) is waited out instead of surfacing as "database is locked" /
    // "no such table" mid-migration. See sqlite-open.ts.
    this.db = openStateDatabase(path, {
      busyTimeoutMs: LEDGER_BUSY_TIMEOUT_MS,
      foreignKeys: true,
    });
    this.migrate();
    // Build the prospect store before refreshSharedPeople uses it. Mail-address
    // accessors resolve lazily, so later stores need not exist yet.
    this.prospects = new ProspectStore(this.db, {
      get: (key) => this.getMailAddress(key),
      set: (key, address, source) => this.setMailAddress(key, address, source),
      getMetadata: (key) => this.getMailAddressMetadata(key),
    });
    // Recognise both the active home and named workspaces opened by maintenance tools.
    // Arbitrary fixture databases and demo homes must not enter the live person registry.
    const namedWorkspace =
      basename(path) === "ledger.sqlite" && dirname(dirname(resolve(path))) === workspacesDir();
    if (options.sharedPeoplePath || (!demoMode() && (path === DEFAULT_DB_PATH || namedWorkspace))) {
      const peoplePath = options.sharedPeoplePath ?? sharedDbPath();
      this.people = new SharedPeople(peoplePath);
      this.prospects.ensureSharedPersonColumn();
      // Scope `SharedPeople`'s ledger-agnostic membership/link calls to this
      // ledger's own path, matching what the inline `Ledger.bindSharedPerson`
      // used to do before issue #751 round-1 moved the transaction bodies
      // into `ProspectStore`.
      const people = this.people;
      this.prospects.attachSharedIdentity({
        get: (id) => people.get(id),
        getMany: (ids) => people.getMany(ids),
        resolve: (input, knownId) => people.resolve(input, knownId),
        membership: (prospectId) => people.membership(this.path, prospectId),
        link: (prospectId, personId) => people.link(this.path, prospectId, personId),
        version: () => people.version(),
      });
      // The inbox's bulk prospect read joins rows to their people in one
      // statement (#935); see ProspectStore.attachSharedPeopleReader.
      this.prospects.attachSharedPeopleReader(path, peoplePath, LEDGER_BUSY_TIMEOUT_MS);
      this.refreshSharedPeople();
      // Demo clicks are not contact history, whatever file the registry is in.
      if (!demoMode())
        this.presence = {
          workspace:
            path === DEFAULT_DB_PATH || !namedWorkspace
              ? currentWorkspaceName()
              : ledgerWorkspaceName(path),
          sharedPath: peoplePath,
          own: null,
        };
    }
    // Build stores after migration so their tables exist.
    this.receipts = new ReceiptStore(this.db);
    this.cache = new LedgerCache(this.db, this.path);
    this.inbox = new InboxStore(this.db);
    this.mailboxes = new MailboxStore(this.db);
    this.queue = new QueueStore(this.db);
    try {
      // Found at open, so only moves begun before this process are left unanswered.
      this.queue.restoredAt();
    } catch {
      // A busy ledger: the next import or question about a move looks again.
    }
    this.drafts = new DraftVersionStore(this.db);
    this.learning = new LearningStore(this.db);
    this.icpProposals = new IcpProposalStore(this.learning);
    this.codeAnswers = new CodeAnswerStore(this.db);
    this.sendDelivery = new SendDeliveryStore(this.db);
    this.outboundSends = new OutboundSendStore(this.db);
    this.callFollowups = new CallFollowupStore(this.db);
    this.linkedInPending = new LinkedInPendingSendStore(this.db);
    this.linkedInSendAttempts = new LinkedInSendAttemptStore(this.db);
  }

  getDirectMail(id: string): DirectMailDraft | null {
    return dmGetDirectMail(this.db, id);
  }
  listDirectMail(): DirectMailDraft[] {
    return dmListDirectMail(this.db);
  }
  findDirectMail(
    prospect: number,
    play: string,
    enrollment: string,
    step: number,
  ): DirectMailDraft | null {
    return dmFindDirectMail(this.db, prospect, play, enrollment, step);
  }
  saveDirectMail(draft: DirectMailDraft): void {
    dmSaveDirectMail(this.db, draft);
  }
  deleteDirectMail(id: string): void {
    dmDeleteDirectMail(this.db, id);
  }
  getCadencePlan(
    prospectId: number,
    playName: string,
    enrollment: string,
  ): import("./types.ts").CadencePlanStep[] | null {
    return cadGetCadencePlan(this.db, prospectId, playName, enrollment);
  }
  saveCadencePlan(
    prospectId: number,
    playName: string,
    enrollment: string,
    steps: import("./types.ts").CadencePlanStep[],
  ): void {
    cadSaveCadencePlan(this.db, prospectId, playName, enrollment, steps);
  }
  setMailAddress(key: string, address: PostalAddress, source = "manual"): void {
    dmSetMailAddress(this.db, key, address, source);
  }
  setMailAddressMetadata(key: string, data: Record<string, unknown>): void {
    dmSetMailAddressMetadata(this.db, key, data);
  }
  getMailAddressMetadata(key: string): Record<string, unknown> | null {
    return dmGetMailAddressMetadata(this.db, key);
  }
  getMailPreparation(
    prospectId: number,
    playName: string,
    enrollment: string,
    stepIndex: number,
  ): import("./direct-mail.ts").MailPreparation | null {
    return dmGetMailPreparation(this.db, prospectId, playName, enrollment, stepIndex);
  }
  saveMailPreparation(
    prospectId: number,
    playName: string,
    enrollment: string,
    stepIndex: number,
    data: import("./direct-mail.ts").MailPreparation,
  ): void {
    dmSaveMailPreparation(this.db, prospectId, playName, enrollment, stepIndex, data);
  }
  deleteMailPreparation(
    prospectId: number,
    playName: string,
    enrollment: string,
    stepIndex: number,
  ): void {
    dmDeleteMailPreparation(this.db, prospectId, playName, enrollment, stepIndex);
  }
  setMailAddresses(prospect: number, to: PostalAddress, from: PostalAddress): void {
    dmSetMailAddresses(this.db, prospect, to, from);
  }
  getMailAddress(key: string): PostalAddress | null {
    return dmGetMailAddress(this.db, key);
  }
  recordMailReceipt(receipt: string, input: Parameters<Ledger["recordReceipt"]>[0]): number {
    return dmRecordMailReceipt(this.db, receipt, input, (i) => this.recordReceipt(i));
  }

  private migrate(): void {
    // Schema construction and migrations live in ledger-schema.ts. They run
    // only when this file's user_version is behind (see LEDGER_MIGRATIONS).
    try {
      // Checked again after: another runtime may have migrated it meanwhile.
      assertLegacyWriteCount(this.db);
      runLedgerMigrations(this.db, LEDGER_MIGRATIONS, refuseUnrecordedLedger);
      assertLegacyWriteCount(this.db);
    } catch (err) {
      if (err instanceof LedgerBunReleaseError) this.db.close();
      throw err;
    }
  }

  /**
   * CAS-claim a timestamp marker on a single row: true when the marker was
   * NULL (or older than `staleCutoffIso`) and was set; false when another
   * caller holds the claim. Shared by every in-flight marker in the ledger
   * (ledger-markers.ts).
   */
  private claimMarker(opts: {
    table: string;
    pkeyWhere: string;
    column: string;
    pkeyValues: unknown[];
    startedAtIso: string;
    staleCutoffIso?: string;
  }): boolean {
    return claimMarker(this.db, opts);
  }

  /** @see ledger-markers.ts#clearMarker */
  private clearMarker(opts: {
    table: string;
    pkeyWhere: string;
    column: string;
    pkeyValues: unknown[];
  }): void {
    clearMarker(this.db, opts);
  }

  enrollCadence(input: {
    prospectId: number;
    playName: string;
    nextDueAt: string;
    /** Channel the cadence runs on; defaults to email. */
    channel?: OutreachChannel;
    /** The offer the sequence starts with; a re-enrolment keeps the one it has. */
    offer?: CadenceOfferJson | null;
    /** The queue row the sequence starts from; a re-enrolment keeps the one it has. */
    queueId?: number | null;
  }): void {
    cadEnrollCadence(this.db, input);
    this.syncCadencePresence([input.prospectId]);
  }

  /** Change an active cadence's offer while no send holds it; a changed offer drops the stored preview (ledger-cadence.ts). */
  setCadenceOffer(input: {
    prospectId: number;
    playName: string;
    offer: Record<string, unknown>;
    candidates?: unknown[];
    origin?: CadenceOfferJson["origin"];
    merge?: boolean;
    expect?: Record<string, string | null>;
  }): boolean {
    return cadSetCadenceOffer(this.db, this.drafts, input);
  }

  /** What a draft restates of a cadence's stored offer, as one comparable string (ledger-cadence.ts). */
  cadenceOfferKey(input: { prospectId: number; playName: string }): string | null {
    return cadCadenceOfferKey(this.db, input);
  }

  /** The key a cadence has while `offer` is its stored offer (ledger-cadence.ts). */
  cadenceOfferKeyOf(offer: Record<string, unknown>): string {
    return cadCadenceOfferKeyOf(this.db, offer);
  }

  /** @see ledger-cadence.ts#offerVersionKey */
  offerVersionKey(offer: Record<string, unknown> | null | undefined): string | null {
    return cadOfferVersionKey(this.db, offer);
  }

  /** Keep the offer writer's refusal on an active cadence with no offer, or in place of a weak one (ledger-cadence.ts). */
  setCadenceOfferSkip(input: {
    prospectId: number;
    playName: string;
    skip: Record<string, unknown>;
    replacing?: string;
  }): boolean {
    return cadSetCadenceOfferSkip(this.db, input);
  }

  /** Keep the offer the LinkedIn close makes, or that there is none, on an active cadence (ledger-cadence.ts). */
  setCadenceCloseOffer(input: {
    prospectId: number;
    playName: string;
    activeOffer: string;
    close?: Record<string, unknown>;
    closeSkip?: Record<string, unknown>;
  }): boolean {
    return cadSetCadenceCloseOffer(this.db, input);
  }

  /** The queue row a cadence started from, else its address's newest sent row (ledger-cadence.ts). */
  cadenceQueueRow(
    prospectId: number,
    playName: string,
  ): { id: number; payload: Record<string, unknown>; source: string } | null {
    return cadCadenceQueueRow(this.db, prospectId, playName);
  }

  /** The cadence each queue row started, for a page of rows (ledger-cadence.ts). */
  cadencesForQueueRows(
    rows: ReadonlyArray<{ id: number; prospect_id: number | null; play_name: string }>,
  ): Map<number, QueueRowCadence> {
    return cadCadencesForQueueRows(this.db, rows);
  }

  /** Each cadence's saved plan for its current enrolment, keyed `prospect_id|play_name` (ledger-cadence.ts). */
  cadencePlansFor(
    cadences: ReadonlyArray<Pick<CadenceWithProspect, "prospect_id" | "play_name" | "enrolled_at">>,
  ): Map<string, import("./types.ts").CadencePlanStep[]> {
    return cadCadencePlansFor(this.db, cadences);
  }

  /**
   * LinkedIn invite events (send, withdrawal) for a prospect and play, any
   * status: marked `kind: "linkedin_invite"` at any step, or legacy step-0 rows.
   */
  listLinkedInInviteEvents(prospectId: number, playName: string): SequenceEventRecord[] {
    return cadListLinkedInInviteEvents(this.db, prospectId, playName);
  }

  /** LinkedIn invite events for many prospects, every play, in one query: see listLinkedInInviteEventsForProspects. */
  listLinkedInInviteEventsForProspects(prospectIds: number[]): SequenceEventRecord[] {
    return cadListLinkedInInviteEventsForProspects(this.db, prospectIds);
  }

  /** Complete cadences whose connection request stayed due and unsent too long: see expireUnsentLinkedInInvites. */
  expireUnsentLinkedInInvites(input: {
    before: Date;
    note: string;
  }): Array<{ prospect_id: number; play_name: string }> {
    return cadExpireUnsentLinkedInInvites(this.db, this.drafts, input);
  }

  /** Sent LinkedIn invites still waiting on an answer, whatever their cadence: see listLinkedInInviteCadences. */
  listLinkedInInviteCadences(): Array<{
    prospect_id: number;
    play_name: string;
    opted_out: number;
  }> {
    return cadListLinkedInInviteCadences(this.db);
  }

  /** Merge fields into one sequence event's metadata (status unchanged). False when the row is gone. */
  mergeSequenceEventMetadata(id: number, metadata: Record<string, unknown>): boolean {
    return cadUpdateLinkedInInviteEvent(this.db, { id, metadata });
  }

  /** Merge into an invite event's metadata, optionally marking it failed: see updateLinkedInInviteEvent. */
  updateLinkedInInviteEvent(input: {
    id: number;
    status?: "failed";
    metadata: Record<string, unknown>;
  }): boolean {
    return cadUpdateLinkedInInviteEvent(this.db, input);
  }

  /** Record a marked LinkedIn invite send/withdrawal: see recordLinkedInInviteEvent. */
  recordLinkedInInviteEvent(input: {
    prospectId: number;
    playName: string;
    stepIndex: number;
    status: "sent" | "withdrawn";
    metadata?: Record<string, unknown>;
  }): number {
    return cadRecordLinkedInInviteEvent(this.db, input);
  }

  /** Push an active cadence's due time out without advancing it: see postponeCadence. */
  postponeCadence(input: { prospectId: number; playName: string; nextDueAt: string }): boolean {
    return cadPostponeCadence(this.db, input);
  }

  /** @see ledger-cadence.ts#holdCadence */
  holdCadence(input: {
    prospectId: number;
    playName: string;
    until: string;
    reason: string;
    returnDate?: string | null;
  }): boolean {
    return cadHoldCadence(this.db, input);
  }

  /** @see ledger-cadence.ts#setCadenceHoldReason */
  setCadenceHoldReason(input: { prospectId: number; playName: string; reason: string }): void {
    cadSetCadenceHoldReason(this.db, input);
  }

  listActiveCadences(opts: { dueByIso?: string } = {}): CadenceWithProspect[] {
    return cadListActiveCadences(this.db, opts);
  }

  listAllCadences(): CadenceWithProspect[] {
    return cadListAllCadences(this.db);
  }

  /** @see ledger-cadence.ts#getCadence */
  getCadence(prospectId: number, playName: string): CadenceWithProspect | null {
    return cadGetCadence(this.db, prospectId, playName);
  }

  /** @see ledger-cadence.ts#listCadencesForProspect */
  listCadencesForProspect(prospectId: number): CadenceWithProspect[] {
    return cadListCadencesForProspect(this.db, prospectId);
  }

  advanceCadence(input: {
    prospectId: number;
    playName: string;
    newStep: number;
    nextDueAt: string | null;
  }): void {
    cadAdvanceCadence(this.db, this.drafts, input);
  }

  /** @see ledger-cadence.ts#recordCadenceSendError */
  recordCadenceSendError(input: { prospectId: number; playName: string; error: string }): void {
    cadRecordCadenceSendError(this.db, input);
  }

  /** @see ledger-cadence.ts#clearCadenceSendError */
  clearCadenceSendError(input: { prospectId: number; playName: string; onlyIf?: string }): void {
    cadClearCadenceSendError(this.db, input);
  }

  setCadenceStatus(input: {
    prospectId: number;
    playName: string;
    status: "active" | "replied" | "breakup" | "completed" | "bounced" | "off-icp" | "unsubscribed";
  }): void {
    cadSetCadenceStatus(this.db, this.drafts, input);
    this.syncCadencePresence([input.prospectId]);
  }

  stopCadence(input: {
    prospectId: number;
    playName: string;
    reason: Exclude<CadenceEndReason, "invite_expired">;
    note?: string;
    /** The caller is the send worker holding this cadence's sending marker; see ledger-cadence.ts. */
    holdingSendingMarker?: boolean;
  }): boolean {
    const stopped = cadStopCadence(this.db, this.drafts, input);
    if (stopped) this.syncCadencePresence([input.prospectId]);
    return stopped;
  }

  /**
   * Mirror these prospects' cadences into the shared `cadence_presence`
   * table, so other workspaces see who is in a live sequence here. Never
   * fails the ledger write it follows: a shared-DB error is logged, and the
   * next server start re-syncs every cadence (`backfillCadencePresence`).
   */
  private syncCadencePresence(prospectIds: number[]): void {
    if (!this.presence) return;
    try {
      this.presenceDb().syncCadencePresence(
        this.presence.workspace,
        readCadencePresence(this.db, prospectIds),
        { prospectIds },
      );
    } catch (err) {
      logEvent(
        "shared_db.write_failed",
        { message_120: ((err as Error).message ?? "").slice(0, 120) },
        "warn",
      );
    }
  }

  /** The shared DB the presence rows go to: the process-wide handle when it is that file. */
  private presenceDb(): SharedDb {
    const presence = this.presence!;
    if (presence.sharedPath === sharedDbPath()) return getSharedDb();
    presence.own ??= new SharedDb(presence.sharedPath);
    return presence.own;
  }

  /**
   * Mirror every cadence of this ledger into `cadence_presence` and drop
   * this workspace's rows for cadences it no longer has: one idempotent pass
   * at server start. Null for a ledger that mirrors nothing (fixture and demo
   * databases) or when the shared file can't be used.
   */
  backfillCadencePresence(): { changed: number; removed: number } | null {
    if (!this.presence) return null;
    try {
      return this.presenceDb().syncCadencePresence(
        this.presence.workspace,
        readCadencePresence(this.db),
        "all",
      );
    } catch (err) {
      logEvent(
        "shared_db.write_failed",
        { message_120: ((err as Error).message ?? "").slice(0, 120) },
        "warn",
      );
      return null;
    }
  }

  setCadenceDraft(input: {
    prospectId: number;
    playName: string;
    draft: {
      subject: string;
      body: string;
      flags: string[];
      payload: unknown;
      /** The config the preview was written under (`draftConfigKey` in plays). */
      configKey?: string;
    };
    /** Why the preview being replaced was discarded (ledger-drafts.ts); default `redraft`. */
    discardReason?: DraftDiscardReason;
    /** Store only while the cadence is still on this step of this enrolment, with this offer (ledger-cadence.ts). */
    expect?: {
      currentStep: number;
      enrolledAt: string;
      stepId?: string;
      offerKey?: string | null;
    };
  }): boolean {
    return cadSetCadenceDraft(this.db, this.drafts, input);
  }

  getCadenceDraft(input: { prospectId: number; playName: string }): {
    subject: string;
    body: string;
    flags: string[];
    payload: unknown;
    draftedAt: string;
    configKey?: string;
  } | null {
    return cadGetCadenceDraft(this.db, input);
  }

  clearCadenceDraft(input: { prospectId: number; playName: string }): void {
    cadClearCadenceDraft(this.db, this.drafts, input);
  }

  /** Drop the stored next-step preview, unless a send holds the row (ledger-cadence.ts). */
  discardCadenceDraft(input: {
    prospectId: number;
    playName: string;
    reason: DraftDiscardReason;
  }): boolean {
    return cadDiscardCadenceDraft(this.db, this.drafts, input);
  }

  /** Every draft version a queue row or cadence step went through, newest first (ledger-drafts.ts). */
  draftVersionsFor(slot: DraftSlot): DraftVersionRow[] {
    return this.drafts.versionsFor(slot);
  }

  /** Per play, per angle: offered / rotated away / redrafted / sent / auto-sent, counting distinct prospects. */
  angleUsageByPlay(): Record<string, AngleUsageRow[]> {
    return this.drafts.angleUsageByPlay();
  }

  /** Per play, channel, stage and angle: people reached and replied, against the play's other angles (ledger-drafts.ts). */
  angleOutcomesByStage(): AngleOutcomeRow[] {
    return this.drafts.angleOutcomesByStage();
  }

  /** Per play: draft-version counts by outcome, intro and follow-up apart. */
  draftUsageByPlay(): Record<string, DraftUsageByStep> {
    return this.drafts.draftUsageByPlay();
  }

  /** Per play: draft-version counts by outcome, voice card on versus off. */
  draftUsageByVoice(): Record<string, { voiced: DraftUsage; plain: DraftUsage }> {
    return this.drafts.draftUsageByVoice();
  }

  /** Intro draft outcomes by first-touch format arm (see ledger-drafts.ts). */
  draftUsageByFormat(): Record<string, Record<string, DraftUsage>> {
    return this.drafts.draftUsageByFormat();
  }

  /** Intro email draft outcomes by how they open (see ledger-drafts.ts). */
  draftUsageByOpening(): Record<string, Record<string, DraftUsage>> {
    return this.drafts.draftUsageByOpening();
  }

  /** @see ledger-inbox.ts#InboxStore.upsertInboxDraft */
  upsertInboxDraft(input: {
    member?: string | null;
    threadKey: string;
    inboundEmailId: string;
    toEmail: string;
    subject: string;
    identityId: string | null;
    body: string;
    status?: "needs_decision" | null;
  }): void {
    this.inbox.upsertInboxDraft(input);
  }

  /** @see ledger-inbox.ts#InboxStore.setInboxDraftSteer */
  setInboxDraftSteer(threadKey: string, steer: string | null): void {
    this.inbox.setInboxDraftSteer(threadKey, steer);
  }

  /** @see ledger-inbox.ts#InboxStore.setInboxDraftBody */
  setInboxDraftBody(threadKey: string, body: string, status: "needs_decision" | null): void {
    this.inbox.setInboxDraftBody(threadKey, body, status);
  }

  clearInboxDraft(threadKey: string): void {
    this.inbox.clearInboxDraft(threadKey);
  }

  /** @see ledger-inbox.ts#InboxStore.recordInboxSent */
  recordInboxSent(input: {
    threadKey: string;
    toEmail: string;
    subject: string;
    body: string;
    identityId: string | null;
    requestId: string | null;
  }): void {
    this.inbox.recordInboxSent(input);
  }

  /** @see ledger-inbox.ts#InboxStore.getInboxThreads */
  getInboxThreads(): Map<
    string,
    {
      draftBody: string | null;
      sent: { body: string; sentAt: string }[];
      steer: string | null;
      status: "needs_decision" | null;
    }
  > {
    return this.inbox.getInboxThreads();
  }

  /**
   * Atomic CAS claim of the sending marker: two concurrent Send clicks can't
   * double-fire. `staleCutoffIso` lets a fresh click reclaim a marker stranded
   * by a restart before the cold-boot sweep (else the row 409s until reboot).
   */
  claimCadenceSendingMarker(input: {
    prospectId: number;
    playName: string;
    startedAtIso: string;
    staleCutoffIso?: string;
    expect?: { enrolledAt: string; currentStep: number };
  }): boolean {
    return this.claimMarker({
      table: "cadence_state",
      pkeyWhere:
        "prospect_id = ? AND play_name = ?" +
        (input.expect ? " AND enrolled_at = ? AND current_step = ? AND status = 'active'" : ""),
      column: "sending_started_at",
      pkeyValues: [
        input.prospectId,
        input.playName,
        ...(input.expect ? [input.expect.enrolledAt, input.expect.currentStep] : []),
      ],
      startedAtIso: input.startedAtIso,
      ...(input.staleCutoffIso ? { staleCutoffIso: input.staleCutoffIso } : {}),
    });
  }

  /** Release the sending marker for this cadence (sets sending_started_at = NULL). */
  clearCadenceSendingMarker(input: {
    prospectId: number;
    playName: string;
    startedAtIso?: string;
  }): void {
    this.clearMarker({
      table: "cadence_state",
      pkeyWhere:
        "prospect_id = ? AND play_name = ?" +
        (input.startedAtIso ? " AND sending_started_at = ?" : ""),
      column: "sending_started_at",
      pkeyValues: [
        input.prospectId,
        input.playName,
        ...(input.startedAtIso ? [input.startedAtIso] : []),
      ],
    });
  }

  /** @see ledger-cadence.ts#sweepStaleCadenceSends */
  sweepStaleCadenceSends(input: { now: Date; maxAgeMs: number }): Array<{
    prospectId: number;
    playName: string;
    startedAt: string;
    ageMs: number;
    actuallySent: boolean;
  }> {
    return cadSweepStaleCadenceSends(this.db, input);
  }

  findProspectByEmail(email: string): { id: number } | null {
    const local = this.prospects.findProspectByEmail(email);
    if (local) return local;
    const person = this.people?.find({ email });
    return person ? this.prospects.findProspectBySharedPersonId(person.id) : null;
  }

  /**
   * Everything this workspace knows that names a person's company: the
   * prospect's address and company, and the identity every queue row for
   * them carries (stated domain, website, company). What the do-not-contact
   * gates match.
   */
  contactIdentityFor(input: {
    prospectId?: number | null;
    email?: string | null;
  }): ContactIdentity {
    const prospect =
      input.prospectId != null
        ? this.getProspectById(input.prospectId)
        : input.email
          ? this.getProspectByEmail(input.email)
          : null;
    const payloads = this.queue.contactPayloadsFor({
      prospectId: prospect?.id ?? input.prospectId ?? null,
      email: input.email ?? prospect?.email ?? null,
    });
    return mergeContactIdentities(
      { email: [input.email, prospect?.email], company: prospect?.company },
      ...payloads.map((raw) => {
        try {
          return queuePayloadIdentity(JSON.parse(raw));
        } catch {
          return {};
        }
      }),
    );
  }

  /** @see ledger-queue.ts#QueueStore.rejectUnsentForDoNotContact */
  rejectUnsentForDoNotContact(id: number, notes: string): boolean {
    return this.queue.rejectUnsentForDoNotContact(id, notes);
  }

  /** Full prospect record by any verified email alias of the shared person. */
  getProspectByEmail(email: string): ProspectRecord | null {
    const found = this.findProspectByEmail(email);
    return found ? this.getProspectById(found.id) : null;
  }

  resolveProspectForLinkedInReply(input: {
    email?: string;
    linkedinUrl?: string;
  }): { status: "matched"; prospectId: number } | { status: "unmatched" } | { status: "conflict" } {
    const emailId = input.email ? (this.findProspectByEmail(input.email)?.id ?? null) : null;
    return this.prospects.resolveProspectForLinkedInReply(input, emailId);
  }

  /** Ledger facts the LinkedIn invite guard reads (linkedin-guard.ts). */
  linkedInGuardFacts(prospectId: number): LinkedInGuardFacts | null {
    return linkedInGuardFacts(this.db, prospectId);
  }

  /**
   * Copy the invites this ledger already recorded into the shared
   * `linkedin_touched` table, once per ledger file, so profiles invited before
   * the guard existed still exclude other plays and workspaces. It reads only
   * the connection this ledger holds: another workspace's history is loaded by
   * the explicit import, never from a guard call.
   */
  backfillLinkedInTouched(shared: SharedDb): void {
    const workspace = currentWorkspaceName();
    shared.importLinkedInInvites(`linkedin-invites:${this.path}`, () =>
      linkedInInviteHistory(this.db).map((h) => ({
        slug: h.slug,
        source: `invite:${workspace}`,
        touchedAt: h.touchedAt,
      })),
    );
  }

  suppressCadencesForReply(prospectId: number, accountKey?: string) {
    const out = suppressCadencesForReply(this.db, this.drafts, prospectId, accountKey);
    if (out.cadencesStopped > 0) this.syncCadencePresence([prospectId]);
    return out;
  }

  recordLinkedInReply(input: {
    prospectId: number;
    accountKey?: string;
    source: string;
    externalEventId: string;
    occurredAt: string;
    /** The message text, when the channel supplies one. Feeds the composer. */
    body?: string | null;
    /** The reply's label (REPLY_INTENTS), when the inbox store already has one. */
    intent?: string | null;
    /** The label fell under the classifier's confidence floor. */
    intentReview?: boolean;
  }): {
    duplicate: boolean;
    prospectId: number;
    cadencesStopped: number;
    inFlightSends: number;
  } {
    const out = cadRecordLinkedInReply(this.db, this.drafts, input);
    if (out.cadencesStopped > 0) this.syncCadencePresence([out.prospectId]);
    return out;
  }

  /** @see ledger-cadence.ts#setLinkedInReplyIntent */
  setLinkedInReplyIntent(input: {
    source: string;
    externalEventId: string;
    intent: string;
    intentReview?: boolean;
    prospectId?: number;
  }): number[] {
    return cadSetLinkedInReplyIntent(this.db, input);
  }

  /** @see ledger-cadence.ts#setChannelEventIntent */
  setChannelEventIntent(input: {
    id: number;
    prospectId: number;
    intent: string;
    intentReview?: boolean;
  }): boolean {
    return cadSetChannelEventIntent(this.db, input);
  }

  /** @see ledger-cadence.ts#recordLinkedInOptOut */
  recordLinkedInOptOut(input: Parameters<typeof cadRecordLinkedInOptOut>[1]): boolean {
    return cadRecordLinkedInOptOut(this.db, input);
  }

  /**
   * Expire live `breakup-revive` queue rows for a prospect who just replied:
   * only ever touches `target_queue`, so the write itself lives in
   * `QueueStore.expireBreakupReviveQueue`; this delegate keeps every
   * reply-handling call site above (`stopCadence`, `recordLinkedInReply`,
   * `recordProspectReply`) unchanged.
   */
  expireBreakupReviveQueue(prospectId: number, reason: string): void {
    this.queue.expireBreakupReviveQueue(prospectId, reason);
  }

  /** @see ledger-inbox.ts#InboxStore.listRepliedProspectEmails */
  listRepliedProspectEmails(): string[] {
    return this.inbox.listRepliedProspectEmails();
  }

  listInboxArchives(): Map<number, string> {
    return this.inbox.listInboxArchives();
  }

  /** @see ledger-inbox.ts#InboxStore.archiveInboxConversation */
  archiveInboxConversation(
    prospectId: number,
    observedReplyIds: string[],
  ): "archived" | "stale" | "missing" {
    return this.inbox.archiveInboxConversation(prospectId, observedReplyIds);
  }

  restoreInboxConversation(prospectId: number): void {
    this.inbox.restoreInboxConversation(prospectId);
  }

  /** @see ledger-inbox.ts#InboxStore.recordInboxReply */
  recordInboxReply(row: {
    id: string;
    threadKey: string;
    prospectId: number;
    playName?: string | null;
    fromEmail: string;
    subject?: string | null;
    body: string;
    receivedAt: string;
    sourceIdentityId?: string | null;
    threadId?: string | null;
    messageId?: string | null;
    kind?: ReplyKind | null;
  }): boolean {
    return this.inbox.recordInboxReply(row);
  }

  /** @see ledger-inbox.ts#InboxStore.setInboxReplyAutoClassification */
  setInboxReplyAutoClassification(
    id: string,
    input: {
      reason: string;
      returnDate: string | null;
      successor: AutoReplySuccessor | null;
      escalate?: boolean;
    },
  ): void {
    this.inbox.setInboxReplyAutoClassification(id, input);
  }

  /** @see ledger-inbox.ts#InboxStore.getInboxReplyAutoClassification */
  getInboxReplyAutoClassification(id: string) {
    return this.inbox.getInboxReplyAutoClassification(id);
  }

  /** @see ledger-inbox.ts#InboxStore.listInboxReplyAutoClassifications */
  listInboxReplyAutoClassifications(ids: readonly string[]) {
    return this.inbox.listInboxReplyAutoClassifications(ids);
  }

  /** @see ledger-inbox.ts#InboxStore.listAutoRepliesSince */
  listAutoRepliesSince(sinceIso: string): InboxReplyRecord[] {
    return this.inbox.listAutoRepliesSince(sinceIso);
  }

  /** Policy-block (or other kind) bounces recorded since `sinceIso`, oldest first. */
  listBouncesSince(input: { kind: string; sinceIso: string }): Array<{
    recipient: string;
    prospect_id: number | null;
    status_code: string | null;
    bounced_at: string;
  }> {
    return delivListBouncesSince(this.db, input);
  }

  /** @see ledger-inbox.ts#InboxStore.setInboxReplyIntent */
  setInboxReplyIntent(
    id: string,
    intent: string | null,
    intentReason: string | null,
    details?: InboxReplyIntentDetails,
  ): void {
    this.inbox.setInboxReplyIntent(id, intent, intentReason, details);
  }

  /** @see ledger-inbox.ts#InboxStore.claimInboxReplyForTriage */
  claimInboxReplyForTriage(id: string): boolean {
    return this.inbox.claimInboxReplyForTriage(id);
  }

  /**
   * Round-2 correction (#663, F-1): thin delegate to
   * `InboxStore.peekInboxReplyIntent`: see that method's doc for why a
   * caller that lost `claimInboxReplyForTriage` cannot treat "not the
   * winner" as "not unsubscribe" and must read this back instead.
   */
  peekInboxReplyIntent(id: string): { pending: boolean; intent: string | null } {
    return this.inbox.peekInboxReplyIntent(id);
  }

  /**
   * Cold-boot recovery for `claimInboxReplyForTriage` (round-2 correction,
   * #558): every other claim-marker in this file
   * (claimCadenceSendingMarker/sweepStaleCadenceSends,
   * claimQueueSendingMarker/sweepStaleQueueSends,
   * claimRunningTrigger/sweepStaleRunningTriggers) has a paired sweep so a
   * crash between the claim UPDATE and the try/catch's release doesn't
   * strand the marker forever. This one didn't: a process death mid-triage
   * left `intent = '__triage_pending__'` permanently on the row. It could
   * never be re-claimed (the claim UPDATE only matches `intent IS NULL`) or
   * classified again, and the non-`ReplyIntent` sentinel was exposed to
   * every reader of `intent` (`listInboxReplyIntents`, the /inbox route).
   * Unlike the other markers, the claim here has no `started_at` column to
   * age against. It's held only for the duration of one in-process `await
   * triageEmails(...)`, which cannot survive past that process's death, so
   * there's no `maxAgeMs`: cold boot (called once, like the other sweeps,
   * from apps/server/src/bin.ts) is the only moment a stranded claim can be
   * told apart from one a live process still holds. Returns the number of
   * rows reset so the caller can log it.
   *
   * Known trade-off: a claim held by a live `intel backfill-intent` CLI
   * process at the instant the server boots is cleared too, and the next
   * poll may re-claim that row. The cost is one duplicated triage call
   * (cents) whose result is the same category: last writer wins, no data
   * is lost. Telling the two apart would need a claim timestamp column and
   * an age-gated sweep; not worth a schema change for that window.
   */
  sweepStaleInboxReplyTriage(): number {
    return this.inbox.sweepStaleInboxReplyTriage();
  }

  /** @see ledger-inbox.ts#InboxStore.listInboxReplyIntents */
  listInboxReplyIntents(ids: string[]): ReturnType<InboxStore["listInboxReplyIntents"]> {
    return this.inbox.listInboxReplyIntents(ids);
  }

  /** All persisted inbound replies for one prospect, oldest first. */
  listInboxRepliesForProspect(prospectId: number): InboxReplyRecord[] {
    return this.inbox.listInboxRepliesForProspect(prospectId);
  }

  /** Recent human replies on a play with one of the given intents (#813). */
  listRepliesByIntentForPlay(
    playName: string,
    intents: readonly string[],
    limit = 20,
  ): InboxReplyRecord[] {
    return this.inbox.listRepliesByIntentForPlay(playName, intents, limit);
  }

  /** @see ledger-inbox.ts#InboxStore.listInboxReplyIds */
  listInboxReplyIds(): Set<string> {
    return this.inbox.listInboxReplyIds();
  }

  /** @see ledger-inbox.ts#InboxStore.listUntriagedHumanReplies */
  listUntriagedHumanReplies(limit = 200, sinceIso?: string): InboxReplyRecord[] {
    return this.inbox.listUntriagedHumanReplies(limit, sinceIso);
  }

  /** Untriaged human replies the live poll missed, with failure backoff: the retry sweep's target. */
  listStaleUntriagedHumanReplies(
    opts: Parameters<InboxStore["listStaleUntriagedHumanReplies"]>[0],
  ): InboxReplyRecord[] {
    return this.inbox.listStaleUntriagedHumanReplies(opts);
  }

  /** Every human reply not mid-triage, oldest first: `backfill-intent --reclassify`'s target. */
  listHumanRepliesForReclassify(
    opts: { sinceIso?: string; limit?: number } = {},
  ): InboxReplyRecord[] {
    return this.inbox.listHumanRepliesForReclassify(opts);
  }

  /** @see ledger-inbox.ts#InboxStore.listProspectIdsWithReplies */
  listProspectIdsWithReplies(): number[] {
    return this.inbox.listProspectIdsWithReplies();
  }

  /** @see ledger-inbox.ts#InboxStore.listInboxRepliesForProspects */
  listInboxRepliesForProspects(prospectIds: readonly number[]): Map<number, InboxReplyRecord[]> {
    return this.inbox.listInboxRepliesForProspects(prospectIds);
  }

  /** Full prospect record by id (PK seek). Avoids loading every prospect to find one. */
  getProspectById(id: number): ProspectRecord | null {
    const prospect = this.prospects.withSharedIdentity(this.prospects.getProspectRow(id));
    return this.prospects.attachMailAddress(prospect, id);
  }

  /**
   * `getProspectById` for a set of ids at once (#935): one statement per
   * chunk of ids, the rows joined to their shared people, then the
   * shared-identity overlay per row in memory. No mail address: the inbox's
   * conversation list, the one reader, shows name, company, email and source
   * only. A missing id has no entry.
   */
  listProspectsByIds(ids: readonly number[]): Map<number, ProspectRecord> {
    return this.prospects.getProspectsByIds(ids);
  }

  /**
   * Paid-lookup caches live in the cross-workspace SHARED DB (shared-db.ts):
   * the same person must never be bought twice across products. Delegated to
   * `LedgerCache` (ledger-cache.ts, #618), which keeps the same contracts.
   */
  getCachedEnrichment(
    email: string,
  ): { result_json: string; fetched_at: string; status: string | null } | null {
    return this.cache.getCachedEnrichment(email);
  }

  getCachedLinkedIn(
    queryKey: string,
  ): { url: string | null; status: string; fetched_at: string } | null {
    return this.cache.getCachedLinkedIn(queryKey);
  }

  setCachedLinkedIn(queryKey: string, url: string | null): void {
    this.cache.setCachedLinkedIn(queryKey, url);
  }

  setCachedEnrichment(email: string, resultJson: string): void {
    this.cache.setCachedEnrichment(email, resultJson);
  }

  /** Write the row only when none has the key, across processes: true for the caller that wrote it. */
  claimCachedEnrichment(email: string, resultJson: string): boolean {
    return this.cache.claimCachedEnrichment(email, resultJson);
  }

  setCachedEnrichmentFailure(email: string, message: string): void {
    this.cache.setCachedEnrichmentFailure(email, message);
  }
  /** Rows under a namespaced cache prefix written since `sinceIso` (successes only). */
  countCachedEnrichmentSince(prefix: string, sinceIso: string): number {
    return this.cache.countCachedEnrichmentSince(prefix, sinceIso);
  }

  hasSettledPaymentReceipt(claimToken: string, requestId?: string): boolean {
    return this.receipts.hasSettledPaymentReceipt(claimToken, requestId);
  }

  reviseBridgeCharge(input: Parameters<ReceiptStore["reviseBridgeCharge"]>[0]): void {
    this.receipts.reviseBridgeCharge(input);
  }

  recordReconciledPayment(input: Parameters<ReceiptStore["recordReconciledPayment"]>[0]): number {
    return this.receipts.recordReconciledPayment(input);
  }

  recordReceipt(input: {
    playName: string;
    callType: string;
    /** Per-call USD cost. Every wrapper in `oneshot.ts` reads `result.cost`
     *  from the SDK response (declared on every result type in
     *  `@oneshot-agent/sdk@0.15.2+`) and forwards it here. NULL in the
     *  column when undefined: visible signal that the SDK omitted cost. */
    costUsd?: number;
    signedReceipt?: unknown;
    oneshotRequestId?: string;
    /** EmailIdentity id for email.send receipts: drives per-identity daily caps. */
    senderIdentity?: string;
    /** Call-time memo (the same value sent to OneShot); defaults to "{play} {callType}". */
    memo?: string;
    /** Call-time decisionContext blob; JSON-stringified into the column. */
    decisionContext?: unknown;
    /** Send-capacity reservation this email.send receipt consumes (issue #794). */
    reservationId?: number;
  }): number {
    return this.receipts.recordReceipt(input);
  }

  /**
   * Run `fn` under SQLite's write lock (BEGIN IMMEDIATE) so a sender pick's
   * capacity read and its reservation are one step across processes (#794).
   */
  withSendCapacityLock<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  /** Run `fn`'s ledger writes as one transaction: all of them land, or none. */
  inTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  reserveSendSlot(groupKey: string, identityId: string, now = new Date()): number {
    return sendReserveSendSlot(this.db, groupKey, identityId, now);
  }

  releaseSendReservation(id: number): void {
    sendReleaseSendReservation(this.db, id);
  }

  liveSendReservations(now = new Date()) {
    return sendLiveSendReservations(this.db, now);
  }

  getSenderAssignment(email: string): string | null {
    return sendGetSenderAssignment(this.db, email);
  }

  /** @see ledger-sending.ts#assignSender */
  assignSender(email: string, identityId: string): string {
    return sendAssignSender(this.db, email, identityId);
  }

  /** @see ledger-sending.ts#countEmailSendsSince */
  countEmailSendsSince(identityId: string, sinceUtcSqlite: string): number {
    return sendCountEmailSendsSince(this.db, identityId, sinceUtcSqlite);
  }

  /** @see ledger-sending.ts#hasPriorEmailSend */
  hasPriorEmailSend(email: string): boolean {
    return sendHasPriorEmailSend(this.db, email);
  }

  /** @see ledger-sending.ts#firstEmailSendAt */
  firstEmailSendAt(identityId: string): string | null {
    return sendFirstEmailSendAt(this.db, identityId);
  }

  /**
   * Record one delivery failure. INSERT OR IGNORE on (message_id, recipient):
   * the sweep re-sees the same DSN every tick and it must count once. Returns
   * true only for a NEW bounce: callers gate receipt-tagging/logging on that.
   */
  recordBounce(input: {
    messageId: string;
    recipient: string;
    identityId: string | null;
    kind: BounceKind;
    statusCode: string | null;
    diagnostic: string | null;
    prospectId: number | null;
    bouncedAt: string;
  }): boolean {
    return delivRecordBounce(this.db, input);
  }

  /**
   * The hard bounce that suppresses this address, or null if it's still
   * sendable. HARD ONLY. A `block` is the receiving server refusing a message
   * on policy, not a statement that the mailbox is dead, so suppressing on it
   * would permanently burn valid prospects over one spam-filter verdict.
   * Soft bounces are transient by definition.
   */
  suppressionFor(email: string): BounceRecord | null {
    return delivSuppressionFor(this.db, email);
  }

  /**
   * A do-not-send verdict from the reply stream: the newest 'unsubscribe'
   * (they asked to stop) or 'auto_permanent' (their responder says the
   * mailbox is dead) captured from this address. Durable on purpose. It
   * outlives any one cadence, so a later play can never re-enroll and email
   * an unsubscribed or gone prospect. Sibling of suppressionFor (bounces).
   *
   * `kind` is the declared reason, not necessarily the row's raw `kind`
   * column: a reply whose phrase-classified `kind` stayed 'human' but whose
   * sentiment-triaged `intent` (issue #480) reads 'unsubscribe' is reported
   * here as 'unsubscribe' too (issue #666), since callers use this value to
   * choose between an "unsubscribed" and a "bounced" outcome.
   *
   * An opt-out (an unsubscribe reply, a call logged do-not-contact) is the
   * person's: it holds every verified address `findProspectByEmail` resolves
   * to them, and every local row of that person. A dead mailbox
   * (auto_permanent) holds only the address it came from.
   */
  contactSuppressionFor(email: string): { kind: string; received_at: string } | null {
    return delivContactSuppressionFor(this.db, email, this.personProspectIds(email));
  }

  /**
   * The local prospect rows an address belongs to: the one it resolves to
   * and, in the shared registry, every other row of the same person (legacy
   * aliases keep their own rows and emails in one workspace).
   */
  private personProspectIds(email: string): number[] {
    const found = this.findProspectByEmail(email);
    if (!found) return [];
    if (!this.people) return [found.id];
    return [...new Set([found.id, ...this.prospects.samePersonIds(found.id)])];
  }

  /** Permanent manual-stop hold used only by breakup-revive's final send backstop. */
  breakupReviveHoldFor(email: string): { reason: string; stopped_at: string } | null {
    const prospect = this.findProspectByEmail(email);
    if (!prospect) return null;
    return cadBreakupReviveHoldFor(this.db, prospect.id);
  }

  /** Bounce counts per sending identity since `sinceIso`. The doctor check's numerator. */
  bounceStatsByIdentity(opts: {
    sinceIso: string;
  }): Map<string, { hard: number; block: number; soft: number }> {
    return delivBounceStatsByIdentity(this.db, opts);
  }

  /** Most recent bounces for display (doctor detail lines, debugging). */
  listRecentBounces(opts: { limit?: number } = {}): BounceRecord[] {
    return delivListRecentBounces(this.db, opts);
  }

  /**
   * Count of distinct recorded delivery-failure events in the window, keyed
   * by `bounces`' own (message_id, recipient) PK. The Slack daily summary's
   * `bounced` total (issue #71 round-3 review finding). Deliberately NOT
   * derived from `sequence_events`: `pollInboxBounces` inserts one
   * sequence_events row PER CADENCE a bounced prospect is enrolled in, so a
   * single DSN for a prospect in 2+ concurrent cadences would be counted
   * multiple times there, and it skips sequence_events entirely for soft
   * bounces and for bounces on prospects with no ledger match. Both of
   * which still land here and still fire `notifySlackBounceRecorded`. This
   * table is the one row per real bounce event; `bounced_at` is NOT NULL on
   * every row (unlike sequence_events', which predates the column on old
   * rows), so no COALESCE fallback is needed. Sibling of
   * countAutoPermanentBounces (the reply-stream bounce path, which never
   * writes to this table).
   */
  countBounces(opts: { sinceIso?: string; untilIso?: string } = {}): number {
    return delivCountBounces(this.db, opts);
  }

  /**
   * Count of distinct dead-mailbox autoresponder events ("auto_permanent"
   * reply kind, see reply-classify.ts) in the window. The OTHER bounce
   * source the Slack daily summary's `bounced` total must include alongside
   * countBounces (DSN bounces never touch `sequence_events`; this reply-
   * stream path never touches `bounces`). Counted from `inbox_replies`, NOT
   * `sequence_events` (issue #71 round-1 correction): `pollInboxReplies`
   * (and the /inbox route's opportunistic capture) call `recordInboxReply`
   * for EVERY matched auto_permanent email unconditionally, but only write a
   * `sequence_events` row inside the `listCadencesForProspect(...).filter
   * (status active|paused)` loop right after. A dead-mailbox reply for a
   * prospect whose only cadence is already terminal (or who has none) still
   * fires `notifySlackBounceRecorded` and is persisted here, but would never
   * produce a `sequence_events` row to count. `inbox_replies.id` is the
   * provider's own message id and PRIMARY KEY (INSERT OR IGNORE), so each
   * real event is already exactly one row: no de-dup math needed, unlike
   * countBounces' sibling problem on the multi-cadence `sequence_events`
   * path.
   */
  countAutoPermanentBounces(opts: { sinceIso?: string; untilIso?: string } = {}): number {
    return delivCountAutoPermanentBounces(this.db, opts);
  }

  recordCanaryResult(input: {
    fromIdentity: string;
    toIdentity: string;
    placement: GmailPlacement;
    labelIds: string[];
    auth: { spf: AuthVerdict; dkim: AuthVerdict; dmarc: AuthVerdict };
    subject: string | null;
    sourcePlay: string | null;
    sameDomain: boolean;
    latencyMs: number | null;
  }): number {
    return delivRecordCanaryResult(this.db, input);
  }

  /** Newest placement test, or null if one has never been run. */
  latestCanaryResult(): CanaryResultRecord | null {
    return delivLatestCanaryResult(this.db);
  }

  /**
   * Subject + body of the most recent email this tool actually SENT, for the
   * placement canary to replay. Spam filters judge content, so testing with
   * invented copy would measure nothing that transfers to real outreach.
   * Reads the persisted draft off the sequence_events row (metadata_json
   * carries {subject, body} for sent email steps).
   */
  latestSentEmailCopy(
    opts: { playName?: string } = {},
  ): { subject: string; body: string; playName: string } | null {
    return delivLatestSentEmailCopy(this.db, opts);
  }

  /** @see ledger-cadence.ts#recentSentEmailBodies */
  recentSentEmailBodies(opts: { playName: string; stepIndex: number; limit?: number }): string[] {
    return cadRecentSentEmailBodies(this.db, opts);
  }

  getReceipt(id: number): ReceiptRecord | null {
    return this.receipts.getReceipt(id);
  }

  /** Trim pre-slimming receipt payloads (see `slimReceiptPayload`). Dry run unless `apply`. */
  compactReceiptPayloads(opts: { apply: boolean }): ReceiptCompaction {
    return this.receipts.compactPayloads(opts);
  }

  listReceipts(
    opts: { playName?: string; sinceIso?: string; limit?: number } = {},
  ): ReceiptRecord[] {
    return this.receipts.listReceipts(opts);
  }

  listReceiptSummaries(
    opts: { playName?: string; sinceIso?: string; limit?: number } = {},
  ): ReturnType<ReceiptStore["listReceiptSummaries"]> {
    return this.receipts.listReceiptSummaries(opts);
  }

  /** Run a read-only SQL query over the already-open ledger connection (avoids reopening SQLite). */
  queryReadOnly<T>(sql: string, ...args: unknown[]): T[] {
    return this.queue.queryReadOnly<T>(sql, ...args);
  }

  receiptCountsByPlay(): Array<{ play_name: string; count: number; total_usd: number }> {
    return this.receipts.receiptCountsByPlay();
  }

  /**
   * Link legacy workspace IDs without renumbering any queue, cadence or
   * reply history. The transaction body lives in `ProspectStore.refreshSharedIdentity`
   * (issue #751 round-1 correction); `Ledger` keeps this method for
   * backward-compat call sites and the module-level singleton getter below.
   */
  refreshSharedPeople(): void {
    this.prospects.refreshSharedIdentity();
  }

  /** Add membership to the same person, preserving this workspace's independent history. */
  linkSharedProspect(personId: string): number {
    const person = this.people?.get(personId);
    if (!person) throw Error("Shared person does not exist");
    const { id, ...identity } = person;
    return this.upsertProspect({ ...identity, shared_person_id: id, source: "workspace-link" });
  }

  /**
   * Upsert with shared-identity resolution. The transaction body lives in
   * `ProspectStore.upsertProspectWithIdentity` (issue #751 round-1
   * correction); `Ledger` keeps this method name for its existing public
   * signature, return value, and transaction boundary.
   */
  upsertProspect(input: Partial<ProspectRecord> & { email?: string | null }): number {
    return this.prospects.upsertProspectWithIdentity(input);
  }

  /**
   * Backfill identity columns that are NULL on an existing prospect. The only
   * such path (`upsertProspect` never writes twice). COALESCE on purpose: a
   * backfill must never clobber a URL a finder already resolved, and
   * `undefined`/`null` leaves the column untouched. True when a column changed.
   */
  updateProspectIdentity(
    id: number,
    patch: {
      linkedin_url?: string | null;
      phone?: string | null;
      company?: string | null;
      source_profile_url?: string | null;
      title?: string | null;
    },
  ): boolean {
    if (this.people) {
      const row = this.prospects.getProspectRow(id);
      if (row) {
        const effective = { ...row };
        for (const key of [
          "linkedin_url",
          "phone",
          "company",
          "source_profile_url",
          "title",
        ] as const)
          if (!effective[key] && patch[key]?.trim()) effective[key] = patch[key]!.trim();
        const canonical = this.people.resolve(effective, row.shared_person_id ?? undefined);
        patch = { ...patch };
        for (const key of ["linkedin_url", "phone", "company", "title"] as const)
          if (patch[key]?.trim()) patch[key] = canonical[key];
      }
    }
    return this.prospects.updateProspectIdentity(id, patch);
  }

  /**
   * Correct a prospect's current role from research. `updateProspectIdentity`
   * is write-once by design (COALESCE), which is right for identity fields
   * captured at finder time but wrong for a title the LinkedIn history says
   * has changed since. Plain overwrite of the given keys only; the finder's
   * originals live inside the dossier person record, not in new columns.
   */
  setProspectCurrentRole(id: number, patch: { title?: string; company?: string }): boolean {
    const sharedId = this.people && this.getProspectById(id)?.shared_person_id;
    if (sharedId) this.people!.setRole(sharedId, patch);
    return this.prospects.setProspectCurrentRole(id, patch);
  }

  /**
   * Record the person-level ICP verdict for a prospect. Overwrites. A
   * re-audit with better data (a real title instead of a stale event bio)
   * must be able to flip an earlier call in either direction.
   *
   * `unclear` is a real, persisted verdict: qualifyPerson is 4-state, and
   * writing its ambiguity as NULL made "we looked and couldn't tell"
   * indistinguishable from "never judged". It is PROVISIONAL, not settled:
   * _qualify.ts escalates `unclear` rather than dropping a candidate, so a
   * re-audit re-judges those rows (picking up role text that arrived since)
   * and skips only pass/reject. Suppression is unaffected. The cadence gate
   * tests `=== "reject"`, so `unclear` fails open exactly as NULL did.
   * `transient` is never persisted; it stays a retry signal.
   *
   * Full contract now lives on `ProspectStore.setProspectIcpVerdict`
   * (ledger-prospects.ts); this thin delegate keeps the existing call site
   * unchanged. STATUS.md's `null`/`unclear` fail-open reference has been
   * updated to point at the new location.
   */
  setProspectIcpVerdict(
    id: number,
    verdict: "pass" | "reject" | "unclear",
    reason?: string | null,
  ): void {
    this.prospects.setProspectIcpVerdict(id, verdict, reason);
  }

  /** @see ledger-prospects.ts#ProspectStore.setProspectDossier */
  setProspectDossier(id: number, dossier: string | null): void {
    this.prospects.setProspectDossier(id, dossier);
  }

  /** @see ledger-prospects.ts#ProspectStore.setProspectAngle */
  setProspectAngle(id: number, angle: string | null, opts?: { approvedAt?: string | null }): void {
    this.prospects.setProspectAngle(id, angle, opts);
  }

  /** A revision of the angle was proposed for review (#813). */
  setProspectAngleProposedAt(id: number, at: string | null): void {
    this.prospects.setProspectAngleProposedAt(id, at);
  }

  /**
   * Write ONE half of a prospect's dossier without clobbering the other.
   *
   * `research-prospects` owns the `person` half and `research-products` owns
   * `product`, and each was doing read → merge → write with the read outside
   * any transaction. Two writers, one column, a wide window between them: the
   * later write silently reverts the earlier one.
   *
   * The race is easy to hit: the workspace server researches a prospect
   * while a script holds a merge in flight, and the curated person half
   * vanishes under an API one, with the reads seconds apart.
   *
   * BEGIN IMMEDIATE via `db.transaction` takes the write lock before the
   * re-read, so the merge sees the current value and no one can interleave
   * between the two statements.
   */
  mergeProspectDossierHalf(
    id: number,
    half: "person" | "product",
    value: unknown,
    slice?: number,
  ): void {
    this.prospects.mergeProspectDossierHalf(id, half, value, slice);
  }

  listAudienceBuyers(engagedOnly = false): ProspectRecord[] {
    return this.prospects.listAudienceBuyers(engagedOnly);
  }

  /** @see ledger-prospects.ts#ProspectStore.listProspectsMissingLinkedIn */
  listProspectsMissingLinkedIn(opts: { limit?: number; play?: string } = {}): Array<{
    id: number;
    name: string | null;
    company: string | null;
    email: string | null;
    source: string | null;
    source_profile_url: string | null;
  }> {
    return this.prospects.listProspectsMissingLinkedIn(opts);
  }

  /** @see ledger-prospects.ts#ProspectStore.listProspectsForResearch */
  listProspectsForResearch(
    opts: {
      scopes?: ReadonlyArray<"active" | "replied" | "unjudged" | "all">;
      includeResearched?: boolean;
      limit?: number;
    } = {},
  ): Array<{
    id: number;
    name: string | null;
    company: string | null;
    email: string | null;
    source: string | null;
    source_profile_url: string | null;
    linkedin_url: string | null;
    dossier_json: string | null;
  }> {
    return this.prospects.listProspectsForResearch(opts);
  }

  /** @see ledger-prospects.ts#ProspectStore.listProspectsForAngle */
  listProspectsForAngle(
    opts: {
      scopes?: ReadonlyArray<"active" | "replied" | "unjudged" | "all">;
      includeSynthesized?: boolean;
      limit?: number;
    } = {},
  ): Array<{
    id: number;
    name: string | null;
    company: string | null;
    email: string | null;
    source: string | null;
    source_profile_url: string | null;
    linkedin_url: string | null;
    dossier_json: string | null;
    angle_json: string | null;
  }> {
    return this.prospects.listProspectsForAngle(opts);
  }

  recordOutcome(input: {
    prospectId: number;
    playName?: string;
    outcome: DealOutcome;
    amountUsd?: number;
    notes?: string;
  }): number {
    return outRecordOutcome(this.db, input);
  }

  /** @see ledger-outcomes.ts#listLatestOutcomeRecordedAtByProspect */
  listLatestOutcomeRecordedAtByProspect(): Map<number, string> {
    return outListLatestOutcomeRecordedAtByProspect(this.db);
  }

  countOutcomes(
    opts: {
      sinceIso?: string;
      playName?: string;
      outcome?: string;
    } = {},
  ): number {
    return outCountOutcomes(this.db, opts);
  }

  outcomesByPlay(opts: { sinceIso?: string } = {}): Array<{
    play_name: string | null;
    meetings: number;
    sqls: number;
    won: number;
    lost: number;
    ghosted: number;
    won_value_usd: number;
  }> {
    return outOutcomesByPlay(this.db, opts);
  }

  listColdProspects(opts: {
    minDaysSinceLastEvent: number;
    maxDaysSinceLastEvent: number;
    limit?: number;
  }): Array<{
    id: number;
    name: string | null;
    email: string | null;
    company: string | null;
    linkedin_url: string | null;
    phone: string | null;
    last_event_at: string | null;
  }> {
    return sysListColdProspects(this.db, { ...opts, skipCountries: currentCountries().skip });
  }

  recordSequenceEvent(input: {
    prospectId: number;
    playName: string;
    stepIndex: number;
    channel: SequenceEventRecord["channel"];
    status: SequenceEventRecord["status"];
    metadata?: unknown;
    /** Original recorded send time when recovering a completed LinkedIn send. */
    createdAt?: string;
    /** The send receipt this step produced: links the step to its billable call
     *  so an outcome (reply/deal) can tag the receipt's value. */
    receiptId?: number;
    /**
     * The provider's own bounce timestamp (DSN `bouncedAt`), for `status:
     * "bounced"` rows only. `created_at` is stamped at POLL/detection time:
     * this is the real occurrence time, so date-windowed rollups (the Slack
     * daily summary) attribute the bounce to the day it actually happened
     * rather than the day the mailbox happened to be polled.
     */
    bouncedAt?: string;
  }): number {
    return cadRecordSequenceEvent(this.db, input);
  }

  /** @see ledger-receipts.ts#ReceiptStore.setReceiptValueTag */
  setReceiptValueTag(receiptId: number, valueTagJson: string): void {
    this.receipts.setReceiptValueTag(receiptId, valueTagJson);
  }

  /** @see ledger-receipts.ts#ReceiptStore.setReceiptValueTagByGoal */
  setReceiptValueTagByGoal(goalId: string, valueTagJson: string): number {
    return this.receipts.setReceiptValueTagByGoal(goalId, valueTagJson);
  }

  /** @see ledger-receipts.ts#ReceiptStore.currentGoalValueTag */
  currentGoalValueTag(goalId: string): string | null {
    return this.receipts.currentGoalValueTag(goalId);
  }

  /** @see ledger-receipts.ts#ReceiptStore.goalLabels */
  goalLabels(goalIds: string[]): Map<string, { playName: string | null; prospect: string | null }> {
    return this.receipts.goalLabels(goalIds);
  }

  /** @see ledger-cadence.ts#hasSentSequenceEvent */
  hasSentSequenceEvent(prospectId: number, playName: string, stepIndex: number): boolean {
    return cadHasSentSequenceEvent(this.db, prospectId, playName, stepIndex);
  }

  /** @see ledger-cadence.ts#markLatestStepReplied */
  markLatestStepReplied(input: {
    prospectId: number;
    playName: string;
    repliedAt?: string | null;
    channel?: "email" | "linkedin" | "call";
  }): boolean {
    return cadMarkLatestStepReplied(this.db, input);
  }

  reserveBridgeStart(input: Parameters<typeof callsReserveBridgeStart>[1]): string | null {
    return callsReserveBridgeStart(this.db, input);
  }

  finishBridgeStart(key: string, cleanupCallRef?: string): void {
    callsFinishBridgeStart(this.db, key, cleanupCallRef);
  }

  untrackedBridgeStart(key: string): boolean {
    return callsUntrackedBridgeStart(this.db, key);
  }

  claimBridgeCleanup(key: string, callRef: string, beforeIso: string): boolean {
    return callsClaimBridgeCleanup(this.db, key, callRef, beforeIso);
  }

  hasPendingCallsFromOtherWallet(wallet: string): boolean {
    return callsHasPendingCallsFromOtherWallet(this.db, wallet);
  }

  pendingBridgeStarts(beforeIso: string) {
    return callsPendingBridgeStarts(this.db, beforeIso);
  }

  /** @see ledger-calls.ts#insertCall */
  insertCall(input: Parameters<typeof callsInsertCall>[1]): number {
    return callsInsertCall(this.db, input);
  }

  /** @see ledger-calls.ts#setCallOutcome */
  setCallOutcome(input: Parameters<typeof callsSetCallOutcome>[1]): boolean {
    return callsSetCallOutcome(this.db, input);
  }

  /** @see ledger-calls.ts#callByClientKey */
  callByClientKey(clientKey: string): CallRecordView | null {
    return callsCallByClientKey(this.db, clientKey);
  }

  /** @see ledger-calls.ts#callTechniqueStats */
  callTechniqueStats(opts?: Parameters<typeof callsCallTechniqueStats>[1]) {
    return callsCallTechniqueStats(this.db, opts);
  }

  /** @see ledger-audience-stats.ts#audienceStats */
  audienceStats(opts?: Parameters<typeof readAudienceStats>[1]) {
    return readAudienceStats(this.db, opts);
  }

  /** @see ledger-offer-stats.ts#offerVersionStats */
  offerVersionStats(opts?: Parameters<typeof offersVersionStats>[1]) {
    return offersVersionStats(this.db, opts);
  }

  /** @see ledger-calls.ts#updateCallStepEvent */
  updateCallStepEvent(input: Parameters<typeof callsUpdateCallStepEvent>[1]): string | null {
    return callsUpdateCallStepEvent(this.db, input);
  }

  /** @see ledger-calls.ts#getCall */
  getCall(id: number): CallRecordView | null {
    return callsGetCall(this.db, id);
  }

  /** @see ledger-calls.ts#getCallOffer */
  getCallOffer(id: number): ReturnType<typeof callsGetCallOffer> {
    return callsGetCallOffer(this.db, id);
  }

  /** @see ledger-calls.ts#recordOfferShown */
  recordOfferShown(input: Parameters<typeof callsRecordOfferShown>[1]): void {
    callsRecordOfferShown(this.db, input);
  }

  /** @see ledger-calls.ts#offerShown */
  offerShown(input: Parameters<typeof callsOfferShown>[1]): ReturnType<typeof callsOfferShown> {
    return callsOfferShown(this.db, input);
  }

  /** @see ledger-named-offers.ts#ensureNamedOfferVersion */
  ensureNamedOfferVersion(offer: Parameters<typeof namedEnsureVersion>[1]): number {
    return namedEnsureVersion(this.db, offer);
  }

  /** @see ledger-named-offers.ts#getNamedOfferVersion */
  getNamedOfferVersion(
    ref: Parameters<typeof namedGetVersion>[1],
  ): ReturnType<typeof namedGetVersion> {
    return namedGetVersion(this.db, ref);
  }

  /** @see ledger-calls.ts#getBridgedCall */
  getBridgedCall(id: number): ReturnType<typeof callsGetBridgedCall> {
    return callsGetBridgedCall(this.db, id);
  }

  /** @see ledger-calls.ts#updateBridgedCall */
  updateBridgedCall(id: number, patch: Parameters<typeof callsUpdateBridgedCall>[2]): void {
    callsUpdateBridgedCall(this.db, id, patch);
  }

  /** @see ledger-calls.ts#listLiveCalls */
  listLiveCalls(
    input: Parameters<typeof callsListLiveCalls>[1],
  ): ReturnType<typeof callsListLiveCalls> {
    return callsListLiveCalls(this.db, input);
  }

  /** @see ledger-calls.ts#listBridgedCallsToAdvance */
  listBridgedCallsToAdvance(
    sinceIso: string,
    limit: number,
    discardLimit?: number,
    nowIso?: string,
    onlyDiscards?: boolean,
  ): ReturnType<typeof callsListBridgedCallsToAdvance> {
    return callsListBridgedCallsToAdvance(
      this.db,
      sinceIso,
      limit,
      discardLimit,
      nowIso,
      onlyDiscards,
    );
  }

  /** @see ledger-calls.ts#claimBridge */
  claimBridge(id: number, atIso: string): boolean {
    return callsClaimBridge(this.db, id, atIso);
  }

  /** @see ledger-calls.ts#updateUnclaimedCall */
  updateUnclaimedCall(id: number, patch: Parameters<typeof callsUpdateUnclaimedCall>[2]): void {
    callsUpdateUnclaimedCall(this.db, id, patch);
  }

  /** @see ledger-calls.ts#claimRecording */
  claimRecording(id: number, atIso: string): boolean {
    return callsClaimRecording(this.db, id, atIso);
  }

  /** @see ledger-calls.ts#releaseRecording */
  releaseRecording(id: number): void {
    callsReleaseRecording(this.db, id);
  }

  /** @see ledger-calls.ts#deferDiscard */
  deferDiscard(id: number, nextIso: string): void {
    callsDeferDiscard(this.db, id, nextIso);
  }

  /** @see ledger-calls.ts#markRecordingDiscard */
  markRecordingDiscard(id: number): void {
    callsMarkRecordingDiscard(this.db, id);
  }

  /** @see ledger-calls.ts#finishRecordingDiscard */
  finishRecordingDiscard(id: number): void {
    callsFinishRecordingDiscard(this.db, id);
  }

  /** @see ledger-calls.ts#failStaleTranscripts */
  failStaleTranscripts(beforeIso: string): number {
    return callsFailStaleTranscripts(this.db, beforeIso);
  }

  /** @see ledger-calls.ts#listCallsForProspect */
  listCallsForProspect(prospectId: number): CallRecordView[] {
    return callsListCallsForProspect(this.db, prospectId);
  }

  /** @see ledger-calls.ts#listFirstCallRows */
  listFirstCallRows(opts: { limit: number; offset?: number }): FirstCallRow[] {
    return callsListFirstCallRows(this.db, opts);
  }

  /** @see ledger-calls.ts#lastCallsFor */
  lastCallsFor(prospectIds: readonly number[]): ReturnType<typeof callsLastCallsFor> {
    return callsLastCallsFor(this.db, prospectIds);
  }

  /** @see ledger-calls.ts#recordCallChannelEvent */
  recordCallChannelEvent(input: Parameters<typeof callsRecordCallChannelEvent>[1]): void {
    callsRecordCallChannelEvent(this.db, input);
  }

  /**
   * @see ledger-calls.ts#clearProspectPhone. The shared person's number goes
   * too while it is still the wrong one, or the next refresh would copy it
   * back onto this row.
   */
  clearProspectPhone(
    prospectId: number,
    wrongPhone: string | null,
    defaultCountry?: string,
  ): boolean {
    const local = callsClearProspectPhone(this.db, prospectId, wrongPhone, defaultCountry);
    const sharedId = this.people && this.getProspectById(prospectId)?.shared_person_id;
    const stored = sharedId ? this.people!.get(sharedId)?.phone : null;
    const wrong = normalizePhone(wrongPhone, defaultCountry);
    const shared =
      !!sharedId &&
      !!stored &&
      !!wrong &&
      normalizePhone(stored, defaultCountry) === wrong &&
      this.people!.clearPhone(sharedId, stored);
    return local || shared;
  }

  /** @see ledger-calls.ts#callPhone */
  callPhone(callId: number): string | null {
    return callsCallPhone(this.db, callId);
  }

  /** @see ledger-calls.ts#wrongNumbersFor */
  wrongNumbersFor(
    prospectIds: readonly number[],
    defaultCountry?: string,
  ): Map<number, Set<string>> {
    return callsWrongNumbersFor(this.db, prospectIds, defaultCountry);
  }

  /** @see ledger-calls.ts#phoneForCall */
  phoneForCall(prospectId: number, defaultCountry?: string): ReturnType<typeof callsPhoneForCall> {
    // The phone `getProspectById` shows: a shared person's number found in
    // another workspace is copied to this row first (a version check when
    // nothing changed).
    this.refreshSharedPeople();
    return callsPhoneForCall(this.db, prospectId, defaultCountry);
  }

  /** @see ledger-calls.ts#getCallBrief */
  getCallBrief(prospectId: number): ReturnType<typeof callsGetCallBrief> {
    return callsGetCallBrief(this.db, prospectId);
  }

  /** @see ledger-calls.ts#saveCallBrief */
  saveCallBrief(input: Parameters<typeof callsSaveCallBrief>[1]): void {
    callsSaveCallBrief(this.db, input);
  }

  /** @see ledger-calls.ts#listCallCandidates */
  listCallCandidates(opts: Parameters<typeof callsListCallCandidates>[1]): CallCandidate[] {
    // As `phoneForCall`: the rows carry their shared people's phones.
    this.refreshSharedPeople();
    return callsListCallCandidates(this.db, opts);
  }

  /** @see ledger-calls.ts#callAllowed */
  callAllowed(prospectId: number): boolean {
    return callsCallAllowed(this.db, prospectId);
  }

  /** @see ledger-calls.ts#callAllowedIds */
  callAllowedIds(prospectIds: readonly number[]): Set<number> {
    return callsCallAllowedIds(this.db, prospectIds);
  }

  /** @see ledger-calls.ts#lastTouchFor */
  lastTouchFor(prospectIds: readonly number[]): Map<number, string> {
    return callsLastTouchFor(this.db, prospectIds);
  }

  /** @see ledger-cadence.ts#recordCadenceReply */
  recordCadenceReply(input: { prospectId: number; playName: string; repliedAt?: string | null }): {
    newlyReplied: boolean;
    eventRecorded: boolean;
  } {
    const out = cadRecordCadenceReply(this.db, this.drafts, input);
    if (out.newlyReplied) this.syncCadencePresence([input.prospectId]);
    return out;
  }

  /** @see ledger-cadence.ts#recordProspectReply */
  recordProspectReply(
    prospectId: number,
    opts?: { subject?: string | null; repliedAt?: string | null },
  ): Array<{ playName: string; newlyReplied: boolean; eventRecorded: boolean }> {
    const out = cadRecordProspectReply(this.db, this.drafts, prospectId, opts);
    if (out.some((r) => r.newlyReplied)) this.syncCadencePresence([prospectId]);
    return out;
  }

  /** @see ledger-cadence.ts#latestSentPlayForProspect */
  latestSentPlayForProspect(prospectId: number, replySubject?: string | null): string | null {
    return cadLatestSentPlayForProspect(this.db, prospectId, replySubject);
  }

  getPollWatermark(key: string): string | null {
    return sysGetPollWatermark(this.db, key);
  }

  setPollWatermark(key: string, value: string): void {
    sysSetPollWatermark(this.db, key, value);
  }

  /**
   * A play's prior steps for one prospect. Every send, plus a letter the
   * founder skipped (#610), so the cadence history says why step N never
   * went out. The conversation view (`listSequenceEventsForProspect`) stays
   * sends-only; so does every counter.
   */
  listSequenceEventsForProspectPlay(prospectId: number, playName: string): SequenceEventRecord[] {
    return cadListSequenceEventsForProspectPlay(this.db, prospectId, playName);
  }

  /** @see ledger-cadence.ts#listSequenceEventsForProspect */
  listSequenceEventsForProspect(prospectId: number): SequenceEventRecord[] {
    return cadListSequenceEventsForProspect(this.db, prospectId);
  }

  /** @see ledger-cadence.ts#listSequenceEventsForProspects */
  listSequenceEventsForProspects(
    prospectIds: readonly number[],
  ): Map<number, SequenceEventRecord[]> {
    return cadListSequenceEventsForProspects(this.db, prospectIds);
  }

  /** @see ledger-cadence.ts#listSequenceEventsForCadences */
  listSequenceEventsForCadences(
    pairs: ReadonlyArray<{ prospectId: number; playName: string }>,
  ): Map<string, SequenceEventRecord[]> {
    return cadListSequenceEventsForCadences(this.db, pairs);
  }

  recordInterview(input: Omit<InterviewRecord, "id" | "created_at">): number {
    return sysRecordInterview(this.db, input);
  }

  countSends(opts: { playName?: string } = {}): number {
    return cadCountSends(this.db, opts);
  }

  hasAnySends(): boolean {
    return cadHasAnySends(this.db);
  }

  countActiveCadences(): number {
    return cadCountActiveCadences(this.db);
  }

  spendByPlay(
    opts: { sinceIso?: string } = {},
  ): Array<{ play_name: string; calls: number; total_usd: number }> {
    return this.receipts.spendByPlay(opts);
  }

  /**
   * Per-play rollup of sequence_events, windowed by `sinceIso`/`untilIso`.
   *
   * By default every column windows on `created_at` alone: byte-for-byte the
   * pre-existing behaviour every current caller (home.ts's sentLast7d/
   * repliedLast7d, measure.ts's reply-rate %, weekly-review.ts) depends on,
   * which guarantees `replied <= sent` for any window: a reply can only be
   * counted once its originating send's `created_at` already falls inside
   * the same window.
   *
   * Pass `occurrenceWindow: true` to window `replied`/`bounced` on their OWN
   * occurrence column instead (COALESCEd onto `created_at` for older rows
   * that predate it), which the Slack daily summary needs so a reply or
   * bounce landing the day AFTER it was sent still shows up on the day it
   * actually happened rather than vanishing from every completed-day rollup.
   * See `ledger-cadence.ts`'s `eventsByPlay` for the full contract.
   */
  eventsByPlay(
    opts: { sinceIso?: string; untilIso?: string; occurrenceWindow?: boolean } = {},
  ): Array<{
    play_name: string;
    sent: number;
    delivered: number;
    replied: number;
    bounced: number;
  }> {
    return cadEventsByPlay(this.db, opts);
  }

  /** @see ledger-receipts.ts#ReceiptStore.countReceipts */
  countReceipts(opts: { sinceIso?: string; playName?: string } = {}): number {
    return this.receipts.countReceipts(opts);
  }

  /** @see ledger-receipts.ts#ReceiptStore.spendSeriesByPlay */
  spendSeriesByPlay(opts: { days: number }): Array<{
    play_name: string;
    day: string;
    total_usd: number;
  }> {
    return this.receipts.spendSeriesByPlay(opts);
  }

  totalSpendUsd(opts: { sinceIso?: string; playName?: string } = {}): number {
    return this.receipts.totalSpendUsd(opts);
  }

  /** @see ledger-spend.ts#reserveSpend */
  reserveSpend(amountUsd: number): number {
    return spendReserveSpend(this.db, amountUsd);
  }

  /** @see ledger-spend.ts#releaseSpendReservation */
  releaseSpendReservation(id: number): void {
    spendReleaseSpendReservation(this.db, id);
  }

  /** @see ledger-spend.ts#reservedSpendUsd */
  reservedSpendUsd(sinceIso: string): number {
    return spendReservedSpendUsd(this.db, sinceIso);
  }

  /**
   * Atomic check-then-reserve against the daily ceiling (issue #481
   * round-1 review finding). The read (posted spend + held reservations
   * since `sinceIso`) and the write (INSERT into `spend_reservations`)
   * happen inside ONE transaction on this connection. The same
   * `BEGIN IMMEDIATE` pattern `dequeueApproved` uses to close its own
   * cross-process claim race. IMMEDIATE takes SQLite's RESERVED write lock
   * at the START of the transaction (not the default DEFERRED, which only
   * locks on the first write), so in WAL mode two separate OS processes,
   * e.g. a `find watch --once` cron run and the server's in-process
   * scheduler firing the same tick, cannot both read the pre-reservation
   * total and both pass the check before either commits: the second
   * caller's transaction blocks until the first one's reservation is
   * already reflected in the sum it reads. Returns the new reservation id
   * when granted, or null when posted+reserved+`amountUsd` would EXCEED
   * `ceilingUsd`. Landing exactly on the ceiling is allowed: the ceiling is
   * "spend up to this", and a finder whose worst-case estimate equals the
   * ceiling (`config spend-ceiling 5` against a `maxCostUsd: 5` finder) must
   * still be able to fire once, with `>=` it never could, reporting
   * "$0.00/$5.00 spent today" while refusing forever (#488).
   */
  reserveSpendIfUnderCeiling(opts: {
    sinceIso: string;
    reservationsSinceIso?: string;
    ceilingUsd: number;
    amountUsd: number;
  }): number | null {
    return spendReserveSpendIfUnderCeiling(this.db, {
      ...opts,
      postedSpendUsd: (sinceIso) => this.totalSpendUsd({ sinceIso }),
    });
  }

  /** @see ledger-spend.ts#sweepStaleSpendReservations */
  sweepStaleSpendReservations(maxAgeMs: number, now = new Date()): number {
    return spendSweepStaleSpendReservations(this.db, maxAgeMs, now);
  }

  /** Recent reviewed rows for few-shot ICP classification. */
  recentIcpDecisions(limit = 20, opts: { reasoned?: boolean } = {}): IcpDecisionExample[] {
    return this.queue.recentIcpDecisions(limit, opts);
  }

  /** Count of human approve/reject decisions available to the ICP classifiers (learning-loop v2, #750). */
  countHumanIcpDecisions(opts: { reasoned?: boolean } = {}): number {
    return this.queue.countHumanIcpDecisions(opts);
  }

  /** Founder-recorded meeting/SQL/won outcomes with review context (#813). */
  qualifiedOutcomeExamples(limit = 20): QualifiedOutcomeExample[] {
    return this.queue.qualifiedOutcomeExamples(limit);
  }

  /** @see ledger-queue.ts#QueueStore.enqueueTarget */
  enqueueTarget(input: {
    playName: string;
    payload: unknown;
    dedupeKey: string;
    source: string;
    notes?: string;
    /**
     * Status to insert with. Defaults to "pending" (the normal review path).
     * Pass "rejected" to record an auto-drop (e.g. ICP filter said no) so the
     * founder can see what was filtered out and override if needed.
     */
    initialStatus?: QueueStatus;
    /**
     * Shadow-mode priority artifact, persisted verbatim. Omit/null for
     * producers that can't score (manual rows, legacy callers, auto-drops).
     */
    priority?: ProspectPriority | null;
    /** Outreach channel of the first touch; defaults to email (channels.ts). */
    channel?: OutreachChannel;
    /** A finder's row: the country it states is saved, and a skipped one is not queued (null). */
    found?: boolean;
  }): number | null {
    const read = input.found ? countryOfFoundRow(input.payload) : null;
    if (read && currentCountries().skip.includes(read.country)) return null;
    // Only a row that would start with the email: a call that reaches nobody falls back to it.
    const call = (input.channel ?? "email") === "email" && this.startsOnCall(input.payload);
    return this.db.transaction(() => {
      const id = this.queue.enqueueTarget(call ? { ...input, channel: "call" } : input);
      if (id !== null && read) this.saveCountry({ queueId: id }, read);
      return id;
    })();
  }

  /** @see ledger-country.ts#saveCountry */
  saveCountry(who: CountryOf, read: CountryRead): void {
    saveCountry(this.db, who, read);
  }

  /** @see ledger-country.ts#savedCountry */
  savedCountry(who: CountryOf): string | null {
    return savedCountry(this.db, who);
  }

  /** The saved country when `countries.skip` holds it: this person gets no first touch. */
  skippedCountry(who: CountryOf): string | null {
    const { skip } = currentCountries();
    const country = skip.length > 0 ? this.savedCountry(who) : null;
    return country && skip.includes(country) ? country : null;
  }

  /**
   * Whether an email row with this payload starts on the call channel: the
   * workspace's `calls.firstTouch` is `call`, the row has a phone, and its
   * person (by the payload's address) has no outreach or call on record.
   */
  startsOnCall(payload: unknown, prospectId?: number | null, cfg?: { calls?: unknown }): boolean {
    if (!callIsDefaultFirstTouch(payload, cfg)) return false;
    const p = payload as Record<string, unknown>;
    const email = [p["email"], p["founderEmail"]].find(
      (v): v is string => typeof v === "string" && v.trim() !== "",
    );
    const id = prospectId ?? (email ? this.findProspectByEmail(email)?.id : null);
    return id == null || !(this.hasOutreachHistory(id) || this.lastCallsFor([id]).has(id));
  }

  isQueueDuplicate(playName: string, dedupeKey: string): boolean {
    return this.queue.isQueueDuplicate(playName, dedupeKey);
  }

  recordConfigChange(input: { member: string | null; section: string }): void {
    sysRecordConfigChange(this.db, input);
  }

  /** @see ledger-system.ts#upsertPendingResolution */
  upsertPendingResolution(input: {
    playName: string;
    dedupeKey: string;
    source: string;
    raw: unknown;
  }): void {
    sysUpsertPendingResolution(this.db, input);
  }

  /** @see ledger-system.ts#isPendingResolution */
  isPendingResolution(playName: string, dedupeKey: string): boolean {
    return sysIsPendingResolution(this.db, playName, dedupeKey);
  }

  /** @see ledger-system.ts#listPendingResolution */
  listPendingResolution(opts?: { playName?: string; limit?: number }): Array<{
    play_name: string;
    dedupe_key: string;
    source: string;
    raw_json: string;
    first_seen_at: string;
    last_attempt_at: string | null;
    attempts: number;
  }> {
    return sysListPendingResolution(this.db, opts);
  }

  /** @see ledger-system.ts#markPendingResolutionAttempted */
  markPendingResolutionAttempted(playName: string, dedupeKey: string): void {
    sysMarkPendingResolutionAttempted(this.db, playName, dedupeKey);
  }

  deletePendingResolution(playName: string, dedupeKey: string): void {
    sysDeletePendingResolution(this.db, playName, dedupeKey);
  }

  /** @see ledger-system.ts#sweepStalePendingResolution */
  sweepStalePendingResolution(maxAgeMs: number): number {
    return sysSweepStalePendingResolution(this.db, maxAgeMs);
  }

  /** @see ledger-system.ts#recentXHarvestedTweetIds */
  recentXHarvestedTweetIds(cutoffIso: string): Set<string> {
    return sysRecentXHarvestedTweetIds(this.db, cutoffIso);
  }

  /** @see ledger-system.ts#recordXHarvestedTweets */
  recordXHarvestedTweets(ids: string[], nowIso: string, pruneCutoffIso: string): void {
    sysRecordXHarvestedTweets(this.db, ids, nowIso, pruneCutoffIso);
  }

  /**
   * Cross-play dedup (finder side): is this email in a non-terminal queue row
   * under ANY play? Catches the window before either play has sent (no
   * prospect row exists yet). Matches both `email` and `founderEmail`.
   */
  isEmailPendingInQueue(email: string): boolean {
    return this.queue.isEmailPendingInQueue(email);
  }

  /**
   * The LinkedIn-channel twin of the email dedupe: a known prospect with this
   * profile, or a live queue row in any play carrying it.
   */
  isLinkedInProfileKnown(linkedinUrl: string): boolean {
    const prospect = this.prospects.resolveProspectForLinkedInReply({ linkedinUrl }, null);
    return prospect.status !== "unmatched" || this.queue.isLinkedInPendingInQueue(linkedinUrl);
  }

  /** @see ledger-cadence.ts#prospectHasFirstTouch */
  prospectHasFirstTouch(prospectId: number): boolean {
    return cadProspectHasFirstTouch(this.db, prospectId);
  }

  /** @see ledger-queue.ts#QueueStore.getQueueRowByDedupe */
  getQueueRowByDedupe(playName: string, dedupeKey: string): QueueRow | null {
    return this.queue.getQueueRowByDedupe(playName, dedupeKey);
  }

  /** @see ledger-queue.ts#QueueStore.listQueue (`columns` projects the read, issue #929) */
  listQueue(
    opts: QueueListFilters & {
      limit?: number;
      offset?: number;
      dir?: "asc" | "desc";
      ids?: number[];
      columns?: readonly string[];
    } = {},
  ): QueueRow[] {
    return this.queue.listQueue(opts);
  }

  /** @see ledger-queue.ts#QueueStore.countQueue */
  countQueue(opts: QueueListFilters = {}): number {
    return this.queue.countQueue(opts);
  }

  /** @see ledger-queue.ts#QueueStore.queueCountsByPlay */
  queueCountsByPlay(
    opts: Pick<QueueListFilters, "status" | "offerSkip"> = {},
  ): Record<string, number> {
    return this.queue.queueCountsByPlay(opts);
  }

  getQueueRow(id: number): QueueRow | null {
    return this.queue.getQueueRow(id);
  }

  /** Queue rows by id, for a page at once: keyed by id; a missing id is absent. */
  getQueueRowsByIds(ids: readonly number[]): Map<number, QueueRow> {
    return this.queue.getQueueRowsByIds(ids);
  }

  /** @see ledger-queue.ts#prospectHasReplied */
  prospectHasReplied(prospectId: number): boolean {
    return queueProspectHasReplied(this.db, prospectId);
  }

  /** @see ledger-queue.ts#QueueStore.getQueueRowForProspect */
  getQueueRowForProspect(prospectId: number): QueueRow | null {
    return this.queue.getQueueRowForProspect(prospectId);
  }

  /** @see ledger-queue.ts#QueueStore.companyQueueRows */
  companyQueueRows(playNames: readonly string[], dedupeKey: string) {
    return this.queue.companyQueueRows(playNames, dedupeKey);
  }

  /** @see ledger-queue.ts#QueueStore.prospectAudience */
  prospectAudience(prospectId: number, playName?: string | null): string | null {
    return this.queue.prospectAudience(prospectId, playName);
  }

  /** @see ledger-queue.ts#QueueStore.unsentQueueRowFor */
  unsentQueueRowFor(prospectId: number, playName?: string | null): QueueRow | null {
    return this.queue.unsentQueueRowFor(prospectId, playName);
  }

  /** @see ledger-queue.ts#QueueStore.callClosedRowFor */
  callClosedRowFor(prospectId: number, playName?: string | null): QueueRow | null {
    return this.queue.callClosedRowFor(prospectId, playName);
  }

  /** @see ledger-queue.ts#QueueStore.firstCallRowsFor */
  firstCallRowsFor(prospectId: number): QueueRow[] {
    return this.queue.firstCallRowsFor(prospectId);
  }

  /** @see ledger-queue.ts#QueueStore.listQueueRowsForProspect */
  listQueueRowsForProspect(prospectId: number, email?: string | null): QueueRow[] {
    return this.queue.listQueueRowsForProspect(prospectId, email);
  }

  /** @see ledger-queue.ts#QueueStore.searchQueue */
  searchQueue(opts: QueueSearchOpts): { rows: QueueSearchRow[]; total: number | null } {
    return this.queue.searchQueue(opts);
  }

  /** @see ledger-queue.ts#QueueStore.searchQueueStatusCounts */
  searchQueueStatusCounts(
    opts: Pick<QueueSearchOpts, "q" | "playName" | "decidedBy">,
  ): Record<QueueStatus, number> {
    return this.queue.searchQueueStatusCounts(opts);
  }

  /** @see ledger-queue.ts#QueueStore.listQueuePlayNames */
  listQueuePlayNames(): string[] {
    return this.queue.listQueuePlayNames();
  }

  /** @see ledger-cadence.ts#listAllSequenceEventsForProspect */
  listAllSequenceEventsForProspect(prospectId: number): SequenceEventRecord[] {
    return cadListAllSequenceEventsForProspect(this.db, prospectId);
  }

  /** @see ledger-cadence.ts#listChannelEventsForProspect */
  listChannelEventsForProspect(prospectId: number): ChannelEventRecord[] {
    return cadListChannelEventsForProspect(this.db, prospectId);
  }

  /** Read-only snapshot for the LinkedIn funnel and invite listing (#792). */
  readLinkedInFunnelSource(): LinkedInFunnelSource {
    return readLinkedInFunnelSource(this.db);
  }

  /** @see ledger-finder-funnel.ts#insertFinderRun */
  insertFinderRun(run: FinderRunInput): number {
    return insertFinderRun(this.db, run);
  }

  /** @see ledger-finder-funnel.ts#listFinderRunsSince */
  listFinderRunsSince(sinceIso: string): FinderRunRow[] {
    return listFinderRunsSince(this.db, sinceIso);
  }

  /** @see ledger-finder-funnel.ts#queueFunnelSince */
  queueFunnelSince(sinceIso: string): QueueFunnelRow[] {
    return queueFunnelSince(this.db, sinceIso);
  }

  /** @see ledger-finder-funnel.ts#approvedByDecisionDaySince */
  approvedByDecisionDaySince(sinceIso: string): Array<{ day: string; approved: number }> {
    return approvedByDecisionDaySince(this.db, sinceIso);
  }

  /** @see ledger-outcomes.ts#listDealOutcomesForProspect */
  listDealOutcomesForProspect(prospectId: number): DealOutcomeRecord[] {
    return outListDealOutcomesForProspect(this.db, prospectId);
  }

  /** @see ledger-queue.ts#QueueStore.removePendingQueueTarget */
  removePendingQueueTarget(id: number): boolean {
    return this.queue.removePendingQueueTarget(id);
  }

  removeExpiredQueueTarget(id: number): boolean {
    return this.queue.removeExpiredQueueTarget(id);
  }

  setQueueStatus(input: {
    id: number;
    status: QueueStatus;
    notes?: string;
    /**
     * Who made this transition. Defaults are per-status, chosen so every
     * existing unannotated caller stays correctly classified:
     * - approved → "human": approving IS the review act; no machine path
     *   approves single rows today (bulk goes through approveAllPending).
     * - rejected/sent → "machine": auto-reject gates and drain sends call
     *   this unannotated, and an unannotated caller must never mint a human
     *   REJECTION label (a mislabeled negative poisons any future fit):
     *   the per-row UI routes pass "human" explicitly.
     */
    decidedBy?: "human" | "machine";
    member?: string | null;
    /** The founder's structured reason (#813); see QueueStore.setQueueStatus. */
    decisionReason?: DecisionReason | null;
    /** @see ledger-queue.ts#QueueStore.setQueueStatus */
    sendingMarker?: string;
  }): void {
    let storedFitReason: string | null = null;
    if (input.status === "approved" && input.decidedBy !== "machine") {
      const row = this.queue.getQueueRow(input.id);
      if (row && (row.channel == null || row.channel === "email")) {
        let payload: Record<string, unknown> | null = null;
        try {
          payload = JSON.parse(row.payload_json);
        } catch {
          /* Legacy malformed payload. */
        }
        if (payload && !["pass", "reject", "unclear"].includes(String(payload.icpVerdict))) {
          const email =
            typeof payload.email === "string" && payload.email.trim()
              ? payload.email.trim()
              : payload.founderEmail;
          const prospect = typeof email === "string" ? this.getProspectByEmail(email) : null;
          if (prospect?.icp_verdict === "reject") {
            storedFitReason = prospect.icp_verdict_reason ?? "person gate rejected";
          }
        }
      }
    }
    // Persist a row-local human override. Keep the original prospect assessment
    // intact; sendDraftedEmail honors the fresh queue verdict first.
    this.queue.setQueueStatus({ ...input, storedFitReason });
  }

  /**
   * A person's rejection, refused while a send claimed at or after
   * `sendingSinceIso` holds the row: the check and the write share one write
   * lock, so no claim lands between them. Returns whether it was written.
   */
  rejectUnlessSending(
    input: Omit<Parameters<Ledger["setQueueStatus"]>[0], "status">,
    sendingSinceIso: string,
  ): boolean {
    return this.db
      .transaction((): boolean => {
        const row = this.queue.getQueueRow(input.id);
        if (row?.send_started_at != null && row.send_started_at >= sendingSinceIso) return false;
        this.setQueueStatus({ ...input, status: "rejected" });
        return true;
      })
      .immediate();
  }

  /** @see ledger-queue.ts#QueueStore.claimQueueSendingMarker */
  claimQueueSendingMarker(input: {
    id: number;
    startedAtIso: string;
    staleCutoffIso?: string;
  }): boolean {
    return this.queue.claimQueueSendingMarker(input);
  }

  clearQueueSendingMarker(id: number, startedAtIso?: string): void {
    this.queue.clearQueueSendingMarker(id, startedAtIso);
  }

  /** @see ledger-queue.ts#QueueStore.sweepStaleQueueSends */
  sweepStaleQueueSends(input: { now: Date; maxAgeMs: number }): Array<{
    id: number;
    startedAt: string;
    ageMs: number;
    actuallySent: boolean;
  }> {
    return this.queue.sweepStaleQueueSends(input);
  }

  /** @see ledger-queue.ts#QueueStore.approveAllPending */
  approveAllPending(
    opts: Omit<QueueListFilters, "status"> & {
      member?: string | null;
      ids?: readonly number[];
      maxRevision?: number;
      /** Run in the approval's transaction once rows were approved: a throw undoes the batch. */
      afterApprove?: () => void;
    } = {},
  ): number {
    const { afterApprove, ...approval } = opts;
    if (!afterApprove) return this.queue.approveAllPending(approval);
    return this.inTransaction(() => {
      const n = this.queue.approveAllPending(approval);
      if (n > 0) afterApprove();
      return n;
    });
  }

  /** @see ledger-queue.ts#QueueStore.queueRevision */
  queueRevision(): number {
    return this.queue.queueRevision();
  }

  /**
   * A person's approval of the row their page showed: `revision` is the one it
   * carried, compared under the write lock. A row changed since is left alone.
   * `moving` refuses a row whose workspace move has not reported its outcome:
   * its destination may still import the person, whatever the reviewer read.
   * `sending` refuses a row a send is under way for: approving it changes nothing
   * that send does, and would drop the marker that keeps a move off the row.
   */
  approveQueueRowAsReviewed(input: {
    id: number;
    revision: number;
    reviewedReservation?: string | null;
    member?: string | null;
    decisionReason?: DecisionReason | null;
    /** Run in the approval's transaction once the row is approved: a throw undoes it. */
    afterApprove?: () => void;
  }): "approved" | "changed" | "moving" | "sending" {
    const { revision, reviewedReservation, afterApprove, ...decision } = input;
    return this.db
      .transaction((): "approved" | "changed" | "moving" | "sending" => {
        const row = this.queue.getQueueRow(input.id);
        if (!row || (row.revision ?? 0) !== revision) return "changed";
        if (this.queue.hasPendingMove(input.id)) return "moving";
        if (row.send_started_at != null) return "sending";
        const moved = this.queue.isMoveReservation(row);
        if (moved && (reviewedReservation === undefined || reviewedReservation !== row.notes))
          return "changed";
        this.setQueueStatus({
          ...decision,
          status: "approved",
          decidedBy: "human",
        });
        if (moved) this.queue.forgetReclaimedImports(input.id);
        afterApprove?.();
        return "approved";
      })
      .immediate();
  }

  /** @see ledger-queue.ts#QueueStore.dequeueApproved */
  dequeueApproved(opts: DequeueOpts): QueueRow[] {
    return this.queue.dequeueApproved(opts);
  }

  expirePendingOlderThan(days: number): number {
    return this.queue.expirePendingOlderThan(days);
  }

  /** @see ledger-queue.ts#QueueStore.countPendingOfferSkips */
  countPendingOfferSkips(noOfferPlays: readonly string[]): number {
    return this.queue.countPendingOfferSkips(noOfferPlays);
  }

  queueCounts(): Record<QueueStatus, number> {
    return this.queue.queueCounts();
  }

  /** @see ledger-queue.ts#QueueStore.approvedCountsByPlay */
  approvedCountsByPlay(): Record<string, number> {
    return this.queue.approvedCountsByPlay();
  }

  /** @see ledger-queue.ts#QueueStore.finderApprovalStats */
  finderApprovalStats(input: { finder: string; sinceIso: string }): {
    approved: number;
    reviewed: number;
    rate: number | null;
  } {
    return this.queue.finderApprovalStats(input);
  }

  // One row per /run Execute click; the SSE endpoint persists events/counters,
  // the UI rebuilds progress from the row, and the cold-boot sweep flips
  // stranded `running` rows to `interrupted`.

  createRun(input: {
    playName: string;
    dryRun: boolean;
    targets: unknown[];
    dedupeKeys?: Array<string | null>;
  }): {
    runId: number;
    startedAt: string;
  } {
    return runCreateRun(this.db, input);
  }

  /** @see ledger-runs.ts#appendRunEvent */
  appendRunEvent(input: { runId: number; event: unknown }): void {
    runAppendRunEvent(this.db, input);
  }

  /** @see ledger-runs.ts#markRunComplete */
  markRunComplete(input: {
    runId: number;
    status: "done" | "interrupted";
    sentEmails?: string[];
  }): void {
    runMarkRunComplete(this.db, input);
  }

  /** @see ledger-runs.ts#setRunSentEmails */
  setRunSentEmails(input: { runId: number; sentEmails: string[] }): void {
    runSetRunSentEmails(this.db, input);
  }

  /** @see ledger-runs.ts#cancelRun */
  cancelRun(input: { runId: number; reason: string; sentEmails?: string[] }): {
    cancelled: boolean;
    status: "running" | "done" | "interrupted" | "cancelled" | null;
  } {
    return runCancelRun(this.db, input);
  }

  getRun(runId: number): {
    id: number;
    playName: string;
    dryRun: boolean;
    status: "running" | "done" | "interrupted" | "cancelled";
    startedAt: string;
    completedAt: string | null;
    targetCount: number;
    draftedCount: number;
    sentCount: number;
    errorCount: number;
    targets: unknown[];
    dedupeKeys: Array<string | null>;
    events: unknown[];
    prospectEmails: string[];
    cancelReason: string | null;
  } | null {
    return runGetRun(this.db, runId);
  }

  /** @see ledger-runs.ts#listRuns */
  listRuns(
    opts: { status?: "running" | "done" | "interrupted" | "cancelled"; limit?: number } = {},
  ): Array<{
    id: number;
    playName: string;
    status: "running" | "done" | "interrupted" | "cancelled";
    startedAt: string;
    completedAt: string | null;
    targetCount: number;
    draftedCount: number;
    sentCount: number;
    errorCount: number;
  }> {
    return runListRuns(this.db, opts);
  }

  /** @see ledger-runs.ts#sweepStaleRuns */
  sweepStaleRuns(input: { now: Date; maxAgeMs: number }): Array<{
    id: number;
    playName: string;
    startedAt: string;
    ageMs: number;
  }> {
    return runSweepStaleRuns(this.db, input);
  }

  upsertTrigger(input: { name: string; configJson: string; enabled?: boolean }): void {
    trgUpsertTrigger(this.db, input);
  }

  getTrigger(name: string): TriggerRow | null {
    return trgGetTrigger(this.db, name);
  }

  listTriggers(): TriggerRow[] {
    return trgListTriggers(this.db);
  }

  /** @see ledger-triggers.ts#updateTriggerLastPoll */
  updateTriggerLastPoll(input: Parameters<typeof trgUpdateTriggerLastPoll>[1]): void {
    trgUpdateTriggerLastPoll(this.db, input);
  }

  /** @see ledger-triggers.ts#clearTriggerClaim */
  clearTriggerClaim(input: Parameters<typeof trgClearTriggerClaim>[1]): void {
    trgClearTriggerClaim(this.db, input);
  }

  /** @see ledger-triggers.ts#markTriggerRunning */
  markTriggerRunning(name: string, startedAtIso: string, staleCutoffIso?: string): boolean {
    return trgMarkTriggerRunning(this.db, name, startedAtIso, staleCutoffIso);
  }

  /** @see ledger-triggers.ts#sweepStaleRunningTriggers */
  sweepStaleRunningTriggers(input: {
    now: Date;
    maxAgeMs: number;
  }): Array<{ name: string; startedAt: string; ageMs: number }> {
    return trgSweepStaleRunningTriggers(this.db, input);
  }

  setTriggerEnabled(name: string, enabled: boolean): void {
    trgSetTriggerEnabled(this.db, name, enabled);
  }

  setTriggerConfig(name: string, configJson: string): void {
    trgSetTriggerConfig(this.db, name, configJson);
  }

  /** @see ledger-triggers.ts#applyTriggerConfigs */
  applyTriggerConfigs(entries: Array<{ name: string; configJson: string }>): void {
    trgApplyTriggerConfigs(this.db, entries);
  }

  /**
   * Associate a queued target with a known prospect (so the queue page can
   * link back to the prospect record). Best-effort. The caller is expected
   * to swallow failures since the link is a convenience, not a correctness
   * invariant. Only the row's own `prospect_id` write lives in
   * `QueueStore.setQueueProspectId`; the best-effort mail-address seeding
   * below reaches into the prospect/mail-address domains, so it stays here.
   */
  setQueueProspectId(id: number, prospectId: number): void {
    this.queue.setQueueProspectId(id, prospectId);
    const row = this.getQueueRow(id);
    if (row && !this.getMailAddress(`prospect:${prospectId}`)) {
      const payload = JSON.parse(row.payload_json);
      const address = extractBusinessAddress(payload, this.getProspectById(prospectId)?.name ?? "");
      if (address)
        this.setMailAddress(
          `prospect:${prospectId}`,
          address,
          payload.businessAddressSource ?? row.source,
        );
    }
  }

  /** @see ledger-queue.ts#QueueStore.setQueueDraftIfCurrent */
  setQueueDraftIfCurrent(input: {
    id: number;
    member?: string | null;
    previousDraft: string | null;
    previousPayload: string;
    previousChannel?: string;
    draft: Parameters<Ledger["setQueueDraft"]>[0]["draft"];
    discardReason?: DraftDiscardReason;
  }): boolean {
    return this.queue.setQueueDraftIfCurrent(input);
  }

  /** Move an unsent row to another outreach channel, dropping its draft: see QueueStore.setQueueChannel. */
  setQueueChannel(
    id: number,
    channel: OutreachChannel,
    opts: { from?: OutreachChannel } = {},
  ): "changed" | "sent" | "busy" {
    return this.queue.setQueueChannel(id, channel, opts);
  }

  /** Drop a row's stored draft (and close its open version as a redraft): see QueueStore.clearQueueDraft. */
  clearQueueDraft(id: number): void {
    this.queue.clearQueueDraft(id);
  }

  /** Close a queue row's open draft version without a draft write (the mark-sent path). */
  closeQueueDraftVersion(id: number, outcome: "sent" | "auto_sent"): boolean {
    return this.queue.closeQueueDraftVersion(id, outcome);
  }

  /**
   * Persist the most-recent draft for this queue row (the /run page is
   * ephemeral; /queue reviews from here). Most-recent-wins: re-runs
   * overwrite without history.
   */
  setQueueDraft(input: {
    id: number;
    draft: {
      editedBy?: string | null;
      subject: string;
      body: string;
      flags: string[];
      sent: boolean;
      receiptIds: number[];
      dryRun: boolean;
      enrichmentFailed?: boolean;
      angle?: unknown;
      /** Voice card hash and first-touch format arm the draft was written with, when set. */
      voiceKey?: string | null;
      /** Fingerprint of the approved learned-guidance set in the prompt (#813); absent when none applied. */
      learningKey?: string | null;
      formatKey?: string | null;
      /** The `influencer` play only: which configured ask the draft makes. */
      askKey?: string | null;
      evidenceClause?: boolean;
      /** LinkedIn only: the row is a known connection, so no note was drafted. */
      knownConnection?: { readAt: string };
      /** The config the draft was written under (`draftConfigKey` in plays); unsent drafts only. */
      configKey?: string;
    };
    discardReason?: DraftDiscardReason;
    sentBy?: "human" | "machine";
  }): void {
    this.queue.setQueueDraft(input);
  }

  /** @see ledger-queue.ts#QueueStore.updateQueuePayload */
  updateQueuePayload(input: {
    id: number;
    payload: unknown;
    clearDraft?: boolean;
  }): "written" | "busy" {
    return this.queue.updateQueuePayload(input);
  }

  /**
   * @see ledger-queue.ts#QueueStore.setQueuePhoneLookup. A number found for
   * a sent row also fills its prospect's phone when that is empty. One
   * transaction: the prospect is the one the row names at the write.
   */
  setQueuePhoneLookup(
    id: number,
    input: { phone?: string | null; lookup: QueuePhoneLookup | null; linkedinUrl?: string },
  ): "written" | "busy" | "gone" | "moved" {
    return this.inTransaction(() => {
      const out = this.queue.setQueuePhoneLookup(id, input);
      const phone = input.phone?.trim();
      if (out !== "written" || !phone) return out;
      const row = this.queue.getQueueRow(id);
      if (row?.status !== "sent") return out;
      let prospectId = row.prospect_id;
      if (prospectId == null) {
        try {
          const payload = JSON.parse(row.payload_json) as {
            email?: unknown;
            founderEmail?: unknown;
          };
          const email = [payload.email, payload.founderEmail].find(
            (e): e is string => typeof e === "string" && e.trim() !== "",
          );
          prospectId = email ? (this.findProspectByEmail(email)?.id ?? null) : null;
        } catch {
          prospectId = null;
        }
      }
      if (prospectId != null) this.updateProspectIdentity(prospectId, { phone });
      return out;
    });
  }

  /**
   * The payload of the most recent SENT queue row for this play and address:
   * how a follow-up recovers the edge the intro drew its angle from (issue
   * #584), whichever path sent it (drain, /queue send-draft, mark-sent). Null
   * when nothing was sent to them on this play, or the payload won't parse.
   */
  latestSentQueuePayload(playName: string, email: string): Record<string, unknown> | null {
    return this.queue.latestSentQueuePayload(playName, email);
  }

  /** `source` of the newest queue row for this play and address, whatever its status. */
  latestQueueSource(playName: string, email: string): string | null {
    return this.queue.latestQueueSource(playName, email);
  }

  /** `latestSentQueuePayload` plus the row's `source` and `id`. */
  latestSentQueueRow(
    playName: string,
    email: string,
  ): { id: number; payload: Record<string, unknown>; source: string } | null {
    return this.queue.latestSentQueueRow(playName, email);
  }

  /** @see ledger-queue.ts#QueueStore.latestSentQueuePayloads */
  latestSentQueuePayloads(
    pairs: ReadonlyArray<{ playName: string; email: string | null }>,
  ): Map<string, Record<string, unknown>> {
    return this.queue.latestSentQueuePayloads(pairs);
  }

  /**
   * Run several ledger writes as one SQLite transaction. For the engine
   * steps that must land together (a recorded event and the state advance it
   * explains). An interruption between them would leave a row that says one
   * thing and a cadence that says another.
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Merge a few keys into a LIVE queue row's payload (issue #592): pending or
   * approved, not sent, not mid-send. One statement, so there is no window
   * between checking eligibility and writing: a row that got sent between the
   * caller's listing and this call is simply not updated, and the caller is
   * told. `updateQueuePayload` above has no guard and stays for the paths that
   * own their row (the manual add's research rewrite).
   */
  patchLiveQueuePayload(input: {
    id: number;
    patch: Record<string, unknown>;
    /** Compare-and-set: JSON paths that must still hold these scalar values (null: absent). */
    expect?: Array<{ path: string; value: string | null }>;
    /** Compare-and-set on the review as read (status, count of approvals, time of the last decision): a row approved, rejected or sent back since is left alone. */
    expectReview?: {
      status: "pending" | "approved";
      approvalWrite?: number;
      decidedAt?: string | null;
    };
    /** Compare-and-set on the whole stored payload: any concurrent change skips the write. */
    expectPayloadJson?: string;
    /** Drop the stored draft in the same write (its open version closes as a redraft). */
    discardDraft?: boolean;
    /** Drop it only on an email row, when the patch changes the offer a draft restates (`offerVersionKey`). */
    discardDraftOnOfferChange?: boolean;
    /** The caller's own drain lease: it may write the row it is about to send, only with `expectPayloadJson`. */
    leaseHeldAt?: string;
  }): boolean {
    return this.queue.patchLiveQueuePayload(input);
  }

  latestQueueId(): number {
    return this.queue.latestQueueId();
  }

  /** @see ledger-queue.ts#QueueStore.listPendingQueueAfterId */
  listPendingQueueAfterId(id: number): QueueRow[] {
    return this.queue.listPendingQueueAfterId(id);
  }

  getProductResearchCache(cacheKey: string, maxAgeMs: number): string | null {
    return this.cache.getProductResearchCache(cacheKey, maxAgeMs);
  }

  setProductResearchCache(cacheKey: string, dossierJson: string): void {
    this.cache.setProductResearchCache(cacheKey, dossierJson);
  }

  setProductResearchCacheBatch(
    entries: ReadonlyArray<readonly [string, string]>,
    isActive: () => boolean,
  ): boolean {
    return this.cache.setProductResearchCacheBatch(entries, isActive);
  }

  /** @see ledger-queue.ts#QueueStore.setQueueNotes */
  setQueueNotes(input: { id: number; notes: string }): void {
    this.queue.setQueueNotes(input);
  }

  /** @see ledger-queue.ts#QueueStore.restoreQueueMoveIf */
  restoreQueueMoveIf(input: {
    id: number;
    reservedNotes: string;
    member?: string | null;
    previousDecision?: Pick<
      QueueRow,
      "reviewed_at" | "decision" | "decided_at" | "decided_by" | "decision_reason"
    >;
    status: QueueStatus;
    notes: string | null;
    revision?: number;
  }): boolean {
    return this.queue.restoreQueueMoveIf(input);
  }

  /** @see ledger-queue.ts#QueueStore.reserveQueueMove */
  reserveQueueMove(input: Parameters<QueueStore["reserveQueueMove"]>[0]): QueueRow | null {
    return this.queue.reserveQueueMove(input);
  }

  /** @see ledger-queue.ts#QueueStore.moveRefusal */
  moveRefusal(row: QueueRow): ReturnType<QueueStore["moveRefusal"]> {
    return this.queue.moveRefusal(row);
  }

  /** @see ledger-queue.ts#QueueStore.pendingQueueMoves */
  pendingQueueMoves(id: number): PendingQueueMove[] {
    return this.queue.pendingQueueMoves(id);
  }

  /**
   * The file this ledger lives in, as an absolute path: another process (a
   * LinkedIn worker running from another workspace's home) reads a send's
   * claim there.
   */
  ledgerFile(): string {
    return this.absolutePath;
  }

  /** @see ledger-queue.ts#QueueStore.session */
  ledgerSession(): string {
    return this.queue.session;
  }

  /** @see ledger-queue.ts#QueueStore.ledgerIdentity */
  ledgerIdentity(): string {
    return this.queue.ledgerIdentity();
  }

  /** @see ledger-queue.ts#QueueStore.recordQueueImport */
  recordQueueImport(input: { moveId: string; queueId: number }): boolean {
    return this.queue.recordQueueImport(input);
  }

  /** @see ledger-queue.ts#QueueStore.importedQueueId */
  importedQueueId(moveId: string): number | null {
    return this.queue.importedQueueId(moveId);
  }

  /** @see ledger-queue.ts#QueueStore.queueImportOutcome */
  queueImportOutcome(
    moveId: string,
    asked?: Parameters<QueueStore["queueImportOutcome"]>[1],
  ): ReturnType<QueueStore["queueImportOutcome"]> {
    return this.queue.queueImportOutcome(moveId, asked);
  }

  /** @see ledger-queue.ts#QueueStore.legacyQueueImportOutcome */
  legacyQueueImportOutcome(
    input: Parameters<QueueStore["legacyQueueImportOutcome"]>[0],
  ): ReturnType<QueueStore["legacyQueueImportOutcome"]> {
    return this.queue.legacyQueueImportOutcome(input);
  }

  /** @see ledger-queue.ts#QueueStore.legacyImportRefused */
  legacyImportRefused(from: { workspace: string; queueId: number }): boolean {
    return this.queue.legacyImportRefused(from);
  }

  /** @see ledger-queue.ts#QueueStore.asNamedImport */
  asNamedImport<T>(from: { workspace: string; queueId: number }, write: () => T): T {
    return this.queue.asNamedImport(from, write);
  }

  /** @see ledger-queue.ts#QueueStore.countQueueImport */
  countQueueImport(moveId?: string | null): void {
    this.queue.countQueueImport(moveId);
  }

  /** @see ledger-queue.ts#QueueStore.restoredAt */
  restoredAt(): string | null {
    return this.queue.restoredAt();
  }

  /** @see ledger-queue.ts#QueueStore.hasPendingMove */
  hasPendingMove(id: number): boolean {
    return this.queue.hasPendingMove(id);
  }

  /** @see ledger-queue.ts#QueueStore.forgetReclaimedImports */
  forgetReclaimedImports(id: number, destination?: string): void {
    this.queue.forgetReclaimedImports(id, destination);
  }

  /** @see ledger-queue.ts#QueueStore.importedMoves */
  importedMoves(id: number): Array<{ moveId: string; destination: string | null }> {
    return this.queue.importedMoves(id);
  }

  /** @see ledger-queue.ts#QueueStore.queueIdsWithPendingMoves */
  queueIdsWithPendingMoves(ids: readonly number[]): Set<number> {
    return this.queue.queueIdsWithPendingMoves(ids);
  }

  /** @see ledger-queue.ts#QueueStore.settleQueueMove */
  settleQueueMove(input: Parameters<QueueStore["settleQueueMove"]>[0]): boolean {
    return this.queue.settleQueueMove(input);
  }

  /** @see ledger-queue.ts#QueueStore.setQueuePriority */
  setQueuePriority(id: number, priority: ProspectPriority | null): void {
    this.queue.setQueuePriority(id, priority);
  }

  /** @see ledger-queue.ts#QueueStore.listQueueRowsForScoring */
  listQueueRowsForScoring(
    opts: { playName?: string; limit?: number; allStatuses?: boolean } = {},
  ): QueueRow[] {
    return this.queue.listQueueRowsForScoring(opts);
  }

  /** @see ledger-queue.ts#QueueStore.listSentOutcomeRows */
  listSentOutcomeRows(opts: { playName?: string } = {}): SentOutcomeRawRow[] {
    return this.queue.listSentOutcomeRows(opts);
  }

  /** @see ledger-receipts.ts#ReceiptStore.listValueTaggedReceipts */
  listValueTaggedReceipts(): Array<{ goal_id: string; value_tag: string }> {
    return this.receipts.listValueTaggedReceipts();
  }

  /** @see ledger-admin.ts#vacuum */
  vacuum(): void {
    adminVacuum(this.db);
  }

  /** @see ledger-admin.ts#freePages */
  freePages(): number {
    return adminFreePages(this.db);
  }

  /** Path of the SQLite file this ledger opened. */
  get filePath(): string {
    return this.path;
  }

  close(): void {
    this.prospects.closeSharedPeopleReader();
    this.people?.close();
    this.presence?.own?.close();
    optimizeOnClose(this.db);
    this.db.close();
  }

  /** @see ledger-meetings.ts#upsertMeeting */
  upsertMeeting(input: {
    calendarId: string;
    eventId: string;
    icalUid?: string | null;
    recurringEventId?: string | null;
    status: string;
    summary?: string | null;
    allDay?: boolean;
    startsAt?: string | null;
    endsAt?: string | null;
    eventTimezone?: string | null;
    organizerEmail?: string | null;
    selfResponse?: string | null;
    externalAttendeeCount?: number;
    externalAttendeesJson?: string | null;
    attendeesOmitted?: boolean;
    matchStatus?: MeetingMatchStatus;
    matchMethod?: MeetingMatchMethod;
    matchConfidence?: number | null;
    prospectId?: number | null;
    suggestedProspectId?: number | null;
    eventUpdatedAt?: string | null;
    attendeesFingerprint?: string | null;
  }): { isNew: boolean; fingerprintChanged: boolean } {
    return mtgUpsertMeeting(this.db, input);
  }

  getMeeting(calendarId: string, eventId: string): MeetingRecord | null {
    return mtgGetMeeting(this.db, calendarId, eventId);
  }

  /** @see ledger-meetings.ts#touchMeetingLastSeen */
  touchMeetingLastSeen(calendarId: string, eventId: string): boolean {
    return mtgTouchMeetingLastSeen(this.db, calendarId, eventId);
  }

  /** @see ledger-prospects.ts#ProspectStore.listProspectsForFuzzyMatch */
  listProspectsForFuzzyMatch(): Array<{
    id: number;
    name: string | null;
    email: string | null;
    company: string | null;
  }> {
    return this.prospects.listProspectsForFuzzyMatch();
  }

  /**
   * Whether `prospectId` has any outreach history (sequence_events). The
   * calendar matcher's tie-break when two prospects share an exact-match
   * email account: the one with outreach history wins; only when NEITHER
   * has history is the match `ambiguous`.
   */
  hasOutreachHistory(prospectId: number): boolean {
    return cadHasOutreachHistory(this.db, prospectId);
  }

  /** @see ledger-cadence.ts#lastOutreachAt */
  lastOutreachAt(prospectId: number): string | null {
    return cadLastOutreachAt(this.db, prospectId);
  }

  /** @see ledger-meetings.ts#listPendingOutcomeMeetings */
  listPendingOutcomeMeetings(): MeetingRecord[] {
    return mtgListPendingOutcomeMeetings(this.db);
  }

  /** @see ledger-meetings.ts#listMeetingsForReview */
  listMeetingsForReview(): MeetingRecord[] {
    return mtgListMeetingsForReview(this.db);
  }

  /** @see ledger-meetings.ts#setMeetingOutcome */
  setMeetingOutcome(input: {
    calendarId: string;
    eventId: string;
    outcome: MeetingOutcome;
    note?: string | null;
  }): void {
    mtgSetMeetingOutcome(this.db, input);
  }

  /** @see ledger-meetings.ts#latestMeetingOutcomeFor */
  latestMeetingOutcomeFor(
    prospectId: number,
  ): { outcome: MeetingOutcome; note: string | null; summary: string | null } | null {
    return mtgLatestMeetingOutcomeFor(this.db, prospectId);
  }

  /** @see ledger-meetings.ts#markMeetingPrompted */
  markMeetingPrompted(calendarId: string, eventId: string): void {
    mtgMarkMeetingPrompted(this.db, calendarId, eventId);
  }

  /** @see ledger-meetings.ts#confirmMeetingMatch */
  confirmMeetingMatch(calendarId: string, eventId: string, prospectId: number): void {
    mtgConfirmMeetingMatch(this.db, calendarId, eventId, prospectId);
  }

  /** @see ledger-meetings.ts#dismissMeetingMatch */
  dismissMeetingMatch(calendarId: string, eventId: string): void {
    mtgDismissMeetingMatch(this.db, calendarId, eventId);
  }

  /** @see ledger-system.ts#consumeWebhookReplay */
  consumeWebhookReplay(replayKey: string, expiresAt: number, now: number): boolean {
    return sysConsumeWebhookReplay(this.db, replayKey, expiresAt, now);
  }

  /** @see ledger-system.ts#clearWebhookReplays */
  clearWebhookReplays(): void {
    sysClearWebhookReplays(this.db);
  }

  /** @see ledger-system.ts#releaseWebhookReplay */
  releaseWebhookReplay(replayKey: string): void {
    sysReleaseWebhookReplay(this.db, replayKey);
  }
}

let singleton: Ledger | null = null;

export function getLedger(): Ledger {
  if (!singleton) {
    singleton = new Ledger();
    try {
      recoverLearningApplications(singleton);
    } catch (error) {
      singleton = null;
      throw error;
    }
  }
  singleton.refreshSharedPeople();
  return singleton;
}

/** The open ledger's session, without opening one: a health probe never waits on the ledger. */
export function openLedgerSession(): string | null {
  return singleton?.ledgerSession() ?? null;
}
