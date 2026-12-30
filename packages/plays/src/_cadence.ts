import type {
  CadenceLinkedInTouch,
  CadenceSequenceView,
  CadenceUpcomingStep,
  CallBrief,
  CallRecordView,
  CallTechnique,
  DraftAngleChoice,
} from "@oneshot-gtm/shared-types";
import {
  CADENCE_SEND_UNCONFIRMED,
  CADENCE_SEND_UNRESOLVED,
  CALL_CONFIRMED_NOTES,
  CALL_OUTCOMES,
  LINKEDIN_SEND_PENDING,
  MISSING_CREDENTIALS_PREFIX,
  isCallConversation,
  isCallTechnique,
  countryRank,
  isFounderOrCeoTitle,
  replyIntentMeta,
  requestsByRank,
  templatePlaceholders,
  TITLE_COMPANY_FLAG,
} from "@oneshot-gtm/shared-types";
import {
  classifyReply,
  type InboxEmail,
  motionMailPolicy,
  automaticMailEligible,
  mailFollowupDueAt,
  sendDirectMail,
  getLedger,
  hasAnySendCapacity,
  mailboxHealth,
  pinnedSenderHold,
  senderCredentialIssue,
  type SenderHold,
  senderHoldChecker,
  senderHoldOf,
  isSendDeferred,
  listBounces,
  listInbox,
  loadConfig,
  logEvent,
  countriesOf,
  describeDoNotContact,
  doNotContactMatch,
  doNotContactOf,
  readPersonHalf,
  parallelMap,
  cadenceGoalId,
  sendEmail,
  sendSms,
  tagOutcomeValue,
  trackSend,
  triggerAngleRefresh,
  unrecordedLinkedInReplies,
  type LinkedInUnrecordedReply,
  voiceCall,
  angleBlockFromJson,
  type BounceKind,
  type ProspectRecord,
  type CadencePlanStep,
  type CadenceWithProspect,
  type OneShotConfig,
  describeTouch,
  recentTouchElsewhere,
  notifySlackBounceRecorded,
  notifySlackReplyReceived,
  linkedInInviteTimeoutDays,
  sqliteToIso,
  type DemoDay,
  demoDayLine,
  demoDayOf,
  canonicalLinkedInProfileKey,
  currentWorkspaceName,
  linkedInConversationFor,
  normalizeLinkedInProfile,
  SendDeferredError,
  linkedInMessageConversationId,
  linkedInMessageDeferral,
  awaitLinkedInJob,
  isLinkedInSendPending,
  isLinkedInNotSubmitted,
  LinkedInSendPendingError,
  startLinkedInSend,
  linkedInOutreachAccount,
  configuredInvitesPerDay,
  DEFAULT_LINKEDIN_ACCOUNT_INVITES_PER_DAY,
  invitesLeftToday,
  triggerConfigForSource,
  canInviteOnLinkedInNow,
  guardFlag,
  type LinkedInGuardVerdict,
  type LinkedInDispatchOperation,
  type LinkedInOperation,
  outboundSendKey,
  replySubject,
  gmailSentMessageIdFor,
  type EmailThread,
  emailThreadGap,
  isThreadUnavailable,
  transportAccepted,
  resolveIdentities,
  isKnownConnectionMarker,
  productBriefText,
  autoReplyConfigOf,
  sliceText,
  linkedinTemplatesOf,
  commitmentOf,
  linkedinWriterOf,
  callsOf,
  defaultPhoneCountry,
  DEFAULT_CALL_HOLD_DAYS,
  getSharedDb,
  memberPhoneKey,
  type Ledger,
  describeTitleConflict,
  type TitleCompanyConflict,
  titleCompanyHold,
  type LinkedInPendingSend,
} from "@oneshot-gtm/core";
import { classifyReplyIntent, complete, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import { commitmentRules } from "./_commitment.ts";
import { readAutoReply, stopLiveCadences } from "./_auto-reply.ts";
import { callBriefText, callStepPayload } from "./_calls.ts";
import {
  agedEvidence,
  companyTheyRun,
  draftWithRepair,
  lintAlreadyConnected,
  lintLinkedInClose,
  lintLinkedInFirstMessage,
  lintSharedCohort,
  profileViewReader,
  readerRole,
  type LiveProfileReader,
  type ReaderRole,
} from "./_linkedin-evidence.ts";
import { followUpEdgeBlock, followUpEdgeSelection } from "./_angles.ts";
import { influencerDraftFlags } from "./_influencer-ask.ts";
import { templatedLinkedIn } from "./_linkedin-template.ts";
import {
  offerBlock,
  offerHoldsSend,
  playMakesOffer,
  playMakesSequenceOffer,
  type ProspectOffer,
  withOpeningLine,
} from "./_prospect-offer.ts";
import {
  deriveSequenceOffer,
  ensureCloseOffer,
  pickCloseOffer,
  prospectOfferHome,
  sequenceOfferIsStale,
  sequenceOfferRecord,
  sequenceThread,
  type SequenceOfferValue,
} from "./_sequence-offer.ts";
import {
  cadenceDraftIsStale,
  cadenceDraftSurface,
  draftConfigKey,
  STALE_DRAFT_FLAG,
  STALE_DRAFT_REASON,
} from "./_draft-config.ts";
import {
  draftLinkedInNote,
  linkedInInviteKey,
  LINKEDIN_NOTE_HARD_LIMIT,
  recordKnownConnection,
  sendLinkedInInvite,
} from "./_linkedin-first-touch.ts";
import {
  connectionVoided,
  KNOWN_CONNECTION_SUBJECT,
  knownConnection,
  knownConnectionDay,
  voidKnownConnection,
} from "./_linkedin-connection.ts";
import {
  LINKEDIN_INVITE_TIMEOUT_DAYS,
  linkedInFollowUpSenderFor,
  linkedInWaitingSince,
  liveLinkedInInvite,
  resolveLinkedInInvite,
  storedLinkedInConversation,
} from "./_linkedin-invites.ts";
import {
  firstNameFrom,
  hardBanFlags,
  humanizeDraft,
  lintEmail,
  repairWritingLints,
  THREADED_SUBJECT_FLAGS,
  lintOpenerFrequency,
  overusedOpeners,
  signatureDirective,
  learningBlock,
  stampLearningInput,
  voiceBlock,
  WEAK_OFFER_FLAG,
} from "./_lib.ts";

export interface CadenceContext {
  prospect: ProspectRecord;
  cfg: ReturnType<typeof loadConfig>;
  metadata: Record<string, unknown>;
  maxBodyWords?: number;
  recentEmailBodies?: string[];
  /** A live read of the prospect's LinkedIn profile, when this process can make one. */
  linkedInRead?: LiveProfileReader;
  /**
   * The step goes into the first email's thread, so its subject is replaced
   * by "Re: <first subject>": checks on the drafted subject are moot and
   * never cost a repair round.
   */
  threadedSubject?: boolean;
  /**
   * The 0-based index of the step being drafted (the cadence history's
   * numbering). Bounds which steps count as earlier, for the angle a
   * follow-up must not repeat, and keys its cached pick.
   */
  stepIndex?: number;
  /**
   * The sequence's offer, as the preview resolved (or wrote) it. Absent: the
   * builder reads it from the cadence (`sequenceOffer`).
   */
  sequenceOffer?: SequenceOfferValue | null;
  callTechnique?: CallTechnique;
  callTechniqueOverride?: boolean;
}

/**
 * Flag on a draft of an offer-making play when no offer could be written: a
 * follow-up preview whose sequence has none, or an intro with a product
 * brief to write one from (`runEmailPlay`). Either holds the send.
 */
export const NO_OFFER_FLAG = "no-offer";

/** Flag on a follow-up that must reply in the first email's thread (`Sequence.threadRequired`) while it can't; no redraft clears it. */
export const NO_THREAD_FLAG = "no-thread";

/** What a `no-thread` hold tells the founder; with the flag it fits a cadence row's send error whole. */
export const NO_THREAD_RECOVERY =
  "sent only as a reply in the first email's thread, unusable now: a Smartlead API send never " +
  "threads; otherwise restore that email's sender. Or reply by hand and stop the sequence";

const NO_THREAD_NOTE = `held: ${NO_THREAD_FLAG} — ${NO_THREAD_RECOVERY}`;

/**
 * Note on a follow-up the unattended runner leaves due because the
 * sequence's offer was written under an older setup (`sequenceOfferIsStale`):
 * a preview writes it again.
 */
export const STALE_OFFER_FLAG = "offer-stale";

export type StepPayload =
  | { kind: "direct_mail"; draftId: string }
  | {
      kind: "email";
      subject: string;
      body: string;
      /** Which edge angle the follow-up drew on (issue #584); absent when the play's edge has one or none. */
      angle?: DraftAngleChoice;
      /** Hash of the founder's voice card in the prompt; absent when none was set. */
      voiceKey?: string | null;
      /** Fingerprint of the approved learned-guidance set in the prompt (#813); absent when none applied. */
      learningKey?: string | null;
      /** Hold a price or a link before it sends (a pilot offer must carry neither). */
      hardBans?: boolean;
      /** With `hardBans`: spans the price and discount holds skip (the member offer the originating send made). */
      hardBanAllow?: string[];
      /** Apply influencer holds: no money terms or unsupported shared-cohort claims. */
      noMoney?: boolean;
      /**
       * Sent as a reply in the first email's thread (`introThreadFor`); the
       * subject is then "Re: <first subject>". Carried on the stored preview
       * so it sends the way it was previewed; absent on a step that starts a
       * new email, and on previews stored before threading existed.
       */
      thread?: EmailThread;
    }
  | { kind: "sms"; message: string; toPhone?: string }
  /** A LinkedIn message into the conversation opened by an accepted invite. */
  | {
      kind: "linkedin_message";
      text: string;
      /** Lint findings left after the repair turn; a flagged message is held, never sent unseen. */
      flags?: string[];
      voiceKey?: string | null;
      learningKey?: string | null;
      /** Who wrote it: the workspace's template or the model (`linkedin.writer`). */
      writer?: "template" | "model";
    }
  /** A connection request that carries an email cadence onto LinkedIn. */
  | {
      kind: "linkedin_invite";
      note: string;
      /** Lint findings left after the repair turn; a flagged note is held, never sent unseen. */
      flags?: string[];
      voiceKey?: string | null;
      learningKey?: string | null;
      /** Whether the note was written with an evidence clause (#792). */
      evidenceClause?: boolean;
      /** Who wrote it: the workspace's template or the model (`linkedin.writer`). */
      writer?: "template" | "model";
    }
  /**
   * The connection-request step for someone the profile read shows as already
   * connected: nothing is sent. Sending it records the connection and moves on
   * to the first message, due at once.
   */
  | { kind: "linkedin_connected"; readAt: string }
  /**
   * A call the founder places (never an AI voice; that is `voice`): its brief,
   * the number (E.164; empty when none is known yet) and the prospect's local
   * time when it was written. Never dispatched: the outcome the founder logs
   * on the Calls page moves the cadence on (`recordCall`). The brief carries
   * the offer it was written from (`offerSnapshot`), which a call copies.
   * `offerKey` is on a brief stored before that: the older hash of its offer.
   */
  | { kind: "call"; toPhone: string; brief: CallBrief; localTime?: string; offerKey?: string }
  | {
      kind: "voice";
      objective: string;
      toPhone?: string;
      context?: string;
      maxDurationMinutes?: number;
    };

interface SequenceStep {
  id?: string;
  /** Days after enrollment (step 0 was the original send). step 1 is the first follow-up. */
  dayOffset: number;
  channel: "email" | "sms" | "voice" | "direct_mail" | "linkedin" | "call";
  /** When true, an inbound reply at any time stops the cadence. */
  breakOnReply: boolean;
  /** Builder returns null to skip this step gracefully. */
  builder: (ctx: CadenceContext) => Promise<StepPayload | null>;
  /** Optional label for logs. */
  label?: string;
  /**
   * Word cap for this follow-up, enforced by preview and batch linting.
   * Defaults to 100 when unset; keep it consistent with the step prompt.
   */
  maxBodyWords?: number;
  /**
   * Include this step in new cadence plans only when it holds for the live
   * config (e.g. a pilot step that exists only once a pilot offer is set).
   * Plans already saved still resolve it by id, so turning the setting off
   * never strands a cadence in flight; its builder decides what that does.
   */
  when?: (cfg: ReturnType<typeof loadConfig>) => boolean;
}

export interface Sequence {
  playName: string;
  steps: SequenceStep[];
  /**
   * Whether a new email cadence of this play carries on onto LinkedIn when
   * neither the workspace nor the trigger sets `linkedinContinuation`. Off
   * unless the play says otherwise; an explicit `false` on either still wins.
   */
  linkedinContinuationDefault?: boolean;
  /**
   * The last email follow-up replies in the first email's thread too (see
   * `threadsIntoIntro`): for a play whose one follow-up repeats one ask.
   */
  threadsLastEmail?: boolean;
  /**
   * A step that threads (`threadsIntoIntro`) is held (`NO_THREAD_FLAG`) while
   * the first email's thread can't be used, never sent as a new email.
   */
  threadRequired?: boolean;
  /**
   * The registered steps are the whole sequence, on their registered days:
   * no letter, call or LinkedIn step joins it and `cadenceOverrides` does not
   * retime it, for a new cadence or one in flight.
   */
  fixed?: boolean;
}

const playSequences = new Map<string, Sequence>();

export function registerSequence(seq: Sequence): void {
  playSequences.set(seq.playName, seq);
}

/** Single source of truth for the breakup-label substring check (isBreakupStepAt + /plays). */
export function isBreakupLabel(label: string | null | undefined): boolean {
  return Boolean(label && label.toLowerCase().includes("breakup"));
}

/**
 * A step is "the breakup" iff it sits at the END of the sequence AND has a
 * breakup label. Both clauses matter: the breakup-email prompt is reused as
 * accelerator-batch's only follow-up at index 0, which isn't semantically a
 * breakup.
 */
export function isBreakupStepAt(seq: Sequence, stepEntryIndex: number): boolean {
  if (stepEntryIndex !== seq.steps.length - 1) return false;
  return isBreakupLabel(seq.steps[stepEntryIndex]?.label);
}

/**
 * Whether an email step goes out as a reply in the first email's thread.
 * Every email follow-up does, except the LAST email of the sequence, which
 * starts a new email with its own subject: a step labelled breakup, or the
 * last email-channel step. LinkedIn and direct-mail steps appended after it
 * do not count (`isBreakupStepAt`'s last-index check would miss it then). A
 * sequence whose only email follow-up is its last one never threads, unless
 * its play registered `threadsLastEmail`.
 */
export function threadsIntoIntro(seq: Sequence, stepEntryIndex: number): boolean {
  const step = seq.steps[stepEntryIndex];
  if (step?.channel !== "email" || isBreakupLabel(step.label)) return false;
  // Read from the registration: a planned sequence carries only its steps.
  if (playSequences.get(seq.playName)?.threadsLastEmail) return true;
  let lastEmail = -1;
  seq.steps.forEach((s, i) => {
    if (s.channel === "email") lastEmail = i;
  });
  return stepEntryIndex !== lastEmail;
}

/** The first email of a sequence, and where its thread lives on the transport that sent it. */
export interface IntroThread extends EmailThread {
  subject: string;
}

const RFC_MESSAGE_ID = /^<[^<>\s]+@[^<>\s]+>$/;

function stringField(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/**
 * The first email (step 0) of this prospect's sequence and its thread: the
 * step-0 event's subject and receipt, the `outbound_sends` row for that
 * receipt (transport, sender, Message-ID), and the receipt itself.
 * - SMTP: the Message-ID we set on it.
 * - Gmail: its thread id, and the RFC Message-ID Gmail assigned, looked up
 *   once and kept on the step-0 metadata (`rfcMessageId`).
 * - OneShot: the platform's id of the sent email.
 * Null when there is no usable first email or id (a manual or LinkedIn first
 * touch, the Smartlead API, an older send without a sender): the follow-up
 * then goes out as a new email, or is held (`Sequence.threadRequired`).
 */
export async function introThreadFor(
  prospectId: number,
  playName: string,
  lookupGmail = true,
  /** The step whose email anchors the thread: the first email, unless another is named. */
  stepIndex = 0,
): Promise<IntroThread | null> {
  try {
    const ledger = getLedger();
    const intro = ledger
      .listSequenceEventsForProspectPlay(prospectId, playName)
      .find((e) => e.step_index === stepIndex && e.channel === "email");
    if (!intro) return null;
    const meta = tryParseJsonObject<Record<string, unknown>>(intro.metadata_json ?? "", {});
    const subject = stringField(meta["subject"]);
    const receiptId = (intro as { receipt_id?: unknown }).receipt_id;
    if (!subject || typeof receiptId !== "number") return null;
    const sent = ledger.outboundSends.forReceipt(receiptId);
    const receipt = ledger.getReceipt(receiptId);
    const signed = tryParseJsonObject<Record<string, unknown>>(receipt?.signed_receipt ?? "", {});
    const identityId = sent?.identityId ?? stringField(receipt?.sender_identity);
    if (!identityId) return null;
    const provider = stringField(signed["provider"]);
    const transport =
      sent?.transport ??
      (signed["transport"] === "smtp" ? "smtp" : (provider ?? (receipt ? "oneshot" : null)));
    if (transport === "smtp") {
      const messageId = sent?.messageId ?? stringField(signed["message_id"]);
      if (!messageId || !RFC_MESSAGE_ID.test(messageId)) return null;
      return { subject, identityId, inReplyTo: messageId, references: [messageId] };
    }
    if (transport === "gmail") {
      const gmailId = stringField(signed["message_id"]) ?? sent?.messageId ?? null;
      let rfc = stringField(meta["rfcMessageId"]);
      if (!rfc && gmailId && lookupGmail) {
        rfc = await gmailSentMessageIdFor(identityId, gmailId);
        if (rfc) ledger.mergeSequenceEventMetadata(intro.id, { rfcMessageId: rfc });
      }
      if (!rfc) return null;
      const threadId = stringField(signed["thread_id"]);
      return {
        subject,
        identityId,
        inReplyTo: rfc,
        references: [rfc],
        ...(threadId ? { gmailThreadId: threadId } : {}),
      };
    }
    if (transport === "oneshot") {
      const ref = (v: unknown) => stringField((v as { id?: unknown } | null)?.id);
      const emailId = ref(signed["email_message"]) ?? ref(signed["email"]);
      return emailId ? { subject, identityId, oneshotEmailId: emailId } : null;
    }
    return null;
  } catch (err) {
    logEvent(
      "cadence.thread.lookup_failed",
      { play_name: playName, message_120: ((err as Error)?.message ?? "").slice(0, 120) },
      "warn",
    );
    return null;
  }
}

/** The first email's thread for a step that threads, else null (see `threadsIntoIntro`). */
async function introThreadForStep(
  seq: Sequence,
  stepEntryIndex: number,
  prospectId: number,
  playName: string,
): Promise<IntroThread | null> {
  return threadsIntoIntro(seq, stepEntryIndex) ? introThreadFor(prospectId, playName) : null;
}

/** Why a step that must reply in the first email's thread (`Sequence.threadRequired`) can't today; null when it can or need not. */
function requiredThreadGap(
  seq: Sequence,
  stepEntryIndex: number,
  thread: EmailThread | null | undefined,
  to: string | null,
  cfg: OneShotConfig,
): "no-thread-id" | "sender-changed" | "transport" | null {
  if (!playSequences.get(seq.playName)?.threadRequired || !threadsIntoIntro(seq, stepEntryIndex))
    return null;
  if (!thread) return "no-thread-id";
  const assigned = to ? getLedger().getSenderAssignment(to) : null;
  // No sender assigned yet: the send routes one and refuses a mismatch itself.
  if (!assigned) return null;
  const sender = resolveIdentities(cfg).find((i) => i.id === assigned);
  // A sender the workspace no longer has sends nothing until it is restored.
  return sender ? emailThreadGap(thread, sender) : "sender-changed";
}

/** A drafted email step as a reply in the first email's thread: "Re: <first subject>", whatever the model wrote. */
function withIntroThread(built: StepPayload, intro: IntroThread | null): StepPayload {
  if (!intro || built.kind !== "email") return built;
  const { subject, ...thread } = intro;
  return { ...built, subject: replySubject(subject), thread };
}

export interface NextStepInfo {
  /** Label of the next step (e.g. "value follow-up", "breakup"). */
  label: string | null;
  /** True when the next step is the final breakup. */
  isBreakup: boolean;
  /** 1-based index of the next step within the follow-up steps array. */
  nextStepNumber: number;
  channel: SequenceStep["channel"];
  /** The step's id (`linkedin:invite`, `base:2`, ...), when it has one. */
  stepId: string | null;
}

/**
 * Number of follow-up steps registered for this play (excludes day-0).
 * Always the registered total regardless of current_step, so the UI's dot
 * count stays stable for completed cadences.
 */
export function playFollowupCount(
  playName: string,
  prospectId?: number,
  loaded?: LoadedCadence,
): number {
  return (
    effectiveSequence(playName, prospectId, false, undefined, undefined, loaded)?.steps.length ?? 0
  );
}

/**
 * Describe the NEXT step scheduled to fire, or null at/past the last step.
 * Source of truth for both the server's CadenceView and the /cadences UI.
 */
export function nextStepInfo(
  playName: string,
  currentStep: number,
  prospectId?: number,
  loaded?: LoadedCadence,
): NextStepInfo | null {
  const seq = effectiveSequence(playName, prospectId, false, undefined, undefined, loaded);
  if (!seq) return null;
  const nextIndex = currentStep + 1;
  const stepEntryIndex = nextIndex - 1;
  if (stepEntryIndex < 0 || stepEntryIndex >= seq.steps.length) return null;
  const step = seq.steps[stepEntryIndex];
  return {
    label: step?.label ?? null,
    isBreakup: isBreakupStepAt(seq, stepEntryIndex),
    nextStepNumber: nextIndex,
    channel: step!.channel,
    stepId: step?.id ?? null,
  };
}

export function getSequence(playName: string, prospectId?: number): Sequence | undefined {
  return effectiveSequence(playName, prospectId);
}

/** The registered (code) sequence, ignoring any founder override. For "reset". */
export function defaultSequence(playName: string): Sequence | undefined {
  return playSequences.get(playName);
}

/** Whether the play's sequence takes no added step and no retiming (`Sequence.fixed`). */
export function isFixedSequence(playName: string): boolean {
  return playSequences.get(playName)?.fixed === true;
}

/**
 * The registered sequence with the founder's per-play timing overrides. Code
 * defines the structure; a matching-length `cadenceOverrides[playName]`
 * replaces each RELATIVE dayOffset. A length mismatch is ignored: code wins,
 * never throws. Read fresh each call so a /plays edit applies without restart.
 */
function mailStep(dayOffset: number): SequenceStep {
  return {
    id: "direct_mail",
    dayOffset,
    channel: "direct_mail",
    breakOnReply: true,
    label: "Direct mail",
    builder: async () => {
      throw new Error("Review this prospect’s direct mail step first");
    },
  };
}

/** The id of the call step in a plan (`calls.cadenceStep`). */
export const CALL_STEP_ID = "call";

/** A preview finished after its cadence moved on or its offer was replaced; nothing was stored. */
export const PREVIEW_STEP_MOVED =
  "cadence changed while the preview was written; refresh and retry";

/** Why Send refuses a call step: nothing is sent, the founder logs the call. */
export const CALL_STEP_NOT_SENT = "A call step is logged from the Calls page";

/**
 * The founder's call (`calls.cadenceStep`), mirroring `mailStep`: placed in
 * new plans only, resolved by channel from a saved one. Its builder writes the
 * brief (a preview); the step itself is never dispatched.
 */
function callStep(playName: string, dayOffset: number): SequenceStep {
  return {
    id: CALL_STEP_ID,
    dayOffset,
    channel: "call",
    breakOnReply: true,
    label: "Call",
    builder: (ctx) => callStepPayload(ctx, playName),
  };
}

export function sequencePlan(seq: Sequence): CadencePlanStep[] {
  return seq.steps.map((s, i) => ({
    id: s.id ?? `base:${i + 1}`,
    dayOffset: s.dayOffset,
    channel: s.channel,
    label: s.label,
  }));
}

/**
 * Whether a NEW email cadence carries on onto LinkedIn. A play that is on by
 * default (`linkedinContinuationDefault`: `multiplier`, whose programme leads
 * live on LinkedIn) is turned off by an explicit `false` on the workspace OR
 * on the trigger: either veto wins, and a trigger's `true` does not override
 * the workspace's `false`. Any other play takes the trigger's own setting over
 * the workspace's, either way, and is off when neither says.
 */
function newCadenceCarriesOn(
  base: Sequence,
  cfg: { linkedinContinuation?: boolean | null },
  trigger?: boolean,
): boolean {
  if (base.linkedinContinuationDefault)
    return trigger !== false && cfg.linkedinContinuation !== false;
  return (
    trigger ?? (typeof cfg.linkedinContinuation === "boolean" ? cfg.linkedinContinuation : false)
  );
}

/**
 * What a caller listing many cadences already read for one of them, so
 * building its sequence reads nothing again: the cadence row (null: not
 * enrolled), the saved plan of its current enrolment (null: none saved) and
 * the config for the page.
 */
export interface LoadedCadence {
  cadence: Pick<CadenceWithProspect, "channel" | "enrolled_at"> | null;
  plan: CadencePlanStep[] | null;
  cfg?: OneShotConfig;
}

export function effectiveSequence(
  playName: string,
  prospectId?: number,
  rebuild = false,
  /** The cadence's channel when it isn't enrolled yet; read from the cadence otherwise. */
  channel?: string,
  /**
   * Whether a NEW plan carries on onto LinkedIn (a trigger's own setting).
   * Unset reads the workspace's `linkedinContinuation`. A cadence already
   * enrolled keeps what its saved plan has, so turning the setting on never
   * adds steps to one in flight.
   */
  continuation?: boolean,
  /** The cadence and plan the caller already read (`LoadedCadence`): read from the ledger otherwise. */
  loaded?: LoadedCadence,
): Sequence | undefined {
  // The cadence and its saved plan, read once (or taken from `loaded`).
  let enrolledRead = false;
  let enrolledRow: Pick<CadenceWithProspect, "channel" | "enrolled_at"> | null = null;
  const enrolledCadence = (): typeof enrolledRow => {
    if (prospectId === undefined) return null;
    if (!enrolledRead) {
      enrolledRow = loaded
        ? loaded.cadence
        : (getLedger().getCadence(prospectId, playName) ?? null);
      enrolledRead = true;
    }
    return enrolledRow;
  };
  const base = playSequences.get(playName);
  // Before any setting, trigger or saved plan is read: none of them reaches it.
  if (base?.fixed) return base;
  const cadenceChannel = channel ?? enrolledCadence()?.channel;
  if (cadenceChannel === "linkedin") return linkedInSequence(playName);
  if (!base) return undefined;
  const cfg = loaded?.cfg ?? loadConfig();
  const override = cfg.cadenceOverrides?.[playName];
  const mail = motionMailPolicy(cfg, playName).settings;
  const conditional = base.steps.some((step) => step.when);
  const tail = linkedInContinuationSteps(playName);
  const enrolled = enrolledCadence();
  const savedPlan =
    enrolled && prospectId !== undefined
      ? loaded
        ? loaded.plan
        : getLedger().getCadencePlan(prospectId, playName, enrolled.enrolled_at)
      : null;
  const carriesOn = enrolled
    ? (savedPlan?.some((entry) => entry.id === CONTINUATION_INVITE_ID) ?? false)
    : newCadenceCarriesOn(base, cfg, continuation);
  // The founder's call, from the live settings for new plans only. A cadence
  // already enrolled keeps what its saved plan has, even on a rebuild (a mail
  // setting change): no call is added to one in flight, and a saved call
  // keeps its place and delay whatever the call settings say now.
  const calls = callsOf(cfg);
  const call =
    !enrolled && calls.enabled && calls.cadenceStep && (cadenceChannel ?? "email") === "email"
      ? calls.cadenceStep
      : null;
  const savedCallIndex =
    enrolled && savedPlan ? savedPlan.findIndex((e) => e.channel === "call") : -1;
  const savedCall =
    savedPlan && savedCallIndex >= 0
      ? {
          dayOffset: savedPlan[savedCallIndex]!.dayOffset,
          // The steps before it, nearest first.
          before: savedPlan
            .slice(0, savedCallIndex)
            .map((e) => e.id)
            .toReversed(),
        }
      : null;
  if (
    prospectId === undefined &&
    !mail &&
    !call &&
    !conditional &&
    !carriesOn &&
    (!override || override.length !== base.steps.length)
  )
    return base;
  // Every registered step keeps its positional id (`base:N`) whether or not
  // it is in force, so a saved plan resolves the same builders either way.
  const registered: SequenceStep[] = base.steps.map((step, i) => ({
    id: `base:${i + 1}`,
    channel: step.channel,
    label: step.label,
    builder: step.builder,
    breakOnReply: step.breakOnReply,
    dayOffset: override?.length === base.steps.length ? override[i]! : step.dayOffset,
  }));
  const steps = registered.filter((_, i) => base.steps[i]!.when?.(cfg) !== false);
  if (prospectId !== undefined) {
    const cadence = enrolled;
    const saved = savedPlan;
    if (saved && !rebuild)
      return {
        playName,
        steps: saved.map((entry) => {
          if (entry.channel === "direct_mail") return mailStep(entry.dayOffset);
          if (entry.channel === "call") return callStep(playName, entry.dayOffset);
          const step =
            registered.find((s) => s.id === entry.id) ?? tail.find((s) => s.id === entry.id);
          if (!step) throw new Error(`Saved cadence step ${entry.id} is no longer registered`);
          return {
            id: entry.id,
            dayOffset: entry.dayOffset,
            channel: entry.channel,
            label: entry.label,
            builder: step.builder,
            breakOnReply: step.breakOnReply,
          };
        }),
      };
    // Existing enrollments without a snapshot predate configured mail. Reads never mutate them.
    if (cadence && !rebuild) return { playName, steps };
  }
  const prospect =
    prospectId === undefined || mail?.mode !== "automatic"
      ? null
      : getLedger().getProspectById(prospectId);
  const eligible =
    !mail ||
    mail.mode !== "automatic" ||
    prospectId === undefined ||
    automaticMailEligible(playName, {
      ...prospect,
      buyerType: getStep0MetadataField(prospectId, playName, "buyerType"),
    });
  if (mail && eligible)
    steps.splice(Math.min(mail.position - 2, steps.length), 0, mailStep(mail.delayDays));
  // Spliced in after the letter, so its position counts every step before it,
  // the letter included. Never after a final breakup email: the breakup
  // stays the step the sequence ends on (`isBreakupStepAt`), so a call set
  // past it goes just before it.
  if (call)
    steps.splice(
      callIndexBeforeBreakup(steps, Math.min(Math.max(call.position - 2, 0), steps.length)),
      0,
      callStep(playName, call.delayDays),
    );
  else if (savedCall) {
    // Right after the nearest step before it in the saved plan that is still
    // in it, so a letter added or removed around it does not move it past an
    // email; first when none is left.
    const after = savedCall.before
      .map((id) => steps.findIndex((s) => s.id === id))
      .find((i) => i >= 0);
    const at = after === undefined ? 0 : after + 1;
    steps.splice(callIndexBeforeBreakup(steps, at), 0, callStep(playName, savedCall.dayOffset));
  }
  // Last: the email steps come first, then the LinkedIn continuation.
  if (carriesOn) steps.push(...tail);
  return { playName, steps };
}

/**
 * Where a call step may be spliced into a plan's steps (before the LinkedIn
 * continuation is appended): `at`, or before a last email labelled breakup.
 */
function callIndexBeforeBreakup(steps: readonly SequenceStep[], at: number): number {
  const last = steps.length - 1;
  const final = steps[last];
  return final?.channel === "email" && isBreakupLabel(final.label) ? Math.min(at, last) : at;
}

/** Capture before a configuration write; preserve completed prefixes and any existing mailpiece. */
export function captureCadencePlans(playName: string) {
  const ledger = getLedger();
  return ledger
    .listAllCadences()
    .filter((c) => c.play_name === playName)
    .map((c) => ({
      cadence: c,
      steps: sequencePlan(effectiveSequence(playName, c.prospect_id)!),
    }));
}
export function applyCadencePlans(
  playName: string,
  previous: ReturnType<typeof captureCadencePlans>,
): void {
  const ledger = getLedger();
  const drafts = ledger.listDirectMail();
  for (const { cadence: c, steps: old } of previous) {
    const desired = sequencePlan(effectiveSequence(playName, c.prospect_id, true)!);
    let steps = old;
    const pinned =
      ledger.hasSentSequenceEvent(c.prospect_id, playName, c.current_step + 1) ||
      drafts.some(
        (d) =>
          d.prospectId === c.prospect_id &&
          d.playName === playName &&
          d.enrollment === c.enrolled_at &&
          !d.canceled,
      );
    const prefixMatches = old.slice(0, c.current_step).every((s, i) => desired[i]?.id === s.id);
    if (c.status === "active" && !c.sending_started_at && !pinned && prefixMatches) {
      steps = [...old.slice(0, c.current_step), ...desired.slice(c.current_step)];
      if (JSON.stringify(old[c.current_step]) !== JSON.stringify(steps[c.current_step])) {
        const next = steps[c.current_step];
        ledger.advanceCadence({
          prospectId: c.prospect_id,
          playName,
          newStep: c.current_step,
          nextDueAt: next ? new Date(Date.now() + next.dayOffset * 86400000).toISOString() : null,
        });
        if (!next)
          ledger.setCadenceStatus({ prospectId: c.prospect_id, playName, status: "completed" });
      }
    }
    const oldMail = old.findIndex((s) => s.channel === "direct_mail"),
      newMail = steps.findIndex((s) => s.channel === "direct_mail");
    if (oldMail >= 0 && newMail >= 0 && oldMail !== newMail) {
      const prep = ledger.getMailPreparation(c.prospect_id, playName, c.enrolled_at, oldMail + 1);
      if (prep) {
        ledger.saveMailPreparation(c.prospect_id, playName, c.enrolled_at, newMail + 1, prep);
        ledger.deleteMailPreparation(c.prospect_id, playName, c.enrolled_at, oldMail + 1);
      }
    }
    ledger.saveCadencePlan(c.prospect_id, playName, c.enrolled_at, steps);
  }
}

export function skipDirectMailStep(input: { prospectId: number; playName: string }): void {
  const ledger = getLedger();
  const c = ledger.getCadence(input.prospectId, input.playName);
  const seq = effectiveSequence(input.playName, input.prospectId);
  if (
    !c ||
    c.status !== "active" ||
    c.sending_started_at ||
    seq?.steps[c.current_step]?.channel !== "direct_mail"
  )
    throw new Error("No pending mail step to skip");
  const draft = ledger.findDirectMail(
    input.prospectId,
    input.playName,
    c.enrolled_at,
    c.current_step + 1,
  );
  if (draft?.started) throw new Error("Recover the submitted mailpiece before continuing");
  const next = seq.steps[c.current_step + 1];
  // One transaction: the cancelled draft, the recorded skip and the advance
  // land together or not at all. A retry after a crash never finds a
  // "skipped" row beside a cadence still parked on the letter.
  ledger.transaction(() => {
    if (draft) {
      draft.canceled = true;
      draft.approvalId = undefined;
      ledger.saveDirectMail(draft);
    }
    // The skip is part of the cadence's history (#610): the same step index
    // a send would have written, status "skipped", so "sent so far" and the
    // prospect timeline can say why step N never went out. Every send
    // counter filters on sent/delivered/replied and never sees it.
    ledger.recordSequenceEvent({
      prospectId: input.prospectId,
      playName: input.playName,
      stepIndex: c.current_step + 1,
      channel: "direct_mail",
      status: "skipped",
      metadata: {
        label: seq.steps[c.current_step]?.label ?? "Direct mail",
        reason: "skipped by founder",
      },
    });
    ledger.advanceCadence({
      ...input,
      newStep: c.current_step + 1,
      nextDueAt: next ? new Date(Date.now() + next.dayOffset * 86400000).toISOString() : null,
    });
    if (!next) ledger.setCadenceStatus({ ...input, status: "completed" });
  });
  logEvent("cadence.mail.skipped", input);
}

export function enrollInCadence(input: {
  prospectId: number;
  playName: string;
  /** Channel the cadence runs on; LinkedIn enrolls the LinkedIn sequence. */
  channel?: "email" | "linkedin";
  /** The trigger's `linkedinContinuation`, when it sets one: it beats the workspace's. */
  linkedinContinuation?: boolean;
  /**
   * `source` of the queue row this send came from. It names the trigger whose
   * `linkedinContinuation` applies, so a newer row from another trigger for the
   * same address can't override it. Omitted: `queueId`'s row decides, else
   * the newest queue row for the address.
   */
  queueSource?: string | null;
  /** The queue row this send came from: the sequence keeps the link. */
  queueId?: number | null;
  /**
   * The offer the send made (or, for a LinkedIn invite, the row's offer the
   * sequence will make), with the ranked set it came from. The sequence
   * starts with it; a re-enrolment keeps the one it has.
   */
  offer?: SequenceOfferValue | null;
  offerCandidates?: ProspectOffer[];
  /** `intro` (default): the first message carried the offer. `derived`: it did not. */
  offerOrigin?: "intro" | "derived";
  /** The first step is due now, not after its day offset (a known connection has no invite to wait out). */
  firstStepDueNow?: boolean;
}): void {
  // An email cadence takes its trigger's `linkedinContinuation` over the workspace's.
  const continuation =
    input.linkedinContinuation ??
    (input.channel === "linkedin"
      ? undefined
      : triggerLinkedInContinuation(
          input.playName,
          input.prospectId,
          input.queueSource,
          input.queueId,
        ));
  const seq = effectiveSequence(
    input.playName,
    input.prospectId,
    false,
    input.channel,
    continuation,
  );
  if (!seq || seq.steps.length === 0) return;
  const next = seq.steps[0];
  if (!next) return;
  const dueAt = new Date(
    Date.now() + (input.firstStepDueNow ? 0 : next.dayOffset * 24 * 3600 * 1000),
  ).toISOString();
  getLedger().enrollCadence({
    prospectId: input.prospectId,
    playName: input.playName,
    nextDueAt: dueAt,
    ...(input.channel ? { channel: input.channel } : {}),
    // Only a first touch that made an offer stamps it as the intro's.
    ...(input.offer && playMakesOffer(input.playName)
      ? {
          offer: {
            offer: input.offer as unknown as Record<string, unknown>,
            candidates: input.offerCandidates ?? [],
            origin: input.offerOrigin ?? "intro",
          },
        }
      : {}),
    ...(input.queueId != null ? { queueId: input.queueId } : {}),
  });
  const cadence = getLedger().getCadence(input.prospectId, input.playName);
  if (cadence && !getLedger().getCadencePlan(input.prospectId, input.playName, cadence.enrolled_at))
    getLedger().saveCadencePlan(
      input.prospectId,
      input.playName,
      cadence.enrolled_at,
      sequencePlan(seq),
    );
}

export interface AdvanceResult {
  polled: number;
  repliesDetected: number;
  stepsExecuted: number;
  breakups: number;
  completed: number;
  details: Array<{
    prospectEmail: string | null;
    playName: string;
    action: "step-sent" | "marked-replied" | "breakup" | "completed" | "waiting" | "skipped";
    note?: string;
    receiptIds: number[];
  }>;
}

export interface ReplyPollResult {
  /** Inbox emails examined. */
  polled: number;
  /**
   * Replies learned for the FIRST time this poll. The number the reply-rate
   * metrics move by, whatever state the cadence was in.
   */
  repliesDetected: number;
  /** Subset of the above that also stopped a still-active cadence. */
  cadencesStopped: number;
  /** Matched inbound mail classified as non-human (OOO / dead mailbox / unsubscribe): stored, never counted as a reply. */
  autoRepliesSkipped: number;
  /**
   * True only when every source in the live window and backlog was clean.
   * A partial poll cannot establish that all replies for a closing UTC day
   * are recorded, so the scheduler must not advance the daily summary watermark.
   */
  clean: boolean;
  details: Array<{ prospectEmail: string; playName: string; subject: string }>;
}

/** poll_state key for the reply poll's high-water mark (newest received_at seen on a clean poll). */
const REPLY_WATERMARK_KEY = "inbox_replies";
/**
 * poll_state key for an unfinished catch-up slice (JSON `{ since, until }`),
 * drained by later polls. A backlog is delayed, never skipped.
 */
const REPLY_BACKLOG_KEY = "inbox_replies_backlog";
/**
 * Re-examine this much before the watermark every poll: Gmail's `after:` is
 * second-granular and delivery isn't strictly ordered. Recording is
 * idempotent, so overlap costs fetches, not correctness.
 */
const REPLY_WATERMARK_OVERLAP_MS = 60 * 60_000;
/** What the sources fall back to when no `since` is given (Gmail: `newer_than:30d`). */
const REPLY_DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60_000;
/** Page size per fetch. The same window the /inbox route uses. */
const REPLY_POLL_LIMIT = 200;
/**
 * Pages walked per poll before the rest is parked as backlog: bounds a single
 * poll after an install or outage; steady-state polls never fill one page.
 */
const REPLY_POLL_MAX_PAGES = 10;
/**
 * Background poll isn't latency-sensitive like the /inbox route, so it affords
 * a longer per-source deadline than the 15s default.
 */
const REPLY_POLL_DEADLINE_MS = 60_000;

interface WalkResult {
  newest: string | null;
  oldest: string | null;
  /** The whole (since, until) slice was examined: nothing older remains. */
  exhausted: boolean;
  /** No source failed on any page. A partial walk must not move any cursor. */
  clean: boolean;
  pagesUsed: number;
}

/**
 * Examine one (since, until) inbox slice newest-first, page by page, recording
 * replies. Each next-page bound is pushed one second LATER than the page's
 * oldest message so the boundary second is refetched, not skipped
 * (`before:`/`until` are exclusive at second granularity); `seen` de-dupes by
 * id across pages.
 */
/**
 * Stop a prospect's live cadences after an opt-out reply label (REPLY_INTENTS
 * `optOut`, i.e. `unsubscribe`). Idempotent; returns the number stopped.
 * `ledger` is this workspace's unless given: a LinkedIn label stops the
 * prospect in whichever workspace the reply was delivered to. `channel` is
 * where the opt-out was said, for the sequence event.
 */
export function stopCadencesForOptOut(
  prospectId: number,
  ledger: Ledger = getLedger(),
  channel: "email" | "linkedin" = "email",
): number {
  let stopped = 0;
  for (const cad of ledger.listCadencesForProspect(prospectId)) {
    if (cad.status !== "active" && cad.status !== "paused") continue;
    ledger.recordSequenceEvent({
      prospectId,
      playName: cad.play_name,
      stepIndex: cad.current_step,
      channel,
      status: "unsubscribed",
      metadata: { reason: "unsubscribe" },
    });
    ledger.setCadenceStatus({ prospectId, playName: cad.play_name, status: "unsubscribed" });
    stopped++;
  }
  // A pending or approved breakup-revive row would still go out to a prospect
  // who just asked to be removed: setCadenceStatus touches cadence_state only,
  // so expire the queue rows here, as stopCadence and the reply paths do.
  ledger.expireBreakupReviveQueue(prospectId, "prospect unsubscribed");
  return stopped;
}

/** Replies older than this are out of the live poll's reach (watermark minus its 1h overlap). */
const UNTRIAGED_RETRY_MIN_AGE_MS = 2 * 60 * 60 * 1000;
/** The sweep covers replies the poll missed, not history: older rows are `backfill-intent`'s. */
const UNTRIAGED_RETRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A reply whose classify call failed waits this long before the sweep pays for it again. */
const UNTRIAGED_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;

/**
 * Label human replies the live poll can no longer reach: a classify call that
 * failed (the claim was released, intent NULL) once the reply fell out of the
 * poll window, up to a week back. The poll already did the
 * ordinary reply bookkeeping for these (a failed triage still counts as a
 * reply), so the only action here beyond the label is the opt-out stop the
 * poll could not apply. Bounded; claims each row like the poll does.
 */
export async function retryUntriagedReplies(
  opts: { limit?: number; now?: number } = {},
): Promise<{ checked: number; labelled: number; failed: number; cadencesStopped: number }> {
  const ledger = getLedger();
  const now = opts.now ?? Date.now();
  const iso = (ms: number) => new Date(now - ms).toISOString();
  const rows = ledger.listStaleUntriagedHumanReplies({
    beforeIso: iso(UNTRIAGED_RETRY_MIN_AGE_MS),
    sinceIso: iso(UNTRIAGED_RETRY_MAX_AGE_MS),
    retryBeforeIso: iso(UNTRIAGED_RETRY_BACKOFF_MS),
    limit: opts.limit ?? 25,
  });
  const out = { checked: rows.length, labelled: 0, failed: 0, cadencesStopped: 0 };
  for (const row of rows) {
    if (!ledger.claimInboxReplyForTriage(row.id)) continue;
    try {
      const labelled = await classifyReplyIntent({
        id: row.id,
        from: row.from_email,
        subject: row.subject ?? "",
        body: row.body,
        received_at: row.received_at,
      } satisfies InboxEmail);
      ledger.setInboxReplyIntent(row.id, labelled.intent, labelled.reason || null, {
        confidence: labelled.confidence,
        probabilities: labelled.probabilities,
        classifier: labelled.classifier,
        costMicros: labelled.costMicros,
        review: labelled.review,
      });
      out.labelled++;
      logEvent("reply.intent.classified", {
        intent: labelled.intent,
        classifier: labelled.classifier,
        confidence: labelled.confidence,
        review: labelled.review,
        cost_micros: labelled.costMicros,
        fell_back: labelled.fellBack,
        retry: true,
      });
      if (replyIntentMeta(labelled.intent)?.optOut === true) {
        out.cadencesStopped += stopCadencesForOptOut(row.prospect_id);
      }
    } catch (err) {
      ledger.setInboxReplyIntent(row.id, null, null);
      out.failed++;
      logEvent(
        "inbox.reply.triage_failed",
        { message_120: ((err as Error)?.message ?? "").slice(0, 120), retry: true },
        "warn",
      );
    }
  }
  return out;
}

async function walkInboxWindow(
  ledger: ReturnType<typeof getLedger>,
  out: ReplyPollResult,
  seen: Set<string>,
  opts: { since?: string; until?: string; pages: number; pageSize: number },
): Promise<WalkResult> {
  const res: WalkResult = {
    newest: null,
    oldest: null,
    exhausted: false,
    clean: true,
    pagesUsed: 0,
  };
  let until = opts.until;
  while (res.pagesUsed < opts.pages) {
    const inbox = await listInbox({
      limit: opts.pageSize,
      deadlineMs: REPLY_POLL_DEADLINE_MS,
      ...(opts.since ? { since: opts.since } : {}),
      ...(until ? { until } : {}),
    });
    res.pagesUsed++;
    if ((inbox.failed_sources ?? []).length > 0) res.clean = false;

    let fresh = 0;
    let pageOldest: string | null = null;
    for (const e of inbox.emails) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      fresh++;
      out.polled++;
      if (e.received_at) {
        if (res.newest == null || e.received_at > res.newest) res.newest = e.received_at;
        if (pageOldest == null || e.received_at < pageOldest) pageOldest = e.received_at;
      }
      const from = normalizeEmail(e.from);
      const prospect =
        e.matched_prospect_id != null
          ? ledger.getProspectById(e.matched_prospect_id)
          : ledger.findProspectByEmail(from);
      if (!prospect) continue;
      // Autoresponders (OOO, "no longer here") and unsubscribe requests are
      // NOT replies: they must not stop cadences as engagement, move the reply
      // metric, or tag RoCS. Classified here. The one choke point every
      // detection path funnels through.
      const kind = classifyReply({
        subject: e.subject,
        body: e.body,
        autoSubmitted: e.auto_submitted,
      });
      // Persist the full inbound (body included). The ledger, not the mailbox,
      // is the reply store. Every matched email, not just the first reply per
      // (prospect, play): later replies on a live thread must be kept too.
      // Same thread key convention as inboxThreadKey (thread_id, else id).
      const playName = ledger.latestSentPlayForProspect(prospect.id, e.subject);
      // recordInboxReply is idempotent. A new insert gates angle refresh and
      // Slack notifications; triage uses a separate atomic claim below.
      const insertedReply = ledger.recordInboxReply({
        id: e.id,
        threadKey: e.thread_id ?? e.id,
        prospectId: prospect.id,
        playName,
        fromEmail: from,
        subject: e.subject,
        body: e.body ?? "",
        receivedAt: e.received_at,
        sourceIdentityId: e.source_identity_id ?? null,
        threadId: e.thread_id ?? null,
        messageId: e.message_id ?? null,
        kind,
      });
      // Refresh only for newly inserted human replies, excluding overlap re-scans
      // and autoresponders. Fire-and-forget; the refresh debounces and never throws.
      if (insertedReply && kind === "human") triggerAngleRefresh(prospect.id);
      // Notify only for newly inserted human replies. Autoresponders and
      // unsubscribe requests must not produce reply alerts.
      if (insertedReply && kind === "human") {
        void notifySlackReplyReceived({
          from_email: from,
          subject: e.subject,
          play_name: playName,
          kind,
        });
      }
      if (kind !== "human") {
        out.autoRepliesSkipped++;
        // What the autoresponder says: left (stop below, queue the successor
        // it names), away (hold the next step until they are back), other
        // (nothing). Read once per reply; a failure here never costs the poll.
        let leftCompany = false;
        if (kind === "auto" || kind === "auto_permanent") {
          try {
            const read = await readAutoReply(
              {
                id: e.id,
                prospectId: prospect.id,
                fromEmail: from,
                subject: e.subject ?? null,
                body: e.body ?? null,
                receivedAt: e.received_at,
                kind,
                playName,
              },
              { write: true },
            );
            leftCompany = read?.reason === "left_company";
          } catch (err) {
            logEvent(
              "reply.auto.read_failed",
              { message_120: ((err as Error)?.message ?? "").slice(0, 120) },
              "warn",
            );
          }
        }
        // A dead mailbox ("retired", "no longer at company") is a human-layer
        // hard bounce; an unsubscribe is a do-not-contact. Either way active
        // cadences stop, but with an honest status, no replied event, and no
        // bounces-table row (that would poison identity reputation stats).
        if (kind === "auto_permanent" || kind === "unsubscribe" || leftCompany) {
          const status = kind === "unsubscribe" ? "unsubscribed" : "bounced";
          // Notify once per newly inserted autoresponder email, not per cadence or
          // poll. The overlap window re-reads emails, so only insertedReply prevents
          // duplicate alerts across polls. This contributes to the daily bounce total.
          // No status_code: autoresponders carry no SMTP DSN code.
          if (status === "bounced" && insertedReply) {
            void notifySlackBounceRecorded({
              recipient: from,
              kind: "auto_permanent",
              status_code: null,
            });
          }
          // Occurrence time = when the autoresponder actually landed in the
          // mailbox, not poll time. Unsubscribe rows carry no bouncedAt: it is
          // a bounced-column semantic.
          out.cadencesStopped += stopLiveCadences(ledger, prospect.id, {
            status,
            reason:
              kind === "unsubscribe"
                ? "unsubscribe"
                : leftCompany
                  ? "left-company"
                  : "auto-reply-permanent",
            bouncedAt: e.received_at,
            holdReason: leftCompany ? "left-company" : null,
          });
        }
        if (e.id.startsWith("mailbox:")) ledger.mailboxes.acknowledge(e.id, prospect.id);
        continue;
      }
      // Classify intent separately from deliverability. Replies are already stored;
      // triage failures leave intent NULL for a later retry. Claim atomically with
      // UPDATE ... WHERE intent IS NULL to prevent concurrent paid calls. Release
      // the claim on failure; the pending marker is not a category.
      //
      // A claim loser skips bookkeeping while triage is pending. If a result is
      // already stored, use it so an unsubscribe remains vetoed on every re-scan.
      let triagedIntent: string | null = null;
      let claimPending = false;
      if (ledger.claimInboxReplyForTriage(e.id)) {
        try {
          const labelled = await classifyReplyIntent(e);
          triagedIntent = labelled.intent;
          ledger.setInboxReplyIntent(e.id, labelled.intent, labelled.reason || null, {
            confidence: labelled.confidence,
            probabilities: labelled.probabilities,
            classifier: labelled.classifier,
            costMicros: labelled.costMicros,
            review: labelled.review,
          });
          logEvent("reply.intent.classified", {
            intent: labelled.intent,
            classifier: labelled.classifier,
            confidence: labelled.confidence,
            review: labelled.review,
            cost_micros: labelled.costMicros,
            fell_back: labelled.fellBack,
          });
        } catch (err) {
          ledger.setInboxReplyIntent(e.id, null, null);
          logEvent(
            "inbox.reply.triage_failed",
            { message_120: ((err as Error)?.message ?? "").slice(0, 120) },
            "warn",
          );
        }
      } else {
        const peeked = ledger.peekInboxReplyIntent(e.id);
        claimPending = peeked.pending;
        triagedIntent = peeked.intent;
      }
      // Intent triage may catch an unsubscribe that phrase-based deliverability
      // classification missed. Stop live cadences before reply bookkeeping, using
      // either this poll's verdict or a stored verdict. The stop is idempotent, and
      // contactAllowedClause also blocks re-enrollment on this intent.
      if (replyIntentMeta(triagedIntent)?.optOut === true) {
        out.cadencesStopped += stopCadencesForOptOut(prospect.id);
        // Do not count or bill an unsubscribe as engagement after stopping cadences.
      } else if (!claimPending) {
        for (const r of ledger.recordProspectReply(prospect.id, {
          subject: e.subject,
          // Use receipt time so backlog replies count toward the correct UTC day.
          repliedAt: e.received_at,
        })) {
          if (r.newlyReplied) out.cadencesStopped++;
          if (!r.eventRecorded) continue;
          out.repliesDetected++;
          out.details.push({ prospectEmail: from, playName: r.playName, subject: e.subject });
          // A reply is the first value signal: tag the play's send receipts so
          // RoCS reflects engagement. Best-effort (tagOutcomeValue swallows errors).
          await tagOutcomeValue({
            prospectId: prospect.id,
            playName: r.playName,
            valueTag: { type: "engagement", label: "reply" },
          });
        }
      }
      // While another caller is triaging, skip both opt-out and engagement
      // bookkeeping until a later poll can read the verdict.
      if (e.id.startsWith("mailbox:")) ledger.mailboxes.acknowledge(e.id, prospect.id);
    }
    if (pageOldest && (res.oldest == null || pageOldest < res.oldest)) res.oldest = pageOldest;

    // Done when the sources say so, or when a page brought nothing new (a
    // page of already-seen boundary mail would otherwise loop forever).
    if (!inbox.has_more || fresh === 0 || !pageOldest) {
      res.exhausted = true;
      break;
    }
    until = new Date(new Date(pageOldest).getTime() + 1000).toISOString();
  }
  return res;
}

/**
 * Poll the inbox and record a reply wherever an inbound from-address matches a
 * prospect we emailed. Never drafts or sends, so it's safe on a background
 * timer as well as inside `advanceCadence`. Coverage guarantees: the window is
 * "since the last clean poll" (watermark + overlap), overflow is parked as
 * backlog (delayed, never dropped), and replies are recorded regardless of
 * cadence state so post-completion replies still count. `opts` exist for tests
 * and backfills; production callers pass none.
 */
export async function pollInboxReplies(opts?: {
  pageSize?: number;
  maxPages?: number;
}): Promise<ReplyPollResult> {
  const ledger = getLedger();
  const out: ReplyPollResult = {
    polled: 0,
    repliesDetected: 0,
    cadencesStopped: 0,
    autoRepliesSkipped: 0,
    clean: true,
    details: [],
  };
  const pageSize = opts?.pageSize ?? REPLY_POLL_LIMIT;
  const maxPages = opts?.maxPages ?? REPLY_POLL_MAX_PAGES;
  const seen = new Set<string>();

  const mark = ledger.getPollWatermark(REPLY_WATERMARK_KEY);
  const since = mark
    ? new Date(new Date(mark).getTime() - REPLY_WATERMARK_OVERLAP_MS).toISOString()
    : undefined;

  // 1. The live window: everything since the last clean poll.
  const fwd = await walkInboxWindow(ledger, out, seen, {
    ...(since ? { since } : {}),
    pages: maxPages,
    pageSize,
  });
  if (!fwd.clean) out.clean = false;

  // Advance the watermark only on a CLEAN walk. A partial result (one mailbox
  // timed out) leaves the mark where it was, so the next good poll re-covers
  // the gap instead of skipping past whatever the failed source would have had.
  if (fwd.newest && fwd.clean && (!mark || fwd.newest > mark)) {
    ledger.setPollWatermark(REPLY_WATERMARK_KEY, fwd.newest);
  }

  // 2. Backlog: whatever a walk couldn't reach within its page budget is
  //    parked as a (since, until) slice and drained by later polls.
  let backlog = readBacklog(ledger);
  if (!fwd.exhausted && fwd.clean && fwd.oldest) {
    const floor = since ?? new Date(Date.now() - REPLY_DEFAULT_WINDOW_MS).toISOString();
    // Widen rather than replace: re-examining an overlap is free, skipping is not.
    backlog = backlog
      ? {
          since: backlog.since < floor ? backlog.since : floor,
          until: backlog.until > fwd.oldest ? backlog.until : fwd.oldest,
        }
      : { since: floor, until: fwd.oldest };
    ledger.setPollWatermark(REPLY_BACKLOG_KEY, JSON.stringify(backlog));
    logEvent(
      "inbox.reply_poll.backlog_parked",
      { since: backlog.since, until: backlog.until },
      "warn",
    );
  }
  const budget = maxPages - fwd.pagesUsed;
  if (backlog && budget > 0) {
    const back = await walkInboxWindow(ledger, out, seen, { ...backlog, pages: budget, pageSize });
    if (!back.clean) out.clean = false;
    if (back.clean) {
      if (back.exhausted) {
        ledger.setPollWatermark(REPLY_BACKLOG_KEY, "");
        logEvent("inbox.reply_poll.backlog_drained", {
          since: backlog.since,
          until: backlog.until,
        });
      } else if (back.oldest) {
        ledger.setPollWatermark(
          REPLY_BACKLOG_KEY,
          JSON.stringify({ ...backlog, until: back.oldest }),
        );
      }
    }
  }
  return out;
}

function readBacklog(
  ledger: ReturnType<typeof getLedger>,
): { since: string; until: string } | null {
  const raw = ledger.getPollWatermark(REPLY_BACKLOG_KEY);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { since?: unknown; until?: unknown };
    return typeof v.since === "string" && typeof v.until === "string"
      ? { since: v.since, until: v.until }
      : null;
  } catch {
    return null;
  }
}

export interface BouncePollResult {
  /** Delivery failures parsed from the mailbox this poll (including already-known ones). */
  polled: number;
  /** Failures seen for the FIRST time. The ones that were acted on. */
  recorded: number;
  /** Cadences stopped by a hard bounce this poll. */
  cadencesStopped: number;
  /**
   * True only when every bounce source was clean. A partial sweep must not
   * advance the daily summary watermark, including a forced rollover sweep.
   */
  clean: boolean;
  details: Array<{
    recipient: string;
    kind: BounceKind;
    statusCode: string | null;
    playName: string | null;
  }>;
}

/**
 * Poll the mailbox for DSNs and act on them. Sibling to pollInboxReplies:
 * read-only except for the bounce row and the resulting cadence stop, so it's
 * safe on a background timer as well as inside advanceCadence.
 */
export async function pollInboxBounces(): Promise<BouncePollResult> {
  const ledger = getLedger();
  const out: BouncePollResult = {
    polled: 0,
    recorded: 0,
    cadencesStopped: 0,
    clean: true,
    details: [],
  };
  // The mailbox source windows on when a notice was stored, not on its own
  // date, so one a backfill imports long after it was sent is still read. Only
  // a polling outage longer than this window can leave a notice unread.
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const { bounces, failedSources } = await listBounces({ since });
  out.polled = bounces.length;
  out.clean = failedSources.length === 0;
  let stopOnBlock = true;
  try {
    stopOnBlock = autoReplyConfigOf(loadConfig()).stopOnBlock;
  } catch {
    // an unreadable config keeps the default
  }

  for (const b of bounces) {
    const prospect = ledger.findProspectByEmail(b.recipient);
    const isNew = ledger.recordBounce({
      messageId: b.messageId,
      recipient: b.recipient,
      identityId: b.identityId,
      kind: b.kind,
      statusCode: b.statusCode,
      diagnostic: b.diagnostic,
      prospectId: prospect?.id ?? null,
      bouncedAt: b.bouncedAt,
    });
    // Every source re-reads the explicit 30-day window each tick, so most results
    // were handled days ago. Acting only on first sight keeps the cadence writes
    // and event log from repeating forever.
    if (!isNew) continue;
    out.recorded++;

    // Slack notification: fire-and-forget, never blocks the poll.
    void notifySlackBounceRecorded({
      recipient: b.recipient,
      kind: b.kind,
      status_code: b.statusCode ?? null,
    });

    // Soft = transient (mailbox full, greylisted). Stored for context, but it
    // says nothing durable about the address or our reputation.
    if (b.kind === "soft") continue;

    if (!prospect) {
      // A bounce for an address we don't track: still counts toward the
      // identity's rate, which is the number that matters for reputation.
      out.details.push({
        recipient: b.recipient,
        kind: b.kind,
        statusCode: b.statusCode,
        playName: null,
      });
      continue;
    }

    for (const cad of ledger.listCadencesForProspect(prospect.id)) {
      // A hard bounce stops the sequence. So does a 5.7.x policy block unless
      // `autoReply.stopOnBlock` is off: the receiving server refused this
      // sender, so the next step would be refused too. A block judges the
      // message or domain, not the mailbox, so the address is not suppressed
      // for other sequences. Only `active` rows flip: a `replied` cadence
      // proved the human is there.
      const stops =
        cad.status === "active" && (b.kind === "hard" || (b.kind === "block" && stopOnBlock));
      // current_step is the most recently SENT step (intro = 0; each follow-up
      // is recorded at current_step + 1 as it fires). That's the touch that
      // came back undelivered.
      ledger.recordSequenceEvent({
        prospectId: prospect.id,
        playName: cad.play_name,
        stepIndex: cad.current_step,
        channel: "email",
        status: "bounced",
        metadata: {
          kind: b.kind,
          statusCode: b.statusCode,
          diagnostic: b.diagnostic,
          identityId: b.identityId,
          ...(stops && b.kind === "block" ? { reason: "blocked" } : {}),
        },
        bouncedAt: b.bouncedAt,
      });
      if (stops) {
        ledger.setCadenceStatus({
          prospectId: prospect.id,
          playName: cad.play_name,
          status: "bounced",
        });
        if (b.kind === "block") {
          ledger.setCadenceHoldReason({
            prospectId: prospect.id,
            playName: cad.play_name,
            reason: "blocked",
          });
        }
        out.cadencesStopped++;
      }
      out.details.push({
        recipient: b.recipient,
        kind: b.kind,
        statusCode: b.statusCode,
        playName: cad.play_name,
      });
    }
  }

  if (out.recorded > 0) {
    logEvent("bounce.poll.done", {
      polled: out.polled,
      recorded: out.recorded,
      cadences_stopped: out.cadencesStopped,
    });
  }
  return out;
}

export async function advanceCadence(
  opts: { dryRun: boolean; linkedIn?: LinkedInCaller } = { dryRun: false },
): Promise<AdvanceResult> {
  const ledger = getLedger();
  const result: AdvanceResult = {
    polled: 0,
    repliesDetected: 0,
    stepsExecuted: 0,
    breakups: 0,
    completed: 0,
    details: [],
  };

  // 1. Poll inbox for new replies, mark cadences as replied where we recognize the from-address.
  if (!opts.dryRun) {
    try {
      const poll = await pollInboxReplies();
      result.polled = poll.polled;
      result.repliesDetected = poll.repliesDetected;
      for (const d of poll.details) {
        result.details.push({
          prospectEmail: d.prospectEmail,
          playName: d.playName,
          action: "marked-replied",
          note: `inbound: ${d.subject}`,
          receiptIds: [],
        });
      }
    } catch (err) {
      result.details.push({
        prospectEmail: null,
        playName: "(poll)",
        action: "skipped",
        note: `inbox poll failed: ${(err as Error).message}`,
        receiptIds: [],
      });
    }

    // 1b. Poll for delivery failures. Runs BEFORE the due-step loop below so a
    // bounce detected this pass stops today's follow-up rather than next
    // pass's. Otherwise we'd send one more email to a known-dead address.
    try {
      const bouncePoll = await pollInboxBounces();
      for (const d of bouncePoll.details) {
        result.details.push({
          prospectEmail: d.recipient,
          playName: d.playName ?? "(bounce)",
          action: "skipped",
          note: `bounced${d.statusCode ? ` ${d.statusCode}` : ""} (${d.kind})`,
          receiptIds: [],
        });
      }
    } catch (err) {
      result.details.push({
        prospectEmail: null,
        playName: "(bounce-poll)",
        action: "skipped",
        note: `bounce poll failed: ${(err as Error).message}`,
        receiptIds: [],
      });
    }
  }

  // 2. For each active cadence with next_due_at <= now, execute the next step.
  // Concurrency 3 is safe: `due` rows are distinct (prospect, play) pairs, so
  // no shared-write contention. Results are collected in input order.
  const nowIso = new Date().toISOString();
  const due = invitesByCountry(ledger.listActiveCadences({ dueByIso: nowIso }), (c) => ({
    prospectId: c.prospect_id,
    playName: c.play_name,
  }));

  // Capacity gate BEFORE drafting: when every sender identity is at its daily
  // cap, an email step would burn an LLM draft and then fail the send anyway.
  // Steps stay due; tomorrow's poll picks them up with fresh capacity. The
  // gate knows email identities only, so a LinkedIn step is still considered
  // (LinkedIn has its own caps, and a step over them defers on its own).
  const noEmailCapacity = !opts.dryRun && due.length > 0 && !hasAnySendCapacity();
  const checkMailbox =
    noEmailCapacity &&
    mailboxHealth().some(
      (health) => health.status === "credentials_missing" || health.credentialsUnresolved,
    );
  // A call step sends no email either: it only waits for the founder or skips.
  const isLinkedInStep = (cad: (typeof due)[number]): boolean => {
    const channel = nextStepInfo(cad.play_name, cad.current_step, cad.prospect_id)?.channel;
    return channel === "linkedin" || channel === "call";
  };
  const canRunWithoutCapacity = (cad: (typeof due)[number]): boolean => {
    if (isLinkedInStep(cad)) return true;
    const seq = effectiveSequence(cad.play_name, cad.prospect_id);
    if (seq?.steps[cad.current_step]?.channel !== "email") return false;
    if (checkMailbox || cad.last_send_error?.startsWith(MISSING_CREDENTIALS_PREFIX)) return true;
    // A step with its send on record is only acknowledged: it advances and sends nothing.
    if (ledger.hasSentSequenceEvent(cad.prospect_id, cad.play_name, cad.current_step + 1))
      return true;
    if (!seq.threadRequired) return false;
    const prior = ledger.outboundSends.get(
      outboundSendKey({
        play: cad.play_name,
        who: `prospect:${cad.prospect_id}`,
        step: cad.current_step + 1,
      }),
    );
    return prior != null && transportAccepted(prior);
  };
  const heldForCapacity = noEmailCapacity ? due.filter((cad) => !canRunWithoutCapacity(cad)) : [];
  const holdOf = heldForCapacity.length > 0 ? senderHoldChecker() : null;
  for (const cad of heldForCapacity) {
    const hold = holdOf?.(cad.prospect_email);
    result.details.push({
      prospectEmail: cad.prospect_email,
      playName: cad.play_name,
      action: "skipped",
      note: `deferred: ${hold ? hold.reason : "daily send caps reached"}`,
      receiptIds: [],
    });
  }
  const runnable = noEmailCapacity ? due.filter(canRunWithoutCapacity) : due;
  if (runnable.length === 0) return result;

  const outs = await parallelMap(runnable, 3, async (cad): Promise<RunCadenceStepResult> => {
    // The claim is the worker's first synchronous operation, before any await.
    // Rows waiting for a concurrency slot remain stoppable; once a worker
    // starts, Stop and dispatch serialize through this marker. If Stop won,
    // the runner re-reads the terminal status and skips.
    const claimed =
      !opts.dryRun &&
      ledger.claimCadenceSendingMarker({
        prospectId: cad.prospect_id,
        playName: cad.play_name,
        startedAtIso: nowIso,
        expect: { enrolledAt: cad.enrolled_at, currentStep: cad.current_step },
      });
    if (!opts.dryRun && !claimed) {
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: "cadence changed or is already sending",
      };
    }
    try {
      return await runCadenceStepForProspect({
        prospectId: cad.prospect_id,
        playName: cad.play_name,
        dryRun: opts.dryRun,
        ...(noEmailCapacity ? { noEmailCapacity: true } : {}),
        ...(!opts.dryRun ? { sendingStartedAt: nowIso } : {}),
        ...(opts.linkedIn ? { linkedIn: opts.linkedIn } : {}),
      });
    } catch (err) {
      // Deferral mid-pass (caps filled while this batch ran): the step simply
      // stays due. Anything else propagates: parallelMap rejects the whole
      // pass, matching pre-rotation behavior for unexpected errors.
      if (isSendDeferred(err)) {
        return {
          action: "skipped",
          payload: null,
          receiptIds: [],
          note:
            (err as Error).name === "UncertainSendError"
              ? `deferred: ${(err as Error).message}`
              : "deferred: daily send caps reached",
        };
      }
      // Accepted and not finished: recorded as pending, resolved by the sweep.
      if (isLinkedInSendPending(err)) {
        return { action: "skipped", payload: null, receiptIds: [], note: (err as Error).message };
      }
      throw err;
    } finally {
      if (claimed) {
        // Success usually clears through advanceCadence; skips, deferrals and
        // failures land here. Clearing twice is harmless.
        ledger.clearCadenceSendingMarker({
          prospectId: cad.prospect_id,
          playName: cad.play_name,
          startedAtIso: nowIso,
        });
      }
    }
  });

  for (let i = 0; i < runnable.length; i++) {
    const cad = runnable[i]!;
    const out = outs[i]!;
    result.details.push({
      prospectEmail: cad.prospect_email,
      playName: cad.play_name,
      action: out.action,
      ...(out.note ? { note: out.note } : {}),
      receiptIds: out.receiptIds,
    });
    if (out.action === "step-sent") result.stepsExecuted++;
    else if (out.action === "breakup") result.breakups++;
    else if (out.action === "completed") result.completed++;
  }

  return result;
}

/** The transport already took this step's email, or its event is recorded: what is left is recording it, which needs no sender. */
function emailStepOnRecord(cad: {
  prospect_id: number;
  play_name: string;
  current_step: number;
}): boolean {
  const ledger = getLedger();
  const step = cad.current_step + 1;
  if (ledger.hasSentSequenceEvent(cad.prospect_id, cad.play_name, step)) return true;
  const prior = ledger.outboundSends.get(
    outboundSendKey({ play: cad.play_name, who: `prospect:${cad.prospect_id}`, step }),
  );
  return prior != null && transportAccepted(prior);
}

/**
 * Why a cadence's next email waits for its own mailbox (paused, or at today's
 * cap), or null when it can go. The step stays due with its draft and its
 * sender; nothing marks it failed. `holdOf` and `channel` let a page pass what
 * it has already read.
 */
export function cadenceSenderHold(
  cad: {
    prospect_id: number;
    play_name: string;
    current_step: number;
    status: string;
    prospect_email: string | null;
  },
  holdOf: ReturnType<typeof senderHoldChecker> = senderHoldChecker(),
  channel: SequenceStep["channel"] | null | undefined = nextStepInfo(
    cad.play_name,
    cad.current_step,
    cad.prospect_id,
  )?.channel,
): SenderHold | null {
  if (cad.status !== "active" || channel !== "email") return null;
  const hold = holdOf(cad.prospect_email);
  return hold && !emailStepOnRecord(cad) ? hold : null;
}

export interface RunCadenceStepOptions {
  noEmailCapacity?: boolean;
  sendingStartedAt?: string;
  prospectId: number;
  playName: string;
  dryRun: boolean;
  /** Skip the step's builder and send this verbatim (mirrors /queue's
      send-this-one: used by the /cadences UI after a Preview round-trip). */
  persistedPayload?: StepPayload;
  /** Only the individual reviewed mail action may dispatch physical mail. */
  directMailId?: string;
  /**
   * Calls OneShot as the workspace owning a LinkedIn account (the server's
   * callLinkedIn). Without it LinkedIn steps are never sent from this process.
   */
  linkedIn?: LinkedInCaller;
  /** The founder confirmed sending through an out-of-office hold (single send only). */
  confirmHold?: boolean;
  /** The founder confirmed where they work (single send only). */
  confirmEmployer?: EmployerConfirmation;
}

const EMPLOYER_CHECKED_KINDS: ReadonlySet<StepPayload["kind"]> = new Set([
  "email",
  "linkedin_message",
  "linkedin_invite",
]);

/**
 * The conflict between a cadence prospect's own title and company, unless the
 * founder approved the pair on the queue row it started from
 * (`titleCompanyHold`). With the step's `payload`, null for one that writes
 * them nothing by email or LinkedIn (a letter, a call, a recorded connection).
 */
export function cadenceTitleConflict(
  input: { prospectId: number; playName: string },
  payload?: unknown,
): (TitleCompanyConflict & { key: string }) | null {
  const kind = (payload as { kind?: unknown } | null | undefined)?.kind;
  if (kind !== undefined && !EMPLOYER_CHECKED_KINDS.has(kind as StepPayload["kind"])) return null;
  const prospect = loadProspect(input.prospectId);
  if (!prospect) return null;
  let row: unknown = null;
  try {
    row = getLedger().cadenceQueueRow(input.prospectId, input.playName)?.payload;
  } catch {
    // judged on what the prospect carries
  }
  return titleCompanyHold(row, prospect);
}

/** The step and the title-at-company pair (`titleCompanyKey`) the founder confirmed for one send. */
export interface EmployerConfirmation {
  step: number;
  key: string;
}

/**
 * Why a stored step may not go out for its prospect's title, or null. A
 * confirmation covers only the step and the pair it was given for.
 */
export function employerRefusal(
  input: { prospectId: number; playName: string; confirmEmployer?: EmployerConfirmation },
  payload: unknown,
): { error: string; key?: string } | null {
  const confirmed = input.confirmEmployer;
  const current = getLedger().getCadence(input.prospectId, input.playName)?.current_step;
  if (confirmed && current !== undefined && confirmed.step !== current + 1)
    return { error: "the sequence moved to another step; review its draft and send again" };
  const conflict = cadenceTitleConflict(input, payload);
  if (!conflict || conflict.key === confirmed?.key) return null;
  return { error: titleConflictNote(conflict), key: conflict.key };
}

/**
 * The LinkedIn send already recorded for this step, when dispatching it would
 * only poll its job. One with no job id is none: trying it again may send it.
 */
function linkedInJobRecorded(
  input: { prospectId: number; playName: string },
  stepIndex: number,
  payload: unknown,
): LinkedInPendingSend | null {
  const kind = (payload as { kind?: unknown } | null | undefined)?.kind;
  if (kind !== "linkedin_message" && kind !== "linkedin_invite") return null;
  const { prospectId, playName } = input;
  const workspace = currentWorkspaceName();
  const step = effectiveSequence(playName, prospectId)?.steps[stepIndex - 1];
  if (!step) return null;
  const base =
    kind === "linkedin_message"
      ? cadenceLinkedInMessageKey(workspace, prospectId, playName, stepIndex)
      : linkedInInviteKey({
          row: { id: 0, playName },
          workspace,
          continuation: {
            prospectId,
            stepIndex: cadenceInviteStepIndex(prospectId, playName, step, stepIndex),
          },
        });
  const ledger = getLedger();
  const pending = ledger.linkedInPending.get(ledger.linkedInSendAttempts.key(base));
  return pending?.requestId ? pending : null;
}

/**
 * True when the current step has a sent event, a recorded LinkedIn job, or an
 * outbound email that may have gone out, in any state but `failed` (nothing
 * did, so a retry is a new send). A title hold lets such a step through:
 * sending it only settles it.
 */
export function cadenceStepAttempted(
  input: { prospectId: number; playName: string },
  payload?: unknown,
): boolean {
  const ledger = getLedger();
  const current = ledger.getCadence(input.prospectId, input.playName)?.current_step;
  if (current === undefined) return false;
  const nextIndex = current + 1;
  if (ledger.hasSentSequenceEvent(input.prospectId, input.playName, nextIndex)) return true;
  if (linkedInJobRecorded(input, nextIndex, payload)) return true;
  const prior = ledger.outboundSends.get(
    outboundSendKey({
      play: input.playName,
      who: `prospect:${input.prospectId}`,
      step: nextIndex,
    }),
  );
  return !!prior && prior.status !== "failed";
}

/** Why a step waits for a confirmed single send, naming both employers. */
export function titleConflictNote(conflict: TitleCompanyConflict): string {
  return `${TITLE_COMPANY_FLAG}: ${describeTitleConflict(conflict)}`;
}

/** An out-of-office hold still in force on a cadence. */
export interface CadenceHold {
  until: string;
  reason: string;
  returnDate: string | null;
}

/** The hold on a cadence row, or null when none is in force at `now`. */
export function cadenceHold(
  cadence: { held_until?: string | null; hold_reason?: string | null; return_date?: string | null },
  now: number = Date.now(),
): CadenceHold | null {
  const until = cadence.held_until;
  if (!until) return null;
  const t = Date.parse(until);
  if (!Number.isFinite(t) || t <= now) return null;
  return {
    until,
    reason: cadence.hold_reason ?? "out-of-office",
    returnDate: cadence.return_date ?? null,
  };
}

/** "away until 2026-11-09 (out-of-office) — sends after 2026-11-11". */
export function awayNote(hold: CadenceHold): string {
  const after = hold.until.slice(0, 10);
  return hold.returnDate
    ? `away until ${hold.returnDate} (${hold.reason}) — sends after ${after}`
    : `away (${hold.reason}, no return date) — sends after ${after}`;
}

export interface RunCadenceStepResult {
  action: AdvanceResult["details"][number]["action"];
  payload: StepPayload | null;
  receiptIds: number[];
  note?: string;
}

interface EmailStepClaim {
  enrolledAt: string;
  currentStep: number;
  sendingStartedAt: string | null;
}

const CLAIM_MOVED = "cadence enrollment, step or sending claim changed";

function withEmailStepClaim(
  opts: Pick<RunCadenceStepOptions, "prospectId" | "playName">,
  claim: EmailStepClaim,
  write: () => void,
  recordAcceptedSend?: () => void,
  historyOutlivesClaim = false,
): boolean {
  const ledger = getLedger();
  return ledger.inTransaction(() => {
    const current = ledger.getCadence(opts.prospectId, opts.playName);
    if (
      !current ||
      current.enrolled_at !== claim.enrolledAt ||
      current.current_step !== claim.currentStep
    )
      return false;
    if (current.status !== "active") {
      // Stopping dispatch cannot undo transport acceptance; only history may still change.
      recordAcceptedSend?.();
      return false;
    }
    if (current.sending_started_at !== claim.sendingStartedAt) {
      // A replaced claim loses the advance, not the history of what the transport took.
      if (historyOutlivesClaim) recordAcceptedSend?.();
      return false;
    }
    write();
    return true;
  });
}

/** A try held while another sent its step must not write its failure against the next one. */
function stillOnStep(
  opts: Pick<RunCadenceStepOptions, "prospectId" | "playName">,
  claim: EmailStepClaim,
): boolean {
  const current = getLedger().getCadence(opts.prospectId, opts.playName);
  return (
    !!current &&
    current.enrolled_at === claim.enrolledAt &&
    current.current_step === claim.currentStep &&
    (current.status === "active" || current.status === "paused")
  );
}

async function reconcileEmailStep(
  opts: Pick<RunCadenceStepOptions, "prospectId" | "playName">,
  seq: Sequence,
  stepEntryIndex: number,
  step: SequenceStep,
  claim: EmailStepClaim,
  /** False: an attempt with no known outcome is left to the send itself. */
  settle = seq.threadRequired === true,
): Promise<RunCadenceStepResult | null> {
  if (step.channel !== "email") return null;
  const ledger = getLedger();
  if (!withEmailStepClaim(opts, claim, () => {}))
    return { action: "skipped", payload: null, receiptIds: [], note: CLAIM_MOVED };
  const nextIndex = stepEntryIndex + 1;
  const key = outboundSendKey({
    play: opts.playName,
    who: `prospect:${opts.prospectId}`,
    step: nextIndex,
  });
  if (ledger.hasSentSequenceEvent(opts.prospectId, opts.playName, nextIndex)) {
    const moved = withEmailStepClaim(opts, claim, () =>
      advancePastSentStep(opts, seq, stepEntryIndex, step),
    );
    return {
      action: "skipped",
      payload: null,
      receiptIds: [],
      note: moved ? "already sent — reconciled without re-send" : CLAIM_MOVED,
    };
  }
  const prior = settle
    ? ledger.outboundSends.settleStalePending(key)
    : ledger.outboundSends.get(key);
  if (prior && prior.status !== "failed") {
    if (!transportAccepted(prior)) {
      if (!settle) return null;
      // A sweep that ran out of checks proved nothing: no event, no advance.
      const note =
        prior.status === "not_found" || prior.status === "unresolved"
          ? CADENCE_SEND_UNRESOLVED
          : CADENCE_SEND_UNCONFIRMED;
      const recorded = withEmailStepClaim(opts, claim, () => {
        ledger.recordCadenceSendError({
          prospectId: opts.prospectId,
          playName: opts.playName,
          error: note,
        });
      });
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: recorded ? note : CLAIM_MOVED,
      };
    }
    // Omitting the thread makes this replay incapable of authorizing a new delivery.
    const sent = await sendEmail(
      {
        to: prior.recipient,
        subject: prior.subject,
        body: prior.body,
        idempotencyKey: key,
        requireThread: true,
      },
      { playName: opts.playName },
    );
    const recordSent = () => {
      if (!ledger.hasSentSequenceEvent(opts.prospectId, opts.playName, nextIndex))
        ledger.recordSequenceEvent({
          prospectId: opts.prospectId,
          playName: opts.playName,
          stepIndex: nextIndex,
          channel: "email",
          status: "sent",
          receiptId: sent.receiptId,
          metadata: { subject: sent.subject, body: prior.body, label: step.label },
        });
    };
    const acknowledged = withEmailStepClaim(
      opts,
      claim,
      () => {
        recordSent();
        advancePastSentStep(opts, seq, stepEntryIndex, step);
      },
      recordSent,
      // Acceptance is history even if this cadence stops before reconciliation.
      true,
    );
    if (!acknowledged)
      return { action: "skipped", payload: null, receiptIds: [], note: CLAIM_MOVED };
    return {
      action: isBreakupStepAt(seq, stepEntryIndex) ? "breakup" : "step-sent",
      payload: null,
      receiptIds: [sent.receiptId],
      note: "accepted email reconciled without re-send",
    };
  }
  return null;
}

/**
 * Per-prospect cadence step runner: single source of truth for the batch
 * `advanceCadence` and the per-row /cadences UI. On a successful send,
 * advances `current_step`, sets `next_due_at`, and clears any persisted
 * preview draft via ledger.advanceCadence.
 */
export async function runCadenceStepForProspect(
  opts: RunCadenceStepOptions,
): Promise<RunCadenceStepResult> {
  const ledger = getLedger();
  const cfg = loadConfig();
  const cadence = ledger.getCadence(opts.prospectId, opts.playName);
  if (!cadence) {
    return { action: "skipped", payload: null, receiptIds: [], note: "no cadence" };
  }
  const emailClaim: EmailStepClaim = {
    enrolledAt: cadence.enrolled_at,
    currentStep: cadence.current_step,
    sendingStartedAt: opts.sendingStartedAt ?? cadence.sending_started_at,
  };
  if (opts.sendingStartedAt && cadence.sending_started_at !== opts.sendingStartedAt)
    return { action: "skipped", payload: null, receiptIds: [], note: CLAIM_MOVED };
  if (cadence.status !== "active") {
    return {
      action: "skipped",
      payload: null,
      receiptIds: [],
      note: `cadence is ${cadence.status}`,
    };
  }
  // The workspace never contacts this company, on any channel. Stopped as
  // do-not-contact, which also withdraws a pending LinkedIn invite. A preview
  // only reports it.
  {
    const list = doNotContactOf(cfg);
    const blocked =
      list.domains.length > 0 || list.companies.length > 0
        ? doNotContactMatch(
            ledger.contactIdentityFor({
              prospectId: opts.prospectId,
              email: cadence.prospect_email,
            }),
            list,
          )
        : null;
    if (blocked) {
      if (!opts.dryRun) {
        ledger.stopCadence({
          prospectId: opts.prospectId,
          playName: opts.playName,
          reason: "do_not_contact",
          note: describeDoNotContact(blocked),
          holdingSendingMarker: true,
        });
      }
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: `stopped: ${describeDoNotContact(blocked)}`,
      };
    }
  }
  // Suppression check ahead of drafting: sendEmail would refuse anyway, but
  // only after paying for a draft, and its throw would misreport a permanent
  // failure as "send failed · retrying".
  if (cadence.prospect_email) {
    const suppression = ledger.suppressionFor(cadence.prospect_email);
    if (suppression) {
      ledger.setCadenceStatus({
        prospectId: opts.prospectId,
        playName: opts.playName,
        status: "bounced",
      });
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: `suppressed: hard-bounced${suppression.status_code ? ` ${suppression.status_code}` : ""}`,
      };
    }
    // Reply-stream do-not-send (unsubscribe / dead-mailbox autoresponder):
    // same shape as the bounce check: stop before paying for a draft, and
    // record an honest terminal status instead of a send failure.
    const contactStop = ledger.contactSuppressionFor(cadence.prospect_email);
    if (contactStop) {
      const status = contactStop.kind === "unsubscribe" ? "unsubscribed" : "bounced";
      ledger.setCadenceStatus({ prospectId: opts.prospectId, playName: opts.playName, status });
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: `suppressed: ${contactStop.kind === "unsubscribe" ? "asked not to be contacted" : "mailbox reported dead"}`,
      };
    }
  }
  // Person-level ICP gate: an off-ICP prospect must not receive follow-ups.
  // Code-level on purpose. A prompt can be talked out of a rule, a status
  // change cannot. Terminal + distinct ("off-icp") so reporting stays honest.
  {
    const prospect = ledger.getProspectById(opts.prospectId);
    if (prospect?.icp_verdict === "reject") {
      ledger.setCadenceStatus({
        prospectId: opts.prospectId,
        playName: opts.playName,
        status: "off-icp",
      });
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: `off-ICP: ${prospect.icp_verdict_reason ?? "role does not fit"}`,
      };
    }
  }
  // Meeting verdict (issue #578): modelled on the suppression checks above:
  // a ledger read returning a verdict, then a status change, before paying
  // for a draft. Code-level on purpose, same principle as the ICP gate.
  // Only 'held' is terminal here: a real conversation already happened, so
  // an automated follow-up cadence has been obsoleted by it. A no-show is
  // explicitly NOT terminal (the card: "a reason to write a different
  // reply, not to stop the cadence") and cancelled/rescheduled meetings
  // never happened at all, so neither stops anything. The cadence
  // continues exactly as it would with no meeting on the prospect.
  //
  // dryRun must never mutate the live cadence (same rule the suppression
  // and ICP checks above don't have to worry about because they only READ:
  // this is the one gate here that both reads and writes). A preview pass
  // (finding PRRT_kwDOSKzrBs6gwORi) still reports "skipped" so a caller sees
  // the cadence would stop, but the actual stopCadence write, which clears
  // the live schedule and any pending draft. Only happens for a real run.
  {
    const meeting = ledger.latestMeetingOutcomeFor(opts.prospectId);
    if (meeting?.outcome === "held") {
      if (!opts.dryRun) {
        ledger.stopCadence({
          prospectId: opts.prospectId,
          playName: opts.playName,
          reason: "other",
          note: "meeting held — cadence superseded by a real conversation",
          // The due runner claims the sending marker before this step runs.
          holdingSendingMarker: true,
        });
      }
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: "stopped: meeting held with founder",
      };
    }
  }
  // An out-of-office hold: the person said when they are back. The runner and
  // a batch skip the step until then; only a founder's confirmed single send
  // goes through it. Not a status change.
  const away = cadenceHold(cadence);
  if (away && !opts.confirmHold) {
    return { action: "skipped", payload: null, receiptIds: [], note: awayNote(away) };
  }
  // Cross-workspace hold, same reasoning as the suppression check above:
  // decide before paying for a draft. Not a status change. The step stays
  // due and fires once the other workspace's touch ages out of the window.
  if (cadence.prospect_email) {
    const elsewhere = recentTouchElsewhere(cadence.prospect_email);
    if (elsewhere) {
      logEvent("cadence.step.held_elsewhere", {
        play: opts.playName,
        other_workspace: elsewhere.workspace,
        other_play: elsewhere.play_name,
      });
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: `held: ${describeTouch(elsewhere)} — retries after the 7-day window`,
      };
    }
  }
  const seq = effectiveSequence(opts.playName, opts.prospectId);
  if (!seq) {
    return { action: "skipped", payload: null, receiptIds: [], note: "no registered sequence" };
  }
  const nextIndex = cadence.current_step + 1;
  const stepEntryIndex = nextIndex - 1;
  if (stepEntryIndex < 0 || stepEntryIndex >= seq.steps.length) {
    ledger.setCadenceStatus({
      prospectId: opts.prospectId,
      playName: opts.playName,
      status: "completed",
    });
    return { action: "completed", payload: null, receiptIds: [] };
  }
  const step = seq.steps[stepEntryIndex];
  if (!step) return { action: "skipped", payload: null, receiptIds: [] };

  // Re-send guard. `current_step` advances only AFTER a successful send, so a
  // crash between dispatch and `advanceCadence` can leave a sent step behind:
  // and the SDK idempotency key is content-keyed, not step-keyed, so a redraft
  // would send a real duplicate. If the step already has a sent event,
  // reconcile forward WITHOUT re-sending, running the SAME terminal transition
  // a successful send would. Skipped on dryRun so a preview never advances a
  // real cadence.
  if (!opts.dryRun && ledger.hasSentSequenceEvent(opts.prospectId, opts.playName, nextIndex)) {
    logEvent(
      "cadence.step.reconciled_already_sent",
      { prospect_id: opts.prospectId, play_name: opts.playName, step_index: nextIndex },
      "warn",
    );
    let moved: string = "advanced";
    const acknowledged = withEmailStepClaim(opts, emailClaim, () => {
      moved = advancePastSentStep(opts, seq, stepEntryIndex, step);
    });
    if (!acknowledged)
      return { action: "skipped", payload: null, receiptIds: [], note: CLAIM_MOVED };
    return {
      action: "skipped",
      payload: null,
      receiptIds: [],
      note:
        moved === "breakup"
          ? `step ${nextIndex} already sent — reconciled (breakup)`
          : `step ${nextIndex} already sent — reconciled (advanced without re-send)`,
    };
  }

  if (!opts.dryRun && seq.threadRequired) {
    const reconciled = await reconcileEmailStep(opts, seq, stepEntryIndex, step, emailClaim);
    if (reconciled) return reconciled;
  }

  // A LinkedIn reply the inbox has not attributed yet (its chat carries no
  // public profile) still stops the cadence, on every channel. After the
  // reconciles above, so a send that already happened is still recorded.
  {
    const replies = unrecordedLinkedInReplies(ledger, opts.prospectId);
    const last = replies.at(-1);
    if (last && (opts.dryRun || recordLinkedInRepliesFound(opts, replies)))
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: `stopped: replied on LinkedIn ${last.message.sent_at.slice(0, 10)}`,
      };
  }

  // The founder's call is never dispatched: logging its outcome on the Calls
  // page moves the cadence on (`recordCall`). Here it only waits, or, with no
  // usable number, calls off, or `holdDays` gone by unlogged, is skipped so
  // the emails carry on.
  if (step.channel === "call") return awaitCallStep(opts, seq, stepEntryIndex, step, cadence, cfg);

  // A step on a channel this person has no address for is skipped AND the
  // cadence moves on. Leaving it due re-drafted (and re-paid) it every run.
  // A LinkedIn message on record is repeated from the record, not from the profile.
  const missing =
    step.channel === "linkedin" &&
    linkedInMessageOnRecord(opts.prospectId, opts.playName, nextIndex)
      ? null
      : missingAddress(step.channel, cadence);
  if (missing) {
    if (!opts.dryRun) {
      ledger.recordSequenceEvent({
        prospectId: opts.prospectId,
        playName: opts.playName,
        stepIndex: nextIndex,
        channel: step.channel,
        status: "skipped",
        metadata: { reason: missing, label: step.label ?? null },
      });
      advanceOrComplete(opts, seq, stepEntryIndex);
    }
    return { action: "skipped", payload: null, receiptIds: [], note: `${missing} — step skipped` };
  }
  if (step.channel === "linkedin") {
    const continuation = cadence.channel !== "linkedin";
    if (continuation && step.id === CONTINUATION_INVITE_ID) {
      // The connection request of an email cadence that carries on: the invite
      // guard (#787) decides before anything is drafted. A refusal ends the
      // cadence; a guard that can't be read leaves the step due.
      const verdict = continuationInviteVerdict(opts.prospectId, opts.playName);
      if (!verdict.ok) {
        if (verdict.reason === "guard-unavailable") {
          return {
            action: "skipped",
            payload: null,
            receiptIds: [],
            note: `${verdict.detail} — will retry`,
          };
        }
        return skipContinuation(opts, seq, stepEntryIndex, step, guardFlag(verdict));
      }
      // The scheduler and `cadence advance` never send it: only a draft
      // reviewed on /cadences goes out.
      if (!opts.persistedPayload) {
        return {
          action: "skipped",
          payload: null,
          receiptIds: [],
          note: "LinkedIn connection request awaits review on /cadences",
        };
      }
    } else if (connectionVoided(liveLinkedInInvite(opts.prospectId, opts.playName))) {
      // A known connection LinkedIn said is not one: the connection request
      // goes out at this step first, under the same guard, and only as a
      // draft reviewed on /cadences. The message waits for its acceptance.
      const verdict = continuationInviteVerdict(opts.prospectId, opts.playName);
      if (!verdict.ok) {
        if (verdict.reason === "guard-unavailable") {
          return {
            action: "skipped",
            payload: null,
            receiptIds: [],
            note: `${verdict.detail} — will retry`,
          };
        }
        return skipContinuation(opts, seq, stepEntryIndex, step, guardFlag(verdict));
      }
      if (opts.persistedPayload?.kind !== "linkedin_invite") {
        return {
          action: "skipped",
          payload: null,
          receiptIds: [],
          note: "not connected on LinkedIn: the connection request awaits review on /cadences",
        };
      }
    } else {
      // Accepted from OneShot's invitation status; a synced conversation is the fallback.
      const invite = await resolveLinkedInInvite({
        prospectId: opts.prospectId,
        playName: opts.playName,
        prospectLinkedinUrl: cadence.prospect_linkedin_url,
        linkedIn: opts.linkedIn,
        dryRun: opts.dryRun,
        mode: "cadence",
      });
      if (invite.state === "result") return invite.result;
      if (continuation && !opts.persistedPayload) {
        return {
          action: "skipped",
          payload: null,
          receiptIds: [],
          note: "LinkedIn message awaits review on /cadences",
        };
      }
    }
  }

  const prospect = loadProspect(opts.prospectId);
  if (!prospect) {
    return { action: "skipped", payload: null, receiptIds: [], note: "prospect not found" };
  }

  const mailDraft = ledger.findDirectMail(
    opts.prospectId,
    opts.playName,
    cadence.enrolled_at,
    nextIndex,
  );
  if ((step.channel === "direct_mail" || mailDraft) && opts.directMailId !== mailDraft?.id) {
    return {
      action: "skipped",
      payload: null,
      receiptIds: [],
      note: "Direct mail awaits individual review",
    };
  }
  if (step.channel === "direct_mail" && !mailDraft) {
    return {
      action: "skipped",
      payload: null,
      receiptIds: [],
      note: "Direct mail awaits individual review",
    };
  }
  let localIntro: IntroThread | null = null;
  const skipForCredentials = (note: string): RunCadenceStepResult => {
    const recorded = withEmailStepClaim(opts, emailClaim, () => {
      ledger.recordCadenceSendError({
        prospectId: opts.prospectId,
        playName: opts.playName,
        error: note,
      });
    });
    return {
      action: "skipped",
      payload: null,
      receiptIds: [],
      note: recorded ? note : CLAIM_MOVED,
    };
  };
  if (!opts.dryRun && !mailDraft && step.channel === "email") {
    if (seq.threadRequired && !opts.persistedPayload && threadsIntoIntro(seq, stepEntryIndex))
      localIntro = await introThreadFor(opts.prospectId, opts.playName, false);
    const stored =
      opts.persistedPayload?.kind === "email" ? opts.persistedPayload.thread : localIntro;
    const issue = senderCredentialIssue(
      cadence.prospect_email,
      seq.threadRequired ? stored?.identityId : undefined,
    );
    // Its own mailbox is paused or full: checked before a draft is paid for.
    const senderHold = pinnedSenderHold(cadence.prospect_email);
    if (!seq.threadRequired && (issue || senderHold || opts.noEmailCapacity)) {
      const reconciled = await reconcileEmailStep(opts, seq, stepEntryIndex, step, emailClaim);
      if (reconciled) return reconciled;
    }
    if (issue) return skipForCredentials(issue);
    const previousError = cadence.last_send_error;
    if (previousError?.startsWith(MISSING_CREDENTIALS_PREFIX)) {
      withEmailStepClaim(opts, emailClaim, () =>
        ledger.clearCadenceSendError({
          prospectId: opts.prospectId,
          playName: opts.playName,
          onlyIf: previousError,
        }),
      );
    }
    if (senderHold)
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: `deferred: ${senderHold.reason}`,
      };
    if (opts.noEmailCapacity)
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: "deferred: no email sending capacity",
      };
  }
  // An email touch of an offer-making play restates the sequence's offer. The
  // unattended runner never writes one (that is a reviewed preview's job, and
  // a paid one): a sequence without an offer, or whose offer is a weak fit
  // nobody approved, stays due until it is previewed on /cadences. A LinkedIn
  // touch restates it too, so one written for the sequence under an older
  // setup holds either until a preview writes it again.
  if (
    !opts.persistedPayload &&
    !mailDraft &&
    (step.channel === "email" || step.channel === "linkedin") &&
    playMakesSequenceOffer(opts.playName, cfg)
  ) {
    const record = sequenceOfferRecord({
      prospectId: opts.prospectId,
      playName: opts.playName,
      cadence,
    });
    const held = record.offer;
    const email = step.channel === "email";
    // The intro already went out with its offer, which no one can change now.
    const flag =
      email && !held
        ? NO_OFFER_FLAG
        : email && held && !record.introCarriedOffer && offerHoldsSend(held)
          ? WEAK_OFFER_FLAG
          : sequenceOfferIsStale(record, cfg)
            ? STALE_OFFER_FLAG
            : null;
    if (flag) {
      return {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: `held: ${flag} — preview it on /cadences`,
      };
    }
  }
  // Their title names another employer: only a preview the founder confirmed
  // goes out. An email that may have gone out is settled, never sent again.
  const titleHeld = async (payload?: StepPayload): Promise<RunCadenceStepResult | null> => {
    const refusal = employerRefusal(opts, payload);
    if (!refusal) return null;
    const settled = opts.dryRun
      ? null
      : await reconcileEmailStep(opts, seq, stepEntryIndex, step, emailClaim, true);
    if (settled) return settled;
    const note = `held: ${refusal.error} — preview it on /cadences`;
    // A founder's Send returns nothing to the page: the row carries the reason.
    if (opts.persistedPayload && !opts.dryRun)
      withEmailStepClaim(opts, emailClaim, () => {
        ledger.recordCadenceSendError({
          prospectId: opts.prospectId,
          playName: opts.playName,
          error: note,
        });
      });
    return { action: "skipped", payload: null, receiptIds: [], note };
  };
  // A message already with LinkedIn is polled as it was sent: no hold, no new
  // draft. Unattended, no other LinkedIn send gets this far: connection
  // requests wait for a review.
  const job =
    step.channel === "linkedin" && !opts.persistedPayload
      ? linkedInJobRecorded(opts, nextIndex, { kind: "linkedin_message" })
      : null;
  const jobText = job?.detail["text"];
  const underWay: StepPayload | null =
    typeof jobText === "string" ? { kind: "linkedin_message", text: jobText } : null;
  if (
    !opts.persistedPayload &&
    !mailDraft &&
    !job &&
    (step.channel === "email" || step.channel === "linkedin")
  ) {
    const held = await titleHeld();
    if (held) return held;
  }
  // Before the draft is paid for. A stored preview is checked again: the
  // sender may have changed since it was written.
  const intro =
    mailDraft || opts.persistedPayload
      ? null
      : (localIntro ??
        (await introThreadForStep(seq, stepEntryIndex, opts.prospectId, opts.playName)));
  const thread = opts.persistedPayload?.kind === "email" ? opts.persistedPayload.thread : intro;
  const threadGap = requiredThreadGap(seq, stepEntryIndex, thread, cadence.prospect_email, cfg);
  if (threadGap) {
    logEvent("cadence.thread.held", { play_name: opts.playName, reason: threadGap });
    // A founder's Send returns nothing to the page: the row carries the reason.
    if (opts.persistedPayload && !opts.dryRun) {
      ledger.recordCadenceSendError({
        prospectId: opts.prospectId,
        playName: opts.playName,
        error: NO_THREAD_NOTE,
      });
    }
    return { action: "skipped", payload: null, receiptIds: [], note: NO_THREAD_NOTE };
  }
  const built: StepPayload | null = mailDraft
    ? { kind: "direct_mail", draftId: mailDraft.id }
    : (opts.persistedPayload ??
      underWay ??
      (await step
        .builder({
          prospect,
          cfg,
          metadata: {},
          maxBodyWords: step.maxBodyWords ?? 100,
          stepIndex: nextIndex,
          ...(step.channel === "linkedin"
            ? liveReadOf(opts.linkedIn, prospect, opts.playName)
            : {}),
          recentEmailBodies: ledger.recentSentEmailBodies({
            playName: opts.playName,
            stepIndex: nextIndex,
          }),
          ...(intro ? { threadedSubject: true } : {}),
        })
        .then((payload) => payload && withIntroThread(payload, intro))));

  if (built?.kind === "direct_mail" && opts.directMailId !== built.draftId) {
    return {
      action: "skipped",
      payload: null,
      receiptIds: [],
      note: "Direct mail awaits individual review",
    };
  }
  if (!built) {
    const next = seq.steps[stepEntryIndex + 1];
    const advanceWithoutSend = () => {
      ledger.advanceCadence({
        prospectId: opts.prospectId,
        playName: opts.playName,
        newStep: nextIndex,
        nextDueAt: next
          ? new Date(Date.now() + next.dayOffset * 24 * 3600 * 1000).toISOString()
          : null,
      });
      if (!next) {
        ledger.setCadenceStatus({
          prospectId: opts.prospectId,
          playName: opts.playName,
          status: "completed",
        });
      }
    };
    if (!opts.dryRun) {
      if (step.channel === "email") {
        if (!withEmailStepClaim(opts, emailClaim, advanceWithoutSend)) {
          return { action: "skipped", payload: null, receiptIds: [], note: CLAIM_MOVED };
        }
      } else advanceWithoutSend();
    }
    if (!next) {
      return {
        action: "completed",
        payload: null,
        receiptIds: [],
        note: step.label ?? `step ${nextIndex} builder returned null`,
      };
    }
    return {
      action: "skipped",
      payload: null,
      receiptIds: [],
      note: step.label ?? `step ${nextIndex} builder returned null`,
    };
  }

  // A pilot offer with a price or a link never sends, on any path (the
  // dashboard already refuses a flagged preview; the unattended runner does
  // not preview). Left due, so the next run drafts it again.
  const held = hardBanHold(built);
  if (held.length > 0) {
    return { action: "skipped", payload: null, receiptIds: [], note: `held: ${held.join(", ")}` };
  }

  // A dry advance reports the proposed step without consuming the live cadence,
  // including when a usable builder result would otherwise reach final advancement.
  if (opts.dryRun) {
    return {
      action: isBreakupStepAt(seq, stepEntryIndex) ? "breakup" : "step-sent",
      payload: built,
      receiptIds: [],
      note: step.label ?? `step ${nextIndex}`,
    };
  }

  // The last check before a new send, a reviewed one too: research may have
  // changed their title or company since. A recorded job is only polled.
  const pollOnly = !!linkedInJobRecorded(opts, nextIndex, built);
  if (!pollOnly) {
    const heldNow = await titleHeld(built);
    if (heldNow) return heldNow;
  }

  const receiptIds: number[] = [];
  if (!opts.dryRun) {
    // Single send convergence point for every path. A hard send failure is
    // persisted so /cadences can show "send failed · retrying" instead of an
    // indistinguishable "overdue"; cleared on the next successful advance.
    let channelOutcome: Awaited<ReturnType<typeof dispatchStep>>;
    try {
      if (built.kind === "email" && !withEmailStepClaim(opts, emailClaim, () => {}))
        return { action: "skipped", payload: null, receiptIds: [], note: CLAIM_MOVED };
      channelOutcome = await dispatchStep({
        playName: opts.playName,
        prospectId: opts.prospectId,
        prospectEmail: cadence.prospect_email,
        prospectLinkedinUrl: cadence.prospect_linkedin_url,
        linkedIn: opts.linkedIn,
        stepIndex: nextIndex,
        step,
        payload: built,
        pollOnly,
        ...(step.label !== undefined ? { label: step.label } : {}),
      });
    } catch (err) {
      // A daily-cap deferral isn't a failure. The step stays due for
      // tomorrow. Genuine send errors are recorded, and so is an unknown
      // outcome: it blocks every Send until Sent has been checked.
      // A LinkedIn send OneShot accepted and had not finished is pending:
      // the LinkedIn sweep records its outcome, and Send checks it again.
      const unconfirmed = (err as Error)?.name === "UncertainSendError";
      if (
        built.kind === "email" &&
        isSendDeferred(err) &&
        (err as Error).message.startsWith(MISSING_CREDENTIALS_PREFIX)
      )
        return skipForCredentials((err as Error).message);
      // Another send took the mailbox's last slot since the check above.
      const lateHold = built.kind === "email" ? senderHoldOf(err) : null;
      if (lateHold)
        return {
          action: "skipped",
          payload: null,
          receiptIds: [],
          note: `deferred: ${lateHold.reason}`,
        };
      const recordError = () => {
        if (unconfirmed || !isSendDeferred(err))
          ledger.recordCadenceSendError({
            prospectId: opts.prospectId,
            playName: opts.playName,
            error: unconfirmed
              ? CADENCE_SEND_UNCONFIRMED
              : isLinkedInSendPending(err)
                ? LINKEDIN_SEND_PENDING
                : isThreadUnavailable(err)
                  ? NO_THREAD_NOTE
                  : ((err as Error)?.message ?? "send failed"),
          });
      };
      if (built.kind === "email") {
        if (!withEmailStepClaim(opts, emailClaim, recordError))
          return { action: "skipped", payload: null, receiptIds: [], note: CLAIM_MOVED };
      } else if (stillOnStep(opts, emailClaim)) recordError();
      // The send refused it and nothing went out: held and left due, not a failed pass.
      if (isThreadUnavailable(err)) {
        return { action: "skipped", payload: null, receiptIds: [], note: NO_THREAD_NOTE };
      }
      throw err;
    }
    if (channelOutcome.guardRefusal) {
      return skipContinuation(opts, seq, stepEntryIndex, step, channelOutcome.guardRefusal);
    }
    if (channelOutcome.skipReason) {
      return {
        action: "skipped",
        payload: built,
        receiptIds: [],
        note: channelOutcome.skipReason,
      };
    }
    if (channelOutcome.emailSent) {
      const sent = channelOutcome.emailSent;
      const recordSent = () => {
        if (!ledger.hasSentSequenceEvent(opts.prospectId, opts.playName, nextIndex))
          ledger.recordSequenceEvent(sent);
      };
      const acknowledged = withEmailStepClaim(
        opts,
        emailClaim,
        () => {
          recordSent();
          advancePastSentStep(opts, seq, stepEntryIndex, step);
        },
        recordSent,
        // Acceptance is history even if this cadence stops before reconciliation.
        true,
      );
      return acknowledged
        ? {
            action: isBreakupStepAt(seq, stepEntryIndex) ? "breakup" : "step-sent",
            payload: built,
            receiptIds: channelOutcome.receiptIds,
            note: step.label ?? `step ${nextIndex}`,
          }
        : { action: "skipped", payload: null, receiptIds: [], note: CLAIM_MOVED };
    }
    receiptIds.push(...channelOutcome.receiptIds);
  }

  // A connection request sent in place of a message (a known connection
  // LinkedIn said is not one): the message is still this step's, sent once
  // the request is accepted, so the cadence stays where it is.
  if (built.kind === "linkedin_invite" && step.id !== CONTINUATION_INVITE_ID) {
    if (!opts.dryRun) {
      ledger.clearCadenceDraft({ prospectId: opts.prospectId, playName: opts.playName });
      ledger.postponeCadence({
        prospectId: opts.prospectId,
        playName: opts.playName,
        nextDueAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
      });
    }
    return {
      action: "step-sent",
      payload: built,
      receiptIds,
      note: "LinkedIn connection request sent; the message waits for acceptance",
    };
  }

  if (isBreakupStepAt(seq, stepEntryIndex)) {
    ledger.setCadenceStatus({
      prospectId: opts.prospectId,
      playName: opts.playName,
      status: "breakup",
    });
    return {
      action: "breakup",
      payload: built,
      receiptIds,
      note: step.label ?? `step ${nextIndex}`,
    };
  }
  const next = seq.steps[stepEntryIndex + 1];
  ledger.advanceCadence({
    prospectId: opts.prospectId,
    playName: opts.playName,
    newStep: nextIndex,
    nextDueAt: next
      ? step.channel === "direct_mail"
        ? mailFollowupDueAt(next.dayOffset)
        : // A known connection has no acceptance to wait for: the first message is due now.
          new Date(
            Date.now() +
              (built.kind === "linkedin_connected" ? 0 : next.dayOffset * 24 * 3600 * 1000),
          ).toISOString()
      : null,
  });
  if (!next) {
    ledger.setCadenceStatus({
      prospectId: opts.prospectId,
      playName: opts.playName,
      status: "completed",
    });
  }
  return {
    action: "step-sent",
    payload: built,
    receiptIds,
    note: step.label ?? `step ${nextIndex}`,
  };
}

export interface CadenceStepPreview {
  subject: string;
  body: string;
  flags: string[];
  payload: StepPayload;
  draftedAt: string;
  stepLabel: string | null;
  isBreakup: boolean;
}

/**
 * A LinkedIn step whose invite has not been accepted yet. Returned by
 * `previewCadenceStep` in place of a draft: nothing is drafted or persisted.
 */
export interface CadenceStepWaiting {
  waiting: true;
  /** Date the invite went out (YYYY-MM-DD). */
  since: string;
  message: string;
}

/**
 * The invite guard refused the person an email cadence would carry on to
 * LinkedIn with. Returned by `previewCadenceStep` in place of a draft: the
 * step is recorded as skipped with the guard's reason and the cadence is
 * complete, exactly as the send path leaves it.
 */
export interface CadenceStepSkipped {
  skipped: true;
  message: string;
}

/**
 * Build the next step's draft and persist it via setCadenceDraft. Never
 * sends. Mirrors the /queue regenerate route. The founder reviews on
 * /cadences, then clicks Send next which calls sendCadenceStep.
 */
/** The edge angle the current persisted preview was built on, if any. */
function currentPreviewAngle(input: { prospectId: number; playName: string }): string | null {
  try {
    const draft = getLedger().getCadenceDraft(input) as { payload?: unknown } | null;
    const angle = (draft?.payload as { angle?: { text?: unknown } } | undefined)?.angle;
    return typeof angle?.text === "string" && angle.text.trim() ? angle.text : null;
  } catch {
    return null;
  }
}

export async function previewCadenceStep(input: {
  prospectId: number;
  playName: string;
  /** Bodies accepted earlier in the same batch. They are not in the ledger
   *  yet, and without them a batch can agree on one brand-new opener and every
   *  row passes the cap individually. */
  extraRecentBodies?: readonly string[];
  /**
   * "Rotate angle": draft on a different edge angle from the current
   * preview's (and the intro's). The replaced preview is recorded as a
   * rejected angle (`rotate`), not a rejected text.
   */
  rotateAngle?: boolean;
  /** Calls OneShot as the LinkedIn account's workspace: the live profile read for a LinkedIn step. */
  linkedIn?: LinkedInCaller;
  callTechnique?: CallTechnique;
  callTechniqueOverride?: boolean;
}): Promise<CadenceStepPreview | CadenceStepWaiting | CadenceStepSkipped> {
  const ledger = getLedger();
  const cfg = loadConfig();
  const cadence = ledger.getCadence(input.prospectId, input.playName);
  if (!cadence) throw new Error("no cadence for that prospect+play");
  if (cadence.status !== "active") {
    throw new Error(`cadence is ${cadence.status}, can only preview an active cadence`);
  }
  const seq = effectiveSequence(input.playName, input.prospectId);
  if (!seq) throw new Error(`no registered sequence for play '${input.playName}'`);
  const nextIndex = cadence.current_step + 1;
  const stepEntryIndex = nextIndex - 1;
  if (stepEntryIndex < 0 || stepEntryIndex >= seq.steps.length) {
    throw new Error("no next step (cadence is at or past the last step)");
  }
  const step = seq.steps[stepEntryIndex];
  if (!step) throw new Error("step undefined");
  // Recorded here as the send would, like a refused invite: nothing is drafted.
  const replies = unrecordedLinkedInReplies(ledger, input.prospectId);
  const replied = replies.at(-1);
  if (replied && recordLinkedInRepliesFound(input, replies))
    return {
      skipped: true,
      message: `Replied on LinkedIn ${replied.message.sent_at.slice(0, 10)}: the cadence is stopped`,
    };
  // The draft is stored only if the cadence is still on this step when the
  // (paid, slow) completion returns: the same index, enrolment and plan step.
  const guarded = {
    ...input,
    ...(typeof cadence.enrolled_at === "string"
      ? {
          expect: {
            currentStep: cadence.current_step,
            enrolledAt: cadence.enrolled_at,
            stepId: step.id ?? `base:${nextIndex}`,
          },
        }
      : {}),
  };
  // A call's brief is worth reading before a number is found (Find phone),
  // but not for someone the Calls page would not list. Reported only.
  if (step.channel === "call") {
    const refused = callRefusal(input.prospectId, cadence.prospect_email, cfg);
    if (refused) return { skipped: true, message: refused };
  }
  const missing = step.channel === "call" ? null : missingAddress(step.channel, cadence);
  const continuationInvite =
    step.channel === "linkedin" &&
    step.id === CONTINUATION_INVITE_ID &&
    cadence.channel !== "linkedin";
  if (missing && !continuationInvite) throw new Error(`${missing} — this step will be skipped`);
  if (continuationInvite) {
    // The send path's guard check, run before the note is drafted: a refusal
    // shows here instead of after a clean-looking draft has been paid for.
    const verdict = continuationInviteVerdict(input.prospectId, input.playName);
    if (!verdict.ok && verdict.reason === "guard-unavailable") {
      throw new Error(`${verdict.detail} — will retry`);
    }
    // A person the guard refuses, or one with no usable profile, can never be
    // sent, so no reviewed draft will ever reach the send path that skips
    // them, and only `cadence advance` runs that path unprompted. Take its
    // outcome here, or the row stays overdue for good on an install that is
    // run from the dashboard alone.
    const refusal = verdict.ok ? missing : guardFlag(verdict);
    if (refusal) {
      const done = skipContinuation(
        { prospectId: input.prospectId, playName: input.playName, dryRun: false },
        seq,
        stepEntryIndex,
        step,
        refusal,
      );
      return { skipped: true, message: done.note ?? "LinkedIn steps skipped" };
    }
    // Already connected, from a recent profile read: no request to draft.
    // Sending this records the connection and brings the first message forward.
    const connection = knownConnection(cadence.prospect_linkedin_url);
    if (connection) {
      return storePreview(guarded, cfg, seq, stepEntryIndex, step, {
        subject: KNOWN_CONNECTION_SUBJECT,
        body: `Already connected: skipping the connection request (profile read ${knownConnectionDay(connection)}). The first message comes next.`,
        flags: [],
        payload: { kind: "linkedin_connected", readAt: connection.readAt },
      });
    }
  }
  // A known connection LinkedIn said is not one: this step drafts the
  // connection request first, under the invite guard, and its message
  // follows the acceptance.
  const reinvite =
    step.channel === "linkedin" &&
    step.id !== CONTINUATION_INVITE_ID &&
    connectionVoided(liveLinkedInInvite(input.prospectId, input.playName));
  if (reinvite) {
    const verdict = continuationInviteVerdict(input.prospectId, input.playName);
    if (!verdict.ok) {
      if (verdict.reason === "guard-unavailable") throw new Error(`${verdict.detail} — will retry`);
      const done = skipContinuation(
        { prospectId: input.prospectId, playName: input.playName, dryRun: false },
        seq,
        stepEntryIndex,
        step,
        guardFlag(verdict),
      );
      return { skipped: true, message: done.note ?? "LinkedIn steps skipped" };
    }
  }
  if (step.channel === "linkedin" && step.id !== CONTINUATION_INVITE_ID && !reinvite) {
    const since = linkedInWaitingSince({
      prospectId: input.prospectId,
      playName: input.playName,
      prospectLinkedinUrl: cadence.prospect_linkedin_url,
    });
    if (since !== null) {
      return { waiting: true, since, message: `waiting for acceptance since ${since}` };
    }
  }
  const prospect = loadProspect(input.prospectId);
  if (!prospect) throw new Error("prospect not found");
  const mailDraft = ledger.findDirectMail(
    input.prospectId,
    input.playName,
    cadence.enrolled_at,
    nextIndex,
  );
  // Every email touch of an offer-making play restates the sequence's offer.
  // A sequence that has none gets one written now, and one that can't (no
  // brief, nothing to go on, every offer judged off, a send holding the
  // cadence) is held, never drafted from the terms alone.
  const offerStep =
    !mailDraft && step.channel === "email" && playMakesSequenceOffer(input.playName, cfg);
  // A LinkedIn touch restates the stored offer as it stands: one written for
  // the sequence under an older setup is written again first, and the touch
  // is drafted with whatever that leaves (never held for want of one).
  const linkedInRecord =
    !mailDraft && step.channel === "linkedin" && playMakesSequenceOffer(input.playName, cfg)
      ? sequenceOfferRecord({ prospectId: input.prospectId, playName: input.playName, cadence })
      : null;
  const refreshOnly = !!linkedInRecord && sequenceOfferIsStale(linkedInRecord, cfg);
  // An offer play's LinkedIn sequence starts with its row's offer; one whose
  // follow-ups alone make offers starts with none, so its first message
  // writes it (never the connection request, which is a first touch).
  const writeMissing =
    !!linkedInRecord &&
    !linkedInRecord.offer &&
    !playMakesOffer(input.playName, cfg) &&
    step.id !== CONTINUATION_INVITE_ID &&
    !reinvite;
  const derived =
    offerStep || refreshOnly || writeMissing
      ? await deriveSequenceOffer({
          prospectId: input.prospectId,
          playName: input.playName,
          stepIndex: nextIndex,
          cfg,
        })
      : null;
  if (offerStep && derived?.status === "none") {
    logEvent("cadence.preview_no_offer", {
      play: input.playName,
      prospect_id: input.prospectId,
      step: nextIndex,
      reason: derived.reason,
    });
    return storePreview(guarded, cfg, seq, stepEntryIndex, step, {
      subject: "",
      body: "",
      flags: [NO_OFFER_FLAG],
      payload: { kind: "email", subject: "", body: "" },
    });
  }
  const seqOffer = derived && derived.status !== "none" && offerStep ? derived : null;
  // Keyed to the offer handed to the builder (else the stored one, read
  // before the builder reads it): a later read could name a newer offer.
  const drafting = guarded.expect
    ? {
        ...guarded,
        expect: {
          ...guarded.expect,
          offerKey: seqOffer
            ? ledger.cadenceOfferKeyOf(seqOffer.offer)
            : ledger.cadenceOfferKey(input),
        },
      }
    : guarded;
  const intro = mailDraft
    ? null
    : await introThreadForStep(seq, stepEntryIndex, input.prospectId, input.playName);
  const builder = reinvite
    ? (ctx: CadenceContext) => buildLinkedInInvite(ctx, input.playName)
    : step.builder;
  const storedCallBrief =
    step.channel === "call" && !input.callTechnique
      ? (ledger.getCadenceDraft({ prospectId: input.prospectId, playName: input.playName })
          ?.payload as StepPayload | undefined)
      : undefined;
  const inheritedCallTechnique =
    storedCallBrief?.kind === "call" &&
    storedCallBrief.brief?.techniqueOverride &&
    isCallTechnique(storedCallBrief.brief.technique)
      ? storedCallBrief.brief.technique
      : undefined;
  const resolvedCallTechnique = input.callTechnique ?? inheritedCallTechnique;
  const resolvedCallTechniqueOverride =
    input.callTechniqueOverride ?? (inheritedCallTechnique != null ? true : undefined);
  const drafted: StepPayload | null = mailDraft
    ? { kind: "direct_mail", draftId: mailDraft.id }
    : await builder({
        prospect,
        cfg,
        metadata: input.rotateAngle ? { rotateFrom: currentPreviewAngle(input) } : {},
        maxBodyWords: step.maxBodyWords ?? 100,
        stepIndex: nextIndex,
        ...(seqOffer ? { sequenceOffer: seqOffer.offer } : {}),
        ...(resolvedCallTechnique ? { callTechnique: resolvedCallTechnique } : {}),
        ...(resolvedCallTechniqueOverride != null
          ? { callTechniqueOverride: resolvedCallTechniqueOverride }
          : {}),
        ...(step.channel === "linkedin"
          ? liveReadOf(input.linkedIn, prospect, input.playName)
          : {}),
        recentEmailBodies: [
          ...(input.extraRecentBodies ?? []),
          ...ledger.recentSentEmailBodies({ playName: input.playName, stepIndex: nextIndex }),
        ],
        ...(intro ? { threadedSubject: true } : {}),
      });
  if (!drafted) throw new Error("builder returned null — nothing to preview");
  // A step that threads shows, stores and sends "Re: <first subject>".
  const built = withIntroThread(drafted, intro);
  // Drafted all the same: the founder can send the text by hand.
  const threadGap = requiredThreadGap(seq, stepEntryIndex, intro, cadence.prospect_email, cfg);

  const subject =
    built.kind === "email"
      ? built.subject
      : built.kind === "linkedin_message"
        ? "LinkedIn message"
        : built.kind === "linkedin_invite"
          ? `LinkedIn connection request · ${built.note.length}/${LINKEDIN_NOTE_HARD_LIMIT} characters`
          : built.kind === "call"
            ? "Call brief"
            : "(non-email step)";
  const body =
    built.kind === "email"
      ? built.body
      : built.kind === "linkedin_message"
        ? built.text
        : built.kind === "linkedin_invite"
          ? built.note
          : built.kind === "sms"
            ? built.message
            : built.kind === "voice"
              ? built.objective
              : built.kind === "call"
                ? callBriefText(built.brief)
                : "";
  // Opener-frequency cap on top of the phrase lint: the phrase rules cannot
  // see that this play's last 40 sends all opened the same way. Scoped to the
  // same play + step because that is the population a reader would ever
  // compare. An intro and a day-3 ping are allowed to sound different.
  const flags =
    built.kind === "email"
      ? [
          ...lintEmail(subject, body, step.maxBodyWords ?? 100, undefined, {
            followUp: true,
            demoDay: prospectDemoDay(prospect, input.playName),
            // The sequence's offer: the body must open with it.
            ...(seqOffer ? { offer: seqOffer.offer.offer } : {}),
            ...(built.hardBanAllow ? { protect: built.hardBanAllow } : {}),
            ...(built.thread ? { threadedSubject: true } : {}),
          }),
          ...lintOpenerFrequency(body, [
            ...(input.extraRecentBodies ?? []),
            ...ledger.recentSentEmailBodies({ playName: input.playName, stepIndex: nextIndex }),
          ]),
          ...hardBanHold(built),
          ...(threadGap ? [NO_THREAD_FLAG] : []),
          // A weak-fit offer the founder has not approved holds the touch, as
          // it holds an intro (`offerHoldsSend`); not one the intro already sent.
          ...(seqOffer && !seqOffer.record.introCarriedOffer && offerHoldsSend(seqOffer.offer)
            ? [WEAK_OFFER_FLAG]
            : []),
        ]
      : built.kind === "linkedin_message"
        ? [
            ...(body.length > LINKEDIN_MESSAGE_MAX_CHARS
              ? [`too-long: ${body.length}/${LINKEDIN_MESSAGE_MAX_CHARS} characters`]
              : []),
            ...hardBanHold(built).filter((f) => !f.startsWith("too-long")),
          ]
        : built.kind === "linkedin_invite"
          ? [
              ...hardBanHold(built),
              ...(body.length > LINKEDIN_NOTE_HARD_LIMIT &&
              !hardBanHold(built).some((f) => f.startsWith("note-too-long"))
                ? [`note-too-long: ${body.length}/${LINKEDIN_NOTE_HARD_LIMIT} characters`]
                : []),
            ]
          : [];
  if (cadenceTitleConflict(input, built)) flags.push(TITLE_COMPANY_FLAG);
  return storePreview(drafting, cfg, seq, stepEntryIndex, step, {
    subject,
    body,
    flags,
    payload: built,
  });
}

/** Persist a preview (`setCadenceDraft`) and return it as the route shows it. */
function storePreview(
  input: {
    prospectId: number;
    playName: string;
    rotateAngle?: boolean;
    expect?: {
      currentStep: number;
      enrolledAt: string;
      stepId?: string;
      offerKey?: string | null;
    };
  },
  cfg: ReturnType<typeof loadConfig>,
  seq: Sequence,
  stepEntryIndex: number,
  step: SequenceStep,
  preview: { subject: string; body: string; flags: string[]; payload: StepPayload },
): CadenceStepPreview {
  const ledger = getLedger();
  // The config it was written under: a later setup change makes it stale.
  const surface = cadenceDraftSurface(preview.payload);
  const stored = ledger.setCadenceDraft({
    ...(input.expect ? { expect: input.expect } : {}),
    prospectId: input.prospectId,
    playName: input.playName,
    draft: {
      ...preview,
      ...(surface
        ? { configKey: draftConfigKey(cfg, { surface, playName: input.playName }, ledger) }
        : {}),
    },
    // The founder asking for a new draft: on the same angle the replaced
    // preview was rejected on its text (`regenerate`); with Rotate angle, on
    // its angle (`rotate`).
    discardReason: input.rotateAngle ? "rotate" : "regenerate",
  });
  // Strictly false: a test double that returns nothing stores as before.
  if (stored === false) throw new Error(PREVIEW_STEP_MOVED);
  const draft = ledger.getCadenceDraft({
    prospectId: input.prospectId,
    playName: input.playName,
  });
  const draftedAt = draft?.draftedAt ?? new Date().toISOString();
  return {
    ...preview,
    draftedAt,
    stepLabel: step.label ?? null,
    isBreakup: isBreakupStepAt(seq, stepEntryIndex),
  };
}

/**
 * Send a previously-previewed cadence step verbatim (throws if none
 * persisted). The advance clears the draft so a later Preview rebuilds
 * against the new current_step.
 */
export async function sendCadenceStep(input: {
  sendingStartedAt?: string;
  prospectId: number;
  playName: string;
  /** How LinkedIn steps reach OneShot (the server's callLinkedIn). */
  linkedIn?: LinkedInCaller;
  /** Send through an out-of-office hold: the founder confirmed it. */
  confirmHold?: boolean;
  /** Send a preview written under an older setup: the founder confirmed it. */
  confirmStale?: boolean;
  /** Send although their title names another employer: the founder confirmed it. */
  confirmEmployer?: EmployerConfirmation;
}): Promise<RunCadenceStepResult> {
  const ledger = getLedger();
  const draft = ledger.getCadenceDraft(input);
  // The founder places the call; its stored preview is the brief. Refused
  // with or without one, single or batch.
  if (
    (draft?.payload as { kind?: unknown } | null | undefined)?.kind === "call" ||
    callStepIsNext(input.prospectId, input.playName)
  ) {
    throw new Error(CALL_STEP_NOT_SENT);
  }
  if (!draft) throw new Error("no persisted preview — click Preview first");
  const cadence = ledger.getCadence(input.prospectId, input.playName);
  const seq = effectiveSequence(input.playName, input.prospectId);
  const step = cadence && seq?.steps[cadence.current_step];
  if (cadence?.status === "active" && seq?.threadRequired && step) {
    const reconciled = await reconcileEmailStep(input, seq, cadence.current_step, step, {
      enrolledAt: cadence.enrolled_at,
      currentStep: cadence.current_step,
      sendingStartedAt: input.sendingStartedAt ?? cadence.sending_started_at,
    });
    if (reconciled) return reconciled;
  }
  // The UI disables Send on a flagged draft; enforce the same rule here so a
  // direct API call cannot dispatch copy the lint held back. The title hold is
  // checked again by the runner, on the record as it is then.
  const lint = draft.flags.filter((flag) => flag !== TITLE_COMPANY_FLAG);
  if (lint.length > 0) {
    throw new Error(`draft held by lint (${lint.join(", ")}) — re-preview first`);
  }
  // Written under another config than today's (or before drafts carried
  // one): only a confirmed single send ships it as it stands.
  if (!input.confirmStale && cadenceDraftIsStale(draft, input.playName)) {
    throw new Error(`${STALE_DRAFT_FLAG}: ${STALE_DRAFT_REASON}`);
  }
  return runCadenceStepForProspect({
    prospectId: input.prospectId,
    playName: input.playName,
    dryRun: false,
    persistedPayload: draft.payload as StepPayload,
    ...(input.sendingStartedAt ? { sendingStartedAt: input.sendingStartedAt } : {}),
    ...(input.linkedIn ? { linkedIn: input.linkedIn } : {}),
    ...(input.confirmHold ? { confirmHold: true } : {}),
    ...(input.confirmEmployer ? { confirmEmployer: input.confirmEmployer } : {}),
  });
}

/** Recover or send only the cadence step bound to this reviewed mailpiece. */
export async function sendDirectMailCadenceStep(id: string): Promise<RunCadenceStepResult> {
  const ledger = getLedger();
  const mail = ledger.getDirectMail(id);
  if (!mail) throw new Error("Mailpiece not found");
  const input = { prospectId: mail.prospectId, playName: mail.playName };
  const cadence = ledger.getCadence(mail.prospectId, mail.playName);
  if (
    !cadence ||
    cadence.status !== "active" ||
    cadence.enrolled_at !== mail.enrollment ||
    cadence.current_step + 1 !== mail.stepIndex
  ) {
    return {
      action: "skipped",
      payload: null,
      receiptIds: [],
      note: "Mailpiece is no longer the current cadence step",
    };
  }
  const payload = ledger.getCadenceDraft(input)?.payload as StepPayload | undefined;
  if (payload?.kind !== "direct_mail" || payload.draftId !== id)
    throw new Error("Current preview does not match this mailpiece; preview it again");
  return runCadenceStepForProspect({
    ...input,
    dryRun: false,
    persistedPayload: payload,
    directMailId: id,
  });
}

export interface BatchItem {
  sendingStartedAt?: string;
  prospectId: number;
  playName: string;
}

interface BatchPreviewResult {
  prospectId: number;
  playName: string;
  ok: boolean;
  preview?: CadenceStepPreview;
  error?: string;
  /** A connection request left undrafted: today's invites ran out before it (`error` says so). */
  heldBack?: boolean;
}

export interface BatchSendResult {
  prospectId: number;
  playName: string;
  ok: boolean;
  action?: RunCadenceStepResult["action"];
  receiptIds?: number[];
  /** Why a step was skipped ("away until …"), when it was. */
  note?: string;
  error?: string;
}

function inviteDueMs(dueAt: string | null): number {
  const parsed = dueAt ? Date.parse(dueAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 9e13;
}

function isVoidedConnectionReplacement(
  prospectId: number,
  playName: string,
  next: ReturnType<typeof nextStepInfo>,
): boolean {
  return (
    next?.channel === "linkedin" &&
    next.stepId !== CONTINUATION_INVITE_ID &&
    connectionVoided(liveLinkedInInvite(prospectId, playName))
  );
}

/**
 * With `countries.first` set, the connection requests among these cadences go by country and then
 * longest due, in the places requests hold. Everything else keeps its place.
 */
function invitesByCountry<T>(items: readonly T[], cadenceOf: (item: T) => BatchItem): T[] {
  const { first } = countriesOf(loadConfig());
  if (first.length === 0) return [...items];
  const ledger = getLedger();
  return requestsByRank(items, (item) => {
    const { prospectId, playName } = cadenceOf(item);
    const cadence = ledger.getCadence(prospectId, playName);
    if (cadence?.status !== "active") return undefined;
    let next: ReturnType<typeof nextStepInfo>;
    try {
      next = nextStepInfo(playName, cadence.current_step, prospectId);
    } catch {
      return undefined;
    }
    if (
      next?.stepId !== CONTINUATION_INVITE_ID &&
      !isVoidedConnectionReplacement(prospectId, playName, next)
    ) {
      return undefined;
    }
    const rank = countryRank(ledger.savedCountry({ queueId: cadence.queue_id, prospectId }), first);
    // Country above due date in one number: due times are about 2e12 ms.
    return rank * 1e14 + inviteDueMs(cadence.next_due_at);
  });
}

/**
 * The connection-request rows of a batch that today's invites can't cover,
 * keyed `prospect|play`, with the reason. What is left is the workspace's
 * share minus what it used today, lowered to the account's remaining when a
 * recent read is cached (`invitesLeftToday`); unknown (no share, no read)
 * caps nothing. The oldest due keep the invites, after those in `countries.first`.
 * A known connection's request step sends no invite, so it never counts. Messages are never held.
 */
function invitesHeldBack(items: BatchItem[]): Map<string, string> {
  const out = new Map<string, string>();
  const ledger = getLedger();
  const first = countriesOf(loadConfig()).first.length > 0;
  const invites: Array<{ item: BatchItem; key: string; dueAt: string | null }> = [];
  for (const item of items) {
    const cadence = ledger.getCadence(item.prospectId, item.playName);
    if (!cadence || cadence.status !== "active") continue;
    let next: ReturnType<typeof nextStepInfo>;
    try {
      next = nextStepInfo(item.playName, cadence.current_step, item.prospectId);
    } catch {
      continue;
    }
    // Counted only when countries order the invites; without them the batch is unchanged.
    const replacement =
      first && isVoidedConnectionReplacement(item.prospectId, item.playName, next);
    if (next?.stepId !== CONTINUATION_INVITE_ID && !replacement) continue;
    if (!replacement && knownConnection(cadence.prospect_linkedin_url)) continue;
    invites.push({ item, key: `${item.prospectId}|${item.playName}`, dueAt: cadence.next_due_at });
  }
  if (invites.length === 0) return out;
  const account = linkedInOutreachAccount();
  const left = account ? invitesLeftToday(account.accountId) : null;
  if (left === null || invites.length <= left) return out;
  const reason =
    left === 0
      ? "held back: no LinkedIn invites left today; preview it tomorrow"
      : `held back: only ${left} LinkedIn invite${left === 1 ? "" : "s"} left today, given to ${first ? "your first countries, then " : ""}the longest due`;
  const byDue = invites.toSorted((a, b) => {
    if (a.dueAt === b.dueAt) return 0;
    if (a.dueAt === null) return 1;
    if (b.dueAt === null) return -1;
    return Date.parse(a.dueAt) - Date.parse(b.dueAt);
  });
  const ordered = invitesByCountry(byDue, (invite) => invite.item);
  for (const { key } of ordered.slice(left)) out.set(key, reason);
  return out;
}

/**
 * Parallel preview of cadence rows (concurrency 3). Per-prospect failures are
 * captured in the result array. The batch never throws. `parallelMap`
 * preserves input order so the result matches `items` 1:1. Connection
 * requests past what today's invites cover are not drafted: they come back
 * `heldBack` with the reason (invitesHeldBack).
 */
export async function previewCadenceStepBatch(items: BatchItem[]): Promise<BatchPreviewResult[]> {
  // Drafts this batch has already accepted, keyed by play (the step is fixed
  // per prospect but the play is what the cap is scoped to). Concurrency 3
  // means the last couple of rows may not see each other; that still closes
  // the batch-wide agreement this exists to catch.
  const accepted = new Map<string, string[]>();
  let held: Map<string, string>;
  try {
    held = invitesHeldBack(items);
  } catch {
    // The cap is a courtesy: the send still enforces the share.
    held = new Map();
  }
  return parallelMap(items, 3, async (item) => {
    const heldReason = held.get(`${item.prospectId}|${item.playName}`);
    if (heldReason) {
      return {
        prospectId: item.prospectId,
        playName: item.playName,
        ok: false,
        heldBack: true,
        error: heldReason,
      };
    }
    try {
      const preview = await previewCadenceStep({
        ...item,
        extraRecentBodies: accepted.get(item.playName) ?? [],
      });
      if ("waiting" in preview || "skipped" in preview) {
        return {
          prospectId: item.prospectId,
          playName: item.playName,
          ok: false,
          error: preview.message,
        };
      }
      if (preview.flags.length === 0) {
        accepted.set(item.playName, [...(accepted.get(item.playName) ?? []), preview.body]);
      }
      return { prospectId: item.prospectId, playName: item.playName, ok: true, preview };
    } catch (err) {
      return {
        prospectId: item.prospectId,
        playName: item.playName,
        ok: false,
        error: ((err as Error)?.message ?? "preview failed").slice(0, 120),
      };
    }
  });
}

/**
 * Serial send of previewed cadence rows; per-prospect failures are captured,
 * the batch never throws. Run as a background promise by
 * `POST /api/cadences/send-batch` (202 + refetch-driven progress). Sends stay
 * serial: `onItemSettled` drives the per-row in-flight badge, and parallel
 * SMTP to the same domain risks soft-bounces.
 */
export async function sendCadenceStepBatch(
  items: BatchItem[],
  /** Fires after each item resolves (ok OR error): lets the API layer
   *  track per-row in-flight state without splitting the iteration. */
  onItemSettled?: (item: BatchItem, result: BatchSendResult) => void,
  linkedIn?: LinkedInCaller,
): Promise<BatchSendResult[]> {
  const out: BatchSendResult[] = [];
  for (const item of invitesByCountry(items, (i) => i)) {
    let result: BatchSendResult;
    try {
      const r = await sendCadenceStep({ ...item, ...(linkedIn ? { linkedIn } : {}) });
      result = {
        prospectId: item.prospectId,
        playName: item.playName,
        ok: true,
        action: r.action,
        receiptIds: r.receiptIds,
        ...(r.note ? { note: r.note } : {}),
      };
    } catch (err) {
      result = {
        prospectId: item.prospectId,
        playName: item.playName,
        ok: false,
        error: ((err as Error)?.message ?? "send failed").slice(0, 120),
      };
    }
    out.push(result);
    onItemSettled?.(item, result);
  }
  return out;
}

/**
 * The idempotency key of a cadence's LinkedIn message (or reply) at a step:
 * one send per step, so a retry returns the original. `stepIndex` is the step
 * the dispatch sends (`current_step + 1`).
 */
export function cadenceLinkedInMessageKey(
  workspace: string,
  prospectId: number,
  playName: string,
  stepIndex: number,
): string {
  return `gtm:${workspace}:cadence:${prospectId}:${playName}:${stepIndex}`;
}

/**
 * The step a cadence's connection request is recorded (and keyed) at: its own
 * step, or, sent in place of a message after a known connection LinkedIn said
 * is not one, the step that connection was recorded at, so the message keeps
 * its step.
 */
export function cadenceInviteStepIndex(
  prospectId: number,
  playName: string,
  step: Pick<SequenceStep, "id">,
  stepIndex: number,
): number {
  const replaces =
    step.id === CONTINUATION_INVITE_ID ? null : liveLinkedInInvite(prospectId, playName);
  return replaces && connectionVoided(replaces) ? replaces.event.step_index : stepIndex;
}

function dispatchStep(
  input: Parameters<typeof dispatchStepImpl>[0],
): ReturnType<typeof dispatchStepImpl> {
  // Count the whole dispatch as one in-flight send so a graceful shutdown
  // drains it (SDK call + its sequence_events write) before the process exits.
  return trackSend(() => dispatchStepImpl(input));
}

const LINKEDIN_SEND_TAKEN_OVER =
  "another try took this LinkedIn send over: nothing was sent from here";

async function dispatchStepImpl(input: {
  playName: string;
  prospectId: number;
  prospectEmail: string | null;
  prospectLinkedinUrl?: string | null;
  linkedIn?: LinkedInCaller | undefined;
  stepIndex: number;
  step: SequenceStep;
  payload: StepPayload;
  label?: string | undefined;
  /** Only check a LinkedIn job already recorded; never send, even when it is gone by now. */
  pollOnly?: boolean;
}): Promise<{
  receiptIds: number[];
  skipReason?: string;
  guardRefusal?: string;
  emailSent?: Parameters<ReturnType<typeof getLedger>["recordSequenceEvent"]>[0];
}> {
  const ledger = getLedger();
  const receiptIds: number[] = [];

  // Per-step audit envelope: same shape across all channels so receipts can
  // be grouped/filtered by (prospectId, stepIndex, label) on the OneShot side.
  const cadenceAudit = {
    source: "cadence" as const,
    prospectId: input.prospectId,
    prospectEmail: input.prospectEmail,
    stepIndex: input.stepIndex,
    label: input.label ?? null,
    // Cadence correlation key: groups every step's receipts under one goal so an
    // outcome tags the whole sequence at once. Same key the tagger derives from
    // (prospect, play) at outcome time.
    goalId: cadenceGoalId(input.playName, input.prospectEmail ?? `pid:${input.prospectId}`),
  };
  const labelTail = input.label ? ` ${input.label}` : "";

  if (input.payload.kind === "direct_mail") {
    const draft = await sendDirectMail(input.payload.draftId);
    if (draft.order?.order_status !== "accepted")
      return {
        receiptIds,
        skipReason: `Physical mail ${draft.order?.order_status ?? "awaiting approval"}`,
      };
    if (draft.receiptId) receiptIds.push(draft.receiptId);
    if (!ledger.hasSentSequenceEvent(input.prospectId, input.playName, input.stepIndex))
      ledger.recordSequenceEvent({
        prospectId: input.prospectId,
        playName: input.playName,
        stepIndex: input.stepIndex,
        channel: "direct_mail",
        status: "sent",
        receiptId: draft.receiptId,
        metadata: {
          orderId: draft.order.order_id,
          meaning: "order accepted; delivery does not prove readership",
        },
      });
    return { receiptIds };
  }
  if (input.payload.kind === "linkedin_invite") {
    if (!input.linkedIn) {
      return { receiptIds, skipReason: "LinkedIn invites are sent from the dashboard" };
    }
    const account = linkedInOutreachAccount();
    if (!account) return { receiptIds, skipReason: "no LinkedIn account connected" };
    const prospect = loadProspect(input.prospectId);
    if (!prospect) return { receiptIds, skipReason: "prospect not found" };
    const linkedIn = input.linkedIn;
    const stepIndex = cadenceInviteStepIndex(
      input.prospectId,
      input.playName,
      input.step,
      input.stepIndex,
    );
    // The invite guard, the profile claim and the quota share (#786, #787) all
    // run inside; a deferral throws and leaves the step due. Recorded at this
    // step with the invite marker, never at step 0 of an email cadence.
    const out = await sendLinkedInInvite({
      row: continuationInviteRow(prospect, input.playName),
      note: input.payload.note,
      sender: {
        accountId: account.accountId,
        workspace: account.workspace,
        call: (operation) => linkedIn(account.workspace, operation),
      },
      workspace: currentWorkspaceName(),
      continuation: { prospectId: input.prospectId, stepIndex },
      evidenceClause: input.payload.evidenceClause,
      ...(input.pollOnly ? { resumeOnly: true } : {}),
    });
    if (!out.sent) {
      return out.guard
        ? { receiptIds, guardRefusal: out.flags[0] ?? out.guard }
        : { receiptIds, skipReason: out.flags.join(", ") };
    }
    return { receiptIds };
  }
  if (input.payload.kind === "linkedin_connected") {
    const prospect = loadProspect(input.prospectId);
    if (!prospect) return { receiptIds, skipReason: "prospect not found" };
    // Read again at send: a read that aged out or changed since the preview
    // gets the connection request drafted instead.
    const connection = knownConnection(prospect.linkedin_url);
    if (!connection) {
      ledger.clearCadenceDraft({ prospectId: input.prospectId, playName: input.playName });
      return {
        receiptIds,
        skipReason:
          "no recent profile read shows them as connected: preview again to draft the connection request",
      };
    }
    const account = linkedInOutreachAccount();
    if (!account) return { receiptIds, skipReason: "no LinkedIn account connected" };
    const out = recordKnownConnection({
      row: continuationInviteRow(prospect, input.playName),
      connection,
      sender: account,
      workspace: currentWorkspaceName(),
      continuation: { prospectId: input.prospectId, stepIndex: input.stepIndex },
    });
    if (!out.sent) {
      return out.guard
        ? { receiptIds, guardRefusal: out.flags[0] ?? out.guard }
        : { receiptIds, skipReason: out.flags.join(", ") };
    }
    // Nothing was written or sent: the preview is no draft version to learn from.
    ledger.clearCadenceDraft({ prospectId: input.prospectId, playName: input.playName });
    return { receiptIds };
  }
  if (input.payload.kind === "linkedin_message") {
    if (!input.linkedIn) {
      return { receiptIds, skipReason: "LinkedIn messages are sent from the dashboard" };
    }
    // One message per step: a retried send returns the original. A send
    // whose job failed is retried under a new key (OneShot never sends twice
    // under one).
    const idempotencyKey = ledger.linkedInSendAttempts.key(
      cadenceLinkedInMessageKey(
        currentWorkspaceName(),
        input.prospectId,
        input.playName,
        input.stepIndex,
      ),
    );
    // Sent before and still pending: check that job, never send again. Read
    // first: once LinkedIn delivers it, the message's own conversation shows
    // up in the synced inbox, and a reply into it would be a second message.
    const pending = ledger.linkedInPending.get(idempotencyKey);
    if (input.pollOnly && !pending?.requestId)
      return { receiptIds, skipReason: "the LinkedIn send was settled meanwhile; nothing sent" };
    // A send under this key that may have gone out stays with the connection
    // it went to and repeats what it sent: neither another connection nor a
    // conversation or profile found since takes it over.
    const attempts = ledger.linkedInSendAttempts;
    let dispatched = pending ? null : attempts.dispatch(idempotencyKey);
    if (dispatched && !dispatched.operation) {
      // What it sent is not on record, so it cannot be repeated. Only a
      // reservation that never reached its request is given up.
      if (!attempts.releaseDispatch(idempotencyKey, dispatched.token))
        return {
          receiptIds,
          skipReason:
            "an earlier LinkedIn send for this step may have gone out and what it sent was not recorded: not sent again",
        };
      dispatched = null;
    }
    const recorded = dispatched?.operation ?? null;
    const conversation = pending
      ? null
      : dispatched && recorded
        ? recorded.kind === "reply"
          ? { ...dispatched.sender, conversationId: recorded.conversationId }
          : null
        : (linkedInConversationFor({
            workspace: currentWorkspaceName(),
            prospectId: input.prospectId,
            linkedinUrl: input.prospectLinkedinUrl ?? null,
          }) ?? storedLinkedInConversation(input.prospectId, input.playName));
    // What LinkedIn received: a resumed job carries the text it was sent with,
    // whatever the draft says now.
    const text = input.payload.text;
    const pendingText = pending?.detail["text"];
    const sentText = typeof pendingText === "string" ? pendingText : (dispatched?.text ?? text);
    // Into the conversation when there is one (`reply`). Connected, but no
    // 1:1 conversation yet (accepting an invite does not create one):
    // `message` opens it. A pending one goes on as the account it was sent from.
    const kind: "message" | "reply" = pending
      ? pending.kind === "reply"
        ? "reply"
        : "message"
      : conversation
        ? "reply"
        : "message";
    const sender = pending
      ? { workspace: pending.accountWorkspace, accountId: pending.accountId }
      : (dispatched?.sender ??
        conversation ??
        linkedInFollowUpSenderFor(input.prospectId, input.playName));
    if (!sender) return { receiptIds, skipReason: "no LinkedIn account connected" };
    const linkedIn = input.linkedIn;
    const call = (op: LinkedInOperation) => linkedIn(sender.workspace, op);
    let reservation = dispatched?.token
      ? { ledger: ledger.ledgerFile(), token: dispatched.token }
      : null;
    const reserved = () => (reservation ? { reservation } : {});
    let operation: LinkedInDispatchOperation | null = null;
    // The send's first answer: a pending job's own id, or the send (a key
    // that already ran answers with its original job, polled the same way).
    let first: () => Promise<unknown>;
    if (pending) {
      first = async () => ({ status: "pending", request_id: pending.requestId });
    } else if (conversation) {
      operation = { kind: "reply", conversationId: conversation.conversationId };
      first = () =>
        startLinkedInSend(() =>
          call({
            kind: "reply",
            accountId: conversation.accountId,
            conversationId: conversation.conversationId,
            text: sentText,
            idempotencyKey,
            ...reserved(),
          }),
        );
    } else {
      // The profile the first try was addressed to, whatever the prospect's is now.
      const profile =
        recorded?.kind === "message"
          ? recorded.profile
          : normalizeLinkedInProfile(input.prospectLinkedinUrl)?.url;
      if (!profile) return { receiptIds, skipReason: "prospect has no LinkedIn profile" };
      operation = { kind: "message", profile };
      first = () =>
        startLinkedInSend(() =>
          call({
            kind: "message",
            accountId: sender.accountId,
            profile,
            text: sentText,
            idempotencyKey,
            playName: input.playName,
            ...reserved(),
          }),
        );
    }
    if (operation && !dispatched) {
      const token = attempts.noteDispatch(idempotencyKey, sender, operation, sentText);
      // Another try reserved the key since it was read: that one sends.
      if (!token) return { receiptIds, skipReason: LINKEDIN_SEND_TAKEN_OVER };
      reservation = { ledger: ledger.ledgerFile(), token };
    }
    const sentAt =
      pending?.createdAt ?? attempts.dispatchStartedAt(idempotencyKey) ?? new Date().toISOString();
    let sent: unknown;
    try {
      // OneShot paces messages per account: a send in a batch can wait
      // minutes before it goes out. Past the wait it is pending, not failed.
      const job = await awaitLinkedInJob(await first(), call);
      if (job.state === "pending") {
        ledger.linkedInPending.record({
          idempotencyKey,
          kind,
          createdAt: sentAt,
          requestId: job.requestId,
          accountWorkspace: sender.workspace,
          accountId: sender.accountId,
          prospectId: input.prospectId,
          playName: input.playName,
          stepIndex: input.stepIndex,
          queueId: null,
          detail: {
            text: sentText,
            label: input.label ?? null,
            ...(kind === "reply" && conversation
              ? { conversationId: conversation.conversationId }
              : {}),
          },
        });
        throw new LinkedInSendPendingError(job.requestId, idempotencyKey);
      }
      sent = job.result;
    } catch (err) {
      if (isLinkedInSendPending(err)) throw err;
      if (reservation) {
        // Held until another try released the reservation: that one sends.
        if (
          isLinkedInNotSubmitted(err) &&
          attempts.dispatch(idempotencyKey)?.token !== reservation.token
        )
          return { receiptIds, skipReason: LINKEDIN_SEND_TAKEN_OVER };
        // No error proves anything of an earlier try, and one raised before
        // the submitter ran (its workspace or wallet is gone) carries no
        // code: the release itself decides, and gives the key up only while
        // no try under this reservation was admitted.
        attempts.releaseDispatch(idempotencyKey, reservation.token);
      }
      // A failed job is its outcome: no longer pending, and the next send
      // goes under a new key.
      if (pending && (err as { name?: unknown }).name === "JobError")
        ledger.linkedInPending.clear(idempotencyKey);
      attempts.noteFailed(idempotencyKey, err);
      // Not connected yet, or over the daily limit: the step stays due.
      const deferral = linkedInMessageDeferral(err);
      const invite =
        deferral === "not_connected" ? liveLinkedInInvite(input.prospectId, input.playName) : null;
      if (invite?.knownConnection && !invite.withdrawn) {
        // No invite went out because the profile read showed a connection,
        // so there is nothing to wait for: the request is drafted next. A
        // void that can't free the profile throws: the runner records the
        // send error, the step and its preview stay, and Send retries.
        voidKnownConnection({
          prospectId: input.prospectId,
          playName: input.playName,
          invite,
          linkedinUrl: input.prospectLinkedinUrl ?? null,
        });
        return {
          receiptIds,
          skipReason:
            "LinkedIn says you are not connected: preview again to draft the connection request",
        };
      }
      if (deferral) throw new SendDeferredError(`LinkedIn ${kind} deferred (${deferral})`);
      throw err;
    }
    // A first message opens a conversation; missing from the result, the
    // next inbox sync finds it. A reply went into a known one. Either way the
    // chat is recorded: the inbox attributes a reply in it by this send.
    const conversationId =
      kind === "message"
        ? linkedInMessageConversationId(sent)
        : (conversation?.conversationId ??
          (typeof pending?.detail["conversationId"] === "string"
            ? pending.detail["conversationId"]
            : null));
    recordLinkedInMessageSent({
      prospectId: input.prospectId,
      createdAt: sentAt,
      playName: input.playName,
      stepIndex: input.stepIndex,
      text: sentText,
      label: input.label ?? null,
      opened: conversationId
        ? { conversationId, accountId: sender.accountId, workspace: sender.workspace }
        : null,
    });
    ledger.linkedInPending.clear(idempotencyKey);
    return { receiptIds };
  }
  if (input.payload.kind === "email") {
    if (!input.prospectEmail) return { receiptIds, skipReason: "prospect has no email" };
    const send = await sendEmail(
      {
        to: input.prospectEmail,
        subject: input.payload.subject,
        body: input.payload.body,
        // One email per (play, prospect, step): a re-drafted follow-up keeps the key.
        idempotencyKey: outboundSendKey({
          play: input.playName,
          who: `prospect:${input.prospectId}`,
          step: input.stepIndex,
        }),
        // Into the first email's thread; the send drops it (and the "Re: ")
        // when the sender or transport can't carry it.
        ...(input.payload.thread ? { thread: input.payload.thread } : {}),
        ...(playSequences.get(input.playName)?.threadRequired ? { requireThread: true } : {}),
      },
      {
        playName: input.playName,
        memo: `${input.playName} step ${input.stepIndex}${labelTail} → ${input.prospectEmail}`,
        decisionContext: { ...cadenceAudit, subject: input.payload.subject },
      },
    );
    receiptIds.push(send.receiptId);
    return {
      receiptIds,
      emailSent: {
        prospectId: input.prospectId,
        playName: input.playName,
        stepIndex: input.stepIndex,
        channel: "email",
        status: "sent",
        receiptId: send.receiptId,
        metadata: {
          // What went out: a follow-up that could not thread lost its "Re: ".
          subject: send.subject ?? input.payload.subject,
          body: input.payload.body,
          label: input.label,
          ...(input.payload.angle ? { angleText: input.payload.angle.text } : {}),
        },
      },
    };
  }

  if (input.payload.kind === "sms") {
    if (!input.payload.toPhone) {
      return { receiptIds, skipReason: "prospect has no phone for SMS" };
    }
    const send = await sendSms(
      { to: input.payload.toPhone, message: input.payload.message },
      {
        playName: input.playName,
        memo: `${input.playName} step ${input.stepIndex}${labelTail} SMS → ${input.payload.toPhone}`,
        decisionContext: { ...cadenceAudit, toPhone: input.payload.toPhone },
      },
    );
    receiptIds.push(send.receiptId);
    ledger.recordSequenceEvent({
      prospectId: input.prospectId,
      playName: input.playName,
      stepIndex: input.stepIndex,
      channel: "sms",
      status: "sent",
      receiptId: send.receiptId,
      metadata: { label: input.label },
    });
    return { receiptIds };
  }

  if (input.payload.kind === "voice") {
    if (!input.payload.toPhone) {
      return { receiptIds, skipReason: "prospect has no phone for voice" };
    }
    const call = await voiceCall(
      {
        objective: input.payload.objective,
        to: input.payload.toPhone,
        ...(input.payload.context ? { context: input.payload.context } : {}),
        ...(input.payload.maxDurationMinutes
          ? { maxDurationMinutes: input.payload.maxDurationMinutes }
          : {}),
      },
      {
        playName: input.playName,
        memo: `${input.playName} step ${input.stepIndex}${labelTail} voice → ${input.payload.toPhone}`,
        decisionContext: {
          ...cadenceAudit,
          toPhone: input.payload.toPhone,
          objective: input.payload.objective.slice(0, 120),
        },
      },
    );
    receiptIds.push(call.receiptId);
    ledger.recordSequenceEvent({
      prospectId: input.prospectId,
      playName: input.playName,
      stepIndex: input.stepIndex,
      channel: "voice",
      status: "sent",
      receiptId: call.receiptId,
      metadata: { label: input.label, ended_reason: call.result.ended_reason ?? null },
    });
    return { receiptIds };
  }

  return { receiptIds, skipReason: "unknown step payload kind" };
}

function normalizeEmail(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1]! : raw).trim().toLowerCase();
}

function loadProspect(id: number): ProspectRecord | null {
  return getLedger().getProspectById(id);
}

/**
 * The OPENERS ALREADY WORN OUT block, or "" when nothing is over the cap.
 *
 * Scoped to this prospect's next step on this play. The same population the
 * `opener-overused` lint measures, so the guidance and the gate cannot
 * disagree. Returns "" on any missing cadence rather than throwing: steering
 * copy is a nicety, and a follow-up must still draft without it.
 */
/**
 * How many emails of this sequence went out before the one being drafted:
 * the opening rotation (`openingShapeFor`) moves once per email, so a call or
 * letter step between two emails does not land them on the same opening.
 */
export function priorEmailCount(
  ctx: Pick<CadenceContext, "prospect" | "stepIndex">,
  playName: string,
): number {
  try {
    const before = ctx.stepIndex ?? Number.POSITIVE_INFINITY;
    const steps = new Set(
      getLedger()
        .listSequenceEventsForProspectPlay(ctx.prospect.id, playName)
        .filter((e) => e.channel === "email" && e.status !== "skipped" && e.step_index < before)
        .map((e) => e.step_index),
    );
    return Math.max(1, steps.size);
  } catch {
    return 1;
  }
}

function overusedOpenersBlock(prospectId: number, playName: string): string {
  const ledger = getLedger();
  const cadence = ledger.getCadence(prospectId, playName);
  if (!cadence) return "";
  const recent = ledger.recentSentEmailBodies({
    playName,
    stepIndex: cadence.current_step + 1,
  });
  const worn = overusedOpeners(recent);
  if (worn.length === 0) return "";
  return [
    "OPENERS ALREADY WORN OUT ON THIS STEP — do not open the body with these words:",
    ...worn.map((stem) => `- "${stem}"`),
    "Pick a different shape from the ones the prompt lists.",
  ].join("\n");
}

/**
 * A single field's value from a prospect's step-0 (initial send) metadata_json
 * for this play, e.g. sources-sought's `responseDeadline`. Returns null when
 * there's no step-0 row, no metadata, or the key isn't a string: callers
 * treat that as "unknown deadline", never as "expired".
 */
export function getStep0MetadataField(
  prospectId: number,
  playName: string,
  key: string,
): string | null {
  if (!prospectId) return null;
  let rows: Array<{ step_index: number; metadata_json: string | null }>;
  try {
    rows = getLedger().listSequenceEventsForProspectPlay(prospectId, playName) as Array<{
      step_index: number;
      metadata_json: string | null;
    }>;
  } catch {
    return null;
  }
  const step0 = rows.find((r) => r.step_index === 0);
  if (!step0) return null;
  const meta = tryParseJsonObject<Record<string, unknown>>(step0.metadata_json ?? "", {});
  const value = meta[key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * The prospect offer a sequence carries, as the cadence stores it
 * (`_sequence-offer.ts`). Null for a sequence that has none yet. Before any
 * cadence exists (a first call), the offer on the prospect's unsent queue
 * row (`prospectOfferHome`).
 */
export function sequenceOffer(
  prospect: { id: number; email: string | null },
  playName: string,
): SequenceOfferValue | null {
  const home = prospectOfferHome(prospect.id, playName);
  return home?.at === "queue" ? home.offer : (home?.record.offer ?? null);
}

/**
 * The prospect's demo day for this play, judged now. Read from the intro's
 * step-0 metadata (`demoDayMonth`, else `prospectCohort`), then from the
 * queue row the sequence started from, so a follow-up weeks after the intro
 * sees whether it has passed. Null when the cohort has no known schedule.
 */
export function prospectDemoDay(
  prospect: { id: number; email: string | null },
  playName: string,
  now: Date = new Date(),
): DemoDay | null {
  const fromMeta = demoDayOf(
    {
      demoDayMonth: getStep0MetadataField(prospect.id, playName, "demoDayMonth") ?? undefined,
      cohort: getStep0MetadataField(prospect.id, playName, "prospectCohort") ?? undefined,
    },
    now,
  );
  if (fromMeta) return fromMeta;
  try {
    return demoDayOf(getLedger().cadenceQueueRow(prospect.id, playName)?.payload, now);
  } catch {
    return null;
  }
}

/**
 * One line, capped: a scraped title or company description must not be able
 * to open a new section of the prompt.
 */
function oneLine(v: string, max: number): string {
  const flat = v.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${sliceText(flat, max - 1)}…` : flat;
}

/** ROLE and COMPANY FACTS for a follow-up, from the prospect row and its researched dossier. */
export function prospectContextLines(prospect: {
  title?: string | null;
  dossier_json?: string | null;
}): string[] {
  const lines: string[] = [];
  if (prospect.title?.trim()) lines.push(`ROLE: ${oneLine(prospect.title, 120)}`);
  const half = readPersonHalf(prospect.dossier_json);
  const facts =
    half && typeof half === "object"
      ? (half as { companyFacts?: unknown }).companyFacts
      : undefined;
  if (typeof facts === "string" && facts.trim()) {
    lines.push(`COMPANY FACTS: ${oneLine(facts, 300)}`);
  }
  return lines;
}

export function buildFollowUpEmail(opts: {
  playName: string;
  promptName: string;
  contextLines: string[];
  /**
   * Add the prospect's role and researched company facts. Off by default so
   * plays whose follow-ups only re-ask keep byte-identical prompts.
   */
  prospectContext?: boolean;
  /**
   * Add the founder's admission (`founderAdmission`) on every prospect, for a
   * step whose prompt reframes it (design-partner offer: early = the founder
   * builds it with you). Unlike the first touch's ~1-in-3 slot, the step's
   * prompt decides how it lands, so it is never withheld.
   */
  admission?: boolean;
  /**
   * Hold the draft when it carries a price or a link (`hardBanFlags`): the
   * preview flags it, so the dashboard cannot send it, and the unattended
   * runner refuses it. Off by default: other follow-ups keep today's lint.
   */
  hardBans?: boolean;
  /**
   * With `hardBans`: spans the price and discount holds skip, read per
   * prospect when the step drafts (the `multiplier` play's member offer, the
   * founder's own text). Carried on the payload, so the preview's hold and
   * the send's read the same spans. Links are never allowed.
   */
  hardBanAllow?: (ctx: CadenceContext) => readonly string[];
}): SequenceStep["builder"] {
  return async (ctx: CadenceContext) => {
    const system =
      loadPrompt(opts.promptName, { humanizer: "followup" }) +
      signatureDirective() +
      commitmentRules(ctx.cfg, opts.playName);
    // Optional first-name field: prompt rule lets the LLM occasionally open
    // with the greeting and the name. Absent when name is null / (unknown) / handle.
    const firstName = firstNameFrom(ctx.prospect.name);
    // Steer the draft away from openers this step has already worn out, rather
    // than only rejecting them afterwards: a rejected draft costs another paid
    // completion, and the model cannot see the last 40 sends on its own.
    const avoidBlock = overusedOpenersBlock(ctx.prospect.id, opts.playName);
    // Per-prospect angle (issue #356, payoff for #355's synthesis): the only
    // signal a follow-up got before this was config + name/email/company +
    // prior step bodies. Missing/empty angle_json → null → no block, byte-
    // identical output to before this issue.
    const angleBlock = angleBlockFromJson(ctx.prospect.angle_json);
    // YOUR EDGE for a follow-up (issue #584): until this, a follow-up never
    // saw the edge at all (only the prior body under "do not repeat") so it
    // could not say anything new. It now gets a DIFFERENT angle from the
    // intro's. No multi-angle edge on the sent row → null → no block.
    const rotateFrom =
      typeof (ctx.metadata as { rotateFrom?: unknown } | undefined)?.rotateFrom === "string"
        ? ((ctx.metadata as { rotateFrom: string }).rotateFrom as string)
        : null;
    // OFFER: the sequence's own, as the cadence holds it (the first email's,
    // or the one the preview wrote for the sequence), with the founder's
    // terms and the product facts (_prospect-offer.ts). Its angles are this
    // touch's pool.
    // A play the workspace lists in `noOfferPlays` carries no offer here
    // either, nor its angles: a stored one from before the setting stays unused.
    const introOffer = !playMakesSequenceOffer(opts.playName, ctx.cfg)
      ? null
      : ctx.sequenceOffer !== undefined
        ? ctx.sequenceOffer
        : sequenceOffer(ctx.prospect, opts.playName);
    const edgeSelection = await followUpEdgeSelection(ctx.prospect, opts.playName, {
      rotateFrom,
      stepIndex: ctx.stepIndex ?? null,
      offer: introOffer,
    });
    // PRIOR CALLS rides with the emails: a follow-up after a call picks up
    // from what was said. Read after the edge selection's wait, so a call
    // logged (or a recording declined) meanwhile is what both learning and
    // the prompt see. No logged call = byte-identical to before.
    const priorBlock =
      [
        buildPriorEmailsBlock(ctx.prospect.id, opts.playName),
        buildPriorCallsBlock(ctx.prospect.id, ctx.cfg.founderEmail ?? null),
      ]
        .filter((b): b is string => b != null)
        .join("\n\n") || null;
    const edgeBlock = followUpEdgeBlock(edgeSelection?.angle ?? null, {
      sameAsIntro: edgeSelection?.sameAsIntro === true,
      usedAtStep: edgeSelection?.usedAtStep ?? null,
    });
    // VOICE: the founder's register, when a card is set. The breakup step
    // gets the no-aphorism budget; every other follow-up the default one.
    const voice = voiceBlock(opts.promptName === "breakup-email" ? "breakup" : "followup");
    // LEARNED: approved writing preferences for email follow-ups (#813).
    const learned = learningBlock({
      channel: "email",
      stage: "follow_up",
      cfg: ctx.cfg,
      prospectId: ctx.prospect.id,
      playName: opts.playName,
      campaignAngle: edgeSelection?.angle,
      history: priorBlock,
    });
    // Judged now, not at the intro: a demo day that was ahead of them then
    // may be behind them by the time this step sends.
    const demoDay = prospectDemoDay(ctx.prospect, opts.playName);
    const demoDayText = demoDayLine(demoDay);
    const offerLines = withOpeningLine(
      offerBlock(introOffer, ctx.cfg, opts.playName, { sequence: true }),
      introOffer,
      ctx.cfg,
      { email: ctx.prospect.email ?? "", emailIndex: priorEmailCount(ctx, opts.playName) },
    );
    const user = [
      `FOUNDER: ${ctx.cfg.founderName}`,
      `PRODUCT: ${ctx.cfg.productOneLiner}`,
      `PROSPECT: ${ctx.prospect.name ?? "(unknown)"}`,
      `EMAIL: ${ctx.prospect.email ?? ""}`,
      `COMPANY: ${ctx.prospect.company ?? "(unknown)"}`,
      ...opts.contextLines,
      ...(opts.prospectContext ? prospectContextLines(ctx.prospect) : []),
      ...(opts.admission && ctx.cfg.founderAdmission?.trim()
        ? [`ADMISSION (true, about the sender): ${ctx.cfg.founderAdmission.trim()}`]
        : []),
      ...(offerLines ? ["", offerLines] : []),
      ...(demoDayText ? [demoDayText] : []),
      ...(priorBlock ? ["", priorBlock] : []),
      ...(angleBlock ? ["", angleBlock] : []),
      ...(edgeBlock ? ["", edgeBlock] : []),
      ...(voice ? ["", voice.text] : []),
      ...(learned ? [learned.text] : []),
      ...(firstName ? ["", `PROSPECT_FIRST_NAME: ${firstName}`] : []),
      ...(avoidBlock ? ["", avoidBlock] : []),
    ].join("\n");
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      { role: "system", content: system },
      { role: "user", content: user },
    ];
    stampLearningInput(learned, messages);
    const res = await complete({ messages, temperature: 0.6, maxTokens: 500 });
    const parsed = tryParseJsonObject<{ subject?: string; body?: string }>(res.content, {});
    if (!parsed.subject || !parsed.body) return null;
    // Same deterministic humanization the initial-send plays get via
    // draftEmailFromPrompt, without it, follow-ups ship em-dashes raw. The
    // allowed spans (config text quoted verbatim) come through it, and the
    // repair's redraft, as written.
    const hardBanAllow = opts.hardBans ? [...(opts.hardBanAllow?.(ctx) ?? [])] : [];
    let cleaned = humanizeDraft(
      {
        subject: parsed.subject.trim(),
        body: parsed.body.trim(),
      },
      hardBanAllow,
    );
    cleaned = await repairWritingLints(messages, cleaned, {
      promptName: opts.promptName,
      temperature: 0.4,
      maxTokens: 500,
      maxBodyWords: ctx.maxBodyWords ?? 100,
      followUp: true,
      demoDay,
      offer: offerLines ? (introOffer?.offer ?? null) : null,
      ...(hardBanAllow.length > 0 ? { hardBanAllow } : {}),
      extraLint: (draft) => lintOpenerFrequency(draft.body, ctx.recentEmailBodies ?? []),
      // The subject is replaced by the first email's: nothing to repair in it.
      ...(ctx.threadedSubject ? { skipFlags: THREADED_SUBJECT_FLAGS } : {}),
    });
    return {
      kind: "email",
      subject: cleaned.subject,
      body: cleaned.body,
      // The voice card in the prompt, so the persisted preview's draft
      // version can be split voice on/off like an intro draft's.
      ...(voice?.key ? { voiceKey: voice.key } : {}),
      ...(learned ? { learningKey: learned.key } : {}),
      ...(opts.hardBans ? { hardBans: true } : {}),
      ...(hardBanAllow.length > 0 ? { hardBanAllow } : {}),
      // Carried on the payload so the persisted preview, and its draft
      // version: records the angle the way an intro draft does.
      ...(edgeSelection
        ? {
            angle: {
              text: edgeSelection.angle,
              origin: edgeSelection.origin ?? ("configured" as const),
              index: edgeSelection.index,
              count: edgeSelection.count,
              ...(edgeSelection.method === "arm" ? { assignment: "arm" as const } : {}),
              ...(edgeSelection.sameAsIntro ? { sameAsIntro: true } : {}),
              ...(edgeSelection.usedAtStep != null ? { usedAtStep: edgeSelection.usedAtStep } : {}),
            },
          }
        : {}),
    };
  };
}

/** Enforce the draft's hard bans on both previews and unattended sends. */
export function hardBanHold(payload: StepPayload): string[] {
  if (payload.kind === "linkedin_message" || payload.kind === "linkedin_invite")
    return payload.flags ?? [];
  if (payload.kind !== "email") return [];
  return [
    ...(payload.hardBans ? hardBanFlags(payload.body, payload.hardBanAllow) : []),
    ...(payload.noMoney
      ? influencerDraftFlags(`${payload.subject}\n${payload.body}`, loadConfig())
      : []),
  ];
}

/**
 * The last follow-up of a builder play. With `cfg.pilotOffer` set, and the
 * play's sequence making offers (`playMakesSequenceOffer`), it offers the
 * founder's pilot and closes the thread (`pilot-close-followup`, with the
 * prospect's company facts and the price/link hold). With the offer set but a
 * play listed in `noOfferPlays`, the plain breakup, since the step is planned
 * whenever an offer is set. With no offer, the play's plain breakup
 * (`fallback: "breakup"`), or nothing at all, so a step that exists only for
 * the offer completes the cadence (`fallback: "none"`).
 * Decided per send from the live config, so cadences already in flight pick
 * up a newly set offer at their last step.
 */
export function pilotOrBreakup(opts: {
  playName: string;
  contextLines: string[];
  fallback: "breakup" | "none";
}): SequenceStep["builder"] {
  const pilot = buildFollowUpEmail({
    playName: opts.playName,
    promptName: "pilot-close-followup",
    contextLines: opts.contextLines,
    prospectContext: true,
    hardBans: true,
  });
  const breakup = buildFollowUpEmail({
    playName: opts.playName,
    promptName: "breakup-email",
    contextLines: opts.contextLines,
  });
  return async (ctx: CadenceContext) => {
    // The pilot is an offer: a play that makes none closes with the breakup.
    if (ctx.cfg.pilotOffer?.trim()) {
      return playMakesSequenceOffer(opts.playName, ctx.cfg) ? pilot(ctx) : breakup(ctx);
    }
    return opts.fallback === "breakup" ? breakup(ctx) : null;
  };
}

export interface PriorStepRow {
  stepIndex: number;
  /** "initial send" for step 0; the registered step label for 1+; "follow-up" if missing. */
  label: string;
  subject: string;
  /** Null for legacy pre-v8 rows whose metadata_json didn't include the body. */
  body: string | null;
  /** sequence_events.created_at as ISO (the column is SQLite-form): for a skipped letter, when it was skipped. */
  sentAt: string;
  status: "sent" | "delivered" | "replied" | "skipped";
}

/**
 * Parse a prospect's prior sends for a play into per-step rows. Shared by the
 * LLM PRIOR-EMAILS injection and the /api/cadences view.
 */
export function getPriorStepsForProspect(prospectId: number, playName: string): PriorStepRow[] {
  if (!prospectId) return [];
  let rows: Array<{
    step_index: number;
    metadata_json: string | null;
    status: string;
    created_at: string;
  }>;
  try {
    rows = getLedger().listSequenceEventsForProspectPlay(prospectId, playName) as Array<{
      step_index: number;
      metadata_json: string | null;
      status: string;
      created_at: string;
    }>;
  } catch {
    return [];
  }
  return rows.map(rowToPriorStep);
}

function rowToPriorStep(r: {
  step_index: number;
  metadata_json: string | null;
  status: string;
  created_at: string;
}): PriorStepRow {
  const meta = tryParseJsonObject<{ subject?: string; body?: string; label?: string }>(
    r.metadata_json ?? "",
    {},
  );
  if (r.status === "skipped") {
    // A letter the founder skipped (#610): a line in the history, never a
    // prior email: no subject, no body, so the LLM block ignores it.
    return {
      stepIndex: r.step_index,
      label: "letter skipped",
      subject: "",
      body: null,
      sentAt: sqliteToIso(r.created_at),
      status: "skipped",
    };
  }
  return {
    stepIndex: r.step_index,
    label: meta.label ?? (r.step_index === 0 ? "initial send" : "follow-up"),
    subject: meta.subject ?? "(no subject)",
    body: meta.body ?? null,
    sentAt: sqliteToIso(r.created_at),
    status: (r.status as PriorStepRow["status"]) ?? "sent",
  };
}

/**
 * Bulk variant of getPriorStepsForProspect: one SQL round-trip, Map keyed by
 * `${prospectId}|${playName}`. Never-sent pairs are absent (callers default
 * to []).
 */
export function getPriorStepsBulk(
  pairs: ReadonlyArray<{ prospectId: number; playName: string }>,
): Map<string, PriorStepRow[]> {
  if (pairs.length === 0) return new Map();
  let bulk: Map<
    string,
    Array<{
      step_index: number;
      metadata_json: string | null;
      status: string;
      created_at: string;
    }>
  >;
  try {
    bulk = getLedger().listSequenceEventsForCadences(pairs) as Map<
      string,
      Array<{
        step_index: number;
        metadata_json: string | null;
        status: string;
        created_at: string;
      }>
    >;
  } catch {
    return new Map();
  }
  const out = new Map<string, PriorStepRow[]>();
  for (const [key, rows] of bulk) {
    out.set(key, rows.map(rowToPriorStep));
  }
  return out;
}

function buildPriorEmailsBlock(prospectId: number, playName: string): string | null {
  const prior = getPriorStepsForProspect(prospectId, playName)
    .filter((s) => s.status !== "skipped")
    .filter((r): r is PriorStepRow & { body: string } => r.body !== null && r.body.length > 0);
  if (prior.length === 0) return null;
  const lines = [
    "PRIOR EMAILS (your previous touches to this prospect on this play; do not repeat their angles, hooks, openers, or closes):",
  ];
  for (const row of prior) {
    lines.push(`--- step ${row.stepIndex} (${row.label}) ---`);
    lines.push(`Subject: ${row.subject}`);
    lines.push(row.body);
  }
  return lines.join("\n");
}

/** Calls a follow-up reads: the newest few conversations, and the newest few attempts that reached nobody. */
const PRIOR_CALLS_MAX = 3;
const CALLS_NOT_WITH_THEM = new Set(["wrong_number", "wrong_person"]);
const callLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/**
 * The calls logged with this prospect (any play), newest first, for a
 * follow-up's history. Conversations come with what the founder confirmed:
 * the note, the objection, the current process, the next step and what was
 * promised. Attempts where nobody was reached (no answer, a voicemail, a
 * gatekeeper) are listed apart, under a heading that says so. The
 * transcript's suggestion is never read. A call with no outcome logged is
 * not confirmed, and one that reached someone else says nothing about this
 * person. A call a teammate placed (not the sender, `senderEmail`) names
 * them, so the email never claims it. Null when none is left.
 */
export function buildPriorCallsBlock(
  prospectId: number,
  senderEmail: string | null = null,
  surface: "email" | "call" = "email",
): string | null {
  const calls = getLedger()
    .listCallsForProspect(prospectId)
    .filter((c) => c.outcome != null && !CALLS_NOT_WITH_THEM.has(c.outcome));
  const spoke = calls.filter((c) => isCallConversation(c.outcome)).slice(0, PRIOR_CALLS_MAX);
  const attempts = calls.filter((c) => !isCallConversation(c.outcome)).slice(0, PRIOR_CALLS_MAX);
  if (spoke.length === 0 && attempts.length === 0) return null;
  const entry = (c: CallRecordView, conversation: boolean): string[] => {
    const title = CALL_OUTCOMES.find((o) => o.outcome === c.outcome)?.title ?? c.outcome;
    const by = colleagueOf(c.member ?? null, senderEmail);
    const out = [`- ${c.startedAt.slice(0, 10)}: ${title}${by ? ` (by ${by})` : ""}`];
    if (c.note?.trim()) out.push(`  Note: ${callLine(c.note, 400)}`);
    if (conversation) {
      for (const { field, label } of CALL_CONFIRMED_NOTES) {
        const text = c[field]?.trim();
        if (text) out.push(`  ${label}: ${callLine(text, 400)}`);
      }
    }
    const promised = c.commitments?.filter((x) => x.trim()) ?? [];
    // The log route's own limit: a condition at the end of a promise is kept.
    if (promised.length > 0)
      out.push(`  Promised: ${promised.map((x) => callLine(x, 300)).join("; ")}`);
    return out;
  };
  const lines = [
    surface === "call"
      ? "PRIOR CALLS (confirmed logs, newest first. Respect the named caller and outstanding requests):"
      : 'PRIOR CALLS (calls to this prospect, newest first; one marked "by" was a colleague\'s call: say so, e.g. "when my colleague spoke with you", never "I called"):',
  ];
  if (spoke.length > 0) {
    lines.push(
      surface === "call"
        ? "Conversations (they spoke with the caller; pick up from the latest one):"
        : "Conversations (they spoke with the caller; this email picks up from the latest one: refer to it plainly, keep any promise listed, never re-introduce yourself or repeat the first email's pitch):",
      ...spoke.flatMap((c) => entry(c, true)),
    );
  }
  if (attempts.length > 0) {
    lines.push(
      "Attempts with no conversation (nobody spoke with the prospect on these calls: never mention a conversation or imply one happened):",
      ...attempts.flatMap((c) => entry(c, false)),
    );
  }
  return lines.join("\n");
}

/**
 * Who placed a call when it was not the email's sender: the member's name,
 * else "a colleague". Matched by member key (email), never by display name:
 * the sender's own only when both keys are known and equal. A call with no
 * member is the install's unlisted local owner, the workspace itself.
 */
function colleagueOf(member: string | null, senderEmail: string | null): string | null {
  if (member == null) return null;
  const sender = senderEmail?.trim() ? memberPhoneKey(senderEmail) : null;
  if (sender && memberPhoneKey(member) === sender) return null;
  return getSharedDb().activeMember(member)?.name?.trim() || "a colleague";
}

export function buildSmsStep(opts: {
  promptName: string;
  contextLines: string[];
  toPhone: (ctx: CadenceContext) => string | null;
}): SequenceStep["builder"] {
  return async (ctx: CadenceContext) => {
    const phone = opts.toPhone(ctx);
    if (!phone) return null;
    const system = loadPrompt(opts.promptName);
    const user = [
      `FOUNDER: ${ctx.cfg.founderName}`,
      `PRODUCT: ${ctx.cfg.productOneLiner}`,
      `PROSPECT: ${ctx.prospect.name ?? "(unknown)"}`,
      ...opts.contextLines,
    ].join("\n");
    const res = await complete({
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0.5,
      maxTokens: 250,
    });
    const parsed = tryParseJsonObject<{ message?: string }>(res.content, {});
    if (!parsed.message) return null;
    return { kind: "sms", message: parsed.message.trim(), toPhone: phone };
  };
}

export function buildVoiceStep(opts: {
  toPhone: (ctx: CadenceContext) => string | null;
  objective: (ctx: CadenceContext) => string;
  context?: (ctx: CadenceContext) => string;
  maxDurationMinutes?: number;
}): SequenceStep["builder"] {
  return async (ctx: CadenceContext) => {
    const phone = opts.toPhone(ctx);
    if (!phone) return null;
    return {
      kind: "voice",
      objective: opts.objective(ctx),
      toPhone: phone,
      ...(opts.context ? { context: opts.context(ctx) } : {}),
      ...(opts.maxDurationMinutes ? { maxDurationMinutes: opts.maxDurationMinutes } : {}),
    };
  };
}

/** Calls OneShot as a given workspace (the owner of the LinkedIn account). */
export type LinkedInCaller = (workspace: string, operation: LinkedInOperation) => Promise<unknown>;

export { LINKEDIN_INVITE_TIMEOUT_DAYS };
/** Most characters a LinkedIn cadence message may run to. */
export const LINKEDIN_MESSAGE_MAX_CHARS = 400;

/**
 * How this process makes a live read of a prospect's profile: the connected
 * account's silent view. Absent without a caller or an account.
 */
function liveReadOf(
  linkedIn: LinkedInCaller | undefined,
  prospect: ProspectRecord,
  playName: string,
): { linkedInRead?: LiveProfileReader } {
  if (!linkedIn) return {};
  const account = linkedInOutreachAccount();
  if (!account) return {};
  return {
    linkedInRead: profileViewReader({
      call: (operation) => linkedIn(account.workspace, operation),
      accountId: account.accountId,
      idempotencyKey: `gtm:${currentWorkspaceName()}:cadence:${prospect.id}:${playName}:profile`,
    }),
  };
}

/** A LinkedIn message at this step is pending, or was dispatched with what it sent on record. */
function linkedInMessageOnRecord(prospectId: number, playName: string, stepIndex: number): boolean {
  const ledger = getLedger();
  const key = ledger.linkedInSendAttempts.key(
    cadenceLinkedInMessageKey(currentWorkspaceName(), prospectId, playName, stepIndex),
  );
  return (
    !!ledger.linkedInPending.get(key) || !!ledger.linkedInSendAttempts.dispatch(key)?.operation
  );
}

/** Why this person can't be reached on the step's channel, or null when they can. */
function missingAddress(
  channel: SequenceStep["channel"],
  cadence: {
    prospect_id: number;
    prospect_email: string | null;
    prospect_linkedin_url: string | null;
  },
): string | null {
  if (channel === "email" && !cadence.prospect_email?.trim()) return "prospect has no email";
  if (channel === "call" && !phoneForCall(cadence.prospect_id).phone)
    return "prospect has no phone";
  if (
    channel === "linkedin" &&
    !(cadence.prospect_linkedin_url && canonicalLinkedInProfileKey(cadence.prospect_linkedin_url))
  ) {
    return "prospect has no LinkedIn profile";
  }
  return null;
}

/**
 * Move a cadence past a step whose send is already recorded, as a successful
 * send would have: the breakup step ends it as `breakup`, any other advances
 * it (completed after the last step).
 */
function advancePastSentStep(
  opts: Pick<RunCadenceStepOptions, "prospectId" | "playName">,
  seq: Sequence,
  stepEntryIndex: number,
  step: SequenceStep,
): "breakup" | "advanced" | "completed" {
  const ledger = getLedger();
  if (isBreakupStepAt(seq, stepEntryIndex)) {
    ledger.setCadenceStatus({
      prospectId: opts.prospectId,
      playName: opts.playName,
      status: "breakup",
    });
    return "breakup";
  }
  const next = seq.steps[stepEntryIndex + 1];
  ledger.advanceCadence({
    prospectId: opts.prospectId,
    playName: opts.playName,
    newStep: stepEntryIndex + 1,
    nextDueAt: next
      ? step.channel === "direct_mail"
        ? mailFollowupDueAt(next.dayOffset)
        : new Date(Date.now() + next.dayOffset * 24 * 3600 * 1000).toISOString()
      : null,
  });
  if (next) return "advanced";
  ledger.setCadenceStatus({
    prospectId: opts.prospectId,
    playName: opts.playName,
    status: "completed",
  });
  return "completed";
}

/**
 * After the LinkedIn sweep recorded a pending send at `stepIndex`, move the
 * cadence on as the send would have. A message (or an email cadence's
 * connection-request step) advances; a connection request sent in place of a
 * message keeps the cadence on that message, due again in a day. Only for an
 * active cadence whose due step is `stepIndex`; anything else is left alone.
 */
export function settleCadenceAfterLinkedInSend(input: {
  prospectId: number;
  playName: string;
  stepIndex: number;
  kind: "message" | "invite";
}): "breakup" | "advanced" | "completed" | "waiting" | "unchanged" {
  const ledger = getLedger();
  const cadence = ledger.getCadence(input.prospectId, input.playName);
  if (!cadence || cadence.status !== "active") return "unchanged";
  const seq = effectiveSequence(input.playName, input.prospectId);
  const stepEntryIndex = cadence.current_step;
  const step = seq?.steps[stepEntryIndex];
  if (!seq || !step) return "unchanged";
  if (input.kind === "invite" && step.id !== CONTINUATION_INVITE_ID) {
    // In place of a message: the message still waits for the acceptance.
    ledger.clearCadenceDraft({ prospectId: input.prospectId, playName: input.playName });
    ledger.postponeCadence({
      prospectId: input.prospectId,
      playName: input.playName,
      nextDueAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    });
    ledger.clearCadenceSendError({ prospectId: input.prospectId, playName: input.playName });
    return "waiting";
  }
  if (cadence.current_step + 1 !== input.stepIndex) return "unchanged";
  return advancePastSentStep(input, seq, stepEntryIndex, step);
}

/**
 * The LinkedIn sweep proved a pending connection request never reached
 * LinkedIn: the LinkedIn steps are skipped, as for any refused invite.
 */
export function skipCadenceLinkedInSteps(input: {
  prospectId: number;
  playName: string;
  reason: string;
}): boolean {
  const ledger = getLedger();
  const cadence = ledger.getCadence(input.prospectId, input.playName);
  if (!cadence || cadence.status !== "active") return false;
  const seq = effectiveSequence(input.playName, input.prospectId);
  const step = seq?.steps[cadence.current_step];
  if (!seq || !step) return false;
  skipContinuation({ ...input, dryRun: false }, seq, cadence.current_step, step, input.reason);
  return true;
}

/**
 * The number to call a prospect on (`Ledger.phoneForCall`): their own phone,
 * else their queue row's, as E.164, reading national numbers in the
 * workspace's country. Null `phone` when none parses.
 */
export function phoneForCall(
  prospectId: number,
  cfg: Pick<OneShotConfig, "timezone"> = loadConfig(),
): { phone: string | null; raw: string | null; queueId: number | null } {
  return getLedger().phoneForCall(prospectId, defaultPhoneCountry(cfg));
}

/**
 * A due call step under the unattended runner. It never dials: it waits for
 * the founder's outcome ("Call awaits the founder"). It is skipped, and the
 * cadence moves on, when calls are off, when the person has no usable number,
 * or once `holdDays` have passed since it came due with nothing logged.
 */
function awaitCallStep(
  opts: RunCadenceStepOptions,
  seq: Sequence,
  stepEntryIndex: number,
  step: SequenceStep,
  cadence: CadenceWithProspect,
  cfg: OneShotConfig,
): RunCadenceStepResult {
  const calls = callsOf(cfg);
  const holdDays = calls.cadenceStep?.holdDays ?? DEFAULT_CALL_HOLD_DAYS;
  const dueMs = cadence.next_due_at ? Date.parse(cadence.next_due_at) : Number.NaN;
  const reason = !calls.enabled
    ? "calls are off"
    : missingAddress("call", cadence)
      ? "prospect has no phone"
      : Number.isFinite(dueMs) && Date.now() - dueMs >= holdDays * 24 * 3600 * 1000
        ? `call not logged within ${holdDays} day${holdDays === 1 ? "" : "s"}`
        : null;
  if (!reason) {
    return { action: "skipped", payload: null, receiptIds: [], note: "Call awaits the founder" };
  }
  if (!opts.dryRun) {
    const ledger = getLedger();
    // A skipped call's brief was never used: discard it with the skip.
    ledger.transaction(() => {
      ledger.recordSequenceEvent({
        prospectId: opts.prospectId,
        playName: opts.playName,
        stepIndex: stepEntryIndex + 1,
        channel: "call",
        status: "skipped",
        metadata: { reason, label: step.label ?? null },
      });
      ledger.clearCadenceDraft({ prospectId: opts.prospectId, playName: opts.playName });
      advanceOrComplete(opts, seq, stepEntryIndex);
    });
  }
  return { action: "skipped", payload: null, receiptIds: [], note: `${reason} — call skipped` };
}

/**
 * The call the founder logged was this cadence's due call step: record it
 * done (a `sent` call event carrying the outcome) and move the cadence on
 * exactly as a sent step does. False when the cadence's next step is not a
 * call (nothing written).
 */
export function completeCallStep(input: {
  prospectId: number;
  playName: string;
  metadata: Record<string, unknown>;
  /** `replied`: the person answered and the cadence stops as replied; nothing advances. */
  status?: "sent" | "replied";
}): boolean {
  const ledger = getLedger();
  const cadence = ledger.getCadence(input.prospectId, input.playName);
  if (!cadence || cadence.status !== "active") return false;
  const seq = effectiveSequence(input.playName, input.prospectId);
  const stepEntryIndex = cadence.current_step;
  const step = seq?.steps[stepEntryIndex];
  if (!seq || step?.channel !== "call") return false;
  const stepIndex = stepEntryIndex + 1;
  // The event and the advance it explains land together (a savepoint inside
  // `recordCall`'s transaction).
  ledger.transaction(() => {
    if (!ledger.hasSentSequenceEvent(input.prospectId, input.playName, stepIndex)) {
      ledger.recordSequenceEvent({
        prospectId: input.prospectId,
        playName: input.playName,
        stepIndex,
        channel: "call",
        status: "sent",
        metadata: { label: step.label ?? null, ...input.metadata },
      });
    }
    if (input.status !== "replied") advancePastSentStep(input, seq, stepEntryIndex, step);
  });
  return true;
}

/**
 * Why this person may not be called, by the Calls page's gates (the company
 * list, an opt-out on any channel, an ICP reject, a meeting held); null when
 * they may.
 */
function callRefusal(prospectId: number, email: string | null, cfg: OneShotConfig): string | null {
  const ledger = getLedger();
  const list = doNotContactOf(cfg);
  const blocked =
    list.domains.length > 0 || list.companies.length > 0
      ? doNotContactMatch(ledger.contactIdentityFor({ prospectId, email }), list)
      : null;
  if (blocked) return `not called: ${describeDoNotContact(blocked)}`;
  return ledger.callAllowed(prospectId) ? null : "not called: they can't be contacted";
}

/** Whether the cadence's next step is the founder's call. */
export function callStepIsNext(prospectId: number, playName: string): boolean {
  const cadence = getLedger().getCadence(prospectId, playName);
  if (!cadence || cadence.status !== "active") return false;
  return nextStepInfo(playName, cadence.current_step, prospectId)?.channel === "call";
}

/** Advance past the current step, completing the cadence after the last one. */
function advanceOrComplete(
  opts: RunCadenceStepOptions,
  seq: Sequence,
  stepEntryIndex: number,
): void {
  const ledger = getLedger();
  const next = seq.steps[stepEntryIndex + 1];
  ledger.advanceCadence({
    prospectId: opts.prospectId,
    playName: opts.playName,
    newStep: stepEntryIndex + 1,
    nextDueAt: next ? new Date(Date.now() + next.dayOffset * 24 * 3600 * 1000).toISOString() : null,
  });
  if (!next) {
    ledger.setCadenceStatus({
      prospectId: opts.prospectId,
      playName: opts.playName,
      status: "completed",
    });
  }
}

/**
 * The LinkedIn sequence every LinkedIn-channel cadence runs, whatever its
 * play: a first message once the invite is accepted, then one last note.
 * Day offsets count from the previous touch; the first message also waits
 * for acceptance (awaitLinkedInAcceptance).
 */
function linkedInSequence(playName: string): Sequence {
  return {
    playName,
    steps: [
      {
        id: "linkedin:1",
        dayOffset: 2,
        channel: "linkedin",
        breakOnReply: true,
        label: "first LinkedIn message",
        builder: (ctx) => buildLinkedInMessage(ctx, playName, "first"),
      },
      {
        id: "linkedin:2",
        dayOffset: 6,
        channel: "linkedin",
        breakOnReply: true,
        label: "LinkedIn breakup",
        builder: (ctx) => buildLinkedInMessage(ctx, playName, "last"),
      },
    ],
  };
}

/** Id of the connection-request step that carries an email cadence onto LinkedIn. */
const CONTINUATION_INVITE_ID = "linkedin:invite";

/**
 * The three steps appended to an email sequence when it carries on onto
 * LinkedIn (`linkedinContinuation`): a connection request three days after the
 * last email, then the same first message and close a LinkedIn-first cadence
 * runs, each gated on the invite being accepted (resolveLinkedInInvite).
 */
function linkedInContinuationSteps(playName: string): SequenceStep[] {
  return [
    {
      id: CONTINUATION_INVITE_ID,
      dayOffset: 3,
      channel: "linkedin",
      breakOnReply: true,
      label: "LinkedIn connection request",
      builder: (ctx) => buildLinkedInInvite(ctx, playName),
    },
    ...linkedInSequence(playName).steps,
  ];
}

/**
 * Whether the trigger a person was queued from turns the continuation on or
 * off for them: its own `linkedinContinuation` beats the workspace's.
 * Undefined when the trigger doesn't say.
 */
export function triggerLinkedInContinuation(
  playName: string,
  prospectId: number,
  /** The originating queue row's `source`; undefined reads it from `queueId`'s row. */
  queueSource?: string | null,
  /** The originating queue row; null or undefined looks up the newest row for the address. */
  queueId?: number | null,
): boolean | undefined {
  try {
    const ledger = getLedger();
    let source = queueSource;
    if (source === undefined && queueId != null) source = ledger.getQueueRow(queueId)?.source;
    if (source === undefined) {
      const email = ledger.getProspectById(prospectId)?.email;
      if (!email) return undefined;
      source = ledger.latestQueueSource(playName, email);
    }
    const value = triggerConfigForSource(source, (name) => ledger.getTrigger(name))?.[
      "linkedinContinuation"
    ];
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The row a cadence's connection request is sent as (see `continuationInviteRow`); null without the prospect. */
export function cadenceInviteRowFor(
  prospectId: number,
  playName: string,
): ReturnType<typeof continuationInviteRow> | null {
  const prospect = loadProspect(prospectId);
  return prospect ? continuationInviteRow(prospect, playName) : null;
}

/**
 * The queue-row shape the invite drafter and sender read, built from the
 * person an email cadence is running on: what the row the sequence started
 * from knew, with the sequence's own offer, topped up with what the ledger
 * has since.
 */
function continuationInviteRow(
  prospect: ProspectRecord,
  playName: string,
): { id: number; playName: string; payload: Record<string, unknown>; notes: string | null } {
  const queued = getLedger().cadenceQueueRow(prospect.id, playName);
  const { offer, offerCandidates } = sequenceOfferRecord({ prospectId: prospect.id, playName });
  const payload: Record<string, unknown> = { ...queued?.payload };
  delete payload["offer"];
  delete payload["offerCandidates"];
  return {
    id: 0,
    playName,
    notes: null,
    payload: {
      ...payload,
      ...(offer ? { offer } : {}),
      ...(offerCandidates.length > 0 ? { offerCandidates } : {}),
      ...(prospect.name ? { name: prospect.name } : {}),
      ...(prospect.company ? { company: prospect.company } : {}),
      ...(prospect.title ? { title: prospect.title } : {}),
      ...(prospect.email ? { email: prospect.email } : {}),
      ...(prospect.linkedin_url ? { linkedinUrl: prospect.linkedin_url } : {}),
      ...(prospect.icp_verdict ? { icpVerdict: prospect.icp_verdict } : {}),
    },
  };
}

/**
 * The invite guard (#787) for the person an email cadence would invite. An
 * invite of this cadence already sent and awaiting its outcome passes: its
 * claim is the one the guard would see, and the send path resumes that job
 * instead of inviting again.
 */
function continuationInviteVerdict(
  prospectId: number,
  playName?: string,
  queueId = playName ? getLedger().getCadence(prospectId, playName)?.queue_id : null,
): LinkedInGuardVerdict {
  if (
    playName &&
    getLedger()
      .linkedInPending.list()
      .some((p) => p.kind === "invite" && p.prospectId === prospectId && p.playName === playName)
  ) {
    return { ok: true };
  }
  const prospect = loadProspect(prospectId);
  if (!prospect) return { ok: false, reason: "guard-unavailable", detail: "prospect not found" };
  return canInviteOnLinkedInNow({
    prospectId,
    queueId: queueId ?? null,
    name: prospect.name || null,
    company: prospect.company || null,
    email: prospect.email,
    linkedinUrl: prospect.linkedin_url,
    icpVerdict: prospect.icp_verdict,
  });
}

export interface ContinueCadencesResult {
  /** Cadences that got (or, without `write`, would get) the LinkedIn steps. */
  extended: Array<{ prospectId: number; playName: string; status: string; dueAt: string | null }>;
  /** Why the rest were left alone, counted. */
  skipped: Record<string, number>;
}

const CONTINUABLE_STATUSES = new Set(["active", "breakup", "completed"]);

/**
 * Give email cadences enrolled before `linkedinContinuation` was on the same
 * LinkedIn steps a new enrollment gets: the connection request, the first
 * message and the close, appended to the saved plan. A cadence still emailing
 * reaches them after its last email. One whose emails are done (`breakup`,
 * `completed`) becomes active at the connection request; those are spread
 * over the days at the workspace's invite share (the account's default cap
 * when there is none) so the previews on /cadences arrive at the pace invites
 * can go out; at a share of 0 none is reopened. Only people the invite guard
 * would invite today are touched, and the guard runs again before each draft.
 */
export function continueCadencesOntoLinkedIn(
  opts: { write?: boolean; now?: Date; perDay?: number } = {},
): ContinueCadencesResult {
  const ledger = getLedger();
  const now = opts.now ?? new Date();
  const share = opts.perDay ?? configuredInvitesPerDay();
  const perDay =
    share === null || !Number.isFinite(share)
      ? DEFAULT_LINKEDIN_ACCOUNT_INVITES_PER_DAY
      : Math.max(0, Math.floor(share));
  const result: ContinueCadencesResult = { extended: [], skipped: {} };
  const skip = (reason: string) => {
    result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
  };
  let ended = 0;
  const { first } = countriesOf(loadConfig());
  const cadences = ledger
    .listAllCadences()
    .filter((c) => c.channel === "email" && CONTINUABLE_STATUSES.has(c.status))
    .toSorted((a, b) => {
      // The reopened ones are spread over days in this order, so it is the order requests go out in.
      if (first.length === 0) return b.enrolled_at.localeCompare(a.enrolled_at);
      const rank = (c: typeof a) =>
        countryRank(ledger.savedCountry({ queueId: c.queue_id, prospectId: c.prospect_id }), first);
      return rank(a) - rank(b) || a.enrolled_at.localeCompare(b.enrolled_at);
    });
  for (const c of cadences) {
    if (c.sending_started_at) {
      skip("sending");
      continue;
    }
    const seq = effectiveSequence(c.play_name, c.prospect_id);
    if (!seq) {
      skip("no-sequence");
      continue;
    }
    if (isFixedSequence(c.play_name)) {
      skip("fixed-sequence");
      continue;
    }
    const plan = sequencePlan(seq);
    if (plan.some((s) => s.channel === "linkedin")) {
      skip("already-on-linkedin");
      continue;
    }
    if (!/linkedin\.com\/in\//i.test(c.prospect_linkedin_url ?? "")) {
      skip("no-linkedin-profile");
      continue;
    }
    if (c.replied_at) {
      skip("replied");
      continue;
    }
    const verdict = continuationInviteVerdict(c.prospect_id, undefined, c.queue_id);
    if (!verdict.ok) {
      skip(verdict.reason);
      continue;
    }
    const reopen = c.status !== "active";
    if (reopen && perDay === 0) {
      skip("invites-paused");
      continue;
    }
    const dueAt = reopen
      ? new Date(now.getTime() + Math.floor(ended++ / perDay) * 86_400_000).toISOString()
      : c.next_due_at;
    result.extended.push({
      prospectId: c.prospect_id,
      playName: c.play_name,
      status: c.status,
      dueAt,
    });
    if (!opts.write) continue;
    const tail = sequencePlan({
      playName: c.play_name,
      steps: linkedInContinuationSteps(c.play_name),
    });
    // One transaction: a plan with the LinkedIn steps on a cadence left
    // ended would be skipped as already continued on the next run.
    ledger.transaction(() => {
      ledger.saveCadencePlan(c.prospect_id, c.play_name, c.enrolled_at, [...plan, ...tail]);
      if (!reopen) return;
      ledger.setCadenceStatus({
        prospectId: c.prospect_id,
        playName: c.play_name,
        status: "active",
      });
      // The connection request is the step after the last email, whatever
      // step the ended cadence was left pointing at.
      ledger.advanceCadence({
        prospectId: c.prospect_id,
        playName: c.play_name,
        newStep: plan.length,
        nextDueAt: dueAt,
      });
    });
  }
  return result;
}

/**
 * Record a cadence LinkedIn message as sent at its step. `opened`: the
 * conversation a first message opened, kept so replies and the next message
 * find it. Shared by the send and the sweep that resolves a pending one.
 */
/**
 * Records LinkedIn replies the pre-send check found, which stops the
 * prospect's cadences. False when the ledger holds them for someone else:
 * that stops them, not this cadence.
 */
function recordLinkedInRepliesFound(
  opts: { prospectId: number; playName: string },
  replies: LinkedInUnrecordedReply[],
): boolean {
  const ledger = getLedger();
  let fresh = false;
  let stopped = false;
  for (const r of replies) {
    const recorded = ledger.recordLinkedInReply({
      prospectId: opts.prospectId,
      accountKey: r.accountKey,
      source: "oneshot-linkedin",
      externalEventId: `${r.accountKey}:${r.message.id}`,
      occurredAt: r.message.sent_at,
      body: r.message.text,
    });
    fresh ||= !recorded.duplicate;
    stopped ||= recorded.prospectId === opts.prospectId;
  }
  if (fresh) triggerAngleRefresh(opts.prospectId);
  logEvent("cadence.step.linkedin_reply_found", { play: opts.playName, replies: replies.length });
  return stopped;
}

export function recordLinkedInMessageSent(input: {
  prospectId: number;
  playName: string;
  stepIndex: number;
  text: string;
  createdAt?: string;
  label: string | null;
  opened: { conversationId: string; accountId: string; workspace: string } | null;
}): void {
  getLedger().recordSequenceEvent({
    prospectId: input.prospectId,
    playName: input.playName,
    stepIndex: input.stepIndex,
    channel: "linkedin",
    status: "sent",
    createdAt: input.createdAt,
    metadata: {
      subject: "LinkedIn message",
      body: input.text,
      label: input.label,
      ...(input.opened
        ? {
            conversationId: input.opened.conversationId,
            accountId: input.opened.accountId,
            accountWorkspace: input.opened.workspace,
          }
        : {}),
    },
  });
}

/**
 * A person the account must not (or need not) invite gets no LinkedIn
 * sequence: the invite step is recorded as skipped with the guard's reason and
 * the cadence completes.
 */
function skipContinuation(
  opts: Pick<RunCadenceStepOptions, "prospectId" | "playName" | "dryRun">,
  seq: Sequence,
  stepEntryIndex: number,
  step: SequenceStep,
  reason: string,
): RunCadenceStepResult {
  if (!opts.dryRun) {
    const ledger = getLedger();
    ledger.recordSequenceEvent({
      prospectId: opts.prospectId,
      playName: opts.playName,
      stepIndex: stepEntryIndex + 1,
      channel: "linkedin",
      status: "skipped",
      metadata: { reason, label: step.label ?? null },
    });
    ledger.advanceCadence({
      prospectId: opts.prospectId,
      playName: opts.playName,
      newStep: seq.steps.length,
      nextDueAt: null,
    });
    ledger.setCadenceStatus({
      prospectId: opts.prospectId,
      playName: opts.playName,
      status: "completed",
    });
  }
  return {
    action: "completed",
    payload: null,
    receiptIds: [],
    note: `${reason} — LinkedIn steps skipped`,
  };
}

/**
 * The connection note for a person an email cadence got no reply from. The
 * `linkedin-invite-note` prompt, told that they were emailed already, so the
 * note is a way to connect and never a second pitch. Also the request a
 * LinkedIn cadence drafts when a known connection turns out not to be one:
 * nobody was emailed then, and the note is the plain first touch.
 */
async function buildLinkedInInvite(
  ctx: CadenceContext,
  playName: string,
): Promise<StepPayload | null> {
  const { prospect } = ctx;
  const events = getLedger().listSequenceEventsForProspectPlay(prospect.id, playName);
  const emailed = events.filter(
    (e) =>
      e.channel === "email" &&
      e.step_index >= 0 &&
      (e.status === "sent" || e.status === "delivered"),
  );
  const first = firstTouch(events, playName, prospect.id);
  const row = continuationInviteRow(prospect, playName);
  const draft = await draftLinkedInNote(
    { ...row, payload: { ...row.payload, ...first.metadata } },
    {
      ...(emailed.length > 0
        ? {
            priorContact: [
              `They were emailed ${emailed.length} time${emailed.length === 1 ? "" : "s"} on this and did not reply.`,
              "Don't re-pitch and don't refer to what the emails said: this is a way to connect, not a second ask.",
              "Keep any pitch out of the note: it names one real, current reason and asks one easy question.",
            ],
          }
        : {}),
      contactedAt: first.contactedAt,
      buyerType: first.buyerType,
    },
  );
  // Length is judged against the hard limit in the preview; carry the rest.
  const held = draft.flags.filter((f) => !f.startsWith("note-too-long"));
  return {
    kind: "linkedin_invite",
    note: draft.body,
    ...(held.length > 0 ? { flags: held } : {}),
    ...(draft.voiceKey ? { voiceKey: draft.voiceKey } : {}),
    ...(draft.learningKey ? { learningKey: draft.learningKey } : {}),
    ...(draft.evidenceClause !== undefined ? { evidenceClause: draft.evidenceClause } : {}),
    ...(draft.writer ? { writer: draft.writer } : {}),
  };
}

/** SQLite's `YYYY-MM-DD HH:MM:SS` (UTC) or an ISO string, as a Date. */
function eventTime(value: string): Date {
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(" ", "T")}Z`
    : value;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

/**
 * The play's first touch: its step-0 metadata (the evidence), when the person
 * was first contacted, and the trigger's buyer type.
 */
function firstTouch(
  events: ReturnType<ReturnType<typeof getLedger>["listSequenceEventsForProspectPlay"]>,
  playName: string,
  prospectId: number,
): { metadata: Record<string, unknown>; contactedAt: Date; buyerType: string | null } {
  const step0 = events.find((e) => e.step_index === 0);
  const metadata = tryParseJsonObject<Record<string, unknown>>(step0?.metadata_json ?? "", {});
  const sent = events.find(
    (e) =>
      e.step_index >= 0 &&
      (e.status === "sent" || e.status === "delivered" || e.status === "replied"),
  );
  const buyer = metadata["buyerType"];
  return {
    metadata,
    contactedAt: eventTime((sent ?? step0)?.created_at ?? new Date().toISOString()),
    buyerType:
      typeof buyer === "string" && buyer.trim()
        ? buyer.trim()
        : getStep0MetadataField(prospectId, playName, "buyerType"),
  };
}

/** One rule per kind of reader: what a close offers is theirs, in their terms. */
function closeGuidance(role: ReaderRole): string[] {
  return role === "unknown"
    ? [
        "READER_ROLE is unknown: make the OFFER when one is given; otherwise describe the product in one sentence. End with the easy out.",
      ]
    : [
        `READER_ROLE: ${role}. Make the OFFER when one is given. Otherwise name one concrete outcome the product could deliver for a ${role}, built only from what PRODUCT_BRIEF says it can do; if the brief gives you nothing for them, name none.`,
      ];
}

/**
 * What a LinkedIn message of this cadence is written from: the touches the
 * person received, the first touch and its evidence, and the facts its
 * template fills from. Shared by the builder and the /cadences sequence view,
 * so the message shown ahead is the one that goes.
 */
function linkedInMessageFacts(
  prospect: Pick<ProspectRecord, "id" | "email" | "name" | "company" | "title" | "dossier_json">,
  playName: string,
  cfg: CadenceContext["cfg"],
  /** Also count touches marked delivered or replied in place (the sheet's view); the builder reads sent only. */
  received = false,
) {
  const events = getLedger().listSequenceEventsForProspectPlay(prospect.id, playName);
  // Connected before this sequence: the invite created no request, so its note
  // was never delivered, and nobody "accepted" anything.
  const invite = liveLinkedInInvite(prospect.id, playName);
  const alreadyConnected = invite?.alreadyConnected === true;
  const sent: CadenceLinkedInTouch[] = events
    .filter(
      (e) =>
        e.channel === "linkedin" &&
        (e.status === "sent" ||
          // A message they answered is marked replied in place: it was still received.
          (received && (e.status === "delivered" || e.status === "replied"))),
    )
    // A known connection's record sent nothing, whatever LinkedIn later said.
    .filter((e) => !isKnownConnectionMarker(e.metadata_json))
    .filter((e) => !(alreadyConnected && undeliveredInviteNote(e, invite!.event.id)))
    .flatMap((e) => {
      const m = tryParseJsonObject<{ body?: unknown; note?: unknown; label?: unknown }>(
        e.metadata_json ?? "",
        {},
      );
      const text = typeof m.body === "string" ? m.body : typeof m.note === "string" ? m.note : "";
      if (!text) return [];
      return [
        {
          stepIndex: e.step_index,
          label: typeof m.label === "string" && m.label ? m.label : "LinkedIn",
          text,
          sentAt: sqliteToIso(e.created_at),
        },
      ];
    });
  const first = firstTouch(events, playName, prospect.id);
  const now = new Date();
  const clause = agedEvidence(first.metadata, { contactedAt: first.contactedAt, now });
  const emailed = events.some(
    (e) =>
      e.channel === "email" &&
      e.step_index >= 0 &&
      (e.status === "sent" || e.status === "delivered" || e.status === "replied"),
  );
  const record = playMakesSequenceOffer(playName, cfg)
    ? sequenceOfferRecord({ prospectId: prospect.id, playName })
    : null;
  // The emails made the active offer and were not answered: the close makes
  // another (`ensureCloseOffer` stores it), or none.
  const closeOffer = record
    ? emailed
      ? pickCloseOffer(record, cfg, sequenceThread(prospect.id, playName))
      : record.offer
    : null;
  // No `company` here: it is named only once a live read confirms it, which
  // the drafter does (`templateCompany`). Read without a draft, a template
  // naming it shows the first message instead.
  const base = {
    name: prospect.name,
    evidence: clause,
    alreadyConnected,
    title: effectiveTitle(prospect),
  };
  return {
    events,
    alreadyConnected,
    sent,
    first,
    now,
    clause,
    emailed,
    closeOffer,
    template: { ...base, offer: record?.offer?.offer ?? null },
    closeTemplate: { ...base, offer: closeOffer?.offer ?? null },
    /** The sequence makes an offer: after emails with no close offer, the close names none. */
    makesOffer: !!record?.offer,
  };
}

/** The stored title, else the one their research found (as the model path reads it). */
function effectiveTitle(prospect: Pick<ProspectRecord, "title" | "dossier_json">): string | null {
  return prospect.title?.trim() || personTitle(prospect.dossier_json);
}

/**
 * `{company}` for a founder's first message: the company they run, named only
 * when their live profile shows it (`companyTheyRun`; "Stealth" never counts).
 * The live read is made only when the founder text names the company.
 */
async function templateCompany(
  ctx: CadenceContext,
  playName: string,
  which: "first" | "last",
  now: Date,
): Promise<string | null> {
  if (which !== "first" || linkedinWriterOf(ctx.cfg, which) === "model") return null;
  const founderText = linkedinTemplatesOf(ctx.cfg).firstMessageFounder;
  if (!founderText || !templatePlaceholders(founderText).includes("company")) return null;
  if (!isFounderOrCeoTitle(effectiveTitle(ctx.prospect))) return null;
  return companyTheyRun({ playName, prospect: ctx.prospect, reader: ctx.linkedInRead, now });
}

async function buildLinkedInMessage(
  ctx: CadenceContext,
  playName: string,
  which: "first" | "last",
): Promise<StepPayload | null> {
  let facts = linkedInMessageFacts(ctx.prospect, playName, ctx.cfg);
  if (which === "last" && facts.emailed && playMakesSequenceOffer(playName, ctx.cfg)) {
    // Picked or written onto the cadence, so the facts read again carry it.
    await ensureCloseOffer({ prospectId: ctx.prospect.id, playName, cfg: ctx.cfg });
    facts = linkedInMessageFacts(ctx.prospect, playName, ctx.cfg);
  }
  const { alreadyConnected, sent, first, now, clause, emailed } = facts;
  const prior = sent.map((t) => `STEP ${t.stepIndex}: ${t.text}`);
  const templated = templatedLinkedIn(
    which,
    ctx.cfg,
    which === "last"
      ? facts.closeTemplate
      : { ...facts.template, company: await templateCompany(ctx, playName, which, now) },
  );
  if (templated) {
    // Carried on the payload, as a drafted message's lint flag is, so an
    // over-long template holds the send outside the preview too.
    const over = templated.text.length > LINKEDIN_MESSAGE_MAX_CHARS;
    return {
      kind: "linkedin_message",
      text: templated.text,
      writer: "template",
      ...(over
        ? { flags: [`too-long: ${templated.text.length}/${LINKEDIN_MESSAGE_MAX_CHARS} characters`] }
        : {}),
    };
  }
  const title = effectiveTitle(ctx.prospect);
  const role = readerRole(title);
  const company = await companyTheyRun({
    playName,
    prospect: ctx.prospect,
    reader: ctx.linkedInRead,
    now,
  });
  const voice = voiceBlock(which === "first" ? "followup" : "breakup");
  // The first message makes the sequence's offer; the close after emails
  // makes another (`closeOffer`). The brief is already on the last message's input.
  const offerLines = offerBlock(
    which === "last" ? facts.closeOffer : sequenceOffer(ctx.prospect, playName),
    ctx.cfg,
    playName,
    { brief: false, sequence: true },
  );
  const learned = learningBlock({
    channel: "linkedin",
    stage: "follow_up",
    cfg: ctx.cfg,
    prospectId: ctx.prospect.id,
    playName,
    history: prior,
  });
  const closesWithoutOffer = which === "last" && emailed && facts.makesOffer && !facts.closeOffer;
  const lines = [
    `FOUNDER: ${ctx.cfg.founderName ?? ""}`,
    ...(ctx.cfg.founderCohort?.trim() ? [`SENDER_COHORT: ${ctx.cfg.founderCohort.trim()}`] : []),
    `PRODUCT: ${ctx.cfg.productOneLiner ?? ""}`,
    ...(which === "last" ? [`PRODUCT_BRIEF: ${productBriefText(ctx.cfg) ?? "(none)"}`] : []),
    ...(offerLines ? [offerLines] : []),
    `PERSON: ${ctx.prospect.name ?? "them"}${ctx.prospect.title ? `, ${ctx.prospect.title}` : ""}${
      ctx.prospect.company ? ` at ${ctx.prospect.company}` : ""
    }`,
    ...(company ? [`COMPANY_THEY_RUN: ${company}`] : []),
    ...(which === "last" ? [`READER_ROLE: ${role}`] : []),
    ...(first.buyerType ? [`BUYER_TYPE: ${first.buyerType}`] : []),
    ...(clause ? [`EVIDENCE_CLAUSE: ${clause}`] : []),
    ...(emailed
      ? [
          "PRIOR_CONTACT: they were emailed on this and did not reply. Don't re-pitch and don't refer to the unanswered email.",
        ]
      : []),
    ...(alreadyConnected
      ? [
          "ALREADY_CONNECTED: you were already connected on LinkedIn before this sequence; no connection request was sent or accepted.",
        ]
      : []),
    `MESSAGE: ${
      which === "first"
        ? alreadyConnected
          ? "first message on LinkedIn — you were already connected"
          : "first message after they accepted the connection request"
        : "last message — a short, graceful close"
    }`,
    ...(which === "last"
      ? closesWithoutOffer
        ? [
            "NO OFFER: the emails' offer went unanswered and no other passed. Close without naming an outcome, an offer or a goal.",
          ]
        : closeGuidance(role)
      : []),
    "PRIOR TOUCHES:",
    ...(prior.length > 0 ? prior.map((l) => `  ${l}`) : ["  (none recorded)"]),
    ...(voice ? [`VOICE:\n${voice.text}`] : []),
    ...(learned ? [learned.text] : []),
    `MAX_CHARS: ${LINKEDIN_MESSAGE_MAX_CHARS}`,
  ];
  const input = lines.join("\n");
  stampLearningInput(learned, input);
  const drafted = await draftWithRepair({
    // A close that must name no job carries no promise about one.
    system:
      loadPrompt("linkedin-message") +
      (closesWithoutOffer ? "" : commitmentRules(ctx.cfg, playName)),
    context: input,
    lint: (text) => [
      ...(which === "first"
        ? lintLinkedInFirstMessage(text, { clause })
        : lintLinkedInClose(text, {
            // A number the commitment gives is the founder's own.
            context: `${input}\n${commitmentOf(ctx.cfg) ?? ""}`,
            clause,
          })),
      // The prompt tells the model not to thank them for connecting; this holds
      // it to that, through a repair round, on the already-connected path only.
      ...(alreadyConnected ? lintAlreadyConnected(text) : []),
      ...lintSharedCohort(text, ctx.cfg.founderCohort),
    ],
    maxTokens: 700,
  });
  const text = drafted.text;
  return text
    ? {
        kind: "linkedin_message",
        text,
        writer: "model",
        ...(drafted.flags.length > 0 ? { flags: drafted.flags } : {}),
        ...(voice?.key ? { voiceKey: voice.key } : {}),
        ...(learned ? { learningKey: learned.key } : {}),
      }
    : null;
}

/** The LinkedIn message a sequence step sends, by the step's id. */
const LINKEDIN_MESSAGE_STEPS: Readonly<Record<string, "first" | "last">> = {
  "linkedin:1": "first",
  "linkedin:2": "last",
};

/**
 * One cadence for the /cadences sheet: the LinkedIn touches the person
 * received, the invite it waits on, and every step left if they don't reply.
 * Reads only: a LinkedIn message shows its template's text, and nothing is
 * drafted. Null when the cadence or prospect is gone.
 */
export function cadenceSequence(prospectId: number, playName: string): CadenceSequenceView | null {
  const ledger = getLedger();
  const cadence = ledger.getCadence(prospectId, playName);
  const prospect = ledger.getProspectById(prospectId);
  if (!cadence || !prospect) return null;
  const cfg = loadConfig();
  const facts = linkedInMessageFacts(prospect, playName, cfg, true);
  const active = cadence.status === "active";
  const live = active ? liveLinkedInInvite(prospectId, playName) : null;
  const waiting =
    live !== null &&
    !live.withdrawn &&
    live.endedAt === null &&
    linkedInWaitingSince({
      prospectId,
      playName,
      prospectLinkedinUrl: prospect.linkedin_url,
    }) !== null;
  const invite =
    waiting && Number.isFinite(live.invitedAtMs)
      ? {
          sentOn: new Date(live.invitedAtMs).toISOString().slice(0, 10),
          expiresOn: new Date(live.invitedAtMs + linkedInInviteTimeoutDays() * 24 * 3600 * 1000)
            .toISOString()
            .slice(0, 10),
        }
      : null;
  const upcoming: CadenceUpcomingStep[] = [];
  const seq = active ? effectiveSequence(playName, prospectId) : undefined;
  // The next step's saved preview is what sends, word for word: it beats the template.
  const saved = active
    ? (ledger.getCadenceDraft({ prospectId, playName })?.payload as StepPayload | undefined)
    : undefined;
  const savedText = saved?.kind === "linkedin_message" ? saved.text : null;
  const steps = seq?.steps ?? [];
  // The next message after an unaccepted invite goes once it is accepted.
  let inviteOpen = waiting;
  for (let i = cadence.current_step; i < steps.length; i++) {
    const step = steps[i]!;
    const which = step.channel === "linkedin" ? LINKEDIN_MESSAGE_STEPS[step.id ?? ""] : undefined;
    const awaitsAcceptance = which !== undefined && inviteOpen && !facts.alreadyConnected;
    if (step.id === CONTINUATION_INVITE_ID) inviteOpen = true;
    else if (which !== undefined) inviteOpen = false;
    upcoming.push({
      stepIndex: i + 1,
      label: step.label ?? "follow-up",
      channel: step.channel,
      isBreakup: seq ? isBreakupStepAt(seq, i) : false,
      dayOffset: step.dayOffset,
      awaitsAcceptance,
      text: !which
        ? null
        : i === cadence.current_step && savedText
          ? savedText
          : (templatedLinkedIn(which, cfg, which === "last" ? facts.closeTemplate : facts.template)
              ?.text ?? null),
    });
  }
  return { linkedInSent: facts.sent, invite, upcoming };
}

/**
 * An invite that answered `already_connected`, so LinkedIn delivered no note:
 * the one the decision was read from, or any other that answered the same.
 * Matched on `inviteStatus` alone, which only invite events carry: invites
 * recorded before the `kind` marker existed have the status but no `kind`, and
 * the decision (`liveLinkedInInvite`) reads them all the same.
 */
function undeliveredInviteNote(
  e: { id: number; metadata_json: string | null },
  decidedBy: number,
): boolean {
  if (e.id === decidedBy) return true;
  try {
    const m = JSON.parse(e.metadata_json ?? "{}") as { inviteStatus?: unknown };
    return m.inviteStatus === "already_connected";
  } catch {
    return false;
  }
}

/** The title the dossier's person record carries, for a prospect row with none. */
function personTitle(dossierJson: string | null): string | null {
  const half = readPersonHalf(dossierJson);
  const title =
    half && typeof half === "object" ? (half as Record<string, unknown>)["title"] : undefined;
  return typeof title === "string" && title.trim() ? title.trim() : null;
}
