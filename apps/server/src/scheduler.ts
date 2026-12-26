import { expireLearningProposals } from "./learning-expiry.ts";
import { refreshOutcomeLearning } from "./outcome-learning.ts";
import { refreshReplyLearning } from "./reply-learning.ts";
import { refreshIcpProposal } from "./icp-proposals.ts";
import { refreshOfferLearning } from "./offer-learning.ts";
import { resumeLinkedInBackfills } from "./linkedin-backfill.ts";
import { fillLinkedInAttendees, refreshLinkedInInbox } from "./linkedin-sync.ts";
import { labelLinkedInReplies } from "./linkedin-intent.ts";
import { predraftReplies } from "./reply-predraft.ts";
import { startLoopLagMonitor } from "./loop-lag.ts";
import {
  demoMode,
  getLedger,
  loadConfig,
  runDeliveryChecks,
  runOutboundConfirmations,
  resolveIdentities,
  logEvent,
  type TelemetryOutcome,
  postDailySendSummaryIfDue,
  reconcilePaymentHolds,
  refreshPendingDirectMail,
  withDeadline,
} from "@oneshot-gtm/core";
import {
  nextSleepMs,
  runDueTriggers,
  runPendingRetries,
  sweepCodeAnswers,
  sweepInFlightNewsfeeds,
  sweepLiveProfiles,
  type TriggerRunOutcome,
} from "@oneshot-gtm/find";
import {
  backfillMailAddresses,
  pollCalendarMeetings,
  pollInboxBounces,
  pollInboxReplies,
  retryUntriagedReplies,
  sweepBridgedCalls,
  sweepLinkedInInvitations,
  expireUnsentLinkedInInvites,
  LINKEDIN_INVITE_SWEEP_BUDGET_MS,
  LINKEDIN_INVITE_SWEEP_DEADLINE_MS,
} from "@oneshot-gtm/plays";
import { callLinkedIn } from "./linkedin-client.ts";
import { reportServerExecution } from "./telemetry.ts";

/**
 * Count thrown errors and halted finder runs as telemetry errors.
 */
export function triggerOutcome(o: TriggerRunOutcome): TelemetryOutcome {
  return o.error || o.result?.halted ? "error" : "ok";
}

/**
 * Background scheduler: polls registered triggers on their interval and fires
 * due ones inside the dashboard server process. Safety: per-trigger atomic
 * claim (in `runDueTriggers`) prevents double-spend when a manual run races a
 * tick; tick-level try/catch backs off 60s so one throw can't kill the loop;
 * runs orphaned by process exit are reconciled by the cold-boot sweep. The
 * tick also polls inbox replies and bounces (both non-spending); tick cadence
 * is clamped to REPLY_POLL_MAX so they surface within minutes.
 */
export interface SchedulerHandle {
  stop(): void;
}

const FIRST_TICK_DELAY_MS = 5_000;
const ERROR_BACKOFF_MS = 60_000;
const REPLY_POLL_MAX_MS = 5 * 60_000;
/**
 * Bounces are swept far less often than replies: the sweep re-reads a 30-day
 * DSN window, so reply-cadence polling would re-parse the same data for
 * nothing, while replies are time-sensitive (cadence might send again).
 */
const BOUNCE_POLL_INTERVAL_MS = 30 * 60_000;
/**
 * Calendar polls use the bounce sweep cadence; meetings are less time-sensitive than replies.
 */
const CALENDAR_POLL_INTERVAL_MS = 10 * 60_000;
/**
 * Live LinkedIn profile reads for rows the post-finder hook did not reach,
 * and the 14-day refresh for people in a cadence. Hourly: a read through the
 * connected account takes seconds (the platform spaces them), the reads are
 * capped per day inside the read path, and a sweep runs its rows one at a
 * time, inside a deadline shorter than the interval.
 */
const LIVE_PROFILE_SWEEP_INTERVAL_MS = 60 * 60_000;
const LIVE_PROFILE_SWEEP_DEADLINE_MS = 45 * 60_000;
/** Recent posts for people in a running cadence: billed per capture, so a few times a day. */
const NEWSFEED_SWEEP_INTERVAL_MS = 4 * 60 * 60_000;
/**
 * LinkedIn invitation statuses: a free read per account, so it runs often
 * enough that an accept shows on /cadences within the hour. It records
 * acceptances and withdraws timed-out invites; it never sends a message.
 */
const LINKEDIN_INVITE_SWEEP_INTERVAL_MS = 30 * 60_000;
/** The in-flight newsfeed sweep rides the live-profile interval; 25 calls at ~5-12 s fit easily. */
const NEWSFEED_SWEEP_DEADLINE_MS = 15 * 60_000;
/** Sent-folder delivery checks: every few minutes, a bounded batch of read-only mailbox searches. */
const DELIVERY_SWEEP_INTERVAL_MS = 5 * 60_000;
const DELIVERY_SWEEP_DEADLINE_MS = 2 * 60_000;
/**
 * Code answers: daily, re-hash the files behind approved and pending answers
 * at the source repo's current commit, so an answer whose code changed
 * leaves the brief. Free when the commit has not moved; inert without a
 * connected repo.
 */
const CODE_ANSWER_SWEEP_INTERVAL_MS = 24 * 60 * 60_000;
const CODE_ANSWER_SWEEP_DEADLINE_MS = 10 * 60_000;
/**
 * Bridged calls whose tab closed: read their state, then their recording,
 * transcript and suggested outcome. A few provider reads per call, at most
 * one paid completion per finished transcript; idle with calls off or no
 * provider keys.
 */
const CALL_SWEEP_INTERVAL_MS = 2 * 60_000;
const CALL_SWEEP_DEADLINE_MS = 2 * 60_000;
/**
 * Reply options drafted ahead (reply-predraft.ts): a few conversations a run,
 * one at a time, detached from the tick because one draft can take a minute.
 */
const REPLY_PREDRAFT_INTERVAL_MS = 5 * 60_000;
/** Payment holds: a few read-only OneShot lookups per run, one hold at a time. */
const PAYMENT_RECONCILE_INTERVAL_MS = 15 * 60_000;
const PAYMENT_RECONCILE_BATCH = 5;
/** Untriaged-reply retry: a bounded batch every 15 min, so a reply that keeps failing can't cost a paid call per tick. */
const REPLY_INTENT_RETRY_INTERVAL_MS = 15 * 60_000;

export function startScheduler(): SchedulerHandle {
  // Demo mode idles: firing triggers would hit placeholder credentials and
  // overwrite the seeded last_run_summary / last_polled_at values.
  if (demoMode()) {
    logEvent("demo.scheduler_idle");
    return { stop: () => {} };
  }

  const backfillTimer = setInterval(() => {
    void resumeLinkedInBackfills().catch(() => {});
  }, 15_000);
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bootAt = Date.now();
  // 0 = never polled, so the first tick always sweeps bounces and replies.
  let lastBouncePollAt = 0;
  // Stagger non-urgent periodic sweeps off the first boot tick so opening the
  // dashboard right after server start doesn't contend with a 12-job stampede
  // on the single Bun event loop. Each still fires within 15–85s of boot.
  let lastIntentRetryAt = bootAt - REPLY_INTENT_RETRY_INTERVAL_MS + 35_000;
  // 0 = never run, so replies waiting at boot are drafted on the first tick.
  let lastPredraftAt = 0;
  let mailBackfillRunning = false;
  // One LinkedIn labelling batch at a time: a slow classifier must not stack
  // batches that each claim and pay for the next messages.
  let linkedInIntentRunning = false;
  let lastPaymentReconcileAt = bootAt - PAYMENT_RECONCILE_INTERVAL_MS + 15_000;
  let paymentReconcileRunning = false;
  // Preserve the last sweep result across throttled ticks. Resetting it to true
  // could watermark a day whose bounce sweep is still incomplete.
  let bouncePollClean = true;
  // Preserve reply-poll cleanliness too: partial replies must defer the daily watermark.
  let replyPollClean = true;
  // 0 = never swept, so the first tick after boot catches up right away.
  let lastLiveProfileSweepAt = 0;
  let lastNewsfeedSweepAt = 0;
  let lastCalendarPollAt = bootAt - CALENDAR_POLL_INTERVAL_MS + 40_000;
  // Calendar failures must not block the daily send summary: they do not affect
  // send-side event completeness. Keep their poll state separate.
  let calendarPollClean = true;
  let lastDeliverySweepAt = bootAt - DELIVERY_SWEEP_INTERVAL_MS + 45_000;
  // 0 = never swept, so the first tick reads invitation statuses right away.
  let lastLinkedInInviteSweepAt = 0;
  let lastCodeAnswerSweepAt = bootAt - CODE_ANSWER_SWEEP_INTERVAL_MS + 85_000;
  // 0 = never swept, so the first tick finishes calls left over from before a restart.
  let lastCallSweepAt = 0;
  // Marks each step of the tick for the stall log (loop-lag.ts). A detached
  // job keeps running after the tick moves on, so its stall is charged to
  // the step that was marked when the loop blocked.
  const lag = startLoopLagMonitor();

  const tick = async (): Promise<void> => {
    if (cancelled) return;
    // Retire proposals nobody will decide before the refresh can add more.
    lag.step("learning-expiry");
    try {
      expireLearningProposals();
    } catch {
      logEvent("scheduler.learning_expiry.failed", {}, "warn");
    }
    if (
      !paymentReconcileRunning &&
      Date.now() - lastPaymentReconcileAt >= PAYMENT_RECONCILE_INTERVAL_MS
    ) {
      lastPaymentReconcileAt = Date.now();
      paymentReconcileRunning = true;
      lag.step("payment-reconcile");
      void Promise.resolve()
        .then(() => reconcilePaymentHolds({ write: true, limit: PAYMENT_RECONCILE_BATCH }))
        .catch((e) =>
          logEvent(
            "scheduler.payment_reconcile.failed",
            { message_120: String(e instanceof Error ? e.message : e).slice(0, 120) },
            "warn",
          ),
        )
        .finally(() => {
          paymentReconcileRunning = false;
        });
    }
    lag.step("reply-learning");
    void refreshReplyLearning().catch(() =>
      logEvent("scheduler.reply_learning.failed", {}, "warn"),
    );
    // Reply-backed angle suggestions: no model call, at most once a day.
    lag.step("outcome-learning");
    try {
      refreshOutcomeLearning();
    } catch {
      logEvent("scheduler.outcome_learning.failed", {}, "warn");
    }
    lag.step("icp-proposal");
    void refreshIcpProposal().catch(() => logEvent("scheduler.icp_proposal.failed", {}, "warn"));
    lag.step("offer-learning");
    void refreshOfferLearning().catch(() =>
      logEvent("scheduler.offer_learning.failed", {}, "warn"),
    );
    lag.step("linkedin-inbox");
    void Promise.resolve()
      .then(() => refreshLinkedInInbox())
      .then(() => fillLinkedInAttendees())
      .catch((e) => logEvent("scheduler.linkedin.failed", { message: String(e) }, "warn"));
    // Labels what the inbox already holds; a message the refresh above is
    // still capturing is labelled next tick, and delivery carries the label.
    if (!linkedInIntentRunning) {
      linkedInIntentRunning = true;
      lag.step("linkedin-intent");
      void labelLinkedInReplies()
        .catch((e) => logEvent("scheduler.linkedin_intent.failed", { message: String(e) }, "warn"))
        .finally(() => {
          linkedInIntentRunning = false;
        });
    }
    try {
      if (!mailBackfillRunning) {
        mailBackfillRunning = true;
        lag.step("mail-backfill");
        void backfillMailAddresses()
          .catch((e) => logEvent("mail.backfill.failed", { message: String(e) }, "warn"))
          .finally(() => {
            mailBackfillRunning = false;
          });
      }
      // Reply detection is isolated: an inbox outage must not skip trigger
      // scheduling (or vice-versa), and it never sends, so it can't double-spend.
      let repliesDetected = 0;
      let autoRepliesSkipped = 0;
      lag.step("reply-poll");
      try {
        const replyPoll = await pollInboxReplies();
        repliesDetected = replyPoll.repliesDetected;
        autoRepliesSkipped = replyPoll.autoRepliesSkipped;
        replyPollClean = replyPoll.clean;
      } catch (err) {
        replyPollClean = false;
        logEvent(
          "scheduler.reply_poll.failed",
          { message_120: ((err as Error).message ?? "").slice(0, 120) },
          "warn",
        );
      }
      // Draft replies that newly need one, so Replies opens with options
      // ready. Detached: it spends under the daily reservation and keeps
      // one run going at a time on its own.
      if (Date.now() - lastPredraftAt >= REPLY_PREDRAFT_INTERVAL_MS) {
        lastPredraftAt = Date.now();
        lag.step("reply-predraft");
        void predraftReplies().catch((e) =>
          logEvent(
            "scheduler.reply_predraft.failed",
            { message_120: String(e instanceof Error ? e.message : e).slice(0, 120) },
            "warn",
          ),
        );
      }
      // Replies the live poll can no longer reach (a failed label released
      // after its poll window, or history older than the classifier). Isolated
      // like the poll; bounded per tick; never sends.
      // Throttled: a reply that keeps failing must not cost a paid call per tick.
      if (Date.now() - lastIntentRetryAt >= REPLY_INTENT_RETRY_INTERVAL_MS) {
        lastIntentRetryAt = Date.now();
        lag.step("reply-intent-retry");
        try {
          const retried = await retryUntriagedReplies({ limit: 25 });
          if (retried.checked > 0) logEvent("scheduler.reply_intent_retry", retried);
        } catch (err) {
          logEvent(
            "scheduler.reply_intent_retry.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
      }
      let mailRefreshed = 0,
        mailRefreshFailed = 0;
      lag.step("direct-mail");
      try {
        const mail = await refreshPendingDirectMail();
        mailRefreshed = mail.refreshed;
        mailRefreshFailed = mail.failed;
      } catch (err) {
        logEvent(
          "scheduler.direct_mail_refresh.failed",
          { message_120: String(err instanceof Error ? err.message : err).slice(0, 120) },
          "warn",
        );
      }
      // Bounce detection, isolated like the reply poll; non-spending.
      let bouncesRecorded = 0;
      // Force a sweep at UTC rollover before the daily summary stamps yesterday.
      // Otherwise the throttle could leave pre-midnight bounces unrecorded,
      // permanently excluding them from the already-watermarked day.
      const dayRolledOver =
        lastBouncePollAt > 0 &&
        new Date(lastBouncePollAt).toISOString().slice(0, 10) !==
          new Date().toISOString().slice(0, 10);
      const bounceInterval = resolveIdentities(loadConfig()).some((i) => i.provider === "smartlead")
        ? 60_000
        : BOUNCE_POLL_INTERVAL_MS;
      if (Date.now() - lastBouncePollAt >= bounceInterval || dayRolledOver) {
        // Stamped before the await, not after: a slow or failing sweep must not
        // let ticks queue up behind it and then all fire at once.
        lastBouncePollAt = Date.now();
        lag.step("bounce-poll");
        try {
          const bouncePoll = await pollInboxBounces();
          bouncesRecorded = bouncePoll.recorded;
          bouncePollClean = bouncePoll.clean;
        } catch (err) {
          bouncePollClean = false;
          logEvent(
            "scheduler.bounce_poll.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
      }
      lag.step("triggers");
      const outcomes = await runDueTriggers();
      const fired = outcomes.filter((o) => o.fired).length;
      // Telemetry per fired trigger: detached, must not delay the tick.
      for (const o of outcomes) {
        if (!o.fired) continue;
        void reportServerExecution(`server.trigger.${o.name}`, {
          outcome: triggerOutcome(o),
          durationMs: o.duration_ms ?? 0,
          flags: ["scheduled"],
        });
      }
      // Drain outage-deferred candidates (time-windowed finders) now the
      // backend may be healthy again. Isolated like the reply poll: its
      // failure must not skip trigger scheduling.
      lag.step("pending-retries");
      try {
        await runPendingRetries();
      } catch (err) {
        logEvent(
          "scheduler.pending_retry.failed",
          { message_120: ((err as Error).message ?? "").slice(0, 120) },
          "warn",
        );
      }
      // Live-profile sweep: rows with a LinkedIn seed and no live read yet,
      // approved first, then people in a cadence due a re-read. Spends
      // (~$0.01 a row) under the read path's daily cap; idle with no account
      // or verified session to read with. Isolated like the others and
      // stamped before the await so a slow sweep never queues ticks up.
      let liveProfilesRead = 0;
      if (Date.now() - lastLiveProfileSweepAt >= LIVE_PROFILE_SWEEP_INTERVAL_MS) {
        lastLiveProfileSweepAt = Date.now();
        lag.step("live-profile-sweep");
        try {
          // The sweep stops itself at the deadline (no new row, no write);
          // withDeadline is the backstop for a row already in flight.
          const sweep = await withDeadline(
            sweepLiveProfiles({ deadlineAt: Date.now() + LIVE_PROFILE_SWEEP_DEADLINE_MS }),
            LIVE_PROFILE_SWEEP_DEADLINE_MS + 5 * 60_000,
            "live profile sweep",
          );
          liveProfilesRead = sweep.read;
        } catch (err) {
          logEvent(
            "scheduler.live_profile_sweep.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
      }
      // Recent posts for prospects in a running cadence whose cached posts
      // are missing or expired. Its own interval and guard; needs no LinkedIn
      // session, so it runs even when the read sweep idles.
      if (Date.now() - lastNewsfeedSweepAt >= NEWSFEED_SWEEP_INTERVAL_MS) {
        lastNewsfeedSweepAt = Date.now();
        lag.step("newsfeed-sweep");
        try {
          await withDeadline(
            sweepInFlightNewsfeeds({ deadlineAt: Date.now() + NEWSFEED_SWEEP_DEADLINE_MS }),
            NEWSFEED_SWEEP_DEADLINE_MS + 3 * 60_000,
            "in-flight newsfeed sweep",
          );
        } catch (err) {
          logEvent(
            "scheduler.newsfeed_sweep.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
      }
      // LinkedIn invitation statuses: record accepts, withdraw invites past
      // their timeout or of someone who opted out. Free reads plus a
      // withdrawal; never drafts, never sends a message (the first message
      // waits on /cadences for review). Isolated and stamped before the await
      // like the sweeps around it. First, with `linkedin.inviteExpiryDays`
      // set, a local pass completes cadences whose connection request stayed
      // due and unsent past it.
      if (Date.now() - lastLinkedInInviteSweepAt >= LINKEDIN_INVITE_SWEEP_INTERVAL_MS) {
        lastLinkedInInviteSweepAt = Date.now();
        lag.step("linkedin-invite-expiry");
        try {
          expireUnsentLinkedInInvites();
        } catch (err) {
          logEvent(
            "scheduler.linkedin_invite_expiry.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
        lag.step("linkedin-invite-sweep");
        try {
          await withDeadline(
            sweepLinkedInInvitations({
              linkedIn: callLinkedIn,
              deadlineMs: LINKEDIN_INVITE_SWEEP_BUDGET_MS,
            }),
            LINKEDIN_INVITE_SWEEP_DEADLINE_MS,
            "linkedin invitation sweep",
          );
        } catch (err) {
          logEvent(
            "scheduler.linkedin_invite_sweep.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
      }
      // Calendar polling is a free read outside the spend-gated trigger registry.
      // Isolate failures so they cannot skip scheduling or replies; the poller
      // handles deadlines and idles in demo mode or without a calendar identity.
      let meetingsIngested = 0;
      if (Date.now() - lastCalendarPollAt >= CALENDAR_POLL_INTERVAL_MS) {
        lastCalendarPollAt = Date.now();
        lag.step("calendar-poll");
        try {
          const calendarPoll = await withDeadline(pollCalendarMeetings(), 60_000, "calendar poll");
          meetingsIngested = calendarPoll.meetingsIngested;
          calendarPollClean = calendarPoll.clean;
        } catch (err) {
          calendarPollClean = false;
          logEvent(
            "scheduler.calendar_poll.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
      }
      // Delivery checks, read-only and bounded per tick; isolated so a mailbox
      // outage cannot skip the daily summary. Keyed sends (outbound_sends) are
      // confirmed or settled against Sent first; the copy count then audits
      // the unkeyed Smartlead/Gmail receipts that remain.
      if (Date.now() - lastDeliverySweepAt >= DELIVERY_SWEEP_INTERVAL_MS) {
        lastDeliverySweepAt = Date.now();
        lag.step("delivery-sweep");
        try {
          await withDeadline(
            runOutboundConfirmations({
              outbound: getLedger().outboundSends,
              delivery: getLedger().sendDelivery,
              deadlineAt: Date.now() + DELIVERY_SWEEP_DEADLINE_MS,
            }),
            DELIVERY_SWEEP_DEADLINE_MS + 60_000,
            "outbound confirm sweep",
          );
        } catch (err) {
          logEvent(
            "scheduler.outbound_confirm.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
        try {
          await withDeadline(
            runDeliveryChecks({
              store: getLedger().sendDelivery,
              deadlineAt: Date.now() + DELIVERY_SWEEP_DEADLINE_MS,
            }),
            DELIVERY_SWEEP_DEADLINE_MS + 60_000,
            "delivery check sweep",
          );
        } catch (err) {
          logEvent(
            "scheduler.delivery_sweep.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
      }
      // Code-answer staleness. Isolated and stamped before the await like
      // the sweeps above; the sweep itself never throws.
      if (Date.now() - lastCodeAnswerSweepAt >= CODE_ANSWER_SWEEP_INTERVAL_MS) {
        lastCodeAnswerSweepAt = Date.now();
        lag.step("code-answer-sweep");
        try {
          await withDeadline(
            sweepCodeAnswers(),
            CODE_ANSWER_SWEEP_DEADLINE_MS,
            "code answer sweep",
          );
        } catch (err) {
          logEvent(
            "scheduler.code_answer_sweep.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
      }
      // Bridged calls left unfinished by a closed tab. Isolated and stamped
      // before the await like the sweeps above.
      if (Date.now() - lastCallSweepAt >= CALL_SWEEP_INTERVAL_MS) {
        lastCallSweepAt = Date.now();
        lag.step("call-sweep");
        try {
          await withDeadline(sweepBridgedCalls(), CALL_SWEEP_DEADLINE_MS, "bridged call sweep");
        } catch (err) {
          logEvent(
            "scheduler.call_sweep.failed",
            { message_120: ((err as Error).message ?? "").slice(0, 120) },
            "warn",
          );
        }
      }
      // Post once per completed UTC day when Slack is configured. Both pollers
      // must be clean: bounce totals include sweep events and auto-permanent
      // bounces from replies. Stamping a partial day would permanently omit events.
      lag.step("daily-summary");
      try {
        await postDailySendSummaryIfDue(new Date(), {
          sweepClean: bouncePollClean && replyPollClean,
        });
      } catch (err) {
        logEvent(
          "scheduler.daily_summary.failed",
          { message_120: ((err as Error).message ?? "").slice(0, 120) },
          "warn",
        );
      }
      lag.step("idle");
      logEvent("scheduler.tick.done", {
        fired,
        repliesDetected,
        autoRepliesSkipped,
        bouncesRecorded,
        mailRefreshed,
        mailRefreshFailed,
        meetingsIngested,
        calendarPollClean,
        liveProfilesRead,
        source: "server",
      });
      if (cancelled) return;
      const replyInterval = resolveIdentities(loadConfig()).some((i) => i.provider === "smartlead")
        ? 60_000
        : REPLY_POLL_MAX_MS;
      const sleepMs = Math.min(nextSleepMs(outcomes), replyInterval);
      timer = setTimeout(() => void tick(), sleepMs);
    } catch (err) {
      lag.step("idle");
      logEvent(
        "scheduler.tick.failed",
        { message_120: ((err as Error).message ?? "").slice(0, 120) },
        "error",
      );
      if (!cancelled) timer = setTimeout(() => void tick(), ERROR_BACKOFF_MS);
    }
  };

  // bin.ts awaits cold-boot sweeps (including lock retries) before starting
  // HTTP and this scheduler. This short delay is not the cleanup barrier.
  timer = setTimeout(() => void tick(), FIRST_TICK_DELAY_MS);

  return {
    stop(): void {
      clearInterval(backfillTimer);
      lag.stop();
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
