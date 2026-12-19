import {
  DEFAULT_DRAIN_ROW_RESERVATION_USD,
  getLedger,
  hasAnySendCapacity,
  outboundSendKey,
  recoverAcceptedEmailReceipt,
  senderCredentialIssue,
  transportAccepted,
  isSendDeferred,
  withSendFence,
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
  recentTouchElsewhere,
  recordContactTouch,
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
  step0Carries,
  recordKnownConnection,
  sendLinkedInInvite,
  NO_OFFER_FLAG,
  EMAIL_MISMATCH_FLAG,
  WEAK_OFFER_FLAG,
  draftIsStale,
  queueDraftConfigKey,
  isRedraftProofFlag,
} from "@oneshot-gtm/plays";
import {
  CADENCE_REVIEW_FLAG,
  LIVE_ELSEWHERE_FLAG,
  MISSING_CREDENTIALS_PREFIX,
  UNCONFIRMED_SEND_FLAG,
} from "@oneshot-gtm/shared-types";
import { resolveQueueTargetWithOffer } from "./queue-offer.ts";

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
    | typeof LIVE_ELSEWHERE_FLAG
    | typeof FLAGGED_HOLD;
};

export const FLAGGED_HOLD = "flagged";

export interface DrainOutcome {
  drained: number;
  sent: number;
  /** Rows left approved because their send was deferred. */
  deferred: number;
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
   * offer could be written; `live-elsewhere`: another workspace's sequence
   * with them is live; `flagged`: any other send-time flag). They go back to
   * pending with their draft. `cadence-review` holds only follow-ups: the
   * intro was already sent, but its original offer and trigger are unproven.
   */
  held?: Record<string, number>;
  /**
   * Set when the install-wide daily spend ceiling (issue #481) was already
   * reached before this drain could claim any rows. The named reason
   * surfaced on trigger cards / in `doctor`. Rows stay approved untouched;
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
  function acceptedFirstTouch(row: QueueRow, email: string) {
    const prior = ledger.outboundSends.get(
      outboundSendKey({ play: row.play_name, who: email, step: 0 }),
    );
    return prior && transportAccepted(prior) ? prior : null;
  }
  /**
   * Whether the confirm sweep gave up on the address's first touch with no
   * transport on record accepting it: every send under that key is refused,
   * so drafting for it again would be paid for and thrown away each lease.
   */
  function unconfirmedFirstTouch(row: QueueRow, email: string): boolean {
    const prior = ledger.outboundSends.get(
      outboundSendKey({ play: row.play_name, who: email, step: 0 }),
    );
    return prior?.status === "not_found" && !transportAccepted(prior);
  }
  // Rows on a hand-sent channel (X DMs today; see channels.ts) never flip to
  // sent on drain: their rows stay
  // approved until the founder hand-sends and hits Mark sent. Once such a row
  // has a clean draft, later drains must leave it alone: re-dispatching would
  // pay the LLM again and stomp a draft the founder may have already copied.
  // But those rows still occupy the oldest-first claim slice, so keep claiming
  // further batches past them. Otherwise an un-hand-sent backlog the size of
  // one batch starves every newer row of drafting.
  const rows: QueueRow[] = [];
  let deferred = 0;
  for (;;) {
    const need = limit - rows.length;
    if (need <= 0) break;
    const batch = ledger.dequeueApproved({ playName: opts.playName, limit: need });
    for (const row of batch) {
      const sender = firstTouchSender(channelOf(row.channel));
      // No sender for this channel yet: leave the row approved rather than
      // letting an email play dispatch it.
      if (sender === "unavailable") continue;
      if (sender === "manual" && hasCleanDraft(row)) continue;
      // The row an accepted intro was sent from settles first: its step 0 carries the evidence.
      if (!opts.dryRun && sender === "api" && awaitsOwner(row)) {
        deferred++;
        continue;
      }
      // Another workspace emailed them inside the hold window: no redraft until it lapses.
      if (sender === "api" && waitingOutTouchElsewhere(row)) {
        const email = !opts.dryRun && channelOf(row.channel) === "email" && queueEmail(row);
        if (!email || !acceptedFirstTouch(row, email)) continue;
      }
      if (batch.length === need && !opts.dryRun && channelOf(row.channel) === "email") {
        const email = queueEmail(row);
        if (email && senderCredentialIssue(email) && !acceptedFirstTouch(row, email)) {
          deferred++;
          continue;
        }
      }
      rows.push(row);
    }
    if (batch.length < need) break;
  }
  const outcome: DrainOutcome = { drained: 0, sent: 0, deferred, errors: [] };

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

  if (rows.length === 0) return outcome;

  // Install-wide daily spend ceiling (issue #481): a drain is an AUTOMATED
  // paid path (whether fired by the button, `find drain`, or a cron-driven
  // `--once`), so it's bound by the same ceiling as finder trigger runs.
  // Reserved for the whole claimed batch up front. A conservative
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
  let reservation = tryReserveDailySpend(rows.length * DEFAULT_DRAIN_ROW_RESERVATION_USD);
  if (!reservation.granted) {
    const rowCost = DEFAULT_DRAIN_ROW_RESERVATION_USD;
    const remainingUsd = reservation.status.remainingUsd ?? 0;
    // Subtract a tiny epsilon before flooring so a remainingUsd that's an
    // exact multiple of rowCost doesn't round up into a batch cost that
    // would land AT the ceiling: reserveSpendIfUnderCeiling's own check is
    // strict (`>=` refuses), so the affordable batch must cost strictly
    // less than remainingUsd, not merely no more than it.
    const affordableRows = Math.max(0, Math.floor((remainingUsd - 1e-9) / rowCost));
    if (affordableRows > 0 && affordableRows < rows.length) {
      rows.length = affordableRows;
      reservation = tryReserveDailySpend(rows.length * rowCost);
    }
    if (!reservation.granted) {
      return { ...outcome, haltedReason: reservation.reason };
    }
  }

  try {
    let dispatchStopped = false;
    for (const row of rows) {
      let accepted: (DrainDraft & { email: string; prior: OutboundSend }) | undefined;
      let unconfirmed = false;
      if (!opts.dryRun && channelOf(row.channel) === "email") {
        const email = queueEmail(row);
        const prior = email && acceptedFirstTouch(row, email);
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
        } else if (!dispatchStopped && (!hasAnySendCapacity() || senderCredentialIssue(email))) {
          outcome.deferred++;
          continue;
        } else if (!dispatchStopped && email && unconfirmedFirstTouch(row, email)) {
          // Only where the play would otherwise run: this decides before it drafts.
          unconfirmed = true;
        }
      }
      if (dispatchStopped && !accepted) {
        outcome.deferred++;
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
        const configKey = queueDraftConfigKey(row.play_name, row.channel);
        let draft: DrainDraft;
        try {
          // The provider is called only while this drain still holds the row's claim.
          draft =
            accepted ??
            (unconfirmed
              ? heldAsSaved(row, UNCONFIRMED_SEND_FLAG)
              : opts.dryRun
                ? await dispatchOneTarget(opts, row)
                : await withSendFence(
                    { ledger: ledger.ledgerFile(), queueId: row.id, marker: claimedAt },
                    () => dispatchOneTarget(opts, row),
                    () => stillClaimed(row.id, claimedAt),
                  ));
        } catch (err) {
          // Daily caps exhausted: leave this row (and the rest of the batch)
          // approved with their reviewed drafts intact. The 15-min drain lease
          // expires and tomorrow's drain picks them up with fresh capacity.
          // Writing the "(error)" stub here would stomp a founder-reviewed draft.
          if (isSendDeferred(err)) {
            if (!(err as Error).message.startsWith(MISSING_CREDENTIALS_PREFIX))
              dispatchStopped = true;
            outcome.deferred++;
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
              const proven = saved.subject !== undefined && sentFromRow(row, accepted.prior);
              // Only a proven row's payload and draft are the intro's evidence
              // (a notice's deadline, the draft's angle and ask).
              const fields = queueFirstTouchFields(
                row,
                payload,
                accepted.email,
                proven ? saved : {},
                proven ? "review" : "recovery",
              );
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
                if (
                  proven &&
                  step0Carries(ledger, draft.prospectId, row.play_name, receiptId, fields.metadata)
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
            const sentAt =
              prior.submittedAt ??
              (prior.checkedAt ? prior.lastAttemptAt : prior.confirmedAt) ??
              prior.lastAttemptAt;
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
    reservation.release();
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

  /** Whether another approved row provably sent the intro this row's address already has. */
  function awaitsOwner(row: QueueRow): boolean {
    const email = channelOf(row.channel) === "email" ? queueEmail(row) : null;
    const prior = email ? acceptedFirstTouch(row, email) : null;
    if (!prior || prior.queueId == null || prior.queueId === row.id) return false;
    const owner = ledger.getQueueRow(prior.queueId);
    return (
      owner?.status === "approved" &&
      owner.play_name === row.play_name &&
      sentFromRow(owner, prior) &&
      matchingDraft(owner, prior).subject !== undefined
    );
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

async function dispatchOneTarget(opts: DrainOpts, row: QueueRow): Promise<DrainDraft> {
  if (channelOf(row.channel) === "linkedin") return dispatchLinkedIn(opts, row);
  // An X row outside the amplifier play gets the generic X DM. It is sent by
  // hand (Mark sent), so the drain only drafts it.
  if (channelOf(row.channel) === "x" && row.play_name !== "x-amplify-dm") {
    const target = await resolveQueueTargetWithOffer(row);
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
  const target = await resolveQueueTargetWithOffer(row);
  const result = await play.run({
    dryRun: opts.dryRun,
    targets: [target],
    queueSource: row.source,
    queueId: row.id,
    ...(row.play_name === "community-reply" ? { spendReserved: true } : {}),
  });
  const drafted = firstDraft(result.drafted);
  // Sent as an earlier attempt's email: the row is sent, its follow-ups wait for review.
  if (drafted.sent && drafted.flags.includes(CADENCE_REVIEW_FLAG))
    return { ...drafted, hold: CADENCE_REVIEW_FLAG };
  // The send gate held it for its offer (a weak one, or none written), its
  // address (at none of their current companies) or another workspace's live
  // sequence: back to pending for the founder, or every later drain would
  // redraft and hold it again.
  if (!drafted.sent) {
    const hold = (
      [EMAIL_MISMATCH_FLAG, WEAK_OFFER_FLAG, NO_OFFER_FLAG, LIVE_ELSEWHERE_FLAG] as const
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

/** A refusal a redraft might clear: any flag but an error or the timed `contacted-elsewhere`. */
function spendsRedraft(flags: readonly string[]): boolean {
  if (flags.some(isErrorFlag)) return false;
  return flags.some((f) => f !== CONTACTED_ELSEWHERE_FLAG);
}

/**
 * Whether the accepted send went out from the row as stored now: its claim
 * names this row at this revision, which any channel, payload or draft write
 * moves and no row repeats. A claim that recorded no revision proves nothing.
 */
function sentFromRow(row: QueueRow, send: OutboundSend): boolean {
  return (
    send.queueId === row.id && send.queueRevision != null && send.queueRevision === row.revision
  );
}

/**
 * The row's saved draft under a hold decided before any drafting, back with
 * the founder: nothing is written for it, and a row with no draft gets a stub.
 */
function heldAsSaved(row: QueueRow, flag: string): DrainDraft {
  let saved: Partial<DrainDraft> = {};
  try {
    saved = (JSON.parse(row.last_draft_json ?? "{}") as Partial<DrainDraft> | null) ?? {};
  } catch {
    // An unreadable draft is replaced by the stub.
  }
  return {
    ...saved,
    subject: typeof saved.subject === "string" ? saved.subject : "(held)",
    body: typeof saved.body === "string" ? saved.body : "",
    flags: [flag],
    sent: false,
    receiptIds: [],
    needsReview: true,
    hold: FLAGGED_HOLD,
  };
}

function matchingDraft(
  row: QueueRow,
  sent: Pick<DrainDraft, "subject" | "body">,
): Partial<DrainDraft> {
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
async function dispatchLinkedIn(opts: DrainOpts, row: QueueRow): Promise<DrainDraft> {
  const target = await resolveQueueTargetWithOffer(row);
  const linkedInRow = {
    id: row.id,
    playName: row.play_name,
    payload: target && typeof target === "object" ? (target as Record<string, unknown>) : {},
    notes: row.notes,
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
  const stale = !!clean && draftIsStale(clean, queueDraftConfigKey(row.play_name, row.channel));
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
    };
  }
  return { ...base, sent: true, prospectId: sent.prospectId };
}
