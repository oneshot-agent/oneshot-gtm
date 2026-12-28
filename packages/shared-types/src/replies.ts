import type { InboxReplyView, MailboxHealthView, ReplyIntent } from "./index.ts";

export const REPLY_VARIANTS = ["direct", "technical", "warm"] as const;
export type ReplyVariant = (typeof REPLY_VARIANTS)[number];
export type ReplyChannel = "email" | "linkedin";
export interface ReplyMessage {
  id: string;
  direction: "inbound" | "outbound";
  body: string;
  at: string;
  human: boolean;
  attachment?: boolean;
  deleted?: boolean;
}
/**
 * What the prospect's latest message asks, as the reply writer read it.
 * `level`: "capability" (what it does) or "mechanism" (how it behaves); null
 * when nothing is asked. `briefAnswers`: the product brief already settles
 * it. A mechanism question the brief does not answer is read against the
 * source repo.
 */
export interface ReplyAsk {
  level: "capability" | "mechanism" | null;
  question: string | null;
  briefAnswers: boolean;
}
export interface ReplyDraftSet {
  learningVersion?: number;
  /** Fingerprint of the approved learned-guidance set the options were written with (#813). */
  learningKey?: string | null;
  /** Server-issued improvement IDs explicitly adopted by the reviewer. */
  improvementIds?: Partial<Record<ReplyVariant, string[]>>;
  id: string;
  revision: number;
  contextVersion: string;
  read: string;
  originals: Record<ReplyVariant, string>;
  edits: Record<ReplyVariant, string>;
  moves: Partial<Record<ReplyVariant, string>>;
  flags: Record<ReplyVariant, string[]>;
  setFlags: string[];
  selected: ReplyVariant;
  steer: string;
  generated: boolean;
  /** The question the latest message asks; absent on drafts written before it was parsed. */
  ask?: ReplyAsk;
  /** The answer from the code captured for `ask`, when one was: the composer shows it. */
  codeAnswerId?: string;
}
/** What generating reply options answers: `saved` when it is the conversation's stored set. */
export type ReplyGenerateResult = ReplyDraftSet & { saved?: boolean };
export interface ReplySendState {
  id: string;
  status: "pending" | "uncertain" | "sent" | "failed";
  body: string;
  variant: ReplyVariant;
  generationId: string;
  requestId?: string;
  error?: string;
  startedAt?: string;
  sentAt?: string;
}
export interface ReplyThread {
  key: string;
  channel: ReplyChannel;
  name: string;
  company: string | null;
  subject: string;
  address: string;
  workspace: string | null;
  prospectId: number | null;
  matchedProspect?: { id: number; name: string | null; email: string | null } | null;
  /** True when the displayed email history spans multiple provider threads. */
  combinedEmailHistory?: boolean;
  messages: ReplyMessage[];
  /** A list row only: the last message is shortened and drafts are blanked. Load the thread to open it. */
  summary?: true;
  lastActivityAt: string;
  archivedAt: string | null;
  snoozedUntil: string | null;
  needsReply: boolean;
  canSend: boolean;
  canGenerate: boolean;
  unavailableReason?: string;
  /** Drafting works but without the usual context (an unassigned LinkedIn conversation): shown above the drafts. */
  draftingWarning?: string;
  contextVersion: string;
  drafts: ReplyDraftSet | null;
  send: ReplySendState | null;
  email?: InboxReplyView;
  /**
   * The reply label of the thread's latest labelled inbound message, either
   * channel: email from `email.intent`, LinkedIn from the shared store's
   * message labels. Null until one is labelled.
   */
  intent?: ReplyIntent | null;
  /** The label fell under the classifier's confidence floor: check it. */
  intentReview?: boolean;
  mailboxThreadKey?: string;
  historyComplete?: boolean;
  /** Current account health, separate from historical send failures. */
  linkedinConnectionState?: "connected" | "restoring" | "unavailable";
  accountKey?: string;
  conversationId?: string;
  profileUrl?: string | null;
  matchStatus?: "matched" | "ambiguous" | "missing_identity" | "no_prospect";
}
export interface LinkedInAccountView {
  key: string;
  id: string;
  name: string;
  workspace: string;
  status: string;
  syncState: string;
  complete: boolean;
  lastCheckedAt: string | null;
  error: string | null;
  canReply: boolean;
  canResolve?: boolean;
  /** The grant includes connection requests. False on a connection made before they were asked for. */
  canInvite?: boolean;
  permissionUpgradeError?: string;
  /** The member who connected the account, by email. Null when none is recorded: it is the install owner's. */
  ownerMember?: string | null;
  /**
   * False on an account another member connected: its name and status are
   * shown, without import detail, errors or actions. Absent means true.
   */
  mine?: boolean;
  backfill?: {
    stage: string;
    error?: string;
    pending?: { requestId?: string };
    nextAttemptAt?: string;
    providerLimit?: { limit: number; used: number; pending: number; resetsAt: string };
    senders?: { total: number; resolved: number; failed?: number };
    counts: Record<
      string,
      {
        imported: number;
        matched: number;
        unresolved: number;
        noProspect: number;
        stoppedCadences: number;
      }
    >;
  } | null;
}
export interface RepliesResult {
  threads: ReplyThread[];
  accounts: LinkedInAccountView[];
  mailboxes: MailboxHealthView[];
  workspace: string;
  hasMore: boolean;
  error?: string;
  /** Email is being read behind this answer: ask again soon. */
  refreshing?: boolean;
}
/** Email from people no prospect is matched to, as summaries (`ReplyThread.summary`). */
export interface UnmatchedRepliesResult {
  threads: ReplyThread[];
  /** As on `RepliesResult`. */
  refreshing?: boolean;
}
export interface ReplyStateRequest {
  key: string;
  action: "archive" | "restore" | "snooze" | "unsnooze";
  observedReplyIds: string[];
}

export interface ReplyLearningEvidence {
  id: string;
  threadKey: string;
  name: string;
  body: string;
  original: string | null;
  feedback: string[];
  historical: boolean;
  at: string;
}
export interface ReplyPreference {
  id: string;
  instruction: string;
  /** `outcome`: an approved reply-based suggestion (learned from reply rates, not from writing). */
  source: "explicit" | "edits" | "style" | "outcome";
  enabled: boolean;
  evidence: ReplyLearningEvidence[];
}
export interface ReplyLearningStatus {
  enabled: boolean;
  version: number;
  pending: boolean;
  imported: boolean;
  lastRefreshedAt: string | null;
  error: string | null;
  /** Approved writing preferences (the ledger's guidance rows), enabled or paused. */
  preferences: ReplyPreference[];
  /** Preference proposals waiting for review on /queue. */
  pendingProposals?: number;
}
export type ReplyLearningUpdate = { enabled: boolean } | { preferenceId: string; enabled: boolean };
