import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  currentWorkspaceName,
  getLedger,
  linkAcceptedLinkedInInviteChats,
  LINKEDIN_WORKER_READ_TIMEOUT_MS,
  LINKEDIN_WORKER_TIMEOUT_MS,
  linkedInInviteExpiryDays,
  linkedInInviteTimeoutDays,
  linkedInOutreachAccount,
  logEvent,
  sharedDir,
} from "@oneshot-gtm/core";
import type { LinkedInCaller } from "./_cadence.ts";
import {
  sweepLinkedInPendingSends,
  type LinkedInPendingSweepResult,
  type LinkedInSweepBudget,
} from "./_linkedin-pending.ts";
import {
  fetchInvitation,
  handoffCheckDue,
  liveLinkedInInvite,
  parseLinkedInInvitations,
  resolveLinkedInInvite,
  withdrawInviteForOptOut,
  type LinkedInInvitationInfo,
  type LiveLinkedInInvite,
} from "./_linkedin-invites.ts";

/** Most invitations one status call returns (the API's ceiling). */
const INVITATIONS_PAGE = 100;
const DAY_MS = 24 * 3600 * 1000;
/** Re-read a margin before the last good look to tolerate clock skew. */
const WATERMARK_OVERLAP_MS = 60 * 60_000;
/** How long the scheduler waits on one invitation sweep before it logs a failure and moves on. */
export const LINKEDIN_INVITE_SWEEP_DEADLINE_MS = 5 * 60_000;
/** Inside the scheduler's wait, so nothing is withdrawn or watermarked after it gives up. */
export const LINKEDIN_INVITE_SWEEP_BUDGET_MS = LINKEDIN_INVITE_SWEEP_DEADLINE_MS - 30_000;
/** A call ahead of a saved position also costs local work its worker limit leaves out: ledger writes, the worker's stop. */
const LOOK_AHEAD_SLACK_MS = 5_000;
/**
 * Where a run's budget cut off, newline-separated: the account, the invite it
 * had reached and the watermark that account's pass will set (empty: none).
 * A fourth "1" reserves the next read on this account for that invite:
 * a run got no further than it began after withdrawals ahead of that invite,
 * kept until a run can read it successfully.
 */
const RESUME_KEY = "linkedin.invitations.resume";
/** A later cut-off must survive retries without displacing an unread held invite. */
const RETRY_KEY = "linkedin.invitations.retry";
const TAIL_KEY = "linkedin.invitations.tail";
/** "1" after pending sends ran out of budget: the next run sweeps the invitations first. */
const INVITES_FIRST_KEY = "linkedin.invitations.first";

export interface LinkedInInviteSweepResult {
  /** Invites still waiting on an answer when the sweep began. */
  pending: number;
  /** Status calls made (one list per account, plus one per overdue invite not in it). */
  calls: number;
  accepted: number;
  withdrawn: number;
  stopped: number;
  /** Of `withdrawn`, invites withdrawn at once because the person opted out. */
  optedOut: number;
  /** Messages and invites whose outcome was pending, resolved first. */
  pendingSends: LinkedInPendingSweepResult;
  /** Accepted invites whose chat was found and recorded on the invite. */
  chatsLinked: number;
}

type Account = { workspace: string; accountId: string };
interface SweepItem {
  prospectId: number;
  playName: string;
  invite: LiveLinkedInInvite;
  optedOut: boolean;
  /** Before a resumed pass's position: only a due opt-out withdrawal is tried. */
  optOutOnly?: boolean;
  /** Its withdrawal waits for the remaining invites: still running, or no room ahead of them. */
  polledLast?: boolean;
}

const accountKey = (a: Account): string => `${a.workspace}:${a.accountId}`;
const watermarkKey = (a: Account): string => `linkedin.invitations.since:${accountKey(a)}`;

/** Every invite still waiting on an answer, with the account that sent it. */
function pendingInvites(nowMs: number): Array<{ account: Account; item: SweepItem }> {
  const fallback = linkedInOutreachAccount();
  const pending: Array<{ account: Account; item: SweepItem }> = [];
  for (const c of getLedger().listLinkedInInviteCadences()) {
    const invite = liveLinkedInInvite(c.prospect_id, c.play_name);
    if (!invite || invite.withdrawn || !invite.invitationId) continue;
    if (invite.acceptedAt || invite.alreadyConnected) continue;
    const optedOut = c.opted_out === 1 && invite.invitationStatus !== "not_pending";
    if (invite.endedAt && !handoffCheckDue(invite, optedOut, nowMs)) continue;
    const account = invite.sentBy ?? fallback;
    if (!account) continue;
    pending.push({
      account,
      item: {
        prospectId: c.prospect_id,
        playName: c.play_name,
        invite,
        optedOut,
      },
    });
  }
  return pending;
}

/**
 * The unattended half of the LinkedIn cadence: reads invitation statuses and
 * withdraws invites that outlived linkedInInviteTimeoutDays(). It records
 * acceptances (`acceptedAt`) and nothing else a person would see. It never
 * drafts and never sends a message: the first message appears on /cadences
 * as due, like any follow-up, to be reviewed and sent there. It also
 * records the outcome of sends that were still pending (_linkedin-pending.ts),
 * which only reads OneShot's records: first, or last after a run whose budget
 * cut them short. An invite they record on such a late run still gets its
 * opt-out check in that run.
 *
 * It watches every pending invite whatever its cadence's status, so one whose
 * cadence a reply or a stop ended is still recorded when accepted and still
 * withdrawn at the timeout. The invite of someone who opted out is withdrawn
 * at once. On a resumed pass, a withdrawal ahead of the saved position never
 * takes the time the next unread invite needs: one that would, or is still
 * running after one look, is polled after the invites the pass had not reached.
 *
 * No call starts unless the worker limits of the calls it may make fit in
 * `deadlineMs`; an account the run did not finish keeps its watermark.
 */
export async function sweepLinkedInInvitations(input: {
  linkedIn: LinkedInCaller;
  now?: Date;
  deadlineMs?: number;
  /** Measures the budget; `now` only dates invites. */
  clock?: () => number;
}): Promise<LinkedInInviteSweepResult> {
  const ledger = getLedger();
  const clock = input.clock ?? Date.now;
  const deadlineAt = clock() + (input.deadlineMs ?? LINKEDIN_INVITE_SWEEP_BUDGET_MS);
  const budget: LinkedInSweepBudget = {
    timeLeft: () => deadlineAt - clock(),
    // A poll's last wait call, and one read after it, still end inside the budget.
    jobDeadlineAt: () => Date.now() + deadlineAt - clock() - 2 * LINKEDIN_WORKER_TIMEOUT_MS,
  };
  // Pending sends go first and stop an invitation list's worker limit short of
  // the budget, so the invites still get a list. When the budget cut either
  // stage short, the next run sweeps the invitations first, so neither starves.
  // Sends left either way stay pending for a later run.
  const invitesFirst = ledger.getPollWatermark(INVITES_FIRST_KEY) === "1";
  const pendingBudget: LinkedInSweepBudget = invitesFirst
    ? budget
    : {
        timeLeft: () => budget.timeLeft() - LINKEDIN_WORKER_READ_TIMEOUT_MS,
        jobDeadlineAt: () => budget.jobDeadlineAt() - LINKEDIN_WORKER_READ_TIMEOUT_MS,
      };
  const sweepPending = () =>
    sweepLinkedInPendingSends({ linkedIn: input.linkedIn, budget: pendingBudget });
  const out: LinkedInInviteSweepResult = {
    pending: 0,
    calls: 0,
    accepted: 0,
    withdrawn: 0,
    stopped: 0,
    optedOut: 0,
    pendingSends: invitesFirst
      ? { checked: 0, sent: 0, failed: 0, refused: 0, pending: 0, unreached: 0 }
      : await sweepPending(),
    chatsLinked: 0,
  };
  let invitesCut = false;
  const callsFit = (calls: number): boolean =>
    budget.timeLeft() >= calls * LINKEDIN_WORKER_TIMEOUT_MS;
  // Ahead of a resumed pass's position no call starts unless the next unread
  // invite's three still fit after it: otherwise a job that never finishes
  // would end every run at the same invite.
  const fitsAhead = (): boolean =>
    budget.timeLeft() >= 4 * LINKEDIN_WORKER_TIMEOUT_MS + LOOK_AHEAD_SLACK_MS;
  let lookedAhead = false;
  // Kept for the whole run, so an invite recorded late meets its account's outage.
  const listFailed = new Set<string>();
  const optOutFailed = new Set<string>();
  /** After a failed list, one failed opt-out withdrawal means an outage: the account's rest is left. */
  const down = (account: Account): boolean =>
    listFailed.has(accountKey(account)) && optOutFailed.has(accountKey(account));
  // Checked again at every dispatch: the local work before a call spends the
  // budget too. Withheld like a job still running, so no failed try is noted
  // and the withdrawal is polled last under the same key.
  const lookAhead: LinkedInCaller = (workspace, operation) => {
    if (fitsAhead()) return input.linkedIn(workspace, operation);
    if (operation.kind !== "wait") out.calls--;
    return Promise.reject(
      Object.assign(new Error("left for after the unread invites"), {
        name: "LinkedInWithdrawPendingError",
      }),
    );
  };
  const nowMs = (input.now ?? new Date()).getTime();
  const withdrawOptOut = async (account: Account, item: SweepItem, ahead = false) => {
    out.calls++;
    lookedAhead ||= ahead;
    const outcome = await withdrawInviteForOptOut({
      prospectId: item.prospectId,
      playName: item.playName,
      invite: item.invite,
      nowMs,
      account,
      linkedIn: ahead ? lookAhead : input.linkedIn,
      // Ahead, the job gets one look.
      jobDeadlineAt: ahead ? Date.now() : budget.jobDeadlineAt(),
    });
    if (outcome === "withdrawn" || outcome === "ended") out.stopped++;
    if (outcome === "withdrawn") {
      out.withdrawn++;
      out.optedOut++;
    }
    // A job still running was accepted: no sign of an outage.
    if (outcome === "failed") optOutFailed.add(accountKey(account));
    return outcome;
  };
  const noteHandoffCheck = (item: SweepItem) => {
    if (!item.invite.endedAt) return;
    ledger.updateLinkedInInviteEvent({
      id: item.invite.event.id,
      metadata: {
        lastHandoffCheckAt: new Date(nowMs).toISOString(),
        handoffCheckedOptOut: item.optedOut,
      },
    });
  };
  const resolveInvite = async (item: SweepItem, invitation: LinkedInInvitationInfo | undefined) => {
    if (!invitation) out.calls++;
    const resolution = await resolveLinkedInInvite({
      prospectId: item.prospectId,
      playName: item.playName,
      prospectLinkedinUrl: null,
      linkedIn: async (workspace, operation) => {
        // The sender check can spend the last call reserved for polling. An
        // unread poll leaves the job running under its original key.
        if (operation.kind === "wait" && !callsFit(1))
          throw new Error("No time left to poll withdrawal");
        return input.linkedIn(workspace, operation);
      },
      dryRun: false,
      mode: "sweep",
      jobDeadlineAt: budget.jobDeadlineAt(),
      ...(invitation ? { invitation } : {}),
    });
    if (resolution.state === "ended" || resolution.state === "unknown") noteHandoffCheck(item);
    if (resolution.state === "accepted") out.accepted++;
    else if (resolution.state === "result" && resolution.result.action === "completed") {
      out.stopped++;
      if (resolution.withdrewNow) out.withdrawn++;
    } else if (
      resolution.state === "result" &&
      resolution.result.action === "waiting" &&
      item.optedOut &&
      item.invite.optOutWithdrawUnconfirmed
    ) {
      ledger.updateLinkedInInviteEvent({
        id: item.invite.event.id,
        metadata: { lastWithdrawAttemptAt: new Date(nowMs).toISOString() },
      });
    }
    return resolution.state;
  };
  const listedByAccount = new Map<string, Map<string, LinkedInInvitationInfo>>();
  /** Invites the invitation stage saw: an invitation id is only known unique within its account. */
  const swept = new Set<string>();
  const sweptKey = (account: Account, item: SweepItem): string =>
    `${accountKey(account)}:${item.invite.invitationId!}`;
  const finish = async (): Promise<void> => {
    if (invitesFirst) out.pendingSends = await sweepPending();
    const next = !invitesFirst && (out.pendingSends.unreached > 0 || invitesCut) ? "1" : "";
    if (next !== (invitesFirst ? "1" : "")) ledger.setPollWatermark(INVITES_FIRST_KEY, next);
    // An invite recorded just now missed the invitation stage: left alone,
    // one to someone who opted out would stay open until the next run. Any
    // send asked counts: a record can outlast a failure in the bookkeeping after it.
    const asked = out.pendingSends.checked - out.pendingSends.unreached;
    const late = invitesFirst && asked > 0 ? pendingInvites(nowMs) : [];
    for (const { account, item } of late) {
      if (!item.optedOut || swept.has(sweptKey(account, item)) || down(account)) continue;
      const invitation = listedByAccount.get(accountKey(account))?.get(item.invite.invitationId!);
      if (invitation?.status !== "accepted" && !callsFit(2)) continue;
      if (invitation && invitation.status !== "pending") await resolveInvite(item, invitation);
      else await withdrawOptOut(account, item);
    }
    out.chatsLinked = linkInviteChats();
  };
  const timeoutMs = linkedInInviteTimeoutDays() * DAY_MS;
  const needsStatusRead = (item: SweepItem) =>
    !!item.invite.endedAt || nowMs - item.invite.invitedAtMs >= timeoutMs;

  // Pending invites, grouped by the account that sent them.
  const byAccount = new Map<string, { account: Account; items: SweepItem[] }>();
  for (const { account, item } of pendingInvites(nowMs)) {
    const key = accountKey(account);
    const group = byAccount.get(key) ?? { account, items: [] };
    group.items.push(item);
    byAccount.set(key, group);
    swept.add(sweptKey(account, item));
    if (!item.invite.endedAt) out.pending++;
  }
  const logSwept = (): void =>
    logEvent("linkedin.invitation_sweep", {
      pending: out.pending,
      calls: out.calls,
      accepted: out.accepted,
      withdrawn: out.withdrawn,
      stopped: out.stopped,
      opted_out: out.optedOut,
      chats_linked: out.chatsLinked,
    });
  if (byAccount.size === 0) {
    await finish();
    if (out.stopped > 0) logSwept();
    return out;
  }

  const saved = ledger.getPollWatermark(RESUME_KEY) ?? "";
  const [savedAccount, savedInvite, , savedHeld] = saved.split("\n");
  const groups = [...byAccount.values()];
  const found = groups.findIndex((g) => accountKey(g.account) === savedAccount);
  const first = Math.max(0, found);
  const accounts = [...groups.slice(first), ...groups.slice(0, first)];
  const retry = savedHeld ? (ledger.getPollWatermark(RETRY_KEY) ?? "") : "";
  const tail = savedHeld ? (ledger.getPollWatermark(TAIL_KEY) ?? "") : "";
  const [retryAccount, retryInvite, , retryHeld] = retry.split("\n");
  const retryIndex = retryAccount
    ? accounts.findIndex((group) => accountKey(group.account) === retryAccount)
    : -1;
  // Another account may need the whole budget for its list and first read. Stop
  // at the end of the interrupted pass rather than wrapping past the hold.
  const retryLater =
    retryIndex > 0 &&
    found >= 0 &&
    accounts[0]!.items.some((item) => item.invite.invitationId === savedInvite);
  if (retryLater) accounts.splice(0, retryIndex);
  const resumeAt = retryLater ? retry : saved;
  const [, resumeInvite = "", resumeSince = "", resumeHeld = ""] = resumeAt.split("\n");
  // A pass cut off mid-account finishes the invites it had not reached, then
  // sets the watermark of its first run: the earlier invites were read then.
  // Of those earlier invites, anyone who opted out since is withdrawn first,
  // budget permitting.
  let resumedSince: string | null = null;
  let earlier: SweepItem[] = [];
  if (found >= 0 && resumeInvite) {
    const items = accounts[0]!.items;
    const from = items.findIndex((i) => i.invite.invitationId === resumeInvite);
    if (from >= 0) {
      earlier = items.slice(0, from);
      const optOuts = earlier.filter((i) => i.optedOut);
      for (const item of optOuts) {
        item.optOutOnly = true;
        item.polledLast = !!resumeHeld;
      }
      const remaining = items.slice(from);
      accounts[0]!.items = resumeHeld ? [...remaining, ...optOuts] : [...optOuts, ...remaining];
      resumedSince = resumeSince;
    }
  }
  let cutOff = "";
  let tailCutOff = "";
  /** A failed list or individual read must not let a later cut-off displace the held invite. */
  let heldUnread = false;
  let reserveRetry = false;
  const budgetExhausted = (
    at: number,
    stage: "list" | "invite",
    reached?: { invitationId: string; since: string },
  ): void => {
    invitesCut = true;
    const key = accountKey(accounts[at]!.account);
    // A call that outlived its limit can still spend the unread invite's time:
    // until a run gets to read that invite, none makes a call ahead of it.
    const resumed = at === 0 && resumedSince !== null;
    const held =
      resumed &&
      (reserveRetry ||
        (reached?.invitationId === resumeInvite && (lookedAhead || resumeHeld !== "")));
    // Cut off before its list, a resumed pass has moved nowhere: its position stays whole.
    cutOff = reached
      ? [key, reached.invitationId, reached.since, ...(held ? ["1"] : [])].join("\n")
      : resumed
        ? resumeAt
        : key;
    logEvent(
      "linkedin.invitation_sweep.budget_exhausted",
      { accounts_left: accounts.length - at, stage, ms_left: Math.max(0, budget.timeLeft()) },
      "warn",
    );
  };
  sweep: for (const [at, { account, items }] of accounts.entries()) {
    if (budget.timeLeft() < LINKEDIN_WORKER_READ_TIMEOUT_MS) {
      budgetExhausted(at, "list");
      break;
    }
    // Free read: only what changed since the last good look at this account.
    const since = ledger.getPollWatermark(watermarkKey(account));
    const startedAt =
      at === 0 && resumedSince !== null
        ? resumedSince
        : new Date(nowMs - WATERMARK_OVERLAP_MS).toISOString();
    const changed = new Map<string, LinkedInInvitationInfo>();
    let truncated = false;
    let unread = false;
    try {
      out.calls++;
      const res = await input.linkedIn(account.workspace, {
        kind: "invitations",
        accountId: account.accountId,
        ...(since ? { changedSince: since } : {}),
        limit: INVITATIONS_PAGE,
      });
      for (const i of parseLinkedInInvitations(res)) changed.set(i.invitationId, i);
      if (invitesFirst) listedByAccount.set(accountKey(account), changed);
      // The API has no cursor: a full page may hide more changes behind it.
      const rawCount = (res as { invitations?: unknown } | null)?.invitations;
      truncated = Array.isArray(rawCount) && rawCount.length >= INVITATIONS_PAGE;
    } catch (err) {
      // Every per-invite read would fail the same way until the deadline. Only
      // opt-out withdrawals are still tried: an invite left to someone who
      // opted out could be accepted.
      listFailed.add(accountKey(account));
      for (const item of items) {
        if (!item.optedOut) noteHandoffCheck(item);
      }
      logEvent(
        "linkedin.invitation_sweep.list_failed",
        {
          message_120: ((err as Error).message ?? "").slice(0, 120),
          skipped: items.filter((i) => !i.optedOut).length,
        },
        "warn",
      );
    }

    // The watermark this pass may still set, carried by a cut-off.
    const listDown = listFailed.has(accountKey(account));
    const holding = !retryLater && at === 0 && resumedSince !== null && resumeHeld !== "";
    if (holding && listDown) heldUnread = true;
    const queue = [...items];
    if (holding && !listDown) {
      for (const prior of earlier) {
        if (prior.optedOut || !needsStatusRead(prior)) continue;
        if (changed.get(prior.invite.invitationId!)?.status !== "accepted") queue.push(prior);
      }
    }
    const retryId = retryIndex === 0 ? retryInvite : tail;
    const retryFrom =
      holding && retryId ? queue.findIndex((item) => item.invite.invitationId === retryId) : -1;
    // A failed read can leave too little for even one more invite on every run.
    // Give that reservation to the blocked invite once, without advancing the hold.
    const retryReserved = retryFrom > 0 && retryIndex === 0 && retryHeld === "1";
    const passSince = (): string => (listDown || unread ? "" : startedAt);
    // Grows while it is walked: a withdrawal to poll last is appended.
    for (const [index, item] of queue.entries()) {
      if (holding && !heldUnread && index >= items.length) break;
      const id = item.invite.invitationId!;
      if (heldUnread && index < retryFrom) continue;
      if (heldUnread && retryReserved) reserveRetry = index === retryFrom;
      const invitation = changed.get(id);
      const lastTry = Date.parse(item.invite.lastWithdrawAttemptAt ?? "");
      // They opted out: withdraw now, unless the list already shows the
      // invite answered (then it is recorded as usual below). A failed try
      // waits a day like any other.
      if (item.optedOut && (!invitation || invitation.status === "pending")) {
        if (nowMs - lastTry < DAY_MS) continue;
        if (down(account)) continue;
        const checkStatus = !invitation && !listDown && item.invite.optOutWithdrawUnconfirmed;
        const ahead = item.optOutOnly === true && !item.polledLast;
        const fits = ahead
          ? !checkStatus && resumeHeld === "" && fitsAhead()
          : callsFit(checkStatus ? 3 : 2);
        if (!fits) {
          if (ahead) {
            queue.push({ ...item, polledLast: true });
            continue;
          }
          if (item.polledLast && !reserveRetry) {
            if (heldUnread) {
              invitesCut = true;
              tailCutOff = id;
            }
            break;
          }
          budgetExhausted(at, "invite", { invitationId: id, since: passSince() });
          break sweep;
        }
        if (checkStatus) {
          out.calls++;
          const current = await fetchInvitation(input.linkedIn, item.invite, account);
          if (current && current.status !== "pending") {
            await resolveInvite(item, current);
            continue;
          }
        }
        const outcome = await withdrawOptOut(account, item, ahead);
        if (outcome === "running" && ahead) queue.push({ ...item, polledLast: true });
        continue;
      }
      if (listDown || item.optOutOnly) continue;
      if (!invitation && !needsStatusRead(item) && !truncated) continue;
      // A withdrawal that failed waits a day before the next try, unless the
      // invitation changed since. The retry reads its status first, so an
      // accept hidden past a full page is still caught then.
      if (!invitation && !item.invite.endedAt && nowMs - lastTry < DAY_MS) continue;
      // Due for a check, or the list was full: the resolver asks for that one
      // invitation (before withdrawing anything), so neither an accept past
      // the page nor one that slipped past the watermark is skipped.
      const deferred = retryReserved && index === 0 && !invitation;
      if (!deferred && !callsFit(invitation ? 2 : 3)) {
        budgetExhausted(at, "invite", { invitationId: id, since: passSince() });
        break sweep;
      }
      if (deferred || (await resolveInvite(item, invitation)) === "unknown") {
        unread = true;
        if (holding && id === resumeInvite) {
          heldUnread = true;
          reserveRetry = !deferred && !callsFit(3);
          // A persistent hold must not hide an acceptance from before the cursor.
          for (const prior of earlier) {
            const answer = changed.get(prior.invite.invitationId!);
            if (answer?.status === "accepted") await resolveInvite(prior, answer);
          }
        }
      }
    }
    // Only a list we actually read, with every invite beyond a full page read
    // one by one, moves the watermark; otherwise the same window is retried.
    if (passSince()) ledger.setPollWatermark(watermarkKey(account), startedAt);
  }
  if (heldUnread || retryLater) {
    if (heldUnread && tailCutOff !== tail) ledger.setPollWatermark(TAIL_KEY, tailCutOff);
    if (cutOff !== retry) ledger.setPollWatermark(RETRY_KEY, cutOff);
  } else if (cutOff !== saved) {
    if (tail) ledger.setPollWatermark(TAIL_KEY, "");
    if (retry) ledger.setPollWatermark(RETRY_KEY, "");
    ledger.setPollWatermark(RESUME_KEY, cutOff);
  }
  await finish();
  if (out.accepted + out.stopped + out.chatsLinked > 0) logSwept();
  return out;
}

/**
 * Records the chat each accepted invite's note landed in, in this workspace.
 * Retried every sweep, so a chat that syncs after the acceptance is still
 * found. Local reads only; a failure leaves the invites for the next sweep.
 */
function linkInviteChats(): number {
  if (!existsSync(join(sharedDir(), "linkedin-inbox.sqlite"))) return 0;
  try {
    const home = dirname(getLedger().ledgerFile());
    return linkAcceptedLinkedInInviteChats({
      write: true,
      workspaces: [{ name: currentWorkspaceName(), home }],
    }).length;
  } catch (err) {
    logEvent(
      "linkedin.invitation_sweep.link_chats_failed",
      { message_120: ((err as Error).message ?? "").slice(0, 120) },
      "warn",
    );
    return 0;
  }
}

/**
 * With `linkedin.inviteExpiryDays` set, completes every cadence whose
 * connection request has been due and unsent for longer than that, with stop
 * reason `invite_expired`: a request the invite share held back that long is
 * dropped, not sent late. Local only (one ledger statement, no LinkedIn
 * call). Unset: does nothing. Returns how many cadences it completed.
 */
export function expireUnsentLinkedInInvites(input: { now?: Date } = {}): number {
  const days = linkedInInviteExpiryDays();
  if (days === null) return 0;
  const now = input.now ?? new Date();
  const expired = getLedger().expireUnsentLinkedInInvites({
    before: new Date(now.getTime() - days * DAY_MS),
    note: `connection request still unsent ${days} days after it was due`,
  });
  if (expired.length > 0) logEvent("linkedin.invite_expiry", { expired: expired.length, days });
  return expired.length;
}
