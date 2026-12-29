import {
  DEFAULT_DRAIN_ROW_RESERVATION_USD,
  acceptedSendTime,
  getLedger,
  hasAnySendCapacity,
  outboundSendKey,
  pinnedSenderHold,
  recoverAcceptedEmailReceipt,
  senderCredentialIssue,
  transportAccepted,
  senderHoldOf,
  isSendDeferred,
  logEvent,
  withSendFence,
  audiencesOf,
  loadConfig,
  isLinkedInSendPending,
  tryReserveDailySpend,
  type LinkedInGuardReason,
  type OutboundSend,
  type ProspectRecord,
  type QueueRow,
  channelOf,
  CONTACTED_ELSEWHERE_FLAG,
  currentWorkspaceName,
  firstTouchSender,
  liveCadenceElsewhere,
  recentTouchElsewhere,
  recordContactTouch,
  titleCompanyHold,
} from "@oneshot-gtm/core";
import {
  type DraftedRow,
  draftLinkedInNote,
  draftXDm,
  enrollInCadence,
  firstTouchContext,
  getSequence,
  type LinkedInNoteDraft,
  isSupportedPlay,
  knownConnection,
  knownConnectionDraft,
  linkedInProfileOf,
  type LinkedInSender,
  offerCandidatesOf,
  offerOf,
  PLAYS,
  queueFirstTouchFields,
  recordEmailFirstTouch,
  recordKnownConnection,
  sendLinkedInInvite,
  NO_OFFER_FLAG,
  EMAIL_MISMATCH_FLAG,
  WEAK_OFFER_FLAG,
  draftIsStale,
  queueRowDraftKey,
  isRedraftProofFlag,
} from "@oneshot-gtm/plays";
import {
  CADENCE_REVIEW_FLAG,
  CADENCE_SEND_UNRESOLVED,
  COMPANY_UNREAD_FLAG,
  LIVE_ELSEWHERE_FLAG,
  MISSING_CREDENTIALS_PREFIX,
  SKIPPED_COUNTRY_FLAG,
  TITLE_COMPANY_FLAG,
} from "@oneshot-gtm/shared-types";
import {
  companyReadPending,
  companyUnread,
  researchRefusedRows,
  resolveQueueTargetWithOffer,
} from "./queue-offer.ts";

export interface DrainOpts {
  playName: string;
  limit?: number;
  dryRun: boolean;
  /**
   * How to reach OneShot for LinkedIn rows (channels.ts): the connected
   * account and a caller that runs as the workspace owning it. Absent or null
   * → LinkedIn rows are drafted and flagged, never sent.
   */
  linkedIn?: LinkedInSender | null;
}

/** A drafted row, plus the prospect a send already recorded. */
type DrainDraft = DraftedRow & {
  prospectId?: number;
  /** The row could not go out as is: back to pending with its flags, for the founder. */
  needsReview?: boolean;
  /** The LinkedIn invite guard refused this row: counted per reason in `DrainOutcome.skipped`. */
  guard?: LinkedInGuardReason;
  /** The send or its follow-ups need founder review. */
  hold?:
    | typeof CADENCE_REVIEW_FLAG
    | typeof WEAK_OFFER_FLAG
    | typeof NO_OFFER_FLAG
    | typeof EMAIL_MISMATCH_FLAG
    | typeof TITLE_COMPANY_FLAG
    | typeof LIVE_ELSEWHERE_FLAG
    | typeof SKIPPED_COUNTRY_FLAG
    | typeof COMPANY_UNREAD_FLAG
    | typeof FLAGGED_HOLD;
};

export const FLAGGED_HOLD = "flagged";

export interface DrainOutcome {
  drained: number;
  sent: number;
  /** Rows left approved because their send was deferred. */
  deferred: number;
  /**
   * Why, by reason: the row's own mailbox is paused or at its cap, or no
   * sender has capacity. Absent when none were deferred.
   */
  deferredReasons?: Record<string, number>;
  errors: Array<{ id: number; message: string }>;
  /**
   * Rows the LinkedIn invite guard refused, by reason (`not-a-person`,
   * `already-invited`, ...). They go back to pending with the reason as a
   * flag: never sent, never dropped. Absent when none were refused.
   */
  skipped?: Record<string, number>;
  /**
   * Holds for the founder, by hold code (`weak-offer`: the
   * active offer was rated a weak fit and nobody approved it; `no-offer`: no
   * offer could be written; `title-company-conflict`: their title names
   * another employer than the company; `live-elsewhere`: another workspace's sequence
   * with them is live; `company-unread`: their company could not be read and
   * the workspace writes no first email without it; `flagged`: any other send-time flag). They go back to
   * pending with their draft. `cadence-review` holds only follow-ups: the
   * intro was already sent, but its provenance is unproven or another cadence is live.
   */
  held?: Record<string, number>;
  /**
   * Set when the install-wide daily spend ceiling (issue #481) was already
   * reached before any paid dispatch. Already accepted sends still settle.
   * Rows needing paid work stay approved untouched;
   * a manual `/queue` send-draft or mark-sent for an individual row still
   * works, only this BATCH drain path is bound by the ceiling.
   */
  haltedReason?: string;
}

/**
 * Pull approved rows for a play from target_queue, run them through the
 * existing motion play one target at a time, persist the draft for every row
 * (sent OR lint-held OR per-target error), then flip status to `sent` only
 * for the rows whose draft actually shipped. Per-target dispatch isolates
 * SDK throws (e.g. JobTimeoutError on agent.email()) so one bad target
 * can't kill the rest of the batch.
 */
export async function drainQueue(opts: DrainOpts): Promise<DrainOutcome> {
  const ledger = getLedger();
  const limit = opts.limit ?? 50;
  function firstTouchSend(row: QueueRow, email: string) {
    return ledger.outboundSends.get(outboundSendKey({ play: row.play_name, who: email, step: 0 }));
  }
  function acceptedFirstTouch(row: QueueRow, email: string) {
    const prior = firstTouchSend(row, email);
    return prior && transportAccepted(prior) ? prior : null;
  }
  // Rows on a hand-sent channel (X DMs today; see channels.ts) never flip to
  // sent on drain: their rows stay
  // approved until the founder hand-sends and hits Mark sent. Once such a row
  // has a clean draft, later drains must leave it alone: re-dispatching would
  // pay the LLM again and stomp a draft the founder may have already copied.
  // But those rows still occupy the oldest-first claim slice, so keep claiming
  // further batches past them. Otherwise an un-hand-sent backlog the size of
  // one batch starves every newer row of drafting.
  let rows: QueueRow[] = [];
  const recoveries = new Map<number, OutboundSend>();
  const unconfirmed: number[] = [];
  let deferred = 0;
  const deferredReasons: Record<string, number> = {};
  const noteDeferral = (reason: string): void => {
    deferredReasons[reason] = (deferredReasons[reason] ?? 0) + 1;
  };
  const shares = audiencesOf(loadConfig()).map((a) => ({ audience: a.id, share: a.share ?? 1 }));
  for (;;) {
    const need = limit - rows.length;
    if (need <= 0) break;
    const batch = ledger.dequeueApproved({ playName: opts.playName, limit: need, shares });
    for (const row of batch) {
      // A first call is made and logged on the Calls page: nothing to draft or send.
      if (channelOf(row.channel) === "call") continue;
      const sender = firstTouchSender(channelOf(row.channel));
      // No sender for this channel yet: leave the row approved rather than
      // letting an email play dispatch it.
      if (sender === "unavailable") continue;
      if (sender === "manual" && hasCleanDraft(row)) continue;
      const email = !opts.dryRun && channelOf(row.channel) === "email" && queueEmail(row);
      const prior = email && acceptedFirstTouch(row, email);
      if (prior) {
        recoveries.set(row.id, prior);
      } else {
        // A first touch the sweep could not confirm is never resent or counted as sent:
        // skip it undrafted, so it costs no draft and pauses no other row.
        if (email && firstTouchSend(row, email)?.status === "not_found") {
          unconfirmed.push(row.id);
          continue;
        }
        if (sender === "api" && waitingOutTouchElsewhere(row)) continue;
        const waits =
          batch.length === need && email
            ? (senderCredentialIssue(email) ?? pinnedSenderHold(email)?.reason)
            : null;
        if (waits) {
          deferred++;
          noteDeferral(waits);
          continue;
        }
      }
      rows.push(row);
    }
    if (batch.length < need) break;
  }
  const outcome: DrainOutcome = { drained: 0, sent: 0, deferred, errors: [] };
  if (deferred > 0) outcome.deferredReasons = deferredReasons;
  const defer = (reason: string): void => {
    outcome.deferred++;
    noteDeferral(reason);
    outcome.deferredReasons = deferredReasons;
  };

  // Global precondition: the play must exist. Validate after initializing outcome
  // but before checking whether rows are empty, so an unknown play adds an error
  // to the outcome (exit 1 when the CLI sees it) instead of returning an empty
  // outcome (exit 2 under --fail-on-empty), regardless of queue state.
  // Prospect facts stay on the queue row; sender edges are refreshed from
  // its originating trigger immediately before generation.
  if (!isSupportedPlay(opts.playName)) {
    outcome.errors.push({ id: -1, message: `drain: unsupported play '${opts.playName}'` });
    return outcome;
  }

  for (const id of unconfirmed) outcome.errors.push({ id, message: CADENCE_SEND_UNRESOLVED });
  if (rows.length === 0) return outcome;

  // Checked before a row is drafted: one that can't send today costs nothing.
  function senderIssue(email: string | null): string | null {
    if ((!email || !ledger.getSenderAssignment(email)) && !hasAnySendCapacity())
      return "no sender has capacity left today";
    return senderCredentialIssue(email) ?? pinnedSenderHold(email)?.reason ?? null;
  }
  rows = rows.filter((row) => {
    if (opts.dryRun || recoveries.has(row.id) || channelOf(row.channel) !== "email") return true;
    const issue = senderIssue(queueEmail(row));
    if (issue) defer(issue);
    return !issue;
  });

  // Install-wide daily spend ceiling (issue #481): a drain is an AUTOMATED
  // paid path (whether fired by the button, `find drain`, or a cron-driven
  // `--once`), so it's bound by the same ceiling as finder trigger runs.
  // Reserved for paid dispatch only, never for receipt recovery. A conservative
  // worst-case per row, and released once every row's actual spend has
  // posted to `receipts`. When refused, the claimed rows are left approved
  // untouched (dequeueApproved's lease self-expires) so the next drain
  // (today with headroom, or tomorrow after the reset) picks them up.
  //
  // A refusal at the FULL batch size doesn't mean zero headroom, though:
  // it only means the whole batch's worst-case cost doesn't fit. Size the
  // batch down to what remainingUsd actually allows and retry once before
  // giving up outright, so e.g. a $10 ceiling with $0 spent and 10 rows at
  // $2/row (a $20 ask) still dispatches the four rows that fit under the
  // ceiling instead of none. The retry is still one atomic
  // reserveSpendIfUnderCeiling call. This only changes how large a batch
  // we ask it to reserve, never how the reservation itself is checked.
  const paidCount = rows.length - recoveries.size;
  let reservation = paidCount
    ? tryReserveDailySpend(paidCount * DEFAULT_DRAIN_ROW_RESERVATION_USD)
    : null;
  if (reservation && !reservation.granted) {
    const rowCost = DEFAULT_DRAIN_ROW_RESERVATION_USD;
    const remainingUsd = reservation.status.remainingUsd ?? 0;
    // Subtract a tiny epsilon before flooring so a remainingUsd that's an
    // exact multiple of rowCost doesn't round up into a batch cost that
    // would land AT the ceiling: reserveSpendIfUnderCeiling's own check is
    // strict (`>=` refuses), so the affordable batch must cost strictly
    // less than remainingUsd, not merely no more than it.
    const affordableRows = Math.max(0, Math.floor((remainingUsd - 1e-9) / rowCost));
    if (affordableRows > 0 && affordableRows < paidCount) {
      reservation = tryReserveDailySpend(affordableRows * rowCost);
    }
    if (!reservation.granted) outcome.haltedReason = reservation.reason;
    let remaining = reservation.granted ? affordableRows : 0;
    rows = rows.filter((row) => recoveries.has(row.id) || remaining-- > 0);
  }

  let researchRunning: Promise<unknown> | null = null;
  let researchTried: ReadonlySet<number> = new Set();
  try {
    if (!opts.dryRun) {
      const emails = rows.filter(
        (row) => !recoveries.has(row.id) && channelOf(row.channel) === "email",
      );
      const researched = await researchRefusedRows(emails);
      researchRunning = researched.running;
      researchTried = researched.tried;
      const byId = new Map(researched.rows.map((row) => [row.id, row]));
      rows = rows.map((row) => byId.get(row.id) ?? row);
    }
    let dispatchStopped: string | null = null;
    for (const row of rows) {
      let accepted: (DrainDraft & { email: string; prior: OutboundSend }) | undefined;
      if (!opts.dryRun && channelOf(row.channel) === "email") {
        const email = queueEmail(row);
        const prior = recoveries.get(row.id) ?? (email && acceptedFirstTouch(row, email));
        if (email && prior) {
          accepted = {
            email: email.trim(),
            prior,
            subject: prior.subject,
            body: prior.body,
            flags: [],
            sent: true,
            receiptIds: prior.receiptId == null ? [] : [prior.receiptId],
          };
        } else if (!dispatchStopped && outcome.drained > 0) {
          const issue = senderIssue(email);
          if (issue) {
            defer(issue);
            continue;
          }
        }
      }
      if (dispatchStopped && !accepted) {
        defer(dispatchStopped);
        continue;
      }
      const unread = !accepted && channelOf(row.channel) === "email" && companyUnread(row);
      if (unread && !opts.dryRun && companyReadPending(row)) {
        defer("their company is still being read");
        continue;
      }
      // The batch was read up to a lease ago: a row moved, rejected or sent
      // since is skipped. The sending marker, claimed only while the row is
      // still approved and unsent, keeps a move from reserving it until the
      // send settles (`reserveQueueMove` refuses a marked row).
      const claimedAt = new Date().toISOString();
      if (!opts.dryRun) {
        let claimed: boolean;
        try {
          claimed = claimRow(row, claimedAt);
        } catch (err) {
          outcome.errors.push({
            id: row.id,
            message: ((err as Error).message ?? "claim failed").slice(0, 200),
          });
          continue;
        }
        if (!claimed) continue;
      }
      outcome.drained++;
      try {
        // Read before the row is drafted: a setup saved meanwhile leaves it stale.
        const configKey = queueRowDraftKey(row);
        let draft: DrainDraft;
        try {
          // The provider is called only while this drain still holds the row's claim.
          draft =
            accepted ??
            (unread
              ? unreadDraft(row)
              : opts.dryRun
                ? await dispatchOneTarget(opts, row)
                : await withSendFence(
                    { ledger: ledger.ledgerFile(), queueId: row.id, marker: claimedAt },
                    () => {
                      // A title hold stops the send after its draft: no research for it either.
                      const held = !!titleCompanyHold(JSON.parse(row.payload_json));
                      return dispatchOneTarget(opts, row, held || researchTried.has(row.id));
                    },
                    () => stillClaimed(row.id, claimedAt),
                  ));
        } catch (err) {
          // Daily caps exhausted: leave this row (and the rest of the batch)
          // approved with their reviewed drafts intact. The 15-min drain lease
          // expires and tomorrow's drain picks them up with fresh capacity.
          // Writing the "(error)" stub here would stomp a founder-reviewed draft.
          if (isSendDeferred(err)) {
            // One mailbox missing credentials, paused or full holds only the
            // people pinned to it; anything else stops the batch.
            const reason = (err as Error).message;
            if (!reason.startsWith(MISSING_CREDENTIALS_PREFIX) && !senderHoldOf(err)?.identityId)
              dispatchStopped = reason;
            defer(reason);
            continue;
          }
          const msg = ((err as Error).message ?? "play failed").slice(0, 200);
          // An invite OneShot accepted and had not finished: its reviewed draft
          // stays and the row stays approved. The LinkedIn sweep records the
          // outcome; a later drain checks the same job and never invites twice.
          if (isLinkedInSendPending(err)) {
            outcome.errors.push({ id: row.id, message: msg });
            continue;
          }
          draft = {
            subject: "(error)",
            body: "",
            flags: [`error: ${msg}`],
            sent: false,
            receiptIds: [],
          };
          outcome.errors.push({ id: row.id, message: msg });
        }

        try {
          const persist = (): boolean => {
            // A dry run holds no claim: never overwrite a draft saved since its read.
            if (!draft.sent) {
              const current = opts.dryRun
                ? ledger.getQueueRow(row.id)?.last_draft_json === row.last_draft_json
                : stillClaimed(row.id, claimedAt);
              if (!current) return false;
            }
            if (accepted) {
              const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
              const saved = matchingDraft(row, accepted);
              const fields = queueFirstTouchFields(row, payload, accepted.email, saved, "recovery");
              const intro = { playName: row.play_name, to: accepted.email, draft, ...fields };
              const receiptId =
                accepted.receiptIds[0] ??
                recoverAcceptedEmailReceipt(
                  accepted.prior.key,
                  accepted.email,
                  firstTouchContext(intro),
                );
              draft.receiptIds = [receiptId];
              draft.prospectId = recordEmailFirstTouch(
                ledger,
                intro,
                receiptId,
                accepted.prior.submittedAt,
              );
              if (
                !ledger.getCadence(draft.prospectId, row.play_name) &&
                getSequence(row.play_name)?.steps.length
              ) {
                const live = liveCadenceElsewhere({
                  email: accepted.email,
                  linkedinUrl: fields.prospectMeta.linkedin_url ?? null,
                });
                if (
                  !live &&
                  accepted.prior.queueId === row.id &&
                  accepted.prior.queueRevision != null &&
                  accepted.prior.queueRevision === row.revision &&
                  accepted.prior.queueSource === row.source &&
                  saved.subject !== undefined
                ) {
                  const offer = offerOf(payload);
                  enrollInCadence({
                    prospectId: draft.prospectId,
                    playName: row.play_name,
                    queueSource: row.source,
                    queueId: row.id,
                    ...(offer ? { offer, offerCandidates: offerCandidatesOf(payload) } : {}),
                  });
                } else {
                  draft.hold = CADENCE_REVIEW_FLAG;
                  draft.flags.push(CADENCE_REVIEW_FLAG);
                  if (live) draft.flags.push(LIVE_ELSEWHERE_FLAG);
                }
              }
            }
            ledger.setQueueDraft({
              id: row.id,
              draft: {
                subject: draft.subject,
                body: draft.body,
                flags: draft.flags,
                sent: draft.sent,
                receiptIds: draft.receiptIds,
                dryRun: opts.dryRun,
                ...(draft.enrichmentFailed ? { enrichmentFailed: true } : {}),
                ...(draft.angle ? { angle: draft.angle } : {}),
                ...(draft.voiceKey ? { voiceKey: draft.voiceKey } : {}),
                ...(draft.learningKey ? { learningKey: draft.learningKey } : {}),
                ...(draft.formatKey ? { formatKey: draft.formatKey } : {}),
                ...(draft.askKey ? { askKey: draft.askKey } : {}),
                ...(draft.evidenceClause !== undefined
                  ? { evidenceClause: draft.evidenceClause }
                  : {}),
                ...(draft.writer ? { writer: draft.writer } : {}),
                ...(draft.knownConnection ? { knownConnection: draft.knownConnection } : {}),
                // An unsent draft carries the config it was written under.
                ...(!draft.sent ? { configKey } : {}),
                // Only a live refusal sets the marker; any later unsent draft keeps it.
                ...(!draft.sent &&
                (heldByLiveDrain(row) || (!opts.dryRun && spendsRedraft(draft.flags)))
                  ? { drainHeld: true }
                  : {}),
              },
              // Drain sends are unattended: the founder approved the row, never
              // this draft: recorded as `auto_sent`, apart from reviewed sends.
              sentBy: "machine",
            });
            if (draft.needsReview && !draft.sent && !opts.dryRun) {
              // Leaving it approved would re-draft or re-send the same refused
              // note on every drain; pending keeps the flags in front of the founder.
              // Only while this drain's claim holds: a later drain may own the row now.
              ledger.setQueueStatus({
                id: row.id,
                status: "pending",
                decidedBy: "machine",
                sendingMarker: claimedAt,
              });
            }
            if (draft.sent && !opts.dryRun) {
              ledger.setQueueStatus({ id: row.id, status: "sent" });
              const prospectId = draft.prospectId ?? backfillProspectId(row);
              if (prospectId != null) {
                try {
                  ledger.setQueueProspectId(row.id, prospectId);
                } catch {
                  // best-effort backfill. A schema mismatch shouldn't break the drain
                }
              }
            }
            if (draft.hold && !opts.dryRun) {
              outcome.held = {
                ...outcome.held,
                [draft.hold]: (outcome.held?.[draft.hold] ?? 0) + 1,
              };
            }
            if (draft.guard && !opts.dryRun) {
              outcome.skipped = {
                ...outcome.skipped,
                [draft.guard]: (outcome.skipped?.[draft.guard] ?? 0) + 1,
              };
            }
            return true;
          };
          const kept = draft.sent && !accepted ? persist() : ledger.inTransaction(persist);
          if (!kept) {
            outcome.errors.push({
              id: row.id,
              message: opts.dryRun
                ? "the row's draft changed during this dry run; its draft was not kept"
                : "another sender took the row over; this drain's draft was not kept",
            });
            continue;
          }
          if (accepted) {
            const prior = accepted.prior;
            const sentAt = acceptedSendTime(prior);
            if (sentAt) recordContactTouch(prior.recipient, row.play_name, sentAt);
          }
          if (draft.sent && !opts.dryRun) outcome.sent++;
        } catch (err) {
          outcome.errors.push({
            id: row.id,
            message: ((err as Error).message ?? "persist failed").slice(0, 200),
          });
        }
      } finally {
        // A sent row's marker went with its `sent` write; any other is released.
        // A release that fails leaves the marker to go stale, never to be bypassed.
        if (!opts.dryRun) {
          try {
            ledger.clearQueueSendingMarker(row.id, claimedAt);
          } catch (err) {
            outcome.errors.push({
              id: row.id,
              message: ((err as Error).message ?? "release failed").slice(0, 200),
            });
          }
        }
      }
    }
  } finally {
    // A read that outlived the wait may still be charged: its spend stays reserved.
    if (reservation?.granted) {
      const { release } = reservation;
      if (researchRunning) {
        researchRunning
          .finally(() => release())
          .catch((err: unknown) =>
            logEvent(
              "error.swallowed",
              {
                kind: "drain-reservation-release",
                message_120: ((err as Error).message ?? "").slice(0, 120),
              },
              "warn",
            ),
          );
      } else release();
    }
  }

  if (opts.dryRun)
    outcome.sent = rows.filter((row) => firstTouchSender(channelOf(row.channel)) === "api").length; // would-be-sent (no actual send in dryRun)

  return outcome;

  /**
   * Claim the row's sending marker, and keep it only while the row is the one
   * the batch read: dispatch routes and drafts from that read.
   */
  function claimRow(row: QueueRow, claimedAt: string): boolean {
    if (
      !ledger.claimQueueSendingMarker({
        id: row.id,
        startedAtIso: claimedAt,
        staleCutoffIso: new Date(Date.now() - DRAIN_SEND_MARKER_MS).toISOString(),
      })
    )
      return false;
    let fresh: QueueRow | null;
    try {
      fresh = ledger.getQueueRow(row.id);
    } catch (err) {
      ledger.clearQueueSendingMarker(row.id, claimedAt);
      throw err;
    }
    if (
      fresh &&
      fresh.send_started_at === claimedAt &&
      (fresh.revision ?? null) === (row.revision ?? null) &&
      fresh.channel === row.channel
    )
      return true;
    // Only this drain's own claim is released: one another sender took since is theirs.
    ledger.clearQueueSendingMarker(row.id, claimedAt);
    return false;
  }

  /** Whether the row still carries this drain's claim. */
  function stillClaimed(id: number, claimedAt: string): boolean {
    return ledger.getQueueRow(id)?.send_started_at === claimedAt;
  }
}

/**
 * A drain's sending marker older than this is a crashed drain's: the drain's
 * own claim lease, so a live send keeps its row for as long as the lease would.
 */
const DRAIN_SEND_MARKER_MS = 15 * 60 * 1000;

async function dispatchOneTarget(
  opts: DrainOpts,
  row: QueueRow,
  noResearch = opts.dryRun,
): Promise<DrainDraft> {
  if (channelOf(row.channel) === "linkedin") return dispatchLinkedIn(opts, row, noResearch);
  // An X row outside the amplifier play gets the generic X DM. It is sent by
  // hand (Mark sent), so the drain only drafts it.
  if (channelOf(row.channel) === "x" && row.play_name !== "x-amplify-dm") {
    const target = await resolveQueueTargetWithOffer(row, { noResearch });
    const dm = await draftXDm({
      id: row.id,
      playName: row.play_name,
      payload: target && typeof target === "object" ? (target as Record<string, unknown>) : {},
      notes: row.notes,
    });
    return {
      ...dm,
      sent: false,
      receiptIds: [],
      ...(dm.flags.some((flag) => flag.startsWith("influencer:")) ? { needsReview: true } : {}),
      ...(dm.voiceKey ? { voiceKey: dm.voiceKey } : {}),
    };
  }
  if (
    (row.channel === "reddit" || row.channel === "hacker-news") &&
    row.play_name !== "community-reply"
  )
    throw new Error("Public replies require the community-reply play");
  const play = PLAYS[opts.playName];
  if (!play) throw new Error(`drain: unsupported play '${opts.playName}'`);
  const target = await resolveQueueTargetWithOffer(row, { noResearch });
  const result = await play.run({
    dryRun: opts.dryRun,
    targets: [target],
    queueSource: row.source,
    queueId: row.id,
    ...(row.play_name === "community-reply" ? { spendReserved: true } : {}),
  });
  const drafted = firstDraft(result.drafted);
  // The send gate held it for its offer (a weak one, or none written), its
  // address (at none of their current companies), their title (at another
  // employer) or another workspace's live
  // sequence: back to pending for the founder, or every later drain would
  // redraft and hold it again.
  if (!drafted.sent) {
    const hold = (
      [
        EMAIL_MISMATCH_FLAG,
        TITLE_COMPANY_FLAG,
        WEAK_OFFER_FLAG,
        NO_OFFER_FLAG,
        LIVE_ELSEWHERE_FLAG,
        SKIPPED_COUNTRY_FLAG,
      ] as const
    ).find((f) => drafted.flags.includes(f));
    if (hold) return { ...drafted, needsReview: true, hold };
    // Left approved, every later lease would pay for a redraft the same check stops.
    if (!opts.dryRun && heldForReview(row, drafted.flags))
      return { ...drafted, needsReview: true, hold: FLAGGED_HOLD };
  }
  return drafted;
}

/**
 * A copy flag gets one redraft; an error draft stays approved to be retried;
 * `contacted-elsewhere` alone stays approved and waits (`waitingOutTouchElsewhere`).
 */
function heldForReview(row: QueueRow, flags: readonly string[]): boolean {
  if (firstTouchSender(channelOf(row.channel)) !== "api") return false;
  if (!spendsRedraft(flags)) return false;
  return flags.some(isRedraftProofFlag) || heldByLiveDrain(row);
}

/** A refusal a redraft might clear: any flag but an error, `company-unread` (nothing was written) or the timed `contacted-elsewhere`. */
function spendsRedraft(flags: readonly string[]): boolean {
  if (flags.some(isErrorFlag)) return false;
  return flags.some((f) => f !== CONTACTED_ELSEWHERE_FLAG && f !== COMPANY_UNREAD_FLAG);
}

/** The row's own draft, if it has one, held because its company was never read. */
function unreadDraft(row: QueueRow): DrainDraft {
  // The title hold is why such a row was not read, and what the founder must settle.
  const hold = titleCompanyHold(JSON.parse(row.payload_json))
    ? TITLE_COMPANY_FLAG
    : COMPANY_UNREAD_FLAG;
  let saved: Partial<DrainDraft> = {};
  try {
    saved = JSON.parse(row.last_draft_json ?? "{}") as DrainDraft;
  } catch {
    saved = {};
  }
  return {
    subject: saved.subject ?? "",
    body: saved.body ?? "",
    flags: [hold],
    sent: false,
    receiptIds: [],
    needsReview: true,
    hold,
  };
}

function matchingDraft(row: QueueRow, sent: DrainDraft): Partial<DrainDraft> {
  if (!row.last_draft_json) return {};
  try {
    const saved = JSON.parse(row.last_draft_json) as DrainDraft;
    return saved.subject === sent.subject && saved.body === sent.body ? saved : {};
  } catch {
    return {};
  }
}

function queueEmail(row: QueueRow): string | null {
  try {
    const payload = JSON.parse(row.payload_json) as { email?: unknown; founderEmail?: unknown };
    return (
      [payload.email, payload.founderEmail].find(
        (value): value is string => typeof value === "string" && value.trim() !== "",
      ) ?? null
    );
  } catch {
    return null;
  }
}

/** The saved draft was held for another workspace's touch, and that touch is still inside its window. */
function waitingOutTouchElsewhere(row: QueueRow): boolean {
  if (!row.last_draft_json) return false;
  try {
    const draft = JSON.parse(row.last_draft_json) as { flags?: unknown; sent?: unknown };
    if (draft.sent === true || !Array.isArray(draft.flags)) return false;
    if (!draft.flags.includes(CONTACTED_ELSEWHERE_FLAG)) return false;
    const email = queueEmail(row);
    return email !== null && recentTouchElsewhere(email) !== null;
  } catch {
    return false;
  }
}

function isErrorFlag(flag: unknown): boolean {
  return typeof flag === "string" && flag.startsWith("error:");
}

/** Previews and dry runs also save flagged drafts; only a live drain's refusal spends the redraft. */
export function heldByLiveDrain(row: Pick<QueueRow, "last_draft_json">): boolean {
  if (!row.last_draft_json) return false;
  try {
    return (JSON.parse(row.last_draft_json) as { drainHeld?: unknown }).drainHeld === true;
  } catch {
    return false;
  }
}

function firstDraft(drafted: DraftedRow[]): DraftedRow {
  const d = drafted[0];
  if (!d) throw new Error("play returned no draft for this target");
  return d;
}

/**
 * Map drafted-results back to queue-row IDs by position. Plays return one
 * draft per input target (in order), so drafted[i] always corresponds to
 * rows[i]. We only flip a row to `sent` when its draft actually sent (or in
 * dry-run, when we'd have sent it). The earlier `.filter().map((_, i) => rows[i])`
 * pattern was wrong: after filtering, the index no longer maps to the
 * original row, so partial sends marked the wrong rows as sent.
 */
export function idsForSentDrafts(
  drafted: Array<{ sent: boolean }>,
  rows: QueueRow[],
  dryRun: boolean,
): number[] {
  const ids: number[] = [];
  for (let i = 0; i < drafted.length; i++) {
    const draft = drafted[i];
    const row = rows[i];
    if (!draft || !row) continue;
    if (draft.sent || dryRun) ids.push(row.id);
  }
  return ids;
}

/** A persisted draft with a body and no error flag: reviewed or reviewable as-is. */
function hasCleanDraft(row: QueueRow): boolean {
  if (!row.last_draft_json) return false;
  try {
    const d = JSON.parse(row.last_draft_json) as { body?: unknown; flags?: unknown };
    const body = typeof d.body === "string" ? d.body : "";
    const flags = Array.isArray(d.flags) ? (d.flags as unknown[]) : [];
    return (
      body.trim() !== "" && !flags.some((f) => typeof f === "string" && f.startsWith("error:"))
    );
  } catch {
    return false;
  }
}

/**
 * Resolve the prospect a queued row's send created, by email.
 *
 * Exported because `/api/run` persists sent rows through its own path
 * (`persistDraftsToQueue`) and never linked them: sent queue rows carried a
 * NULL `prospect_id`, which quietly broke every join from a queued target
 * back to the person.
 */
export function backfillProspectId(row: QueueRow | null): number | null {
  if (!row) return null;
  try {
    const payload = JSON.parse(row.payload_json) as { email?: string; founderEmail?: string };
    const email = payload.email ?? payload.founderEmail;
    if (!email) return null;
    const ledger = getLedger();
    const p = ledger.findProspectByEmail(email);
    return p ? p.id : null;
  } catch {
    return null;
  }
}

export type { ProspectRecord };

/**
 * A LinkedIn row: the connection-request note instead of the play's email.
 * A clean note already on the row (reviewed on /queue) is sent as it stands;
 * otherwise one is drafted, and sent only when nothing flagged it. Someone a
 * recent profile read shows as already connected gets no note and no request:
 * the row is recorded as a known connection and the first message comes up on
 * /cadences.
 */
async function dispatchLinkedIn(
  opts: DrainOpts,
  row: QueueRow,
  noResearch: boolean,
): Promise<DrainDraft> {
  const target = await resolveQueueTargetWithOffer(row, { noResearch });
  const linkedInRow = {
    id: row.id,
    playName: row.play_name,
    payload: target && typeof target === "object" ? (target as Record<string, unknown>) : {},
    notes: row.notes,
    ...(row.country ? { country: row.country } : {}),
    ...(row.country_source ? { countrySource: row.country_source } : {}),
  };
  const connection = knownConnection(linkedInProfileOf(linkedInRow.payload));
  if (connection) {
    const base: DrainDraft = { ...knownConnectionDraft(connection), sent: false, receiptIds: [] };
    if (opts.dryRun) return base;
    if (!opts.linkedIn) {
      return {
        ...base,
        flags: ["linkedin-not-connected: connect LinkedIn with invite permission on /setup"],
        needsReview: true,
      };
    }
    const out = recordKnownConnection({
      row: linkedInRow,
      connection,
      sender: opts.linkedIn,
      workspace: currentWorkspaceName(),
    });
    if (!out.sent) {
      return {
        ...base,
        flags: out.flags,
        needsReview: true,
        ...(out.guard ? { guard: out.guard } : {}),
        ...(out.flags.includes(TITLE_COMPANY_FLAG) ? { hold: TITLE_COMPANY_FLAG } : {}),
      };
    }
    return { ...base, sent: true, prospectId: out.prospectId };
  }
  // Reviewed means clean: a saved note still carrying any flag is redrafted.
  const saved = hasCleanDraft(row)
    ? (JSON.parse(row.last_draft_json!) as {
        subject?: string;
        body: string;
        flags?: unknown;
        evidenceClause?: unknown;
        knownConnection?: unknown;
        writer?: unknown;
      })
    : null;
  // A known-connection row whose read no longer says so was never reviewed as
  // a note: the note drafted now waits for review.
  const wasConnection = saved?.knownConnection != null;
  // A reviewed note written under an older setup is drafted again, and the
  // new one waits for review: the founder read the old one, not this.
  const clean =
    saved && !wasConnection && (!Array.isArray(saved.flags) || saved.flags.length === 0)
      ? saved
      : null;
  const stale = !!clean && draftIsStale(clean, queueRowDraftKey(row));
  const reviewed = stale ? null : clean;
  const note: LinkedInNoteDraft = reviewed
    ? {
        subject: reviewed.subject ?? "LinkedIn invite",
        body: reviewed.body,
        flags: [],
        voiceKey: null,
        ...(typeof reviewed.evidenceClause === "boolean"
          ? { evidenceClause: reviewed.evidenceClause }
          : {}),
        ...(reviewed.writer === "template" || reviewed.writer === "model"
          ? { writer: reviewed.writer }
          : {}),
      }
    : await draftLinkedInNote(linkedInRow);
  const base: DrainDraft = {
    subject: note.subject,
    body: note.body,
    flags: note.flags,
    sent: false,
    receiptIds: [],
    ...(note.voiceKey ? { voiceKey: note.voiceKey } : {}),
    ...(note.learningKey ? { learningKey: note.learningKey } : {}),
    ...(note.evidenceClause !== undefined ? { evidenceClause: note.evidenceClause } : {}),
    ...(note.writer ? { writer: note.writer } : {}),
  };
  if (opts.dryRun) return base;
  if (wasConnection || stale) return { ...base, needsReview: true };
  if (note.flags.length > 0) {
    // A row with no usable LinkedIn profile is the guard's `invalid-profile`:
    // count it per reason like every other refusal (X, GitHub and company
    // URLs land here before the sender is ever reached).
    const noProfile = note.flags.some((f) => f.startsWith("no-linkedin"));
    return { ...base, needsReview: true, ...(noProfile ? { guard: "invalid-profile" } : {}) };
  }
  if (!opts.linkedIn) {
    return {
      ...base,
      flags: ["linkedin-not-connected: connect LinkedIn with invite permission on /setup"],
      needsReview: true,
    };
  }
  const sent = await sendLinkedInInvite({
    row: linkedInRow,
    note: note.body,
    sender: opts.linkedIn,
    workspace: currentWorkspaceName(),
    evidenceClause: note.evidenceClause,
  });
  if (!sent.sent) {
    return {
      ...base,
      flags: sent.flags,
      needsReview: true,
      ...(sent.guard ? { guard: sent.guard } : {}),
      ...(sent.flags.includes(TITLE_COMPANY_FLAG) ? { hold: TITLE_COMPANY_FLAG } : {}),
    };
  }
  return { ...base, sent: true, prospectId: sent.prospectId };
}
