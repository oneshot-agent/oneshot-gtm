import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const inputs: string[] = [];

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
    }),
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

const {
  defaultSequence,
  enrollInCadence,
  hardBanHold,
  isBreakupStepAt,
  previewCadenceStep,
  threadsIntoIntro,
} = await import("../src/_cadence.ts");
await import("../src/influencer.ts"); // registers the sequence

const PLAY = "influencer";
let n = 0;

/** A person whose first email, making `ask`, went out and started the sequence. */
function sentIntro(ask: "goal" | "paid" | null): number {
  const id = ledger.upsertProspect({ name: "Dana Lee", email: `dana${++n}@clinicnotes.example` });
  const receiptId = ledger.recordReceipt({
    playName: PLAY,
    callType: "email.send",
    signedReceipt: { provider: "smartlead", transport: "smtp", message_id: SMTP_ID },
    senderIdentity: "smtp:a",
  });
  const key = `test:${PLAY}:${id}:0`;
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
  ledger.outboundSends.mark(key, "submitted", { receiptId });
  ledger.recordSequenceEvent({
    prospectId: id,
    playName: PLAY,
    stepIndex: 0,
    channel: "email",
    status: "sent",
    receiptId,
    metadata: { subject: INTRO_SUBJECT, body: "b", ...(ask ? { influencerAsk: ask } : {}) },
  });
  enrollInCadence({ prospectId: id, playName: PLAY });
  return id;
}

beforeEach(() => {
  ledger = new Ledger(":memory:");
  asks = { goal: GOAL, paid: PAID };
  followUpBody =
    "Hi Dana,\n\nStill glad to hear what a sponsored post with you costs, and whether a slot is open.\n\nIs that something you take on?\n\nFounder";
  inputs.length = 0;
});
afterEach(() => ledger.close());

describe("the influencer sequence", () => {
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
    expect(hardBanHold(built!)).toEqual(["influencer:currency-amount", "influencer:free"]);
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
});
