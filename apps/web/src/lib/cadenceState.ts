/**
 * The /cadences row's second line (issue #602): where this person is in the
 * sequence, in one mono label: "step 2 of 4 · sent 3d ago · next in 1d",
 * "replied on linkedin · 2d ago", "stopped · not a fit · 5d ago". Pure: the
 * clock is injected so the cases are testable, and the label uppercases in
 * the row, so the text here is plain case.
 */
import {
  CADENCE_SEND_UNCONFIRMED,
  CADENCE_SEND_UNRESOLVED,
  LINKEDIN_SEND_PENDING,
  MISSING_CREDENTIALS_PREFIX,
  type CadenceEndReason,
  type CadenceHeldElsewhere,
  type CadenceSenderHold,
  TITLE_COMPANY_FLAG,
  type CadenceStopReason,
  type CadenceView,
} from "@oneshot-gtm/shared-types";
import { timeAgo } from "./cn.ts";

/**
 * Short name for a cadence's `lastSendError`: "checking sent" while a send
 * with an unknown outcome waits for the Sent-folder check (Send is refused
 * until then), "outcome pending" while LinkedIn has not finished a send
 * OneShot accepted (the LinkedIn sweep records it; Send checks it again and
 * never sends twice), "not confirmed" once those checks ran out without an
 * answer (Send never resends it). Missing credentials require reconnection,
 * not a manual retry. "held": their title named another employer by the time
 * it was sent, so it waits for a review.
 */
export function sendErrorLabel(
  lastSendError: string,
):
  | "checking sent"
  | "outcome pending"
  | "not confirmed"
  | "send failed"
  | "credentials missing"
  | "held" {
  if (lastSendError.startsWith(`held: ${TITLE_COMPANY_FLAG}`)) return "held";
  if (lastSendError.startsWith(MISSING_CREDENTIALS_PREFIX)) return "credentials missing";
  if (lastSendError === CADENCE_SEND_UNCONFIRMED) return "checking sent";
  if (lastSendError === CADENCE_SEND_UNRESOLVED) return "not confirmed";
  return lastSendError === LINKEDIN_SEND_PENDING ? "outcome pending" : "send failed";
}

/** The reasons Stop offers, as the dialog names them. */
export const STOP_REASON_LABELS: Record<CadenceStopReason, string> = {
  bad_timing: "bad timing / revisit later",
  other: "other",
  not_a_fit: "not a fit",
  do_not_contact: "do not contact",
};

/** Every stored reason a cadence ended early, the founder's and the LinkedIn steps' own. */
export const END_REASON_LABELS: Record<CadenceEndReason, string> = {
  ...STOP_REASON_LABELS,
  invite_timeout: "invite not accepted in time",
  invite_expired: "invite never sent in time",
};

export type CadenceStateTone = "muted" | "spend" | "blocked" | "receipt";

export interface CadenceState {
  text: string;
  tone: CadenceStateTone;
}

const join = (parts: Array<string | null | undefined>): string =>
  parts.filter((p): p is string => Boolean(p)).join(" · ");

export function cadenceStateLabel(c: CadenceView, now: Date): CadenceState {
  const nowMs = now.getTime();
  const ago = (iso: string): string => timeAgo(iso, nowMs);
  const total = c.followupCount + 1;
  const step = `step ${Math.min(c.currentStep + 1, total)} of ${total}`;
  // A skipped letter is history, not a send: "sent 3d ago" stays the last email.
  const lastSent = c.priorSteps.findLast((s) => s.status !== "skipped")?.sentAt ?? null;

  if (c.isSending) return { text: join([step, "sending…"]), tone: "receipt" };

  switch (c.status) {
    case "replied":
      return {
        text: join([
          `replied${c.replyChannel ? ` on ${c.replyChannel}` : ""}`,
          c.replyAt ? ago(c.replyAt) : null,
        ]),
        tone: "receipt",
      };
    case "stopped":
      return {
        text: join([
          "stopped",
          c.stopReason ? END_REASON_LABELS[c.stopReason] : "reason unavailable",
          c.stoppedAt ? ago(c.stoppedAt) : null,
        ]),
        tone: "blocked",
      };
    case "bounced":
    case "unsubscribed": {
      const at = c.stoppedAt ?? lastSent;
      return { text: join([c.status, at ? ago(at) : null]), tone: "blocked" };
    }
    case "breakup":
      return { text: join(["breakup sent", lastSent ? ago(lastSent) : null]), tone: "spend" };
    case "completed":
      // Completed without its connection request: say why instead of "4 of 4".
      if (c.stopReason === "invite_expired")
        return {
          text: join([
            "completed",
            END_REASON_LABELS.invite_expired,
            c.stoppedAt ? ago(c.stoppedAt) : null,
          ]),
          tone: "muted",
        };
      return {
        text: join(["completed", `${total} of ${total}`, lastSent ? ago(lastSent) : null]),
        tone: "muted",
      };
    case "paused":
      return { text: join(["paused", step]), tone: "muted" };
    case "active": {
      const parts: string[] = [
        step,
        lastSent ? `sent ${ago(lastSent)}` : `enrolled ${ago(c.enrolledAt)}`,
      ];
      let tone: CadenceStateTone = "muted";
      if (c.nextDueAt == null) {
        if (c.nextStepLabel == null) parts.push("no steps left");
      } else if (c.linkedinWaitingSince) {
        // Nothing to send until the invite is accepted: never "overdue".
        parts.push("waiting for acceptance");
      } else if (c.senderHold?.kind === "paused") {
        // Nothing to send until the mailbox's cap is raised: never "overdue".
        parts.push(`due ${ago(c.nextDueAt)}`);
      } else if (new Date(c.nextDueAt).getTime() <= nowMs) {
        parts.push(`overdue · due ${ago(c.nextDueAt)}`);
        tone = "spend";
      } else {
        parts.push(`next ${ago(c.nextDueAt)}`);
      }
      if (c.lastSendError) {
        parts.push(sendErrorLabel(c.lastSendError));
        tone = "blocked";
      }
      // The runner skips a held step whatever is clicked, so say so instead
      // of leaving it reading as overdue.
      if (c.heldElsewhere && new Date(c.heldElsewhere.until).getTime() > nowMs) {
        parts.push(heldLabel(c.heldElsewhere, nowMs));
        tone = "muted";
      }
      if (c.senderHold) {
        parts.push(senderHoldLabel(c.senderHold));
        tone = "muted";
      }
      // An out-of-office: the step waits until they are back.
      if (isAway(c, nowMs)) {
        parts.push(awayLabel(c));
        tone = "muted";
      }
      return { text: parts.join(" · "), tone };
    }
    default:
      return { text: c.status, tone: "muted" };
  }
}

/** "held · emailed from sdk 1d ago · sends after Oct 12". */
export function heldLabel(h: CadenceHeldElsewhere, nowMs: number): string {
  return `held · emailed from ${h.workspace} ${timeAgo(h.sentAt, nowMs)} · sends after ${shortDate(h.until)}`;
}

/** "held · mailbox paused", or "held · mailbox at today's cap". */
export function senderHoldLabel(h: CadenceSenderHold): string {
  return h.kind === "paused" ? "held · mailbox paused" : "held · mailbox at today's cap";
}

/** True while an out-of-office reply holds this cadence's next step. */
export function isAway(c: Pick<CadenceView, "heldUntil">, nowMs: number = Date.now()): boolean {
  return c.heldUntil != null && new Date(c.heldUntil).getTime() > nowMs;
}

/** "away until Nov 9", or "away · sends after Nov 11" when the reply gave no date. */
export function awayLabel(c: Pick<CadenceView, "heldUntil" | "returnDate">): string {
  if (c.returnDate) {
    // A calendar date, not an instant: format it in UTC so no zone shifts the day.
    const day = new Date(`${c.returnDate}T12:00:00Z`).toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
    });
    return `away until ${day}`;
  }
  return c.heldUntil ? `away · sends after ${shortDate(c.heldUntil)}` : "away";
}

/** The badge an automatic reply or a policy bounce put on a cadence; null when none. */
export function autoReasonBadge(
  c: Pick<CadenceView, "autoReason" | "heldUntil" | "returnDate">,
  nowMs: number = Date.now(),
): { text: string; tone: "neutral" | "blocked" } | null {
  switch (c.autoReason) {
    case "left_company":
      return { text: "left company", tone: "blocked" };
    case "blocked":
      return { text: "blocked", tone: "blocked" };
    case "out_of_office":
      return isAway(c, nowMs) ? { text: awayLabel(c), tone: "neutral" } : null;
    default:
      return null;
  }
}

/** True while another workspace's touch holds this cadence's next send. */
export function isHeldElsewhere(c: CadenceView, nowMs: number = Date.now()): boolean {
  return c.heldElsewhere != null && new Date(c.heldElsewhere.until).getTime() > nowMs;
}

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/**
 * The cadences waiting on a letter (issue #611): active, next step goes by
 * post, nothing in flight. The bulk skip takes all waiting letters directly;
 * email batches exclude these rows even when selected for batch stopping.
 */
export function mailWaitingRows(list: ReadonlyArray<CadenceView>): CadenceView[] {
  return list.filter(
    (c) => c.status === "active" && c.nextStepChannel === "direct_mail" && !c.isSending,
  );
}
