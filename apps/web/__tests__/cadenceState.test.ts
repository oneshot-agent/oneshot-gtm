import {
  CADENCE_MAILBOX_CREDENTIALS_MISSING,
  CADENCE_SEND_UNCONFIRMED,
  LINKEDIN_SEND_PENDING,
  type CadenceView,
} from "@oneshot-gtm/shared-types";
import { describe, expect, it } from "vitest";
import {
  autoReasonBadge,
  awayLabel,
  cadenceStateLabel,
  isAway,
  isHeldElsewhere,
  mailWaitingRows,
  sendErrorLabel,
} from "../src/lib/cadenceState.ts";
import { cadenceKey, cadenceSelection } from "../src/lib/cadenceStop.ts";

// Issue #602: the /cadences row's second line is the sequence state, in one
// mono label. Every branch, against a fixed clock.

const now = new Date("2026-09-10T12:00:00Z");
const daysAgo = (d: number): string => new Date(now.getTime() - d * 86_400_000).toISOString();
const daysAhead = (d: number): string => new Date(now.getTime() + d * 86_400_000).toISOString();

function cadence(over: Partial<CadenceView> = {}): CadenceView {
  return {
    prospectId: 1,
    prospectEmail: "a@x.io",
    prospectName: "Ada",
    prospectCompany: "Acme",
    prospectTitle: "CTO",
    prospectLinkedinUrl: null,
    playName: "show-hn",
    status: "active",
    currentStep: 1,
    enrolledAt: daysAgo(10),
    nextDueAt: daysAhead(1),
    lastPolledAt: null,
    stopReason: null,
    stopNote: null,
    stoppedAt: null,
    replyChannel: null,
    replyAt: null,
    nextStepDraft: null,
    nextStepLabel: "value follow-up",
    nextStepIsBreakup: false,
    followupCount: 3,
    priorSteps: [{ stepIndex: 0, label: "intro", subject: "hi", body: null, sentAt: daysAgo(3) }],
    isSending: false,
    lastSendError: null,
    lastSendErrorAt: null,
    heldElsewhere: null,
    queuePayload: null,
    ...over,
  };
}

describe("cadenceStateLabel", () => {
  it("active: step, last send, next due", () => {
    expect(cadenceStateLabel(cadence(), now)).toEqual({
      text: "step 2 of 4 · sent 3d ago · next in 1d",
      tone: "muted",
    });
  });

  it("active and overdue reads in spend", () => {
    expect(cadenceStateLabel(cadence({ nextDueAt: daysAgo(2) }), now)).toEqual({
      text: "step 2 of 4 · sent 3d ago · overdue · due 2d ago",
      tone: "spend",
    });
  });

  it("active with nothing scheduled and nothing left says so; freshly enrolled shows enrolment", () => {
    expect(
      cadenceStateLabel(cadence({ nextDueAt: null, nextStepLabel: null, priorSteps: [] }), now)
        .text,
    ).toBe("step 2 of 4 · enrolled 10d ago · no steps left");
  });

  it("a send failure wins the tone", () => {
    expect(cadenceStateLabel(cadence({ lastSendError: "boom" }), now)).toEqual({
      text: "step 2 of 4 · sent 3d ago · next in 1d · send failed",
      tone: "blocked",
    });
  });

  it("a send with an unknown outcome says Sent is being checked, not that it failed", () => {
    expect(cadenceStateLabel(cadence({ lastSendError: CADENCE_SEND_UNCONFIRMED }), now)).toEqual({
      text: "step 2 of 4 · sent 3d ago · next in 1d · checking sent",
      tone: "blocked",
    });
    expect(sendErrorLabel("Job failed: Tool execution failed.")).toBe("send failed");
  });

  it("a LinkedIn send OneShot has not finished reads as pending, never as failed", () => {
    expect(cadenceStateLabel(cadence({ lastSendError: LINKEDIN_SEND_PENDING }), now)).toEqual({
      text: "step 2 of 4 · sent 3d ago · next in 1d · outcome pending",
      tone: "blocked",
    });
    expect(sendErrorLabel(LINKEDIN_SEND_PENDING)).toBe("outcome pending");
  });

  it("a follow-up waiting on mailbox credentials reads as waiting, not a generic failure", () => {
    expect(
      cadenceStateLabel(cadence({ lastSendError: CADENCE_MAILBOX_CREDENTIALS_MISSING }), now),
    ).toEqual({
      text: "step 2 of 4 · sent 3d ago · next in 1d · waiting for mailbox credentials",
      tone: "blocked",
    });
    expect(
      cadenceStateLabel(
        cadence({ nextDueAt: daysAgo(2), lastSendError: CADENCE_MAILBOX_CREDENTIALS_MISSING }),
        now,
      ),
    ).toEqual({
      text: "step 2 of 4 · sent 3d ago · waiting for mailbox credentials",
      tone: "blocked",
    });
    expect(sendErrorLabel(CADENCE_MAILBOX_CREDENTIALS_MISSING)).toBe(
      "waiting for mailbox credentials",
    );
  });

  it("sending in flight", () => {
    expect(cadenceStateLabel(cadence({ isSending: true }), now)).toEqual({
      text: "step 2 of 4 · sending…",
      tone: "receipt",
    });
  });

  it("replied, with the channel and when", () => {
    expect(
      cadenceStateLabel(
        cadence({ status: "replied", replyChannel: "linkedin", replyAt: daysAgo(2) }),
        now,
      ),
    ).toEqual({ text: "replied on linkedin · 2d ago", tone: "receipt" });
    expect(cadenceStateLabel(cadence({ status: "replied" }), now).text).toBe("replied");
  });

  it("stopped, with the reason in words", () => {
    expect(
      cadenceStateLabel(
        cadence({ status: "stopped", stopReason: "not_a_fit", stoppedAt: daysAgo(5) }),
        now,
      ),
    ).toEqual({ text: "stopped · not a fit · 5d ago", tone: "blocked" });
  });

  it("the LinkedIn steps' own end reasons, in words", () => {
    expect(
      cadenceStateLabel(
        cadence({ status: "stopped", stopReason: "invite_timeout", stoppedAt: daysAgo(1) }),
        now,
      ),
    ).toEqual({ text: "stopped · invite not accepted in time · 1d ago", tone: "blocked" });
    expect(
      cadenceStateLabel(
        cadence({ status: "completed", stopReason: "invite_expired", stoppedAt: daysAgo(2) }),
        now,
      ),
    ).toEqual({ text: "completed · invite never sent in time · 2d ago", tone: "muted" });
  });

  it("a step waiting on the invite's acceptance is never overdue", () => {
    expect(
      cadenceStateLabel(
        cadence({ nextDueAt: daysAgo(2), linkedinWaitingSince: "2026-09-01" }),
        now,
      ),
    ).toEqual({ text: "step 2 of 4 · sent 3d ago · waiting for acceptance", tone: "muted" });
  });

  it("bounced, breakup, completed, paused", () => {
    expect(cadenceStateLabel(cadence({ status: "bounced" }), now)).toEqual({
      text: "bounced · 3d ago",
      tone: "blocked",
    });
    expect(cadenceStateLabel(cadence({ status: "breakup" }), now)).toEqual({
      text: "breakup sent · 3d ago",
      tone: "spend",
    });
    expect(cadenceStateLabel(cadence({ status: "completed", currentStep: 3 }), now)).toEqual({
      text: "completed · 4 of 4 · 3d ago",
      tone: "muted",
    });
    expect(cadenceStateLabel(cadence({ status: "paused" }), now)).toEqual({
      text: "paused · step 2 of 4",
      tone: "muted",
    });
  });
});

describe("a skipped letter (#611)", () => {
  it("does not count as the last send", () => {
    const c = cadence({
      priorSteps: [
        { stepIndex: 0, label: "intro", subject: "hi", body: null, sentAt: daysAgo(3) },
        {
          stepIndex: 1,
          label: "letter skipped",
          subject: "",
          body: null,
          sentAt: daysAgo(1),
          status: "skipped",
        },
      ],
      currentStep: 2,
    });
    expect(cadenceStateLabel(c, now).text).toBe("step 3 of 4 · sent 3d ago · next in 1d");
  });
});

describe("mailWaitingRows", () => {
  it("is the active rows whose next step goes by post and nothing in flight", () => {
    const rows = [
      cadence({ prospectId: 1, nextStepChannel: "direct_mail" }),
      cadence({ prospectId: 2, nextStepChannel: "direct_mail", isSending: true }),
      cadence({ prospectId: 3, nextStepChannel: "direct_mail", status: "stopped" }),
      cadence({ prospectId: 4, nextStepChannel: "email" }),
      cadence({ prospectId: 5 }),
    ];
    expect(mailWaitingRows(rows).map((c) => c.prospectId)).toEqual([1]);
  });
});

describe("held by another workspace's touch", () => {
  const held = {
    workspace: "beta",
    playName: "accelerator-batch",
    sentAt: daysAgo(1),
    until: daysAhead(6),
  };
  const draft = { subject: "s", body: "b", flags: [], payload: {}, draftedAt: daysAgo(0) };

  it("an overdue step reads as held, with who emailed and when it can send", () => {
    const out = cadenceStateLabel(cadence({ nextDueAt: daysAgo(5), heldElsewhere: held }), now);
    expect(out.text).toMatch(
      /^step 2 of 4 · sent 3d ago · overdue · due 5d ago · held · emailed from beta 1d ago · sends after /,
    );
    expect(out.text).toContain(
      new Date(held.until).toLocaleDateString("en-US", { month: "short", day: "numeric" }),
    );
    expect(out.tone).toBe("muted");
  });

  it("an expired hold is ignored", () => {
    const expired = { ...held, until: daysAgo(1) };
    expect(isHeldElsewhere(cadence({ heldElsewhere: expired }), now.getTime())).toBe(false);
    expect(cadenceStateLabel(cadence({ heldElsewhere: expired }), now).text).not.toContain("held");
  });

  it("a held row is never in the batch's sendable set, though it can still be stopped", () => {
    const rows = [
      cadence({ prospectId: 1, nextStepDraft: draft, heldElsewhere: held }),
      cadence({ prospectId: 2, nextStepDraft: draft }),
    ];
    const keys = new Set(rows.map(cadenceKey));
    const out = cadenceSelection(rows, keys, now.getTime());
    expect(out.sendable.map((r) => r.prospectId)).toEqual([2]);
    expect(out.stoppable.map((r) => r.prospectId)).toEqual([1, 2]);
  });
});

describe("auto-reply badges", () => {
  it("an out-of-office hold reads as away until the return date, and ends with the hold", () => {
    const away = cadence({
      autoReason: "out_of_office",
      returnDate: "2026-09-14",
      heldUntil: daysAhead(6),
    });
    expect(autoReasonBadge(away, now.getTime())).toEqual({
      text: "away until Sep 14",
      tone: "neutral",
    });
    expect(cadenceStateLabel(away, now).text).toContain("away until Sep 14");
    expect(isAway(away, now.getTime())).toBe(true);

    const undated = cadence({ autoReason: "out_of_office", heldUntil: daysAhead(7) });
    expect(awayLabel(undated)).toBe("away · sends after Sep 17");

    const over = cadence({ autoReason: "out_of_office", heldUntil: daysAgo(1) });
    expect(autoReasonBadge(over, now.getTime())).toBeNull();
    expect(isAway(over, now.getTime())).toBe(false);
  });

  it("left the company and blocked read as such", () => {
    expect(autoReasonBadge(cadence({ status: "bounced", autoReason: "left_company" }))).toEqual({
      text: "left company",
      tone: "blocked",
    });
    expect(autoReasonBadge(cadence({ status: "bounced", autoReason: "blocked" }))?.text).toBe(
      "blocked",
    );
    expect(autoReasonBadge(cadence())).toBeNull();
  });
});
