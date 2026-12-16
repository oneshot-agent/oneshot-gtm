import {
  currentWorkspaceName,
  getLedger,
  isWithdrawnStatus,
  withdrawLinkedInInvite,
  KNOWN_CONNECTION_VIA,
  linkedInConversationFor,
  linkedInFailure,
  linkedInInviteTimeoutDays,
  linkedInOutreachAccount,
  logEvent,
  sameLinkedInMember,
  sqliteToIso,
  type SequenceEventRecord,
} from "@oneshot-gtm/core";
import type { LinkedInCaller, RunCadenceStepResult } from "./_cadence.ts";

// Where a LinkedIn invite stands, from OneShot's invitation status, and what
// the cadence does about it. Used by the cadence step runner (before a
// LinkedIn message) and by the unattended status sweep (_linkedin-sweep.ts).
// Nothing here drafts or sends a message.

/**
 * Days an unaccepted invite is given before it is withdrawn and the cadence
 * stops, when the workspace sets no `linkedin.inviteTimeoutDays`. A re-export,
 * not a copy, so a test that mocks core whole still loads this file.
 */
export { DEFAULT_LINKEDIN_INVITE_TIMEOUT_DAYS as LINKEDIN_INVITE_TIMEOUT_DAYS } from "@oneshot-gtm/core";
const DAY_MS = 24 * 3600 * 1000;
const MAX_TIMEOUT_WITHDRAW_ATTEMPTS = 3;

export type LinkedInInvitationStatus =
  | "pending"
  | "accepted"
  | "withdrawn"
  | "declined_or_unknown"
  | "not_sent";

/** The part of an SDK invitation GTM reads. */
export interface LinkedInInvitationInfo {
  invitationId: string;
  status: LinkedInInvitationStatus;
  acceptedAt: string | null;
}

const STATUSES = new Set<string>([
  "pending",
  "accepted",
  "withdrawn",
  "declined_or_unknown",
  "not_sent",
]);

/** One invitation from the SDK's snake_case shape; null when it isn't one. */
export function parseLinkedInInvitation(raw: unknown): LinkedInInvitationInfo | null {
  const r = raw as {
    invitation_id?: unknown;
    status?: unknown;
    accepted_at?: unknown;
  } | null;
  if (!r || typeof r.invitation_id !== "string" || typeof r.status !== "string") return null;
  if (!STATUSES.has(r.status)) return null;
  return {
    invitationId: r.invitation_id,
    status: r.status as LinkedInInvitationStatus,
    acceptedAt: typeof r.accepted_at === "string" && r.accepted_at ? r.accepted_at : null,
  };
}

/** The `invitations` list result: every entry that parses. */
export function parseLinkedInInvitations(raw: unknown): LinkedInInvitationInfo[] {
  const list = (raw as { invitations?: unknown } | null)?.invitations;
  if (!Array.isArray(list)) return [];
  return list.flatMap((i) => {
    const parsed = parseLinkedInInvitation(i);
    return parsed ? [parsed] : [];
  });
}

export interface LiveLinkedInInvite {
  event: SequenceEventRecord;
  /** A withdrawal was recorded after this invite. */
  withdrawn: boolean;
  invitationId: string | null;
  /** The account that sent it, when the event recorded one. */
  sentBy: { workspace: string; accountId: string } | null;
  /** When the person accepted, once recorded. */
  acceptedAt: string | null;
  /**
   * The invite answered `already_connected`, or no invite was sent because
   * the profile read showed a connection: there is nothing to wait for.
   * False once LinkedIn has said a known connection is not one.
   */
  alreadyConnected: boolean;
  /** Recorded from the profile read in place of an invite (`via: "profile-read"`): no request was sent. */
  knownConnection: boolean;
  /** The last status OneShot reported for it, once read. */
  invitationStatus: string | null;
  /** A timeout handoff ends ordinary retries, not the recipient's right to opt out. */
  endedAt: string | null;
  invitedAtMs: number;
  /** The queue row that sent it; null for a continuation or friend invite, or one recorded before rows were. */
  queueId: number | null;
  /** When an unattended withdrawal last failed, so the sweep waits a day before trying again. */
  lastWithdrawAttemptAt: string | null;
  optOutWithdrawUnconfirmed: boolean;
}

function parseMeta(json: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export function handoffCheckDue(
  invite: LiveLinkedInInvite,
  optedOut: boolean,
  nowMs: number,
): boolean {
  const meta = parseMeta(invite.event.metadata_json);
  if (optedOut) {
    if (nowMs - Date.parse(invite.lastWithdrawAttemptAt ?? "") < DAY_MS) return false;
    if (meta.handoffCheckedOptOut !== true) return true;
  }
  const lastCheck = Date.parse(str(meta.lastHandoffCheckAt) ?? "");
  return Number.isNaN(lastCheck) || nowMs - lastCheck >= DAY_MS;
}

/**
 * The newest sent invite for a prospect and play: an earlier one may have
 * been withdrawn by hand and the person invited again.
 */
export function liveLinkedInInvite(
  prospectId: number,
  playName: string,
): LiveLinkedInInvite | null {
  return liveInviteFromEvents(getLedger().listLinkedInInviteEvents(prospectId, playName));
}

/** The live invite from one prospect and play's invite events, oldest first: see liveLinkedInInvite. */
export function liveInviteFromEvents(events: SequenceEventRecord[]): LiveLinkedInInvite | null {
  const at = events.findLastIndex((e) => e.status === "sent");
  const event = at >= 0 ? events[at] : undefined;
  if (!event) return null;
  const meta = parseMeta(event.metadata_json);
  const accountId = str(meta.accountId);
  const accountWorkspace = str(meta.accountWorkspace);
  const withdrawn = events.slice(at + 1).some((e) => e.status === "withdrawn");
  const knownConnection = meta.via === KNOWN_CONNECTION_VIA;
  return {
    event,
    withdrawn,
    invitationId: str(meta.invitationId),
    sentBy: accountId && accountWorkspace ? { workspace: accountWorkspace, accountId } : null,
    acceptedAt: str(meta.acceptedAt),
    alreadyConnected: meta.inviteStatus === "already_connected" && !(knownConnection && withdrawn),
    knownConnection,
    invitationStatus: str(meta.invitationStatus),
    endedAt: str(meta.endedAt),
    invitedAtMs: Date.parse(sqliteToIso(event.created_at)),
    queueId: typeof meta.queueId === "number" ? meta.queueId : null,
    lastWithdrawAttemptAt: str(meta.lastWithdrawAttemptAt),
    optOutWithdrawUnconfirmed: meta.optOutWithdrawUnconfirmed === true,
  };
}

/** Whether the invite is known to be accepted without asking anyone. */
export function inviteKnownAccepted(invite: LiveLinkedInInvite | null): boolean {
  return Boolean(invite && (invite.acceptedAt || invite.alreadyConnected));
}

/** Recovery must retain the dispatching wallet; another connection cannot own its job. */
export function linkedInSenderFor(
  prospectId: number,
  playName: string,
): { workspace: string; accountId: string } | null {
  const selected = linkedInOutreachAccount();
  const sentBy = liveLinkedInInvite(prospectId, playName)?.sentBy;
  if (
    sentBy &&
    (sentBy.accountId !== selected?.accountId || sentBy.workspace !== selected.workspace)
  )
    return null;
  return selected;
}

/** New follow-ups may use a replacement connection of the inviting member. */
export function linkedInFollowUpSenderFor(
  prospectId: number,
  playName: string,
): { workspace: string; accountId: string } | null {
  const strict = linkedInSenderFor(prospectId, playName);
  if (strict) return strict;
  const selected = linkedInOutreachAccount();
  const sentBy = liveLinkedInInvite(prospectId, playName)?.sentBy;
  return selected && sentBy && sameLinkedInMember(sentBy, selected) ? selected : null;
}

/**
 * The conversation an earlier message of this cadence went into, as the send
 * stored it. A first message to a connection with no conversation creates
 * one before the inbox has synced it; the close goes into the same one.
 */
export function storedLinkedInConversation(
  prospectId: number,
  playName: string,
): { conversationId: string; accountId: string; workspace: string } | null {
  const selected = linkedInOutreachAccount();
  if (!selected) return null;
  const sent = getLedger()
    .listSequenceEventsForProspectPlay(prospectId, playName)
    .filter((e) => e.channel === "linkedin" && e.status === "sent");
  for (const e of sent.toReversed()) {
    const meta = parseMeta(e.metadata_json);
    const conversationId = str(meta.conversationId);
    const accountId = str(meta.accountId);
    const workspace = str(meta.accountWorkspace);
    if (conversationId && accountId === selected.accountId && workspace === selected.workspace)
      return { conversationId, accountId, workspace };
  }
  return null;
}

/** Optional pre-indexed conversation lookup to avoid O(cadences × threads) scans on list views. */
export type LinkedInConversationLookup = (person: {
  prospectId: number;
  linkedinUrl: string | null;
}) => string | null;

/** Whether a LinkedIn message may go out: accepted (recorded), already connected, or a conversation exists. */
export function linkedInAcceptedLocally(input: {
  prospectId: number;
  playName: string;
  prospectLinkedinUrl: string | null;
  conversationLookup?: LinkedInConversationLookup | null;
}): boolean {
  if (inviteKnownAccepted(liveLinkedInInvite(input.prospectId, input.playName))) return true;
  const hasConv = input.conversationLookup
    ? Boolean(
        input.conversationLookup({
          prospectId: input.prospectId,
          linkedinUrl: input.prospectLinkedinUrl,
        }),
      )
    : Boolean(
        linkedInConversationFor({
          workspace: currentWorkspaceName(),
          prospectId: input.prospectId,
          linkedinUrl: input.prospectLinkedinUrl,
        }),
      );
  return Boolean(hasConv || storedLinkedInConversation(input.prospectId, input.playName));
}

/**
 * Null when a LinkedIn message may be drafted (the invite is recorded as
 * accepted, or a conversation exists), or when nothing was sent to wait on (a
 * known connection LinkedIn said is not one: the request is drafted next);
 * otherwise the date the wait began. Reads local state only: the unattended
 * status sweep records acceptances.
 */
export function linkedInWaitingSince(input: {
  prospectId: number;
  playName: string;
  prospectLinkedinUrl: string | null;
  conversationLookup?: LinkedInConversationLookup | null;
}): string | null {
  if (linkedInAcceptedLocally(input)) return null;
  const invite = liveLinkedInInvite(input.prospectId, input.playName);
  if (invite?.knownConnection && invite.withdrawn) return null;
  const at = invite && Number.isFinite(invite.invitedAtMs) ? invite.invitedAtMs : Date.now();
  return new Date(at).toISOString().slice(0, 10);
}

export async function fetchInvitation(
  linkedIn: LinkedInCaller | undefined,
  invite: LiveLinkedInInvite | null,
  account: { workspace: string; accountId: string } | null,
): Promise<LinkedInInvitationInfo | null> {
  if (!linkedIn || !invite?.invitationId || !account) return null;
  try {
    return parseLinkedInInvitation(
      await linkedIn(account.workspace, {
        kind: "invitation",
        accountId: account.accountId,
        invitationId: invite.invitationId,
      }),
    );
  } catch (err) {
    logEvent(
      "cadence.linkedin_invitation_status_failed",
      { message_120: ((err as Error).message ?? "").slice(0, 120) },
      "warn",
    );
    return null;
  }
}

export type InviteResolution =
  | { state: "accepted" }
  | { state: "ended" }
  /** No status could be read (sweep mode only). */
  | { state: "unknown" }
  /** `withdrewNow`: this call withdrew the invite at the timeout. */
  | { state: "result"; result: RunCadenceStepResult; withdrewNow?: boolean };

export interface ResolveInviteInput {
  prospectId: number;
  playName: string;
  prospectLinkedinUrl: string | null;
  linkedIn?: LinkedInCaller | undefined;
  dryRun: boolean;
  /**
   * cadence: the step runner, which postpones a waiting step a day and falls
   * back to the conversation check when no status is available.
   * sweep: the unattended status sweep, which changes nothing it can't see.
   */
  mode: "cadence" | "sweep";
  /** A status the caller already holds; undefined asks for it. */
  invitation?: LinkedInInvitationInfo | null;
  /** When a withdrawal stops polling its job (Date.now time), so it ends inside the caller's run budget. */
  jobDeadlineAt?: number;
}

/**
 * Has this prospect's newest invite been accepted? Asks OneShot for the
 * invitation's status first:
 *  - accepted: records `acceptedAt` on the invite event and goes ahead;
 *  - pending: waits, and withdraws the invite at the timeout;
 *  - withdrawn: the invite is gone, so the cadence ends;
 *  - declined_or_unknown: waits to the timeout, then ends without a withdraw;
 *  - not_sent: marks the invite event failed, so it never counts as an invite.
 * With no invitation id, no caller or a failed call, the cadence falls back to
 * "a synced conversation with them exists".
 */
export async function resolveLinkedInInvite(input: ResolveInviteInput): Promise<InviteResolution> {
  const ledger = getLedger();
  const invite = liveLinkedInInvite(input.prospectId, input.playName);
  if (inviteKnownAccepted(invite)) return { state: "accepted" };
  const account = invite?.sentBy ?? linkedInOutreachAccount();
  const info =
    input.invitation !== undefined
      ? input.invitation
      : await fetchInvitation(input.linkedIn, invite, account);

  const ends = (note: string): InviteResolution => {
    if (input.dryRun) {
      return {
        state: "result",
        result: { action: "skipped", payload: null, receiptIds: [], note: `${note} — would stop` },
      };
    }
    // In cadence mode the caller is the send worker, which claimed the
    // sending marker before this ran; a plain stop is refused under it.
    endInvite(input, invite, note);
    return {
      state: "result",
      result: { action: "completed", payload: null, receiptIds: [], note },
    };
  };

  if (info && invite) {
    if (info.status === "accepted") {
      if (!input.dryRun) {
        ledger.updateLinkedInInviteEvent({
          id: invite.event.id,
          metadata: {
            acceptedAt: info.acceptedAt ?? new Date().toISOString(),
            invitationStatus: "accepted",
          },
        });
      }
      return { state: "accepted" };
    }
    if (info.status === "withdrawn" && !invite.withdrawn && !input.dryRun) {
      ledger.recordLinkedInInviteEvent({
        prospectId: input.prospectId,
        playName: input.playName,
        stepIndex: invite.event.step_index,
        status: "withdrawn",
        metadata: {
          invitationId: info.invitationId,
          withdrawStatus: "withdrawn",
          withdrawnBy: "manual",
        },
      });
    }
    if (info.status === "not_sent" && !input.dryRun) {
      ledger.updateLinkedInInviteEvent({
        id: invite.event.id,
        status: "failed",
        metadata: { failureReason: "not_sent", invitationStatus: "not_sent" },
      });
    }
    if (input.mode === "sweep" && invite.endedAt) return { state: "ended" };
    if (info.status === "withdrawn") return ends("LinkedIn invite was withdrawn");
    if (info.status === "not_sent") return ends("LinkedIn invite was never sent (not_sent)");
    const pending = info.status === "pending";
    if (!pending && !input.dryRun && invite.invitationStatus !== info.status) {
      // Remembered, so the sweep never withdraws an invite OneShot calls declined.
      ledger.updateLinkedInInviteEvent({
        id: invite.event.id,
        metadata: { invitationStatus: info.status },
      });
    }
    return waitOrTimeOut(input, invite, account, pending);
  }

  if (input.mode === "sweep") return { state: "unknown" };
  if (
    linkedInConversationFor({
      workspace: currentWorkspaceName(),
      prospectId: input.prospectId,
      linkedinUrl: input.prospectLinkedinUrl,
    }) ||
    storedLinkedInConversation(input.prospectId, input.playName)
  ) {
    return { state: "accepted" };
  }
  return waitOrTimeOut(input, invite, account, true);
}

/**
 * A friend invite has no cadence row, so the sweep relies on `endedAt` to
 * stop timeout retries even when a handoff still needs a status check.
 */
function endInvite(
  input: ResolveInviteInput,
  invite: LiveLinkedInInvite | null,
  note: string,
  reason: InviteEndReason = "other",
): void {
  endLinkedInInvite({
    prospectId: input.prospectId,
    playName: input.playName,
    invite,
    note,
    reason,
    holdingSendingMarker: input.mode === "cadence",
  });
}

/** The stop reason an ended invite leaves on its cadence. */
type InviteEndReason = "other" | "invite_timeout" | "do_not_contact";

/**
 * Stops the cadence and marks the invite ended. False when the cadence was
 * not stopped: none is active, or a send holds it and the caller does not.
 * The invite is marked ended either way. `reason` defaults to `other`; the
 * timeout records `invite_timeout`, an opt-out `do_not_contact`.
 */
export function endLinkedInInvite(input: {
  prospectId: number;
  playName: string;
  invite: LiveLinkedInInvite | null;
  note: string;
  reason?: InviteEndReason;
  holdingSendingMarker: boolean;
}): boolean {
  const ledger = getLedger();
  const stopped = ledger.stopCadence({
    prospectId: input.prospectId,
    playName: input.playName,
    reason: input.reason ?? "other",
    note: input.note,
    holdingSendingMarker: input.holdingSendingMarker,
  });
  if (input.invite && !input.invite.endedAt) {
    ledger.updateLinkedInInviteEvent({
      id: input.invite.event.id,
      metadata: { endedAt: new Date().toISOString(), endedNote: input.note },
    });
  }
  return stopped;
}

/**
 * Not accepted yet: wait a day, or, past linkedInInviteTimeoutDays(), end the
 * invite: withdrawn when it is still pending, left alone when OneShot says it
 * was declined or has no status.
 */
async function waitOrTimeOut(
  input: ResolveInviteInput,
  invite: LiveLinkedInInvite | null,
  account: { workspace: string; accountId: string } | null,
  withdraw: boolean,
): Promise<InviteResolution> {
  const ledger = getLedger();
  const days = (Date.now() - (invite ? invite.invitedAtMs : Date.now())) / DAY_MS;
  const timeoutDays = linkedInInviteTimeoutDays();
  if (days < timeoutDays) {
    if (input.mode === "cadence" && !input.dryRun) {
      ledger.postponeCadence({
        prospectId: input.prospectId,
        playName: input.playName,
        nextDueAt: new Date(Date.now() + DAY_MS).toISOString(),
      });
    }
    return {
      state: "result",
      result: {
        action: "waiting",
        payload: null,
        receiptIds: [],
        note: "waiting for the LinkedIn invite to be accepted",
      },
    };
  }
  const note = `LinkedIn invite not accepted after ${timeoutDays} days`;
  if (input.dryRun) {
    return {
      state: "result",
      result: {
        action: "skipped",
        payload: null,
        receiptIds: [],
        note: `${note} — would ${withdraw ? "withdraw" : "stop"}`,
      },
    };
  }
  let withdrawStatus: string | null = null;
  if (withdraw && invite?.invitationId && account && input.linkedIn) {
    const attempt = await attemptWithdraw({
      prospectId: input.prospectId,
      playName: input.playName,
      invite,
      account,
      linkedIn: input.linkedIn,
      withdrawnBy: "timeout",
      jobDeadlineAt: input.jobDeadlineAt,
    });
    if (attempt === "sender_gone" || attempt === "attempts_exhausted") {
      const manualNote = `${note} — withdraw it by hand on LinkedIn`;
      ledger.inTransaction(() => {
        ledger.updateLinkedInInviteEvent({
          id: invite.event.id,
          metadata: { withdrawStatus: attempt },
        });
        endInvite(input, invite, manualNote, "invite_timeout");
      });
      if (attempt === "sender_gone") {
        logEvent(
          "cadence.linkedin_withdraw_sender_gone",
          {
            prospect_id: input.prospectId,
            play: input.playName,
            invitation_id: invite.invitationId,
          },
          "warn",
        );
      }
      return {
        state: "result",
        result: { action: "completed", payload: null, receiptIds: [], note: manualNote },
      };
    }
    if (typeof attempt === "string") {
      // Not pending: accepted, or gone some other way. Nothing was
      // withdrawn, and the status read that led here may have missed an
      // acceptance: re-read it before ending anything.
      if (input.mode === "cadence") {
        ledger.postponeCadence({
          prospectId: input.prospectId,
          playName: input.playName,
          nextDueAt: new Date(Date.now() + DAY_MS).toISOString(),
        });
      }
      return {
        state: "result",
        result: {
          action: "waiting",
          payload: null,
          receiptIds: [],
          note:
            attempt === "not_pending"
              ? `${note} — invite no longer pending, re-checking its status`
              : attempt === "sender_unavailable"
                ? `${note} — waiting for the sending connection to recover`
                : `${note} — withdraw failed, retrying in a day`,
        },
      };
    }
    withdrawStatus = attempt.status;
  }
  endInvite(input, invite, note, "invite_timeout");
  return {
    state: "result",
    withdrewNow: isWithdrawnStatus(withdrawStatus),
    result: {
      action: "completed",
      payload: null,
      receiptIds: [],
      note: withdrawStatus
        ? `${note} — invite ${withdrawStatus}`
        : !withdraw
          ? note
          : invite?.invitationId
            ? `${note} — withdraw it from /queue`
            : `${note} — no invitation id recorded; withdraw it on LinkedIn`,
    },
  };
}

async function senderStatus(
  linkedIn: LinkedInCaller,
  account: { workspace: string; accountId: string },
): Promise<string | null> {
  try {
    const result = (await linkedIn(account.workspace, { kind: "accounts" })) as {
      accounts?: unknown;
    } | null;
    if (!Array.isArray(result?.accounts)) return null;
    const sender = result.accounts.find((entry) => entry?.id === account.accountId);
    return str(sender?.status);
  } catch {
    // A failed read is not proof the grant is gone.
    return null;
  }
}

/**
 * One withdrawal of a sent invite: records `withdrawn` (with who ended it)
 * when OneShot withdrew it. `failed`: the call failed; the attempt is noted on
 * the invite so the sweep waits a day before the next try, which goes under a
 * new key. `running`: the job was still running when polling stopped. Nothing
 * is noted: its outcome is unknown, and the next sweep checks it under the
 * same key. `not_pending`: there was nothing to withdraw (accepted, or gone).
 */
async function attemptWithdraw(input: {
  prospectId: number;
  playName: string;
  invite: LiveLinkedInInvite;
  account: { workspace: string; accountId: string };
  linkedIn: LinkedInCaller;
  withdrawnBy: "timeout" | "opt_out";
  jobDeadlineAt?: number | undefined;
}): Promise<
  | { status: string | null }
  | "failed"
  | "running"
  | "not_pending"
  | "sender_unavailable"
  | "sender_gone"
  | "attempts_exhausted"
> {
  const ledger = getLedger();
  const { invite, account, linkedIn } = input;
  const invitationId = invite.invitationId!;
  const prior = parseMeta(invite.event.metadata_json);
  const attempts = typeof prior.withdrawAttempts === "number" ? prior.withdrawAttempts : 0;
  const timeout = input.withdrawnBy === "timeout";
  if (timeout) {
    const status = await senderStatus(linkedIn, account);
    if (status === "revoked" || status === "connection_deleted") return "sender_gone";
    if (status === "reconnect_required" || status === "error") return "sender_unavailable";
    if (attempts >= MAX_TIMEOUT_WITHDRAW_ATTEMPTS) return "attempts_exhausted";
  }
  // A failed withdrawal job is replayed under its own key: the next day's
  // try goes under a new one.
  const withdrawKey = ledger.linkedInSendAttempts.key(
    `gtm:${currentWorkspaceName()}:cadence:${input.prospectId}:${input.playName}:withdraw:${invitationId}`,
  );
  try {
    const res = await withdrawLinkedInInvite(
      (operation) => linkedIn(account.workspace, operation),
      {
        kind: "withdraw",
        accountId: account.accountId,
        invitationId,
        idempotencyKey: withdrawKey,
        playName: input.playName,
      },
      { deadlineAt: input.jobDeadlineAt },
    );
    const status = res.status ?? null;
    if (status === "not_pending") return "not_pending";
    if (isWithdrawnStatus(status)) {
      // On the invite's own step: a continuation invite is not step 0.
      ledger.recordLinkedInInviteEvent({
        prospectId: input.prospectId,
        playName: input.playName,
        stepIndex: invite.event.step_index,
        status: "withdrawn",
        metadata: { invitationId, withdrawStatus: status, withdrawnBy: input.withdrawnBy },
      });
    }
    return { status };
  } catch (err) {
    const keyAdvanced = ledger.linkedInSendAttempts.noteFailed(withdrawKey, err);
    const message = (err as Error)?.message ?? "";
    if (
      timeout &&
      /\bgrant (?:was )?revoked\b/i.test(`${message} ${linkedInFailure(err).reason ?? ""}`)
    ) {
      return "sender_gone";
    }
    logEvent("cadence.linkedin_withdraw_failed", { message_120: message.slice(0, 120) }, "warn");
    if ((err as { name?: unknown }).name === "LinkedInWithdrawPendingError") return "running";
    ledger.updateLinkedInInviteEvent({
      id: invite.event.id,
      metadata: {
        lastWithdrawAttemptAt: new Date().toISOString(),
        withdrawAttempts: attempts + 1,
        ...(keyAdvanced && invite.optOutWithdrawUnconfirmed
          ? { optOutWithdrawUnconfirmed: false }
          : {}),
      },
    });
    return timeout && attempts + 1 >= MAX_TIMEOUT_WITHDRAW_ATTEMPTS
      ? "attempts_exhausted"
      : "failed";
  }
}

/**
 * The invite of someone who opted out, withdrawn now rather than at the
 * timeout, and closed out: recorded `withdrawnBy: "opt_out"`, and any cadence
 * still active stopped as do-not-contact. An invite no longer pending
 * (accepted, or gone) is only closed out: an accepted connection is never
 * removed. A failed call leaves it for the sweep's next try, a day later;
 * `running` (the job outlived the poll) leaves it for the next look.
 * Run by the unattended sweep only.
 */
export async function withdrawInviteForOptOut(input: {
  prospectId: number;
  playName: string;
  invite: LiveLinkedInInvite;
  nowMs: number;
  account: { workspace: string; accountId: string };
  linkedIn: LinkedInCaller;
  jobDeadlineAt?: number;
}): Promise<"withdrawn" | "ended" | "failed" | "running" | "unconfirmed"> {
  const attempt = input.invite.invitationId
    ? await attemptWithdraw({ ...input, withdrawnBy: "opt_out" })
    : "not_pending";
  if (attempt === "failed" || attempt === "running") return attempt;
  const withdrawn = typeof attempt !== "string" && isWithdrawnStatus(attempt.status);
  if (!withdrawn && attempt !== "not_pending") {
    getLedger().updateLinkedInInviteEvent({
      id: input.invite.event.id,
      metadata: {
        lastWithdrawAttemptAt: new Date(input.nowMs).toISOString(),
        optOutWithdrawUnconfirmed: true,
      },
    });
    return "unconfirmed";
  }
  if (input.invite.endedAt && attempt === "not_pending") {
    getLedger().updateLinkedInInviteEvent({
      id: input.invite.event.id,
      metadata: { invitationStatus: "not_pending" },
    });
  }
  endLinkedInInvite({
    prospectId: input.prospectId,
    playName: input.playName,
    invite: input.invite,
    note: withdrawn
      ? "they opted out — LinkedIn invite withdrawn"
      : "they opted out — LinkedIn invite no longer pending",
    reason: "do_not_contact",
    holdingSendingMarker: false,
  });
  return withdrawn ? "withdrawn" : "ended";
}
