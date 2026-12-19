import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CADENCE_SEND_UNCONFIRMED, CADENCE_SEND_UNRESOLVED } from "@oneshot-gtm/shared-types";
import type { SendEmailInput } from "@oneshot-gtm/core";
import { Ledger } from "../../core/src/ledger.ts";

// The influencer sequence (#1110): one follow-up five days after the first
// email, as a reply in its thread, repeating the ask that email made. Nothing
// after it. Real ledger, stubbed model.

const GOAL = "We carry one goal for your own project, and you post only if you like the result.";
const PAID = "What are your rates for a sponsored post, and do you have a slot open?";
const INTRO_SUBJECT = "your scheduling thread";
const SMTP_ID = "<intro-0001@mail.alpha.example>";

let ledger: Ledger;
let asks: { goal?: string; paid?: string } = { goal: GOAL, paid: PAID };
let followUpBody = "";
/** Workspace settings beyond the play's own, merged over the base config. */
let workspace: Record<string, unknown> = {};
const inputs: string[] = [];
const sends: SendEmailInput[] = [];
/** What the send does once it has routed a sender: null sends. */
let sendRefusal: Error | null = null;
let beforeRefusal: (() => void) | null = null;
let capacity = true;
let afterAcceptance: ((input: SendEmailInput, receiptId: number) => Promise<void>) | null = null;
let afterReplay: (() => Promise<void>) | null = null;

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    loadConfig: () => ({
      founderName: "Founder",
      productOneLiner: "a scheduling tool for clinics",
      cadenceOverrides: null,
      influencerAsks: asks,
      influencerAskMode: "split",
      ...workspace,
    }),
    hasAnySendCapacity: () => capacity,
    recentTouchElsewhere: () => null,
    listInbox: async () => ({ emails: [], has_more: false }),
    listBounces: async () => ({ bounces: [], failedSources: [] }),
    sendEmail: async (input: SendEmailInput) => {
      const prior = input.idempotencyKey ? ledger.outboundSends.get(input.idempotencyKey) : null;
      if (prior && ["submitted", "confirmed", "not_found"].includes(prior.status)) {
        await afterReplay?.();
        return {
          receiptId: prior.receiptId!,
          result: { status: "sent", cost: 0 },
          subject: prior.subject,
        };
      }
      if (sendRefusal) {
        beforeRefusal?.();
        throw sendRefusal;
      }
      sends.push(input);
      const receiptId = ledger.recordReceipt({
        playName: "influencer",
        callType: "email.send",
        signedReceipt: { provider: "test" },
      });
      await afterAcceptance?.(input, receiptId);
      return { receiptId, result: { status: "sent", cost: 0 }, subject: input.subject };
    },
  };
});
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    complete: async (input: { messages: Array<{ content: string }> }) => {
      inputs.push(input.messages[1]!.content);
      return { content: JSON.stringify({ subject: "one more time", body: followUpBody }) };
    },
  };
});

const { ThreadUnavailableError, outboundSendKey } = await import("@oneshot-gtm/core");
const {
  advanceCadence,
  NO_THREAD_FLAG,
  runCadenceStepForProspect,
  sendCadenceStep,
  continueCadencesOntoLinkedIn,
  defaultSequence,
  effectiveSequence,
  enrollInCadence,
  hardBanHold,
  isBreakupStepAt,
  nextStepInfo,
  playFollowupCount,
  previewCadenceStep,
  threadsIntoIntro,
} = await import("../src/_cadence.ts");
await import("../src/influencer.ts"); // registers the sequence
await import("../src/job-change.ts"); // a play that takes the workspace's added steps

const PLAY = "influencer";
let n = 0;

/** A person whose first email, making `ask`, went out and started the sequence. */
function sentIntro(
  ask: "goal" | "paid" | null,
  trigger: { linkedinContinuation?: boolean } = {},
  via: "smtp" | "smartlead-api" = "smtp",
): number {
  const id = ledger.upsertProspect({
    name: "Dana Lee",
    email: `dana${++n}@clinicnotes.example`,
    linkedin_url: `https://www.linkedin.com/in/dana-lee-${n}`,
  });
  const receiptId = ledger.recordReceipt({
    playName: PLAY,
    callType: "email.send",
    // The Smartlead API returns its own id and keeps no row in `outbound_sends`.
    signedReceipt:
      via === "smtp"
        ? { provider: "smartlead", transport: "smtp", message_id: SMTP_ID }
        : { provider: "smartlead", message_id: "sl-1" },
    senderIdentity: "smtp:a",
  });
  ledger.assignSender(ledger.getProspectById(id)!.email!, "smtp:a");
  const key = `test:${PLAY}:${id}:0`;
  if (via === "smtp")
    ledger.outboundSends.claim({
      key,
      identityId: "smtp:a",
      transport: "smtp",
      recipient: ledger.getProspectById(id)!.email!,
      subject: INTRO_SUBJECT,
      body: "b",
      messageId: SMTP_ID,
      sentEvidence: true,
    });
  if (via === "smtp") ledger.outboundSends.mark(key, "submitted", { receiptId });
  ledger.recordSequenceEvent({
    prospectId: id,
    playName: PLAY,
    stepIndex: 0,
    channel: "email",
    status: "sent",
    receiptId,
    metadata: { subject: INTRO_SUBJECT, body: "b", ...(ask ? { influencerAsk: ask } : {}) },
  });
  enrollInCadence({ prospectId: id, playName: PLAY, ...trigger });
  return id;
}

beforeEach(() => {
  capacity = true;
  afterAcceptance = null;
  afterReplay = null;
  ledger = new Ledger(":memory:");
  asks = { goal: GOAL, paid: PAID };
  workspace = {};
  followUpBody =
    "Hi Dana,\n\nStill glad to hear what a sponsored post with you costs, and whether a slot is open.\n\nIs that something you take on?\n\nFounder";
  inputs.length = 0;
  sends.length = 0;
  sendRefusal = null;
  beforeRefusal = null;
});
afterEach(() => ledger.close());

describe("the influencer sequence", () => {
  it("a missing-ask builder completes the cadence while it still owns the step", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro(null);
    due(id);
    const pass = await advanceCadence();
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "completed", current_step: 1 });
    expect(pass.completed).toBe(1);
    expect(sends).toEqual([]);
  });

  it("a missing-ask builder cannot complete a cadence after a reply stops it", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro(null);
    due(id);
    const step = defaultSequence(PLAY)!.steps[0]!;
    const build = step.builder;
    const hook = vi.spyOn(step, "builder").mockImplementation(async (ctx) => {
      const payload = await build(ctx);
      expect(payload).toBeNull();
      ledger.setCadenceStatus({ prospectId: id, playName: PLAY, status: "replied" });
      return payload;
    });
    try {
      const pass = await advanceCadence();
      expect(hook).toHaveBeenCalledOnce();
      expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "replied", current_step: 0 });
      expect(pass.completed).toBe(0);
      expect(sends).toEqual([]);
    } finally {
      hook.mockRestore();
    }
  });

  it.each(["missing record", "removed ask", "usable ask"] as const)(
    "a dry advance preserves the live cadence with a %s",
    async (scenario) => {
      workspace = mailbox("smtp");
      const id = sentIntro(scenario === "missing record" ? null : "paid");
      due(id);
      if (scenario === "removed ask") asks = { goal: GOAL };
      const before = ledger.getCadence(id, PLAY);
      await advanceCadence({ dryRun: true });
      expect(ledger.getCadence(id, PLAY)).toEqual(before);
      expect(sends).toEqual([]);
      expect(ledger.hasSentSequenceEvent(id, PLAY, 1)).toBe(false);
      if (scenario === "removed ask") {
        asks = { goal: GOAL, paid: PAID };
        expect((await advanceCadence()).stepsExecuted).toBe(1);
        expect(sends).toHaveLength(1);
      }
    },
  );

  it("is one email follow-up after 5 days that a reply stops, and nothing after it", () => {
    const seq = defaultSequence(PLAY)!;
    expect(seq.steps.map((s) => [s.channel, s.dayOffset, s.breakOnReply])).toEqual([
      ["email", 5, true],
    ]);
    expect(isBreakupStepAt(seq, 0)).toBe(false);
    // The last email of every other play starts a new thread; this one replies.
    expect(threadsIntoIntro(seq, 0)).toBe(true);
  });

  it("previews as Re: the first subject, repeating the ask the first email made", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    const preview = await previewCadenceStep({ prospectId: id, playName: PLAY });
    if (!("subject" in preview)) throw new Error("expected a preview");
    expect(preview.subject).toBe(`Re: ${INTRO_SUBJECT}`);
    expect(preview.flags).toEqual([]);
    expect(preview.payload).toMatchObject({
      kind: "email",
      hardBans: true,
      noMoney: true,
      thread: { identityId: "smtp:a", inReplyTo: SMTP_ID },
    });
    expect(inputs[0]).toContain(`in the founder's words): ${PAID}`);
    expect(inputs[0]).toContain("ASK KIND: paid");
    expect(inputs[0]).toContain("STEP: follow-up");
    expect(inputs[0]).not.toContain(GOAL);
  });

  it("holds a follow-up that names an amount or says free", async () => {
    const step = defaultSequence(PLAY)!.steps[0]!;
    const ctx = (id: number) => ({
      prospect: ledger.getProspectById(id)!,
      cfg: { founderName: "Founder", productOneLiner: "thing", influencerAsks: asks },
      metadata: {},
    });
    const id = sentIntro("goal");
    followUpBody = "Hi Dana,\n\nWe would do it free, or pay €300 for a slot.\n\nFounder";
    const built = await step.builder(ctx(id) as never);
    expect(hardBanHold(built!)).toEqual([
      "hard-ban:price",
      "influencer:currency-amount",
      "influencer:free",
    ]);
    const preview = await previewCadenceStep({ prospectId: id, playName: PLAY });
    if (!("flags" in preview)) throw new Error("expected a preview");
    expect(preview.flags).toEqual(
      expect.arrayContaining(["influencer:currency-amount", "influencer:free"]),
    );
  });

  it("writes nothing when the first email recorded no ask, or the ask has since been removed", async () => {
    const step = defaultSequence(PLAY)!.steps[0]!;
    const build = (id: number) =>
      step.builder({
        prospect: ledger.getProspectById(id)!,
        cfg: { founderName: "Founder", productOneLiner: "thing", influencerAsks: asks },
        metadata: {},
      } as never);
    expect(await build(sentIntro(null))).toBeNull();
    asks = { goal: GOAL };
    expect(await build(sentIntro("paid"))).toBeNull();
    expect(inputs).toEqual([]);
  });

  it("holds an unsupported cohort claim in unattended and preview/manual follow-ups", async () => {
    workspace = mailbox("smtp");
    followUpBody = "I am in YC W25. Would a sponsored post fit your schedule?";
    const unattended = sentIntro("paid");
    due(unattended);
    const pass = await advanceCadence();
    expect(pass.stepsExecuted).toBe(0);
    expect(pass.details[0]?.note).toContain("shared-cohort:");

    const reviewed = sentIntro("paid");
    const preview = await previewCadenceStep({ prospectId: reviewed, playName: PLAY });
    if (!("flags" in preview)) throw new Error("expected a preview");
    expect(preview.flags).toEqual([expect.stringContaining("shared-cohort:")]);
    await expect(sendCadenceStep({ prospectId: reviewed, playName: PLAY })).rejects.toThrow(
      /draft held by lint.*shared-cohort:/,
    );
    for (const id of [unattended, reviewed]) {
      expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "active", current_step: 0 });
      expect(ledger.listSequenceEventsForProspect(id).filter((e) => e.step_index === 1)).toEqual(
        [],
      );
    }
    expect(sends).toEqual([]);
  });

  it("uses the same verified-cohort exception as first-touch drafts", async () => {
    workspace = { ...mailbox("smtp"), founderCohort: "yc-w25" };
    followUpBody = "I am in YC W25. Would a sponsored post fit your schedule?";
    const id = sentIntro("paid");
    const preview = await previewCadenceStep({ prospectId: id, playName: PLAY });
    if (!("flags" in preview)) throw new Error("expected a preview");
    expect(preview.flags).toEqual([]);
    await sendCadenceStep({ prospectId: id, playName: PLAY });
    expect(sends).toHaveLength(1);
  });
});

const shape = (seq: { steps: Array<{ channel: string; dayOffset: number }> } | undefined) =>
  seq!.steps.map((s) => [s.channel, s.dayOffset]);

describe("with the workspace's cadence add-ons on", () => {
  const letter = { position: 2, delayDays: 3, mode: "always" };
  const ADD_ONS = {
    linkedinContinuation: true,
    calls: { enabled: true, cadenceStep: { position: 2, delayDays: 1, holdDays: 3 } },
    directMailMotions: { [PLAY]: letter, "job-change": letter },
    cadenceOverrides: { [PLAY]: [9], "job-change": [2, 6] },
  };
  const ONE_FOLLOW_UP = [["email", 5]];
  it("the sequence is still its one day-5 email, before and after enrollment", () => {
    workspace = ADD_ONS;
    expect(shape(effectiveSequence(PLAY))).toEqual(ONE_FOLLOW_UP);
    expect(playFollowupCount(PLAY)).toBe(1);

    // The trigger's own continuation setting adds nothing either.
    const id = sentIntro("goal", { linkedinContinuation: true });
    const cadence = ledger.getCadence(id, PLAY)!;
    expect(ledger.getCadencePlan(id, PLAY, cadence.enrolled_at)).toEqual([
      { id: "base:1", dayOffset: 5, channel: "email", label: "single follow-up" },
    ]);
    expect(Math.round((Date.parse(cadence.next_due_at!) - Date.now()) / 86_400_000)).toBe(5);
    expect(shape(effectiveSequence(PLAY, id))).toEqual(ONE_FOLLOW_UP);
    // A saved setting rebuilds the plans of cadences in flight.
    expect(shape(effectiveSequence(PLAY, id, true))).toEqual(ONE_FOLLOW_UP);
    expect(nextStepInfo(PLAY, 0, id)).toMatchObject({ channel: "email", nextStepNumber: 1 });
    expect(nextStepInfo(PLAY, 1, id)).toBeNull();
  });

  it("a cadence enrolled before the add-ons were on is not carried onto LinkedIn", () => {
    const id = sentIntro("goal");
    const enrolledAt = ledger.getCadence(id, PLAY)!.enrolled_at;
    const plan = ledger.getCadencePlan(id, PLAY, enrolledAt);
    workspace = ADD_ONS;
    expect(continueCadencesOntoLinkedIn({ write: true })).toEqual({
      extended: [],
      skipped: { "fixed-sequence": 1 },
    });
    expect(ledger.getCadencePlan(id, PLAY, enrolledAt)).toEqual(plan);
    expect(shape(effectiveSequence(PLAY, id))).toEqual(ONE_FOLLOW_UP);
  });

  it("a play that takes them still gets the letter, the call, LinkedIn and its own timing", () => {
    workspace = ADD_ONS;
    expect(shape(effectiveSequence("job-change"))).toEqual([
      ["call", 1],
      ["direct_mail", 3],
      ["email", 2],
      ["email", 6],
      ["linkedin", 3],
      ["linkedin", 2],
      ["linkedin", 6],
    ]);
  });
});

/** The mailbox that sent the first email, as the workspace has it set up. */
const mailbox = (sendVia: "smtp" | "provider", id = "smtp:a") => ({
  emailIdentities: [{ id, provider: "smartlead", sendVia, address: "a@alpha.example" }],
});
const due = (id: number) =>
  ledger.postponeCadence({
    prospectId: id,
    playName: PLAY,
    nextDueAt: new Date(Date.now() - 1000).toISOString(),
  });
const HELD = new RegExp(`^held: ${NO_THREAD_FLAG} — .*Smartlead API.*stop the sequence`);

describe("the follow-up only goes out in the first email's thread", () => {
  function accepted(id: number, playName = PLAY) {
    const key = outboundSendKey({ play: playName, who: `prospect:${id}`, step: 1 });
    const receiptId = ledger.recordReceipt({
      playName,
      callType: "email.send",
      signedReceipt: { provider: "test" },
    });
    ledger.outboundSends.claim({
      key,
      identityId: "smtp:a",
      transport: "smtp",
      recipient: ledger.getProspectById(id)!.email!,
      subject: "Re: original subject",
      body: "original follow-up",
      messageId: "<follow-up@mail.example>",
      sentEvidence: true,
    });
    ledger.outboundSends.mark(key, "submitted", { receiptId });
    return receiptId;
  }

  it("acknowledges an accepted email without a required thread before a credentials hold", async () => {
    const playName = "job-change";
    const prospectId = ledger.upsertProspect({ name: "Sam Roe", email: "sam@beta.example" });
    enrollInCadence({ prospectId, playName });
    const receiptId = accepted(prospectId, playName);
    const core = await import("@oneshot-gtm/core");
    const issue = vi
      .spyOn(core, "senderCredentialIssue")
      .mockReturnValue("Missing credentials for a@alpha.example");
    try {
      const result = await runCadenceStepForProspect({
        prospectId,
        playName,
        dryRun: false,
        noEmailCapacity: true,
      });
      expect(result.receiptIds).toEqual([receiptId]);
      expect(ledger.getCadence(prospectId, playName)).toMatchObject({
        current_step: 1,
        last_send_error: null,
      });
      expect(ledger.listSequenceEventsForProspectPlay(prospectId, playName)).toContainEqual(
        expect.objectContaining({ step_index: 1, status: "sent", receipt_id: receiptId }),
      );
      expect(inputs).toEqual([]);
      expect(sends).toEqual([]);
    } finally {
      issue.mockRestore();
    }
  });

  it("manual recovery after an event-write crash counts the accepted send only once", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    await previewCadenceStep({ prospectId: id, playName: PLAY });
    const receiptId = accepted(id);
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: PLAY,
      stepIndex: 1,
      channel: "email",
      status: "sent",
      receiptId,
    });
    const before = ledger.countSends({ playName: PLAY });
    await sendCadenceStep({ prospectId: id, playName: PLAY });
    expect(ledger.listSequenceEventsForProspect(id).filter((e) => e.step_index === 1)).toHaveLength(
      1,
    );
    expect(ledger.countSends({ playName: PLAY })).toBe(before);
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "completed", current_step: 1 });
    expect(sends).toEqual([]);
  });

  it("reconciles accepted email at zero capacity without drafting or sending a fresh due row", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    const fresh = sentIntro("paid");
    accepted(id);
    due(id);
    due(fresh);
    capacity = false;
    await advanceCadence();
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "completed", current_step: 1 });
    expect(ledger.getCadence(fresh, PLAY)).toMatchObject({ status: "active", current_step: 0 });
    expect(inputs).toEqual([]);
    expect(sends).toEqual([]);
  });

  it.each([true, false])(
    "fences an overlapping worker after claim handoff (replacement first: %s)",
    async (replacementFirst) => {
      workspace = mailbox("smtp");
      const id = sentIntro("paid");
      await previewCadenceStep({ prospectId: id, playName: PLAY });
      due(id);
      const acceptedBarrier = Promise.withResolvers<void>();
      const releaseOriginal = Promise.withResolvers<void>();
      const replayBarrier = Promise.withResolvers<void>();
      const releaseReplacement = Promise.withResolvers<void>();
      afterAcceptance = async (input, receiptId) => {
        ledger.outboundSends.claim({
          key: input.idempotencyKey!,
          identityId: "smtp:a",
          transport: "smtp",
          recipient: input.to,
          subject: input.subject,
          body: input.body,
          messageId: "<follow-up@mail.example>",
          sentEvidence: true,
        });
        ledger.outboundSends.mark(input.idempotencyKey!, "submitted", { receiptId });
        acceptedBarrier.resolve();
        await releaseOriginal.promise;
      };
      afterReplay = async () => {
        replayBarrier.resolve();
        await releaseReplacement.promise;
      };
      const original = advanceCadence();
      await acceptedBarrier.promise;
      const sendingStartedAt = new Date(Date.now() + 10 * 60_000).toISOString();
      expect(
        ledger.claimCadenceSendingMarker({
          prospectId: id,
          playName: PLAY,
          startedAtIso: sendingStartedAt,
          staleCutoffIso: new Date(Date.now() + 5 * 60_000).toISOString(),
        }),
      ).toBe(true);
      const replacement = sendCadenceStep({ prospectId: id, playName: PLAY, sendingStartedAt });
      await replayBarrier.promise;
      if (replacementFirst) {
        releaseReplacement.resolve();
        await replacement;
        releaseOriginal.resolve();
        await original;
      } else {
        releaseOriginal.resolve();
        await original;
        expect(ledger.getCadence(id, PLAY)).toMatchObject({
          current_step: 0,
          sending_started_at: sendingStartedAt,
        });
        expect(
          ledger.listSequenceEventsForProspect(id).filter((e) => e.step_index === 1),
        ).toHaveLength(1);
        releaseReplacement.resolve();
        await replacement;
      }
      expect(sends).toHaveLength(1);
      expect(
        ledger.listSequenceEventsForProspect(id).filter((e) => e.step_index === 1),
      ).toHaveLength(1);
      expect(ledger.countSends({ playName: PLAY })).toBe(2);
      expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "completed", current_step: 1 });
    },
  );

  it.each(["replied", "stopped"] as const)(
    "records an accepted send after the cadence becomes %s without advancing it",
    async (status) => {
      workspace = mailbox("smtp");
      const id = sentIntro("paid");
      due(id);
      const acceptedBarrier = Promise.withResolvers<void>();
      const releaseOriginal = Promise.withResolvers<void>();
      afterAcceptance = async () => {
        acceptedBarrier.resolve();
        await releaseOriginal.promise;
      };
      const original = advanceCadence();
      await acceptedBarrier.promise;
      if (status === "replied") {
        ledger.setCadenceStatus({ prospectId: id, playName: PLAY, status });
      } else {
        const sendingStartedAt = new Date(Date.now() + 10 * 60_000).toISOString();
        expect(
          ledger.claimCadenceSendingMarker({
            prospectId: id,
            playName: PLAY,
            startedAtIso: sendingStartedAt,
            staleCutoffIso: new Date(Date.now() + 5 * 60_000).toISOString(),
          }),
        ).toBe(true);
        ledger.clearCadenceSendingMarker({
          prospectId: id,
          playName: PLAY,
          startedAtIso: sendingStartedAt,
        });
        expect(ledger.stopCadence({ prospectId: id, playName: PLAY, reason: "bad_timing" })).toBe(
          true,
        );
      }
      const stopped = ledger.getCadence(id, PLAY);
      releaseOriginal.resolve();
      await original;
      await advanceCadence();
      expect(sends).toHaveLength(1);
      expect(
        ledger.listSequenceEventsForProspect(id).filter((e) => e.step_index === 1),
      ).toHaveLength(1);
      expect(ledger.countSends({ playName: PLAY })).toBe(2);
      expect(ledger.getCadence(id, PLAY)).toEqual(stopped);
    },
  );

  it.each([
    ["submitted", "incompatible"],
    ["uncertain", "incompatible"],
    ["pending", "incompatible"],
    ["confirmed", "removed"],
  ] as const)(
    "reconciles a %s attempt with a held preview and %s sender",
    async (status, sender) => {
      workspace = mailbox("smtp");
      const id = sentIntro("paid");
      await previewCadenceStep({ prospectId: id, playName: PLAY });
      const key = outboundSendKey({ play: PLAY, who: `prospect:${id}`, step: 1 });
      const receiptId = ledger.recordReceipt({
        playName: PLAY,
        callType: "email.send",
        signedReceipt: { provider: "smartlead" },
        senderIdentity: "smtp:a",
      });
      ledger.outboundSends.claim({
        key,
        identityId: "smtp:a",
        transport: "smtp",
        recipient: ledger.getProspectById(id)!.email!,
        subject: "Re: original subject",
        body: "original follow-up",
        messageId: "<follow-up@mail.example>",
        sentEvidence: true,
      });
      ledger.outboundSends.mark(key, status, { receiptId });
      ledger.recordCadenceSendError({
        prospectId: id,
        playName: PLAY,
        error: CADENCE_SEND_UNCONFIRMED,
      });
      workspace = mailbox(sender === "removed" ? "smtp" : "provider", "smtp:b");
      const heldPreview = await previewCadenceStep({ prospectId: id, playName: PLAY });
      expect(heldPreview).toMatchObject({ flags: [NO_THREAD_FLAG] });
      expect(ledger.getCadence(id, PLAY)?.last_send_error).toBe(CADENCE_SEND_UNCONFIRMED);
      const draftsBefore = inputs.length;
      const reviewed = await sendCadenceStep({
        prospectId: id,
        playName: PLAY,
        confirmStale: true,
      });
      expect(sends).toEqual([]);
      expect(inputs).toHaveLength(draftsBefore);
      if (status === "submitted" || status === "confirmed") {
        expect(reviewed).toMatchObject({ action: "step-sent", receiptIds: [receiptId] });
        expect(ledger.getCadence(id, PLAY)).toMatchObject({
          status: "completed",
          current_step: 1,
          last_send_error: null,
        });
        const event = ledger.listSequenceEventsForProspect(id).find((e) => e.step_index === 1)!;
        expect(JSON.parse(event.metadata_json!)).toMatchObject({
          subject: "Re: original subject",
          body: "original follow-up",
        });
      } else {
        expect(reviewed.note).toBe(CADENCE_SEND_UNCONFIRMED);
        expect(ledger.getCadence(id, PLAY)).toMatchObject({
          status: "active",
          current_step: 0,
          last_send_error: CADENCE_SEND_UNCONFIRMED,
        });
        ledger.outboundSends.mark(key, "confirmed");
        const reconciled = await runCadenceStepForProspect({
          prospectId: id,
          playName: PLAY,
          dryRun: false,
        });
        expect(reconciled.action).toBe("step-sent");
        expect(ledger.getCadence(id, PLAY)?.status).toBe("completed");
        expect(sends).toEqual([]);
      }
    },
  );

  it("an attempt the sweep gave up on is not a sent step: held and never resent, until its outcome is known", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    const key = outboundSendKey({ play: PLAY, who: `prospect:${id}`, step: 1 });
    ledger.outboundSends.claim({
      key,
      identityId: "smtp:a",
      transport: "smtp",
      recipient: ledger.getProspectById(id)!.email!,
      subject: "Re: original subject",
      body: "original follow-up",
      messageId: "<follow-up@mail.example>",
      sentEvidence: false,
    });
    ledger.outboundSends.mark(key, "uncertain");
    ledger.outboundSends.mark(key, "not_found", { error: "outcome still unknown; not resent" });
    const receiptsBefore = ledger.listReceipts({ limit: 100 }).length;
    await previewCadenceStep({ prospectId: id, playName: PLAY });
    for (const pass of [
      () => runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: false }),
      () => sendCadenceStep({ prospectId: id, playName: PLAY, confirmStale: true }),
    ]) {
      expect(await pass()).toMatchObject({
        action: "skipped",
        receiptIds: [],
        note: CADENCE_SEND_UNRESOLVED,
      });
    }
    expect(sends).toEqual([]);
    expect(ledger.listReceipts({ limit: 100 })).toHaveLength(receiptsBefore);
    expect(ledger.listSequenceEventsForProspect(id).filter((e) => e.step_index === 1)).toEqual([]);
    expect(ledger.getCadence(id, PLAY)).toMatchObject({
      status: "active",
      current_step: 0,
      last_send_error: CADENCE_SEND_UNRESOLVED,
    });
    expect(ledger.outboundSends.get(key)).toMatchObject({ status: "not_found", receiptId: null });
    // The founder found it in the recipient's thread: the sweep's verdict is now a delivery.
    ledger.outboundSends.mark(key, "confirmed");
    const reconciled = await runCadenceStepForProspect({
      prospectId: id,
      playName: PLAY,
      dryRun: false,
    });
    expect(reconciled.action).toBe("step-sent");
    expect(sends).toEqual([]);
  });

  it("a claim left pending by a dead process is handed to the confirm sweep, a fresh one is left alone", async () => {
    workspace = mailbox("smtp");
    const claimed = (ageMs: number) => {
      const id = sentIntro("paid");
      const key = outboundSendKey({ play: PLAY, who: `prospect:${id}`, step: 1 });
      ledger.outboundSends.claim({
        key,
        identityId: "smtp:a",
        transport: "smtp",
        recipient: ledger.getProspectById(id)!.email!,
        subject: "Re: original subject",
        body: "original follow-up",
        messageId: `<follow-up-${id}@mail.example>`,
        sentEvidence: true,
        now: new Date(Date.now() - ageMs),
      });
      return { id, key };
    };
    const stale = claimed(6 * 60_000);
    const fresh = claimed(1000);
    for (const { id } of [stale, fresh]) {
      const pass = await runCadenceStepForProspect({
        prospectId: id,
        playName: PLAY,
        dryRun: false,
      });
      expect(pass).toMatchObject({ action: "skipped", note: CADENCE_SEND_UNCONFIRMED });
    }
    expect(sends).toEqual([]);
    expect(ledger.outboundSends.get(stale.key)?.status).toBe("uncertain");
    expect(ledger.outboundSends.get(fresh.key)?.status).toBe("pending");
    const awaitingSweep = ledger.outboundSends
      .listUnconfirmed({ minAgeMs: 0, limit: 10 })
      .map((r) => r.key);
    expect(awaitingSweep).toContain(stale.key);
    expect(awaitingSweep).not.toContain(fresh.key);
  });

  it("holds the original SMTP thread undrafted until its mailbox resolves", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    due(id);
    const core = await import("@oneshot-gtm/core");
    const issue = vi
      .spyOn(core, "senderCredentialIssue")
      .mockImplementationOnce((_to, sender) =>
        sender === "smtp:a" ? "Missing credentials for a@alpha.example" : null,
      );
    try {
      await advanceCadence();
      expect(inputs).toEqual([]);
      expect(sends).toEqual([]);
      expect(ledger.getCadence(id, PLAY)).toMatchObject({
        status: "active",
        current_step: 0,
        last_send_error: "Missing credentials for a@alpha.example",
      });
    } finally {
      issue.mockRestore();
    }
    await advanceCadence();
    expect(sends).toMatchObject([{ thread: { identityId: "smtp:a" } }]);
    expect(ledger.getCadence(id, PLAY)?.last_send_error).toBeNull();
  });

  it("clears the credential error when reconnected but still at the daily cap", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    due(id);
    ledger.recordCadenceSendError({
      prospectId: id,
      playName: PLAY,
      error: "Missing credentials for a@alpha.example",
    });
    capacity = false;
    await advanceCadence();
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ current_step: 0, last_send_error: null });
    expect(inputs).toEqual([]);
    expect(sends).toEqual([]);
  });

  it("direct SMTP: previews clean, and both Send and the unattended pass reply in the thread", async () => {
    workspace = mailbox("smtp");
    const thread = { identityId: "smtp:a", inReplyTo: SMTP_ID, references: [SMTP_ID] };
    const reviewed = sentIntro("paid");
    const preview = await previewCadenceStep({ prospectId: reviewed, playName: PLAY });
    if (!("flags" in preview)) throw new Error("expected a preview");
    expect(preview.flags).toEqual([]);
    await sendCadenceStep({ prospectId: reviewed, playName: PLAY });

    const unattended = sentIntro("paid");
    due(unattended);
    const pass = await advanceCadence();
    expect(pass.stepsExecuted).toBe(1);
    expect(sends).toHaveLength(2);
    for (const send of sends) {
      expect(send).toMatchObject({
        subject: `Re: ${INTRO_SUBJECT}`,
        thread,
        // The send refuses, rather than starts a new email, if the sender moves under it.
        requireThread: true,
      });
    }
    expect(ledger.getCadence(unattended, PLAY)).toMatchObject({ status: "completed" });
  });

  it("a first email sent through the Smartlead API: the preview is held and says what frees it", async () => {
    workspace = mailbox("provider");
    const id = sentIntro("paid", {}, "smartlead-api");
    const preview = await previewCadenceStep({ prospectId: id, playName: PLAY });
    if (!("flags" in preview)) throw new Error("expected a preview");
    expect(preview.flags).toEqual([NO_THREAD_FLAG]);
    // Still drafted, so the founder can send it by hand.
    expect(preview.body).toBe(followUpBody);
    await expect(sendCadenceStep({ prospectId: id, playName: PLAY })).rejects.toThrow(
      /draft held by lint \(no-thread\)/,
    );
    expect(sends).toEqual([]);
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "active", current_step: 0 });
  });

  it("a first email sent through the Smartlead API: the unattended pass holds it, undrafted and still due", async () => {
    workspace = mailbox("provider");
    const id = sentIntro("paid", {}, "smartlead-api");
    due(id);
    const pass = await advanceCadence();
    expect(pass.stepsExecuted).toBe(0);
    expect(pass.details.find((d) => d.playName === PLAY)).toMatchObject({ action: "skipped" });
    expect(pass.details.find((d) => d.playName === PLAY)!.note).toMatch(HELD);
    expect(inputs).toEqual([]);
    expect(sends).toEqual([]);
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "active", current_step: 0 });

    // It becomes sendable only with a thread: a later pass does not give up and send.
    const again = await runCadenceStepForProspect({
      prospectId: id,
      playName: PLAY,
      dryRun: false,
    });
    expect(again.note).toMatch(HELD);
    expect(sends).toEqual([]);
  });

  it("the mailbox moved off direct SMTP after the first email: held in preview and unattended, sent once it is back", async () => {
    const id = sentIntro("paid");
    workspace = mailbox("provider");
    const preview = await previewCadenceStep({ prospectId: id, playName: PLAY });
    if (!("flags" in preview)) throw new Error("expected a preview");
    expect(preview.flags).toEqual([NO_THREAD_FLAG]);
    due(id);
    expect((await advanceCadence()).details.find((d) => d.playName === PLAY)!.note).toMatch(HELD);
    expect(sends).toEqual([]);

    workspace = mailbox("smtp");
    expect((await advanceCadence()).stepsExecuted).toBe(1);
    expect(sends[0]).toMatchObject({ subject: `Re: ${INTRO_SUBJECT}`, requireThread: true });
  });

  it("another sender is now this person's: held in preview and unattended", async () => {
    workspace = mailbox("smtp", "smtp:b");
    const id = sentIntro("paid");
    const to = ledger.getProspectById(id)!.email!;
    (ledger as unknown as { db: { query: (sql: string) => { run: (...a: string[]) => void } } }).db
      .query("UPDATE sender_assignments SET identity_id = ? WHERE email = ?")
      .run("smtp:b", to);
    const preview = await previewCadenceStep({ prospectId: id, playName: PLAY });
    if (!("flags" in preview)) throw new Error("expected a preview");
    expect(preview.flags).toEqual([NO_THREAD_FLAG]);
    const run = await runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: false });
    expect(run).toMatchObject({ action: "skipped" });
    expect(run.note).toMatch(HELD);
    expect(sends).toEqual([]);
  });

  it("the first email's sender is removed from the workspace: the preview is held until it is restored", async () => {
    const id = sentIntro("paid");
    // This person stays assigned to smtp:a, which the workspace no longer has.
    workspace = mailbox("smtp", "smtp:b");
    const preview = await previewCadenceStep({ prospectId: id, playName: PLAY });
    if (!("flags" in preview)) throw new Error("expected a preview");
    expect(preview.flags).toEqual([NO_THREAD_FLAG]);
    expect(preview.body).toBe(followUpBody);
    await expect(sendCadenceStep({ prospectId: id, playName: PLAY })).rejects.toThrow(
      /draft held by lint \(no-thread\)/,
    );

    workspace = mailbox("smtp");
    const restored = await previewCadenceStep({ prospectId: id, playName: PLAY });
    if (!("flags" in restored)) throw new Error("expected a preview");
    expect(restored.flags).toEqual([]);
    expect(sends).toEqual([]);
  });

  it("the first email's sender is removed from the workspace: the unattended pass holds it undrafted, and sends once it is restored", async () => {
    const id = sentIntro("paid");
    workspace = mailbox("smtp", "smtp:b");
    due(id);
    const pass = await advanceCadence();
    expect(pass.stepsExecuted).toBe(0);
    expect(pass.details.find((d) => d.playName === PLAY)).toMatchObject({ action: "skipped" });
    expect(pass.details.find((d) => d.playName === PLAY)!.note).toMatch(HELD);
    expect(inputs).toEqual([]);
    expect(sends).toEqual([]);
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "active", current_step: 0 });

    workspace = mailbox("smtp");
    expect((await advanceCadence()).stepsExecuted).toBe(1);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      subject: `Re: ${INTRO_SUBJECT}`,
      thread: { identityId: "smtp:a", inReplyTo: SMTP_ID },
      requireThread: true,
    });
  });

  it("a reviewed preview whose sender was removed before Send is held with the reason on the row, and sends once it is restored", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    await previewCadenceStep({ prospectId: id, playName: PLAY });
    workspace = mailbox("smtp", "smtp:b");
    const held = await sendCadenceStep({ prospectId: id, playName: PLAY, confirmStale: true });
    expect(held).toMatchObject({ action: "skipped" });
    expect(sends).toEqual([]);
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "active", current_step: 0 });
    expect(ledger.getCadence(id, PLAY)!.last_send_error).toMatch(HELD);

    workspace = mailbox("smtp");
    await sendCadenceStep({ prospectId: id, playName: PLAY, confirmStale: true });
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      subject: `Re: ${INTRO_SUBJECT}`,
      thread: { identityId: "smtp:a", inReplyTo: SMTP_ID },
      requireThread: true,
    });
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "completed" });
  });

  it("a reviewed preview whose sender changed before Send is held, and the row says why", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    await previewCadenceStep({ prospectId: id, playName: PLAY });
    workspace = mailbox("provider");
    const sent = await sendCadenceStep({ prospectId: id, playName: PLAY, confirmStale: true });
    expect(sent).toMatchObject({ action: "skipped" });
    expect(sends).toEqual([]);
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "active", current_step: 0 });
    expect(ledger.getCadence(id, PLAY)!.last_send_error).toMatch(HELD);
  });

  it("a send that finds the thread unusable after routing is a hold, not a failed pass or a new email", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    due(id);
    sendRefusal = new ThreadUnavailableError("reply-target");
    const pass = await advanceCadence();
    expect(pass.stepsExecuted).toBe(0);
    expect(pass.details.find((d) => d.playName === PLAY)!.note).toMatch(HELD);
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ status: "active", current_step: 0 });
    expect(ledger.getCadence(id, PLAY)!.last_send_error).toMatch(HELD);
  });

  it("does not lend an accepted step's capacity exception to the next step", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
    const OTHER = "job-change";
    workspace = mailbox("provider");
    const id = ledger.upsertProspect({ name: "Sam Roe", email: "sam@beta.example" });
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: OTHER,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { subject: INTRO_SUBJECT, body: "b" },
    });
    enrollInCadence({
      prospectId: id,
      playName: OTHER,
      offer: { offer: "a scheduling audit for the new team", steps: "" },
    });
    ledger.postponeCadence({
      prospectId: id,
      playName: OTHER,
      nextDueAt: new Date(Date.now() - 1000).toISOString(),
    });
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: OTHER,
      stepIndex: 1,
      channel: "email",
      status: "sent",
      metadata: { subject: "follow-up", body: "b" },
    });
    capacity = false;
    const claim = ledger.claimCadenceSendingMarker.bind(ledger);
    let moved: ReturnType<Ledger["getCadence"]> = null;
    const spy = vi.spyOn(ledger, "claimCadenceSendingMarker").mockImplementationOnce((input) => {
      const nextDueAt = new Date(Date.now() + 9 * 86400_000).toISOString();
      ledger.advanceCadence({ prospectId: id, playName: OTHER, newStep: 1, nextDueAt });
      moved = ledger.getCadence(id, OTHER);
      return claim(input);
    });
    try {
      const pass = await advanceCadence();
      expect(spy).toHaveBeenCalledOnce();
      expect(pass.stepsExecuted).toBe(0);
      expect(inputs).toHaveLength(0);
      expect(sends).toHaveLength(0);
      expect(ledger.getCadence(id, OTHER)).toEqual(moved);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps accepted replay history when its claim moves before a stop", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    due(id);
    const key = outboundSendKey({ play: PLAY, who: `prospect:${id}`, step: 1 });
    const receiptId = ledger.recordReceipt({
      playName: PLAY,
      callType: "email.send",
      signedReceipt: { provider: "test" },
    });
    ledger.outboundSends.claim({
      key,
      identityId: "smtp:a",
      transport: "smtp",
      recipient: ledger.getProspectById(id)!.email!,
      subject: "Re: original subject",
      body: "accepted follow-up",
      messageId: "<accepted-replay@mail.example>",
      sentEvidence: true,
    });
    ledger.outboundSends.mark(key, "submitted", { receiptId });
    afterReplay = async () => {
      const startedAtIso = new Date(Date.now() + 10 * 60_000).toISOString();
      expect(
        ledger.claimCadenceSendingMarker({
          prospectId: id,
          playName: PLAY,
          startedAtIso,
          staleCutoffIso: new Date(Date.now() + 5 * 60_000).toISOString(),
        }),
      ).toBe(true);
      ledger.clearCadenceSendingMarker({ prospectId: id, playName: PLAY, startedAtIso });
    };
    await advanceCadence();
    const events = () => ledger.listSequenceEventsForProspect(id).filter((e) => e.step_index === 1);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ status: "sent", receipt_id: receiptId });
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ current_step: 0 });
    expect(ledger.stopCadence({ prospectId: id, playName: PLAY, reason: "bad_timing" })).toBe(true);
    const stopped = ledger.getCadence(id, PLAY);
    await advanceCadence();
    expect(events()).toHaveLength(1);
    expect(sends).toHaveLength(0);
    expect(ledger.getCadence(id, PLAY)).toEqual(stopped);
  });

  it("does not overwrite a successor's send error after releasing the claim transaction", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    due(id);
    sendRefusal = new Error("original worker failed");
    const transaction = ledger.inTransaction.bind(ledger);
    let interleaved = false;
    beforeRefusal = () => {
      vi.spyOn(ledger, "inTransaction").mockImplementationOnce((write) => {
        const result = transaction(write);
        // A successor acquires the database after the old worker's transaction ends.
        const startedAtIso = new Date(Date.now() + 10 * 60_000).toISOString();
        expect(
          ledger.claimCadenceSendingMarker({
            prospectId: id,
            playName: PLAY,
            startedAtIso,
            staleCutoffIso: new Date(Date.now() + 5 * 60_000).toISOString(),
          }),
        ).toBe(true);
        ledger.recordCadenceSendError({ prospectId: id, playName: PLAY, error: "successor error" });
        interleaved = true;
        return result;
      });
    };
    try {
      await expect(advanceCadence()).rejects.toThrow("original worker failed");
      expect(interleaved).toBe(true);
      expect(ledger.getCadence(id, PLAY)?.last_send_error).toBe("successor error");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps required-thread acceptance when a replaced claim is followed by a stop", async () => {
    workspace = mailbox("smtp");
    const id = sentIntro("paid");
    due(id);
    afterAcceptance = async () => {
      const startedAtIso = new Date(Date.now() + 10 * 60_000).toISOString();
      expect(
        ledger.claimCadenceSendingMarker({
          prospectId: id,
          playName: PLAY,
          startedAtIso,
          staleCutoffIso: new Date(Date.now() + 5 * 60_000).toISOString(),
        }),
      ).toBe(true);
      ledger.clearCadenceSendingMarker({ prospectId: id, playName: PLAY, startedAtIso });
    };
    await advanceCadence();
    const events = () => ledger.listSequenceEventsForProspect(id).filter((e) => e.step_index === 1);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ status: "sent", channel: "email" });
    expect(ledger.getCadence(id, PLAY)).toMatchObject({ current_step: 0 });
    expect(ledger.stopCadence({ prospectId: id, playName: PLAY, reason: "bad_timing" })).toBe(true);
    const stopped = ledger.getCadence(id, PLAY);
    await advanceCadence();
    expect(events()).toHaveLength(1);
    expect(sends).toHaveLength(1);
    expect(ledger.getCadence(id, PLAY)).toEqual(stopped);
  });

  it.each(["the daily caps exhausted", "no sender left to route"] as const)(
    "another play's accepted follow-up keeps its history under a replaced claim, and is acknowledged with %s",
    async (later) => {
      const OTHER = "job-change";
      workspace = mailbox("provider");
      const id = ledger.upsertProspect({ name: "Sam Roe", email: "sam@beta.example" });
      ledger.recordSequenceEvent({
        prospectId: id,
        playName: OTHER,
        stepIndex: 0,
        channel: "email",
        status: "sent",
        metadata: { subject: INTRO_SUBJECT, body: "b" },
      });
      // The first email carried an offer, so the unattended pass may draft the follow-up.
      enrollInCadence({
        prospectId: id,
        playName: OTHER,
        offer: { offer: "a scheduling audit for the new team", steps: "" },
      });
      ledger.postponeCadence({
        prospectId: id,
        playName: OTHER,
        nextDueAt: new Date(Date.now() - 1000).toISOString(),
      });
      const stepEvents = () =>
        ledger.listSequenceEventsForProspect(id).filter((e) => e.step_index === 1);
      const acceptedBarrier = Promise.withResolvers<void>();
      const releaseOriginal = Promise.withResolvers<void>();
      afterAcceptance = async () => {
        acceptedBarrier.resolve();
        await releaseOriginal.promise;
      };
      const original = advanceCadence();
      const early = original.then(() => {
        throw new Error("Worker finished before acceptance");
      });
      void early.catch(() => {});
      try {
        await Promise.race([acceptedBarrier.promise, early]);
        // The claim ages out; its replacement returns before the transport answers.
        const sendingStartedAt = new Date(Date.now() + 10 * 60_000).toISOString();
        expect(
          ledger.claimCadenceSendingMarker({
            prospectId: id,
            playName: OTHER,
            startedAtIso: sendingStartedAt,
            staleCutoffIso: new Date(Date.now() + 5 * 60_000).toISOString(),
          }),
        ).toBe(true);
        ledger.clearCadenceSendingMarker({
          prospectId: id,
          playName: OTHER,
          startedAtIso: sendingStartedAt,
        });
      } finally {
        releaseOriginal.resolve();
        await original;
      }
      expect(stepEvents()).toHaveLength(1);
      expect(stepEvents()[0]).toMatchObject({ channel: "email", status: "sent" });
      expect(ledger.getCadence(id, OTHER)).toMatchObject({ status: "active", current_step: 0 });

      if (later === "the daily caps exhausted") capacity = false;
      else {
        workspace = {};
        sendRefusal = new Error("no sender identity available");
      }
      const drafts = inputs.length;
      await advanceCadence();
      expect(ledger.getCadence(id, OTHER)).toMatchObject({
        status: "active",
        current_step: 1,
        last_send_error: null,
      });
      expect(stepEvents()).toHaveLength(1);
      expect(sends).toHaveLength(1);
      expect(inputs).toHaveLength(drafts);
    },
  );

  it("another play's follow-up without a usable first email still goes out as a new email", async () => {
    workspace = mailbox("provider");
    const id = ledger.upsertProspect({ name: "Sam Roe", email: "sam@beta.example" });
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: "job-change",
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { subject: INTRO_SUBJECT, body: "b" },
    });
    enrollInCadence({ prospectId: id, playName: "job-change" });
    const preview = await previewCadenceStep({ prospectId: id, playName: "job-change" });
    if (!("flags" in preview)) throw new Error("expected a preview");
    expect(preview.flags).not.toContain(NO_THREAD_FLAG);
    expect(preview.payload).not.toHaveProperty("thread");
    expect(preview.payload).not.toHaveProperty("requireThread");
  });
});
