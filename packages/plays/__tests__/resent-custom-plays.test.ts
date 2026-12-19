import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { outboundSendKey } from "@oneshot-gtm/core";
import { Ledger } from "../../core/src/ledger.ts";

// The plays that call `sendDraftedEmail` from their own loop. When the keyed
// send reports that the recipient has an earlier attempt's email, the play
// reports that email, not the draft it just wrote, and starts no sequence from
// it. Real ledger and sequences; stubbed model and send.

let ledger: Ledger;
/** Whether the keyed send reports an earlier attempt's email as the one that went out. */
const mail = { resent: false };
const EARLIER = { subject: "first attempt", body: "The email the first attempt sent." };
const DRAFT = {
  subject: "sorry we missed you",
  body: "Hi Sam,\n\nSorry we missed each other today. Happy to find another time whenever suits you.\n\nFounder",
};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    loadConfig: () => ({ founderName: "Founder", productOneLiner: "thing" }),
    logEvent: () => {},
    recentTouchElsewhere: () => null,
    sendEmail: async (input: { subject: string }) => ({
      receiptId: ledger.recordReceipt({
        playName: "x",
        callType: "email.send",
        signedReceipt: { provider: "test" },
      }),
      result: { status: "sent", cost: 0 },
      subject: input.subject,
      resent: mail.resent,
    }),
  };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: (name: string) => name,
    complete: async () => ({ content: JSON.stringify(DRAFT), provider: "t", model: "t" }),
  };
});

const { runDemoNoShow } = await import("../src/demo-no-show.ts");
const { runBreakupRevive } = await import("../src/breakup-revive.ts");

let n = 0;
const address = () => `sam${++n}@acme.example`;

/** The provider accepted an earlier attempt, and its process stopped before step 0. */
function acceptedEarlier(play: string, email: string): void {
  const key = outboundSendKey({ play, who: email, step: 0 });
  ledger.outboundSends.claim({
    key,
    identityId: "oneshot:agent",
    transport: "oneshot",
    recipient: email,
    ...EARLIER,
    messageId: null,
    sentEvidence: false,
  });
  ledger.outboundSends.mark(key, "submitted");
  mail.resent = true;
}

const step0 = (play: string, email: string): Record<string, unknown> =>
  JSON.parse(
    ledger.listSequenceEventsForProspectPlay(ledger.findProspectByEmail(email)!.id, play)[0]!
      .metadata_json!,
  );

beforeEach(() => {
  ledger = new Ledger(":memory:");
  mail.resent = false;
});
afterEach(() => ledger.close());

const missedDemo = (email: string) => ({
  name: "Sam Lee",
  email,
  company: "Acme",
  missedAt: "2026-06-01T15:00:00Z",
  rescheduleLink: "the link in the invite",
});

describe("demo-no-show", () => {
  const PLAY = "demo-no-show";
  const run = (email: string) =>
    runDemoNoShow({ dryRun: false, skipSms: true, targets: [missedDemo(email)] });

  it("starts the day-3 follow-up from the draft it sent", async () => {
    const email = address();
    const { outcomes } = await run(email);
    expect(outcomes[0]!.email).toEqual({ ...DRAFT, sent: true, flags: [] });
    expect(ledger.getCadence(ledger.findProspectByEmail(email)!.id, PLAY)).toMatchObject({
      status: "active",
    });
  });

  it("reports the earlier attempt's email and starts no follow-up from the new draft", async () => {
    const email = address();
    acceptedEarlier(PLAY, email);

    const { outcomes } = await run(email);
    expect(outcomes[0]!.email).toEqual({ ...EARLIER, sent: true, flags: ["cadence-review"] });
    expect(step0(PLAY, email)).toEqual(EARLIER);
    expect(ledger.getCadence(ledger.findProspectByEmail(email)!.id, PLAY)).toBeNull();
  });
});

describe("breakup-revive", () => {
  const PLAY = "breakup-revive";
  const run = (email: string) =>
    runBreakupRevive({
      dryRun: false,
      targets: [{ name: "Sam Lee", email, company: "Acme", daysCold: 40, lastEventAt: null }],
    });

  it("reports the draft it sent, with the guidance it was written under", async () => {
    const { drafted } = await run(address());
    expect(drafted[0]).toMatchObject({
      ...DRAFT,
      sent: true,
      flags: [],
      learningKey: expect.any(String),
    });
  });

  it("reports the earlier attempt's email, without this draft's text or guidance", async () => {
    const email = address();
    acceptedEarlier(PLAY, email);

    const { drafted } = await run(email);
    expect(drafted[0]).toMatchObject({ ...EARLIER, sent: true, flags: ["cadence-review"] });
    expect(drafted[0]).not.toHaveProperty("learningKey");
    expect(step0(PLAY, email)).toEqual(EARLIER);
  });
});
