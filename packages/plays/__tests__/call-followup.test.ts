import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";
import type { CallOutcome, LogCallRequest } from "@oneshot-gtm/shared-types";

// The follow-up email of a logged call, on a real in-memory ledger and the
// real send path: only the model and the provider SDK are stubbed, so a
// refusal is the send's own and a dispatch is a call to the provider.

let cfg: Record<string, unknown> = {};
const responses: string[] = [];
const prompts: string[] = [];
/** Runs while the model is "writing". */
let duringComplete: (() => void) | null = null;

const emailMock = vi.hoisted(() =>
  vi.fn(async (_opts: Record<string, unknown>) => ({
    status: "sent",
    request_id: "req-followup",
    cost: 0,
    email: { id: "mail-followup", provider_message_id: "mail-followup", status: "sent" },
  })),
);
vi.mock("../../core/node_modules/@oneshot-agent/sdk", () => ({
  OneShot: class {
    address = "0x-test-wallet";
    email = emailMock;
  },
  ValidationError: class extends Error {},
}));

vi.mock("../../core/src/config.ts", async () => {
  const actual = await vi.importActual<typeof import("../../core/src/config.ts")>(
    "../../core/src/config.ts",
  );
  return {
    ...actual,
    loadConfig: () => ({ ...actual.loadConfig(), ...cfg }),
    currentDoNotContact: () => actual.doNotContactOf(cfg),
  };
});
vi.mock("../../core/src/ledger.ts", async () => {
  const actual = await vi.importActual<typeof import("../../core/src/ledger.ts")>(
    "../../core/src/ledger.ts",
  );
  return { ...actual, getLedger: () => ledger };
});
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    complete: async (input: { messages: Array<{ role: string; content: string }> }) => {
      prompts.push(input.messages.map((m) => m.content).join("\n"));
      duringComplete?.();
      const next = responses.shift();
      if (next === undefined) throw new Error("no more responses");
      return { content: next, provider: "t", model: "t" };
    },
  };
});

const { Ledger } = await import("../../core/src/ledger.ts");
const { outboundSendKey, sendEmail } = await import("../../core/src/oneshot.ts");
const { offerSnapshotRef } = await import("../../core/src/ledger-calls.ts");
const { callBriefFor, recordCall } = await import("../src/_calls.ts");
const { enrollInCadence, registerSequence } = await import("../src/_cadence.ts");
const { discardBridgedRecording } = await import("../src/_call-bridge.ts");
const { linkFirstCallProspect } = await import("../src/_first-call.ts");
const {
  CALL_FOLLOWUP_STEP,
  CallFollowupError,
  callFollowupFor,
  draftCallFollowup,
  saveCallFollowup,
  sendCallFollowup,
} = await import("../src/_call-followup.ts");
const { voiceBlock } = await import("../src/_lib.ts");

let ledger: InstanceType<typeof Ledger>;
/** Payment holds and contact touches are kept per send key outside the ledger: fresh for each test. */
let shared: string;
const sharedBefore = process.env["ONESHOT_GTM_SHARED"];
const PLAY = "__followup";
const OWNER = { email: null, role: "owner" as const };
const SENDER = "sender-one";
const OFFER = {
  offer: "Audit your vendor renewals",
  steps: "pull the contract list, flag each lapse",
  return: "every renewal signed on time",
  evidence: ["40 vendors renew yearly"],
};
const NOTES = {
  note: "Dana runs renewals from a shared sheet.",
  objection: "They tried a tracker last year and dropped it.",
  currentProcess: "A spreadsheet the office manager updates monthly.",
  nextStep: "Send the one-page outline by Friday.",
};
const DRAFT = JSON.stringify({
  subject: "renewals outline",
  body: "Hi Dana,\n\nGood to hear how the shared sheet works for renewals today. The outline we talked about is on its way by Friday.\n\nDoes Tuesday still suit you for a second look?\n\nSam Vale",
});

function prospect(email: string | null = "dana@acme.test"): number {
  const id = ledger.upsertProspect({
    name: "Dana Reyes",
    email,
    title: "Chief Operating Officer",
    company: "Acme Freight",
  });
  ledger.enrollCadence({
    prospectId: id,
    playName: PLAY,
    nextDueAt: "2026-03-09T10:00:00.000Z",
    offer: { offer: OFFER, candidates: [], origin: "derived" },
  });
  return id;
}

function logCall(
  prospectId: number,
  outcome: CallOutcome = "interested",
  extra: Partial<LogCallRequest> = NOTES,
  member: string | null = null,
): number {
  const role = member == null ? "owner" : "member";
  // Names the offer the brief showed, so the call keeps it as the one made on the call.
  const offerKey = ledger.offerVersionKey(OFFER)!;
  const req = { outcome, playName: PLAY, offerKey, ...extra };
  return recordCall(prospectId, req, new Date(), member, role).id;
}

/** The play's first email to the prospect, sent and on record: a thread to reply in. */
async function intro(prospectId: number): Promise<void> {
  emailMock.mockResolvedValueOnce({
    status: "sent",
    request_id: "req-intro",
    cost: 0,
    email: { id: "mail-intro", provider_message_id: "mail-intro", status: "sent" },
  });
  const sent = await sendEmail(
    { to: "dana@acme.test", subject: "vendor renewals", body: "INTRO-BODY about renewals" },
    { playName: PLAY },
  );
  ledger.recordSequenceEvent({
    prospectId,
    playName: PLAY,
    stepIndex: 0,
    channel: "email",
    status: "sent",
    receiptId: sent.receiptId,
    metadata: { subject: "vendor renewals", body: "INTRO-BODY about renewals" },
  });
}

/** A logged conversation with confirmed notes and its drafted follow-up. */
async function drafted(outcome: CallOutcome = "interested") {
  const prospectId = prospect();
  const callId = logCall(prospectId, outcome);
  responses.push(DRAFT);
  const followup = await draftCallFollowup({ callId, actor: OWNER });
  return { prospectId, callId, followup };
}

/** The refusal a follow-up action ends in: its status, code and message. */
async function refusal(
  run: () => unknown,
): Promise<{ status: number; code?: string; message: string }> {
  try {
    await run();
  } catch (err) {
    if (err instanceof CallFollowupError)
      return { status: err.status, message: err.message, ...(err.code ? { code: err.code } : {}) };
    throw err;
  }
  throw new Error("expected a refusal");
}

const followupEvents = (prospectId: number) =>
  ledger
    .listSequenceEventsForProspect(prospectId)
    .filter((e) => e.step_index === CALL_FOLLOWUP_STEP);
const raw = () => (ledger as unknown as { db: Database }).db;

beforeEach(() => {
  shared = mkdtempSync(join(tmpdir(), "oneshot-gtm-followup-"));
  process.env["ONESHOT_GTM_SHARED"] = shared;
  ledger = new Ledger(":memory:");
  cfg = {
    founderName: "Sam Vale",
    productOneLiner: "Renewal tracking for operations teams",
    productDomain: null,
    doNotContact: null,
    emailIdentities: [
      {
        id: SENDER,
        provider: "oneshot",
        sendingDomain: "mail.example.com",
        maxPerDay: null,
        warmup: null,
      },
    ],
  };
  responses.length = 0;
  prompts.length = 0;
  duringComplete = null;
  emailMock.mockClear();
  process.env["AGENT_PRIVATE_KEY"] = "0xtest";
});
afterEach(() => {
  ledger.close();
  delete process.env["AGENT_PRIVATE_KEY"];
  process.env["ONESHOT_GTM_SHARED"] = sharedBefore;
  rmSync(shared, { recursive: true, force: true });
});

describe("drafting a call follow-up", () => {
  it("is offered for interested, meeting booked and not now", async () => {
    for (const outcome of ["interested", "meeting_booked", "not_now"] as const) {
      const { followup } = await drafted(outcome);
      expect(followup).toMatchObject({ subject: "renewals outline", revision: 1, flags: [] });
      expect(followup.body).toContain("Good to hear how the shared sheet works");
      expect(followup).not.toHaveProperty("stale");
      expect(followup).not.toHaveProperty("threaded");
    }
  });

  it("is refused for a call that reached nobody, and never pays for a draft", async () => {
    const prospectId = prospect();
    for (const outcome of [
      "no_answer",
      "voicemail",
      "gatekeeper",
      "wrong_person",
      "wrong_number",
    ] as const) {
      const callId = logCall(prospectId, outcome, { note: "rang out" });
      expect(await refusal(() => draftCallFollowup({ callId, actor: OWNER }))).toEqual({
        status: 409,
        message:
          "nobody spoke with the prospect on this call, so there is no conversation to follow up",
      });
      expect(callFollowupFor(callId, OWNER)).toBeNull();
    }
    expect(prompts).toEqual([]);
  });

  it("is refused for not interested, do not contact and a call with no outcome", async () => {
    for (const outcome of ["not_interested", "do_not_contact"] as const) {
      const callId = logCall(prospect(`${outcome}@acme.test`), outcome);
      expect(await refusal(() => draftCallFollowup({ callId, actor: OWNER }))).toEqual({
        status: 409,
        message: "no follow-up is written for a call logged not interested or do not contact",
      });
    }
    const unlogged = ledger.insertCall({
      prospectId: prospect("lee@acme.test"),
      startedAt: "2026-03-02T10:00:00.000Z",
      provider: "oneshot",
      note: "a note",
    });
    expect(await refusal(() => draftCallFollowup({ callId: unlogged, actor: OWNER }))).toEqual({
      status: 409,
      message: "log this call's outcome before writing a follow-up",
    });
    expect(prompts).toEqual([]);
  });

  it("is refused when nothing was confirmed, even with a transcript suggestion", async () => {
    const callId = logCall(prospect(), "interested", {});
    raw()
      .prepare("UPDATE calls SET summary_json = ? WHERE id = ?")
      .run(
        JSON.stringify({ outcome: "interested", note: "They want a demo", commitments: [] }),
        callId,
      );
    expect(await refusal(() => draftCallFollowup({ callId, actor: OWNER }))).toEqual({
      status: 409,
      message: "save your notes on this call first: a follow-up is written from what you confirmed",
    });
    expect(prompts).toEqual([]);
  });

  it("reads the confirmed notes and the call's offer, never the suggestion or another call", async () => {
    const prospectId = prospect();
    logCall(prospectId, "not_now", { note: "EARLIER-CALL said try again in spring" });
    const callId = logCall(prospectId);
    raw()
      .prepare("UPDATE calls SET summary_json = ?, transcript_json = ? WHERE id = ?")
      .run(
        JSON.stringify({
          outcome: "interested",
          note: "SUGGESTED-NOTE they asked about pricing tiers",
          commitments: ["SUGGESTED-PROMISE send a quote"],
          findings: [{ label: "Concern", text: "SUGGESTED-CONCERN budget is frozen", line: 0 }],
        }),
        JSON.stringify([{ speaker: "prospect", text: "TRANSCRIPT-LINE hello", startSec: 0 }]),
        callId,
      );
    responses.push(DRAFT);
    await draftCallFollowup({ callId, actor: OWNER });
    expect(prompts).toHaveLength(1);
    const prompt = prompts[0]!;
    for (const text of Object.values(NOTES)) expect(prompt).toContain(text);
    expect(prompt).toContain(`CALL OFFER (what the founder offered on the call): ${OFFER.offer}`);
    expect(prompt).toContain(`RETURN (what they get back): ${OFFER.return}`);
    expect(prompt).toContain("PROSPECT: Dana Reyes");
    expect(prompt).toContain("ROLE: Chief Operating Officer");
    expect(prompt).toContain("COMPANY: Acme Freight");
    expect(prompt).toContain("FOUNDER: Sam Vale");
    expect(prompt).toContain("logged: Interested");
    expect(prompt).toContain("VOICE (the founder's style settings; they bind):");
    expect(prompt).not.toMatch(/SUGGESTED-|TRANSCRIPT-LINE|EARLIER-CALL/);
    // No earlier email: nothing to recap.
    expect(prompt).not.toContain("PRIOR EMAILS (already sent");
    // The whole input, byte for byte: the offer the call kept is still theirs, so it is one block.
    const input = [
      "FOUNDER: Sam Vale",
      "PRODUCT: Renewal tracking for operations teams",
      "PROSPECT: Dana Reyes",
      "ROLE: Chief Operating Officer",
      "COMPANY: Acme Freight",
      "",
      `CALL (${ledger.getCall(callId)!.startedAt.slice(0, 10)}, logged: Interested; what the founder confirmed):`,
      `Note: ${NOTES.note}`,
      `Objection: ${NOTES.objection}`,
      `Current process: ${NOTES.currentProcess}`,
      `Next step: ${NOTES.nextStep}`,
      "",
      `CALL OFFER (what the founder offered on the call): ${OFFER.offer}`,
      `RETURN (what they get back): ${OFFER.return}`,
      `HOW (how the product delivers it): ${OFFER.steps}`,
      "",
      voiceBlock("followup").text,
      "",
      "PROSPECT_FIRST_NAME: Dana",
    ].join("\n");
    expect(prompt.endsWith(`\n${input}`)).toBe(true);
  });

  it("holds a draft that states a price, until the founder edits it out", async () => {
    const callId = logCall(prospect());
    const priced = JSON.stringify({
      subject: "renewals outline",
      body: "Hi Dana,\n\nThe outline is on its way by Friday. The audit is $500 for the first month.\n\nSam Vale",
    });
    // The draft, then the one repair turn, which leaves the price in.
    responses.push(priced, priced);
    const followup = await draftCallFollowup({ callId, actor: OWNER });
    expect(followup.flags).toContain("hard-ban:price");
    expect(
      await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 })),
    ).toMatchObject({
      status: 409,
      message: expect.stringContaining("draft held by lint (hard-ban:price"),
    });
    expect(emailMock).not.toHaveBeenCalled();
    expect(callFollowupFor(callId, OWNER)).not.toHaveProperty("sendStartedAt");
    const edited = saveCallFollowup({
      callId,
      actor: OWNER,
      revision: 1,
      subject: "renewals outline",
      body: "Hi Dana,\n\nThe outline is on its way by Friday, as promised on the call.\n\nSam Vale",
    });
    expect(edited).toMatchObject({ revision: 2, flags: [] });
    expect((await sendCallFollowup({ callId, actor: OWNER, revision: 2 })).sentAt).toBeTruthy();
    expect(emailMock).toHaveBeenCalledTimes(1);
  });
});

describe("what the draft and its prompt are checked for", () => {
  it("holds a price in the subject of a draft that is not a reply", async () => {
    const { callId } = await drafted();
    const priced = saveCallFollowup({
      callId,
      actor: OWNER,
      revision: 1,
      subject: "Pilot at $500",
      body: "Hi Dana,\n\nThe outline is on its way by Friday, as promised on the call.\n\nSam Vale",
    });
    expect(priced.flags).toContain("hard-ban:price");
    expect(
      await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 2 })),
    ).toMatchObject({ status: 409, message: expect.stringContaining("hard-ban:price") });
    expect(emailMock).not.toHaveBeenCalled();
  });

  it("does not hold a draft for naming no product: the prompt forbids introducing it again", async () => {
    // A one-liner that names the product, which a cadence follow-up must then name too.
    cfg = { ...cfg, productOneLiner: "Tally tracks vendor renewals for operations teams." };
    const { callId, followup } = await drafted();
    expect(followup.body).not.toContain("Tally");
    expect(followup.flags).toEqual([]);
    // One completion: the product line is not asked for in a repair turn either.
    expect(prompts).toHaveLength(1);
    expect((await sendCallFollowup({ callId, actor: OWNER, revision: 1 })).sentAt).toBeTruthy();
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  it("does not hold a confirmed next step that names the year's end, days before it", async () => {
    // Inside the last 14 days of the quarter, when a cadence email's year-end deadline is held.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00.000Z") });
    try {
      const callId = logCall(prospect(), "interested", {
        ...NOTES,
        nextStep: "Send the proposal before year-end.",
      });
      responses.push(DRAFT.replace("by Friday", "before year-end"));
      const followup = await draftCallFollowup({ callId, actor: OWNER });
      expect(followup.body).toContain("is on its way before year-end.");
      expect(followup.flags).toEqual([]);
      expect(prompts).toHaveLength(1);
      expect((await sendCallFollowup({ callId, actor: OWNER, revision: 1 })).sentAt).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still holds a year-end deadline that the call's saved notes do not name", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00.000Z") });
    try {
      const callId = logCall(prospect());
      const pressed = DRAFT.replace("by Friday", "before year-end");
      // The draft, then the one repair turn, which leaves the deadline in.
      responses.push(pressed, pressed);
      const followup = await draftCallFollowup({ callId, actor: OWNER });
      expect(followup.flags).toEqual(["closing-period"]);
      expect(
        await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 })),
      ).toMatchObject({ status: 409, message: expect.stringContaining("closing-period") });
      expect(emailMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the writer the offer's text, return and steps only: no approved term, price or hypothesis the call kept", async () => {
    const prospectId = prospect();
    // A fitted offer as a call keeps it: its named offer, an approved term with a price, and what is only assumed.
    const fitted = {
      ...OFFER,
      named: { id: "renewal-audit", version: 2 },
      value: "VALUE-HYPOTHESIS about a tenth of renewals lapsing",
      stall: "STALL-HYPOTHESIS that nobody owns the list",
      verify: "VERIFY-LINE count of renewals signed late",
      terms: "TERMS-LINE a four-week pilot at $500",
      hypotheses: ["ASSUMED-LINE they renew forty vendors a year"],
    };
    ledger.setCadenceOffer({ prospectId, playName: PLAY, offer: fitted, origin: "derived" });
    const callId = logCall(prospectId, "not_now");
    expect(ledger.getCallOffer(callId)).toMatchObject({
      named: fitted.named,
      terms: fitted.terms,
      value: fitted.value,
      hypotheses: fitted.hypotheses,
    });
    responses.push(DRAFT, DRAFT);
    await draftCallFollowup({ callId, actor: OWNER });
    // Also when the offer is switched and the writer gets both: neither brings its terms along.
    ledger.setCadenceOffer({
      prospectId,
      playName: PLAY,
      offer: { ...fitted, offer: "Cut one vendor this quarter" },
      origin: "derived",
    });
    await draftCallFollowup({ callId, actor: OWNER, revision: 1 });
    expect(prompts[1]).toContain("CURRENT OFFER (the founder's offer for this firm now");
    for (const prompt of prompts) {
      expect(prompt).toContain(`RETURN (what they get back): ${OFFER.return}`);
      expect(prompt).not.toMatch(
        /-HYPOTHESIS|VERIFY-LINE|TERMS-LINE|ASSUMED-LINE|\$500|renewal-audit/,
      );
    }
  });

  it("says an offer not known to be the one made on the call is only the one in force when it was logged", async () => {
    const prospectId = prospect();
    // Logged with no brief named: the call keeps the offer then in force, unverified.
    const req = { outcome: "not_now" as const, playName: PLAY, ...NOTES };
    const callId = recordCall(prospectId, req, new Date(), null, "owner").id;
    responses.push(DRAFT, DRAFT);
    await draftCallFollowup({ callId, actor: OWNER });
    expect(prompts[0]).toContain(
      `OFFER WHEN LOGGED (the founder's offer for this firm when the call was logged; not known to be the one made on the call): ${OFFER.offer}`,
    );
    expect(prompts[0]).not.toContain("CALL OFFER (what the founder offered on the call)");
    expect(prompts[0]).toContain(
      "OFFER WHEN LOGGED stands in for CALL OFFER as what this email may offer. Never say or imply it was discussed, offered or agreed on the call unless a CALL line says so.",
    );
    ledger.setCadenceOffer({
      prospectId,
      playName: PLAY,
      offer: { ...OFFER, offer: "Cut one vendor this quarter" },
      origin: "derived",
    });
    await draftCallFollowup({ callId, actor: OWNER, revision: 1 });
    expect(prompts[1]).toContain("it replaced OFFER WHEN LOGGED after the call): Cut one vendor");
  });
});

describe("a stale call follow-up", () => {
  it("goes stale when the prospect's offer is switched, and a regeneration writes toward the new one", async () => {
    const { prospectId, callId } = await drafted("not_now");
    const switched = { ...OFFER, offer: "Cut one vendor this quarter" };
    ledger.setCadenceOffer({ prospectId, playName: PLAY, offer: switched, origin: "derived" });
    const stale = callFollowupFor(callId, OWNER)!;
    expect(stale.stale!.reason).toContain("The prospect's offer changed");
    const refused = await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 }));
    expect(refused).toEqual({ status: 409, message: stale.stale!.reason });
    expect(emailMock).not.toHaveBeenCalled();
    // The refusal gave the claim back, and the call still has the offer it was made with.
    expect(callFollowupFor(callId, OWNER)).not.toHaveProperty("sendStartedAt");
    expect(ledger.getCall(callId)!.offer).toMatchObject({ offer: OFFER.offer });
    responses.push(DRAFT);
    const again = await draftCallFollowup({ callId, actor: OWNER, revision: 1 });
    expect(again).toMatchObject({ revision: 2 });
    expect(again).not.toHaveProperty("stale");
    expect(ledger.callFollowups.get(callId)!.offerKey).toBe(ledger.offerVersionKey(switched));
    // Both offers, each under its own label, and the rule that keeps them apart.
    const prompt = prompts[1]!;
    expect(prompt).toContain(`CALL OFFER (what the founder offered on the call): ${OFFER.offer}`);
    expect(prompt).toContain(
      "CURRENT OFFER (the founder's offer for this firm now; it replaced CALL OFFER after the call): Cut one vendor this quarter",
    );
    expect(prompt).toContain(`CURRENT RETURN (what they get back): ${OFFER.return}`);
    expect(prompt).toContain(
      "Never say or imply it was discussed, offered or agreed on the call unless a CALL line says so.",
    );
    expect(prompts[0]).not.toContain("CURRENT OFFER (the founder's offer");
    expect((await sendCallFollowup({ callId, actor: OWNER, revision: 2 })).sentAt).toBeTruthy();
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  it("with no offer today, writes from the one the call kept, or from the notes alone", async () => {
    const kept = { key: "0123456789abcdef", ...OFFER };
    const person = (email: string) => ledger.upsertProspect({ name: "Lee Park", email });
    const call = (prospectId: number, offer?: typeof kept) =>
      ledger.insertCall({
        prospectId,
        startedAt: "2026-03-02T10:00:00.000Z",
        outcome: "interested",
        note: "Wants the outline.",
        ...(offer ? { offer: { ...offer, ref: offerSnapshotRef(offer) } } : {}),
      });
    const withOffer = call(person("lee@acme.test"), kept);
    const bare = call(person("kim@acme.test"));
    responses.push(DRAFT, DRAFT);
    for (const callId of [withOffer, bare]) {
      const followup = await draftCallFollowup({ callId, actor: OWNER });
      expect(followup).not.toHaveProperty("stale");
      expect(ledger.callFollowups.get(callId)!.offerKey).toBeNull();
    }
    expect(prompts[0]).toContain(
      `CALL OFFER (what the founder offered on the call): ${OFFER.offer}`,
    );
    expect(prompts[1]).not.toContain("CALL OFFER (what the founder offered");
    for (const prompt of prompts)
      expect(prompt).not.toContain("CURRENT OFFER (the founder's offer");
  });

  it("goes stale when the confirmed notes change, and a regeneration replaces it", async () => {
    const { prospectId, callId } = await drafted();
    recordCall(
      prospectId,
      {
        outcome: "interested",
        callId,
        nextStep: "Call again on Monday.",
        read: { outcome: "interested", nextStep: NOTES.nextStep },
      },
      new Date(),
      null,
      "owner",
    );
    expect(callFollowupFor(callId, OWNER)!.stale!.reason).toContain("What you saved for this call");
    expect(
      await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 })),
    ).toMatchObject({
      status: 409,
      message: expect.stringContaining("changed after this was drafted"),
    });
    expect(emailMock).not.toHaveBeenCalled();
    responses.push(DRAFT.replace("by Friday", "on Monday"));
    const again = await draftCallFollowup({ callId, actor: OWNER, revision: 1 });
    expect(again).toMatchObject({ revision: 2 });
    expect(again).not.toHaveProperty("stale");
    expect(again.body).toContain("on Monday");
    expect(prompts[1]).toContain("Next step: Call again on Monday.");
  });

  it("a draft written while the notes changed is stale from the start", async () => {
    const prospectId = prospect();
    const callId = logCall(prospectId);
    responses.push(DRAFT);
    duringComplete = () =>
      recordCall(
        prospectId,
        {
          outcome: "interested",
          callId,
          objection: "No budget until June.",
          read: { outcome: "interested", objection: NOTES.objection },
        },
        new Date(),
        null,
        "owner",
      );
    const followup = await draftCallFollowup({ callId, actor: OWNER });
    expect(followup.stale!.reason).toContain("What you saved for this call");
  });
});

describe("writes against a revision", () => {
  it("refuses an edit or a regeneration that read another revision", async () => {
    const { callId } = await drafted();
    const edit = (revision: number) =>
      saveCallFollowup({
        callId,
        actor: OWNER,
        revision,
        subject: "outline",
        body: "Hi Dana, mine.",
      });
    expect(edit(1)).toMatchObject({ revision: 2, subject: "outline", body: "Hi Dana, mine." });
    const changed = {
      status: 409,
      code: "call_changed",
      message: "this follow-up was changed elsewhere; reload it and try again",
    };
    expect(await refusal(() => edit(1))).toEqual(changed);
    expect(await refusal(() => draftCallFollowup({ callId, actor: OWNER, revision: 1 }))).toEqual(
      changed,
    );
    // A first draft asked for by a page that never saw the one that exists.
    expect(await refusal(() => draftCallFollowup({ callId, actor: OWNER }))).toEqual(changed);
    expect(await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 }))).toEqual(
      changed,
    );
    expect(prompts).toHaveLength(1);
    expect(emailMock).not.toHaveBeenCalled();
    expect(callFollowupFor(callId, OWNER)).toMatchObject({ revision: 2, body: "Hi Dana, mine." });
  });

  it("keeps one of two drafts written at the same time", async () => {
    const callId = logCall(prospect());
    responses.push(DRAFT, DRAFT.replace("renewals outline", "second"));
    const both = await Promise.allSettled([
      draftCallFollowup({ callId, actor: OWNER }),
      draftCallFollowup({ callId, actor: OWNER }),
    ]);
    expect(both.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(callFollowupFor(callId, OWNER)).toMatchObject({ revision: 1 });
  });
});

describe("sending a call follow-up", () => {
  it("sends once, records the touch and stamps the follow-up", async () => {
    const { prospectId, callId } = await drafted();
    const before = ledger.getCadence(prospectId, PLAY)!;
    const sent = await sendCallFollowup({ callId, actor: OWNER, revision: 1 });
    expect(sent.sentAt).toBeTruthy();
    expect(sent).not.toHaveProperty("sendStartedAt");
    expect(emailMock).toHaveBeenCalledTimes(1);
    expect(emailMock.mock.calls[0]![0]).toMatchObject({
      to: "dana@acme.test",
      subject: "renewals outline",
    });
    // Keyed by the call and the send it began, so that send is never dispatched twice.
    const at = ledger.callFollowups.get(callId)!.sendStartedAt!;
    const key = outboundSendKey({ play: "call-followup", who: `call:${callId}`, step: at });
    expect(ledger.outboundSends.get(key)).toMatchObject({
      status: "confirmed",
      recipient: "dana@acme.test",
    });
    const events = followupEvents(prospectId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ play_name: PLAY, channel: "email", status: "sent" });
    expect(JSON.parse(events[0]!.metadata_json!)).toMatchObject({
      subject: "renewals outline",
      label: "call follow-up",
      callId,
    });
    // The cadence is where the call left it: the follow-up is no step of its plan.
    expect(ledger.getCadence(prospectId, PLAY)).toMatchObject({
      current_step: before.current_step,
      status: before.status,
    });
  });

  it("dispatches one email for two sends at once", async () => {
    const { prospectId, callId } = await drafted();
    const send = () => sendCallFollowup({ callId, actor: OWNER, revision: 1 });
    const both = await Promise.allSettled([send(), send()]);
    expect(both.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const lost = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409 });
    expect(emailMock).toHaveBeenCalledTimes(1);
    expect(followupEvents(prospectId)).toHaveLength(1);
  });

  it("never edits, regenerates or sends a sent follow-up again", async () => {
    const { prospectId, callId } = await drafted();
    await sendCallFollowup({ callId, actor: OWNER, revision: 1 });
    const sent = {
      status: 409,
      message: "this follow-up was sent; it can't be changed or sent again",
    };
    expect(
      await refusal(() =>
        saveCallFollowup({ callId, actor: OWNER, revision: 1, subject: "s", body: "b" }),
      ),
    ).toEqual(sent);
    expect(await refusal(() => draftCallFollowup({ callId, actor: OWNER, revision: 1 }))).toEqual(
      sent,
    );
    expect(await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 }))).toEqual(
      sent,
    );
    expect(emailMock).toHaveBeenCalledTimes(1);
    expect(followupEvents(prospectId)).toHaveLength(1);
    expect(prompts).toHaveLength(1);
    // A sent follow-up is history: a later offer change does not mark it stale.
    ledger.setCadenceOffer({ prospectId, playName: PLAY, offer: { ...OFFER, offer: "Another" } });
    expect(callFollowupFor(callId, OWNER)).not.toHaveProperty("stale");
  });

  it("refuses a prospect who opted out, and dispatches nothing", async () => {
    const { prospectId, callId } = await drafted();
    ledger.recordInboxReply({
      id: "reply-1",
      threadKey: "thread-1",
      prospectId,
      fromEmail: "dana@acme.test",
      body: "Please take me off your list.",
      receivedAt: "2026-03-03T09:00:00.000Z",
      kind: "unsubscribe",
    });
    expect(
      await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 })),
    ).toMatchObject({
      status: 409,
      message: expect.stringContaining("asked not to be contacted"),
    });
    expect(emailMock).not.toHaveBeenCalled();
    expect(followupEvents(prospectId)).toEqual([]);
    const after = callFollowupFor(callId, OWNER)!;
    expect(after).not.toHaveProperty("sentAt");
    expect(after).not.toHaveProperty("sendStartedAt");
  });

  it("refuses after a later call logged do not contact", async () => {
    const { prospectId, callId } = await drafted();
    logCall(prospectId, "do_not_contact", { note: "asked to be removed" });
    expect(
      await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 })),
    ).toMatchObject({
      status: 409,
      message: expect.stringContaining("asked not to be contacted"),
    });
    expect(emailMock).not.toHaveBeenCalled();
    expect(followupEvents(prospectId)).toEqual([]);
  });

  it("refuses a company on the do-not-contact list", async () => {
    const { prospectId, callId } = await drafted();
    cfg = { ...cfg, doNotContact: { domains: ["acme.test"], companies: [] } };
    expect(
      await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 })),
    ).toMatchObject({
      status: 409,
      message: expect.stringContaining("not sending"),
    });
    expect(emailMock).not.toHaveBeenCalled();
    expect(followupEvents(prospectId)).toEqual([]);
    expect(callFollowupFor(callId, OWNER)).not.toHaveProperty("sendStartedAt");
  });

  it("refuses a call corrected to an outcome that gets no follow-up", async () => {
    const { prospectId, callId } = await drafted();
    recordCall(
      prospectId,
      { outcome: "not_interested", callId, read: { outcome: "interested" } },
      new Date(),
      null,
      "owner",
    );
    expect(
      await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 })),
    ).toMatchObject({
      status: 409,
      message: "no follow-up is written for a call logged not interested or do not contact",
    });
    expect(emailMock).not.toHaveBeenCalled();
  });

  it("refuses a prospect with no email address", async () => {
    const callId = logCall(prospect(null));
    responses.push(DRAFT);
    await draftCallFollowup({ callId, actor: OWNER });
    expect(await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 }))).toEqual({
      status: 409,
      message: "this prospect has no email address",
    });
    expect(emailMock).not.toHaveBeenCalled();
  });

  it("gives the claim back when the provider refused the email", async () => {
    const { prospectId, callId } = await drafted();
    emailMock.mockResolvedValueOnce({
      status: "failed",
      request_id: "",
      cost: 0,
      email: { id: "", provider_message_id: "", status: "failed" },
    });
    expect(
      await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 })),
    ).toMatchObject({
      status: 502,
    });
    expect(callFollowupFor(callId, OWNER)).not.toHaveProperty("sendStartedAt");
    expect(followupEvents(prospectId)).toEqual([]);
    expect((await sendCallFollowup({ callId, actor: OWNER, revision: 1 })).sentAt).toBeTruthy();
    expect(emailMock).toHaveBeenCalledTimes(2);
    expect(followupEvents(prospectId)).toHaveLength(1);
  });

  const T0 = new Date("2026-03-02T10:00:00.000Z");
  const after = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
  /** The keyed record of the send the follow-up began at `at`. */
  const sendKey = (callId: number, at: Date = T0) =>
    outboundSendKey({ play: "call-followup", who: `call:${callId}`, step: at.toISOString() });
  const held = expect.stringContaining("its outcome is not confirmed yet");
  /** `seen`: pressed with the unconfirmed-send warning on the card. */
  const send = (callId: number, now: Date, revision = 1, seen = false) =>
    sendCallFollowup({ callId, actor: OWNER, revision, now, acknowledgeUnconfirmed: seen });
  const edit = (callId: number, now: Date, revision = 1) =>
    saveCallFollowup({
      callId,
      actor: OWNER,
      revision,
      subject: "renewals outline",
      body: "Hi Dana, edited.",
      now,
    });
  const read = (callId: number, now: Date) => callFollowupFor(callId, OWNER, now)!;
  const unknownOutcome = () =>
    emailMock.mockRejectedValueOnce(
      Object.assign(new Error("polling timed out"), { name: "JobTimeoutError", jobId: "job-1" }),
    );
  /** An attempt on the send's own record, as the send path writes it before any transport. */
  const attempt = (callId: number) =>
    ledger.outboundSends.claim({
      key: sendKey(callId),
      identityId: SENDER,
      transport: "oneshot",
      recipient: "dana@acme.test",
      subject: "renewals outline",
      body: "the attempt's body",
      messageId: null,
      sentEvidence: false,
    });
  /** A claim as a send leaves it: `keyed` is whether its mailbox records a send before making it. */
  const claimAtT0 = (callId: number, keyed = true) =>
    ledger.callFollowups.claimSend({ callId, revision: 1, at: T0.toISOString(), keyed });

  it("keeps an unconfirmed send locked for 15 minutes, then unlocks the draft with a warning", async () => {
    const { prospectId, callId } = await drafted();
    unknownOutcome();
    const unknown = await refusal(() => send(callId, T0));
    expect(unknown).toMatchObject({ status: 409, message: held });
    expect(unknown.message).toContain("may have gone out");
    // Younger than 15 minutes: locked, and a second click, an edit and a regeneration are refused.
    expect(read(callId, after(14))).toMatchObject({ sendStartedAt: T0.toISOString() });
    expect(await refusal(() => send(callId, after(14)))).toMatchObject({
      status: 409,
      message: held,
    });
    expect(await refusal(() => edit(callId, after(14)))).toMatchObject({
      status: 409,
      message: held,
    });
    expect(
      await refusal(() => draftCallFollowup({ callId, actor: OWNER, revision: 1, now: after(14) })),
    ).toMatchObject({ status: 409, message: held });
    expect(emailMock).toHaveBeenCalledTimes(1);
    expect(prompts).toHaveLength(1);
    // Older: open again, saying an earlier send was not confirmed.
    const unlocked = read(callId, after(16));
    expect(unlocked).toMatchObject({ unconfirmedSend: true, revision: 1 });
    expect(unlocked).not.toHaveProperty("sendStartedAt");
    expect(followupEvents(prospectId)).toEqual([]);
    // An edit keeps the warning; sending again is a new email, which is the risk taken.
    expect(edit(callId, after(17))).toMatchObject({ unconfirmedSend: true, revision: 2 });
    const sent = await send(callId, after(18), 2, true);
    expect(sent.sentAt).toBeTruthy();
    expect(sent).not.toHaveProperty("unconfirmedSend");
    expect(emailMock).toHaveBeenCalledTimes(2);
    expect(followupEvents(prospectId)).toHaveLength(1);
  });

  it("sends again after an unconfirmed send only when the press says the warning was seen", async () => {
    const { prospectId, callId } = await drafted();
    unknownOutcome();
    await refusal(() => send(callId, T0));
    const warning = {
      status: 409,
      message:
        "An earlier send of this follow-up was not confirmed: check whether it went out (the mailbox's Sent folder, where it has one), then press Send again.",
    };
    // A page loaded before the first Send presses it again, past the 15 minutes.
    expect(await refusal(() => send(callId, after(16)))).toEqual(warning);
    // So does one whose claim another tab's read had already given up.
    expect(read(callId, after(17))).toMatchObject({ unconfirmedSend: true });
    expect(await refusal(() => send(callId, after(18)))).toEqual(warning);
    expect(emailMock).toHaveBeenCalledTimes(1);
    // Pressed with the warning on the card, it sends.
    expect((await send(callId, after(19), 1, true)).sentAt).toBeTruthy();
    expect(emailMock).toHaveBeenCalledTimes(2);
    expect(followupEvents(prospectId)).toHaveLength(1);
  });

  it("gives an earlier send that also went out its own touch, without changing what was recorded as sent", async () => {
    const { prospectId, callId } = await drafted();
    unknownOutcome();
    await refusal(() => send(callId, T0));
    read(callId, after(16));
    edit(callId, after(17));
    const sent = await send(callId, after(18), 2, true);
    expect(sent).toMatchObject({ body: "Hi Dana, edited." });
    expect(followupEvents(prospectId)).toHaveLength(1);
    // The first send is found in the mailbox after all: both emails exist.
    ledger.outboundSends.mark(sendKey(callId, T0), "confirmed", { messageId: "mail-first" });
    expect(read(callId, after(30))).toMatchObject({
      body: "Hi Dana, edited.",
      sentAt: sent.sentAt,
    });
    const bodies = followupEvents(prospectId).map((e) => JSON.parse(e.metadata_json!).body);
    expect(bodies.toSorted()).toEqual(["Hi Dana, edited.", JSON.parse(DRAFT).body].toSorted());
    // Read again: no third touch.
    read(callId, after(31));
    expect(followupEvents(prospectId)).toHaveLength(2);
    expect(emailMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the warning through a regeneration, until the follow-up is sent", async () => {
    const { callId } = await drafted();
    unknownOutcome();
    await refusal(() => send(callId, T0));
    expect(read(callId, after(16))).toMatchObject({ unconfirmedSend: true });
    responses.push(DRAFT);
    const again = await draftCallFollowup({ callId, actor: OWNER, revision: 1, now: after(17) });
    expect(again).toMatchObject({ revision: 2, unconfirmedSend: true });
    expect(await send(callId, after(18), 2, true)).not.toHaveProperty("unconfirmedSend");
  });

  it("records any send given up earlier once its record turns accepted, after a redraft and a second give-up", async () => {
    const { prospectId, callId } = await drafted();
    unknownOutcome();
    await refusal(() => send(callId, T0));
    read(callId, after(16));
    responses.push(DRAFT.replace("by Friday", "on Monday"));
    await draftCallFollowup({ callId, actor: OWNER, revision: 1, now: after(17) });
    unknownOutcome();
    await refusal(() => send(callId, after(18), 2, true));
    expect(read(callId, after(40))).toMatchObject({ unconfirmedSend: true, revision: 2 });
    expect(emailMock).toHaveBeenCalledTimes(2);
    // The first send, two give-ups ago, is found in the mailbox after all.
    ledger.outboundSends.mark(sendKey(callId, T0), "confirmed", { messageId: "mail-first" });
    const sent = read(callId, after(41));
    expect(sent.sentAt).toBeTruthy();
    expect(sent.body).toContain("by Friday");
    expect(sent).not.toHaveProperty("unconfirmedSend");
    expect(followupEvents(prospectId)).toHaveLength(1);
    expect(await refusal(() => send(callId, after(42), 2))).toMatchObject({ status: 409 });
    expect(emailMock).toHaveBeenCalledTimes(2);
  });

  it("turns an attempt its process died in into an unknown one, so the Sent check can settle it", async () => {
    const { prospectId, callId } = await drafted();
    // The server stopped mid-send: the claim and a pending attempt are left.
    claimAtT0(callId);
    attempt(callId);
    raw()
      .prepare("UPDATE outbound_sends SET last_attempt_at = ? WHERE key = ?")
      .run(T0.toISOString(), sendKey(callId));
    expect(read(callId, after(1))).toMatchObject({ sendStartedAt: T0.toISOString() });
    expect(ledger.outboundSends.get(sendKey(callId))).toMatchObject({ status: "pending" });
    // Old enough to be no send in flight: unknown, which the confirm sweep reads.
    expect(read(callId, after(6))).toMatchObject({ sendStartedAt: T0.toISOString() });
    expect(ledger.outboundSends.get(sendKey(callId))).toMatchObject({ status: "uncertain" });
    // The sweep finds the copy in Sent.
    ledger.outboundSends.mark(sendKey(callId), "confirmed", { messageId: "mail-found" });
    const sent = read(callId, after(7));
    expect(sent.sentAt).toBeTruthy();
    expect(sent.body).toBe("the attempt's body");
    expect(followupEvents(prospectId)).toHaveLength(1);
    expect(emailMock).not.toHaveBeenCalled();
  });

  it("records a send its record shows accepted, whatever its age and whatever became of the prospect", async () => {
    const { prospectId, callId } = await drafted();
    unknownOutcome();
    await refusal(() => send(callId, T0));
    // They opt out meanwhile; then the record turns out accepted, under the subject it went out with.
    ledger.recordInboxReply({
      id: "reply-1",
      threadKey: "thread-1",
      prospectId,
      fromEmail: "dana@acme.test",
      body: "Please take me off your list.",
      receivedAt: "2026-03-03T09:00:00.000Z",
      kind: "unsubscribe",
    });
    ledger.outboundSends.mark(sendKey(callId), "confirmed", { messageId: "mail-late" });
    raw()
      .prepare("UPDATE outbound_sends SET subject = 'renewals outline, as sent' WHERE key = ?")
      .run(sendKey(callId));
    const sent = read(callId, after(1));
    expect(sent.sentAt).toBeTruthy();
    expect(sent).not.toHaveProperty("sendStartedAt");
    expect(sent).toMatchObject({
      subject: "renewals outline, as sent",
      body: JSON.parse(DRAFT).body,
    });
    expect(JSON.parse(followupEvents(prospectId)[0]!.metadata_json!)).toMatchObject({
      subject: "renewals outline, as sent",
      body: JSON.parse(DRAFT).body,
      callId,
    });
    // Read again: still one touch, and the provider was reached once in all.
    read(callId, after(30));
    expect(followupEvents(prospectId)).toHaveLength(1);
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  it("records a send given up as unconfirmed once its record turns accepted, over an edit made since", async () => {
    const { prospectId, callId } = await drafted();
    unknownOutcome();
    await refusal(() => send(callId, T0));
    expect(read(callId, after(16))).toMatchObject({ unconfirmedSend: true });
    edit(callId, after(17));
    ledger.outboundSends.mark(sendKey(callId), "confirmed", { messageId: "mail-late" });
    const sent = read(callId, after(40));
    // The email exists: the follow-up shows it as it went out, not the edit.
    expect(sent).toMatchObject({ body: JSON.parse(DRAFT).body });
    expect(sent.sentAt).toBeTruthy();
    expect(sent).not.toHaveProperty("unconfirmedSend");
    expect(followupEvents(prospectId)).toHaveLength(1);
    expect(await refusal(() => send(callId, after(41), 2))).toMatchObject({
      status: 409,
      message: "this follow-up was sent; it can't be changed or sent again",
    });
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  it("records a send that went out and was not recorded, on the next Send click, without sending", async () => {
    const { prospectId, callId } = await drafted();
    // The provider accepts the email, then the process stops before the touch is written.
    const record = vi.spyOn(ledger, "recordSequenceEvent").mockImplementationOnce(() => {
      throw new Error("stopped before the record");
    });
    await expect(send(callId, T0)).rejects.toThrow("stopped before the record");
    record.mockRestore();
    expect(emailMock).toHaveBeenCalledTimes(1);
    expect(followupEvents(prospectId)).toEqual([]);
    expect(ledger.callFollowups.get(callId)).toMatchObject({ sentAt: null });
    expect((await send(callId, after(1))).sentAt).toBeTruthy();
    expect(followupEvents(prospectId)).toHaveLength(1);
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  it("gives the claim back at once when the send's record says it failed before a mailbox took it", async () => {
    const { prospectId, callId } = await drafted();
    claimAtT0(callId);
    attempt(callId);
    ledger.outboundSends.mark(sendKey(callId), "failed");
    const open = read(callId, after(1));
    expect(open).not.toHaveProperty("sendStartedAt");
    expect(open).not.toHaveProperty("unconfirmedSend");
    expect(edit(callId, after(2))).toMatchObject({ revision: 2, body: "Hi Dana, edited." });
    expect((await send(callId, after(3), 2)).sentAt).toBeTruthy();
    expect(emailMock).toHaveBeenCalledTimes(1);
    // The edited text is what the provider got, not the failed attempt's.
    expect(String(emailMock.mock.calls[0]![0]["body"])).toContain("Hi Dana, edited.");
    expect(JSON.parse(followupEvents(prospectId)[0]!.metadata_json!).body).toBe("Hi Dana, edited.");
  });

  it("waits the 15 minutes for a failed attempt that was once unknown: that is no proof", async () => {
    const { callId } = await drafted();
    claimAtT0(callId);
    attempt(callId);
    ledger.outboundSends.mark(sendKey(callId), "uncertain");
    ledger.outboundSends.mark(sendKey(callId), "failed");
    expect(read(callId, after(14))).toMatchObject({ sendStartedAt: T0.toISOString() });
    expect(await refusal(() => send(callId, after(14)))).toMatchObject({
      status: 409,
      message: held,
    });
    expect(read(callId, after(16))).toMatchObject({ unconfirmedSend: true });
    expect(emailMock).not.toHaveBeenCalled();
  });

  it("releases at once a send that stopped before any attempt, on a mailbox that records before it sends", async () => {
    const { prospectId, callId } = await drafted();
    // The server stopped right after the claim: nothing was written for the send.
    claimAtT0(callId);
    const open = read(callId, after(1));
    expect(open).not.toHaveProperty("sendStartedAt");
    expect(open).not.toHaveProperty("unconfirmedSend");
    expect(emailMock).not.toHaveBeenCalled();
    expect(followupEvents(prospectId)).toEqual([]);
    expect(edit(callId, after(2))).toMatchObject({ revision: 2 });
  });

  it("waits the 15 minutes on a mailbox that keeps no keyed record, as the claim found it, whatever the mailbox is now", async () => {
    const { callId } = await drafted();
    // Their emails go out through a provider's own API, which writes no record of a send.
    const apiBox = { id: "api-box", provider: "smartlead", address: "sam@mail.example.com" };
    cfg = { ...cfg, emailIdentities: [apiBox] };
    ledger.assignSender("dana@acme.test", "api-box");
    // The send fails with nothing on record: on this mailbox that proves nothing.
    expect(await refusal(() => send(callId, T0))).toMatchObject({ status: 409, message: held });
    expect(ledger.callFollowups.get(callId)).toMatchObject({ sendKeyed: false });
    // The mailbox is switched to one that records first: the started send is judged as it was claimed.
    cfg = { ...cfg, emailIdentities: [{ ...apiBox, sendVia: "smtp" }] };
    expect(read(callId, after(14))).toMatchObject({ sendStartedAt: T0.toISOString() });
    expect(await refusal(() => edit(callId, after(14)))).toMatchObject({
      status: 409,
      message: held,
    });
    const unlocked = read(callId, after(16));
    expect(unlocked).toMatchObject({ unconfirmedSend: true });
    expect(unlocked).not.toHaveProperty("sendStartedAt");
    expect(emailMock).not.toHaveBeenCalled();
  });

  it("refuses a change to the call while its follow-up is being sent, and takes it once the send is settled", async () => {
    const { prospectId, callId } = await drafted();
    const correct = (now: Date) =>
      recordCall(
        prospectId,
        {
          outcome: "interested",
          callId,
          nextStep: "Call again on Monday.",
          read: { outcome: "interested", nextStep: NOTES.nextStep },
        },
        now,
        null,
        "owner",
      );
    const refused = expect.objectContaining({
      status: 409,
      message:
        "A follow-up for this call is being sent. Try again once it has gone out or unlocked.",
    });
    const slow = slowSend();
    const sending = send(callId, T0);
    await vi.waitFor(() => expect(emailMock).toHaveBeenCalledTimes(1));
    // Still running here: however old the claim, a save neither gives it up nor goes through.
    expect(() => correct(after(16))).toThrow(refused);
    expect(ledger.getCall(callId)!.nextStep).toBe(NOTES.nextStep);
    expect(ledger.callFollowups.get(callId)).toMatchObject({ sendStartedAt: T0.toISOString() });
    slow.finish();
    expect((await sending).sentAt).toBeTruthy();
    // Gone out: the call can be corrected again.
    expect(correct(after(17))).toMatchObject({ nextStep: "Call again on Monday." });
  });

  it("holds a call change through an unconfirmed send for 15 minutes; past them the save itself unlocks the draft", async () => {
    const prospectId = prospect();
    const callId = ledger.insertCall({
      prospectId,
      playName: PLAY,
      startedAt: "2026-03-02T09:00:00.000Z",
      outcome: "interested",
      note: "Wants the outline.",
      provider: "oneshot",
      callRef: "CA1",
      status: "ended",
    });
    responses.push(DRAFT);
    await draftCallFollowup({ callId, actor: OWNER });
    unknownOutcome();
    await refusal(() => send(callId, T0));
    const save = (now: Date) =>
      recordCall(prospectId, { outcome: "not_now", callId }, now, null, "owner");
    expect(() => save(after(5))).toThrow(expect.objectContaining({ status: 409 }));
    // Deleting the recording never waits for the send, nor settles it.
    const discard = (now: Date) => discardBridgedRecording(callId, { bridge: null, now });
    expect((await discard(after(5))).id).toBe(callId);
    expect(ledger.getCall(callId)!.discard).toBeTruthy();
    expect(ledger.callFollowups.get(callId)).toMatchObject({ sendStartedAt: T0.toISOString() });
    // Past the 15 minutes nobody has to open the card first: the save gives the send up and goes through.
    expect(save(after(16))).toMatchObject({ outcome: "not_now" });
    const unlocked = read(callId, after(16));
    expect(unlocked).toMatchObject({ unconfirmedSend: true });
    expect(unlocked).not.toHaveProperty("sendStartedAt");
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  it("saves do not contact while the follow-up is being sent, and still records that email", async () => {
    const { prospectId, callId } = await drafted();
    const slow = slowSend();
    const sending = send(callId, T0);
    await vi.waitFor(() => expect(emailMock).toHaveBeenCalledTimes(1));
    const optOut = recordCall(
      prospectId,
      { outcome: "do_not_contact", callId, read: { outcome: "interested", ...NOTES } },
      after(1),
      null,
      "owner",
    );
    expect(optOut).toMatchObject({ outcome: "do_not_contact" });
    slow.finish();
    expect((await sending).sentAt).toBeTruthy();
    expect(ledger.getCall(callId)!.outcome).toBe("do_not_contact");
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  /** A provider call that stays open until `finish` is called. */
  function slowSend(): { finish: () => void } {
    const slow = { finish: () => {} };
    emailMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          slow.finish = () =>
            resolve({
              status: "sent",
              request_id: "req-slow",
              cost: 0,
              email: { id: "mail-slow", provider_message_id: "mail-slow", status: "sent" },
            });
        }),
    );
    return slow;
  }

  it("never gives up a send still running here, however old, and refuses an edit meanwhile", async () => {
    const { callId } = await drafted();
    const slow = slowSend();
    const sending = send(callId, T0);
    await vi.waitFor(() => expect(emailMock).toHaveBeenCalledTimes(1));
    expect(read(callId, after(16))).toMatchObject({ sendStartedAt: T0.toISOString() });
    expect((await refusal(() => edit(callId, after(16)))).status).toBe(409);
    expect(
      (
        await refusal(() =>
          draftCallFollowup({ callId, actor: OWNER, revision: 1, now: after(16) }),
        )
      ).status,
    ).toBe(409);
    expect(await refusal(() => send(callId, after(16)))).toMatchObject({
      status: 409,
      message: held,
    });
    slow.finish();
    expect((await sending).sentAt).toBeTruthy();
    expect(read(callId, after(17))).toMatchObject({ body: JSON.parse(DRAFT).body });
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  it("a send that finishes after its claim was given up still stamps the follow-up sent, as it went out", async () => {
    const { prospectId, callId } = await drafted();
    const slow = slowSend();
    const sending = send(callId, T0);
    await vi.waitFor(() => expect(emailMock).toHaveBeenCalledTimes(1));
    // Given up elsewhere (another server on this ledger), then edited.
    ledger.callFollowups.releaseUnconfirmed({ callId, at: T0.toISOString() });
    ledger.callFollowups.edit({ callId, draft: { subject: "s", body: "Edited since." }, read: 1 });
    slow.finish();
    const sent = await sending;
    expect(sent.sentAt).toBeTruthy();
    expect(sent).toMatchObject({ subject: "renewals outline", body: JSON.parse(DRAFT).body });
    expect(sent).not.toHaveProperty("unconfirmedSend");
    expect(JSON.parse(followupEvents(prospectId)[0]!.metadata_json!).body).toBe(
      JSON.parse(DRAFT).body,
    );
    expect(await refusal(() => send(callId, after(20), 2))).toMatchObject({
      status: 409,
      message: "this follow-up was sent; it can't be changed or sent again",
    });
    expect(emailMock).toHaveBeenCalledTimes(1);
    expect(followupEvents(prospectId)).toHaveLength(1);
  });
});

describe("a follow-up in the prospect's email thread", () => {
  it("replies under the first email, with that thread's subject", async () => {
    const prospectId = prospect();
    await intro(prospectId);
    const callId = logCall(prospectId);
    responses.push(DRAFT);
    const followup = await draftCallFollowup({ callId, actor: OWNER });
    expect(followup).toMatchObject({ subject: "Re: vendor renewals", threaded: true });
    expect(prompts[0]).toContain(
      "PRIOR EMAILS (already sent in the thread this email replies in):",
    );
    expect(prompts[0]).toContain("INTRO-BODY about renewals");
    // The thread's subject stays, whatever an edit sends.
    const edited = saveCallFollowup({
      callId,
      actor: OWNER,
      revision: 1,
      subject: "Pilot at $500",
      body: followup.body,
    });
    expect(edited).toMatchObject({ subject: "Re: vendor renewals", flags: [] });
    await sendCallFollowup({ callId, actor: OWNER, revision: edited.revision });
    expect(emailMock).toHaveBeenCalledTimes(2);
    expect(emailMock.mock.calls[1]![0]).toMatchObject({
      subject: "Re: vendor renewals",
      reply_to_email_id: "mail-intro",
    });
    expect(JSON.parse(followupEvents(prospectId)[0]!.metadata_json!)).toMatchObject({
      subject: "Re: vendor renewals",
    });
  });

  it("is refused, never sent as a new email, when the mailbox rejects the reply target", async () => {
    const prospectId = prospect();
    await intro(prospectId);
    const callId = logCall(prospectId);
    responses.push(DRAFT);
    await draftCallFollowup({ callId, actor: OWNER });
    emailMock.mockRejectedValueOnce(
      Object.assign(new Error("Email send failed"), {
        statusCode: 404,
        responseBody: JSON.stringify({ error: "reply_target_not_found" }),
      }),
    );
    expect(await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 }))).toEqual({
      status: 409,
      message:
        "This thread can't be replied in from this mailbox. Regenerate writes it as a new email.",
    });
    // The intro and the refused reply: no second attempt as a new email.
    expect(emailMock).toHaveBeenCalledTimes(2);
    expect(callFollowupFor(callId, OWNER)).toMatchObject({ threaded: true, revision: 1 });
    expect(callFollowupFor(callId, OWNER)).not.toHaveProperty("sendStartedAt");
    expect(followupEvents(prospectId)).toEqual([]);
    // The way out: the next draft is a new email with its own subject, and that one sends.
    responses.push(DRAFT);
    const fresh = await draftCallFollowup({ callId, actor: OWNER, revision: 1 });
    expect(fresh).toMatchObject({ subject: "renewals outline", revision: 2 });
    expect(fresh).not.toHaveProperty("threaded");
    expect(prompts[1]).not.toContain("PRIOR EMAILS (already sent");
    expect((await sendCallFollowup({ callId, actor: OWNER, revision: 2 })).sentAt).toBeTruthy();
    expect(emailMock.mock.calls[2]![0]).toMatchObject({ subject: "renewals outline" });
    expect(emailMock.mock.calls[2]![0]).not.toHaveProperty("reply_to_email_id");
    expect(followupEvents(prospectId)).toHaveLength(1);
  });

  it("refuses a correction of the call made while the send looks up its thread: the reviewed email goes", async () => {
    const { prospectId, callId } = await drafted();
    const lookup = vi.spyOn(ledger, "listSequenceEventsForProspectPlay");
    let refused: unknown;
    lookup.mockImplementationOnce((...args) => {
      try {
        recordCall(
          prospectId,
          {
            outcome: "interested",
            callId,
            nextStep: "Call again on Monday.",
            read: { outcome: "interested", nextStep: NOTES.nextStep },
          },
          new Date(),
          null,
          "owner",
        );
      } catch (err) {
        refused = err;
      }
      return Ledger.prototype.listSequenceEventsForProspectPlay.apply(ledger, args);
    });
    const sent = await sendCallFollowup({ callId, actor: OWNER, revision: 1 });
    lookup.mockRestore();
    // The claim was taken first, so the correction waited and the call the email states stood.
    expect(refused).toMatchObject({ status: 409 });
    expect(ledger.getCall(callId)!.nextStep).toBe(NOTES.nextStep);
    expect(sent.sentAt).toBeTruthy();
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  const threadChanged = {
    status: 409,
    message:
      "The email thread this follow-up would reply in changed after it was drafted. Regenerate it.",
  };

  it("is not sent as a new email once a thread exists that it was not written for", async () => {
    const { prospectId, callId } = await drafted();
    await intro(prospectId);
    expect(await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 }))).toEqual(
      threadChanged,
    );
    expect(emailMock).toHaveBeenCalledTimes(1);
    expect(callFollowupFor(callId, OWNER)).not.toHaveProperty("sendStartedAt");
    responses.push(DRAFT);
    const again = await draftCallFollowup({ callId, actor: OWNER, revision: 1 });
    expect(again).toMatchObject({ subject: "Re: vendor renewals", threaded: true });
    await sendCallFollowup({ callId, actor: OWNER, revision: 2 });
    expect(emailMock.mock.calls[1]![0]).toMatchObject({ reply_to_email_id: "mail-intro" });
  });

  it("is not sent as a reply once the thread it was written for is gone", async () => {
    const prospectId = prospect();
    await intro(prospectId);
    const callId = logCall(prospectId);
    responses.push(DRAFT);
    expect(await draftCallFollowup({ callId, actor: OWNER })).toMatchObject({ threaded: true });
    // The first email's send record is no longer on its step: nothing to reply under.
    raw().exec("UPDATE sequence_events SET receipt_id = NULL WHERE step_index = 0");
    expect(await refusal(() => sendCallFollowup({ callId, actor: OWNER, revision: 1 }))).toEqual(
      threadChanged,
    );
    expect(emailMock).toHaveBeenCalledTimes(1);
    responses.push(DRAFT);
    const again = await draftCallFollowup({ callId, actor: OWNER, revision: 1 });
    expect(again).toMatchObject({ subject: "renewals outline" });
    expect(again).not.toHaveProperty("threaded");
    await sendCallFollowup({ callId, actor: OWNER, revision: 2 });
    expect(emailMock.mock.calls[1]![0]).toMatchObject({ subject: "renewals outline" });
    expect(emailMock.mock.calls[1]![0]).not.toHaveProperty("reply_to_email_id");
  });
});

describe("who may write a call's follow-up", () => {
  it("is the member who placed the call or an owner, never a teammate", async () => {
    const prospectId = prospect();
    const callId = logCall(prospectId, "interested", NOTES, "jo@example.com");
    const teammate = { email: "mia@example.com", role: "member" as const };
    const caller = { email: "Jo@Example.com", role: "member" as const };
    const forbidden = {
      status: 403,
      message: "only the member who placed this call, or an owner, can write its follow-up",
    };
    expect(await refusal(() => draftCallFollowup({ callId, actor: teammate }))).toEqual(forbidden);
    expect(await refusal(() => callFollowupFor(callId, teammate))).toEqual(forbidden);
    responses.push(DRAFT);
    expect(await draftCallFollowup({ callId, actor: caller })).toMatchObject({ revision: 1 });
    expect(
      await refusal(() =>
        saveCallFollowup({ callId, actor: teammate, revision: 1, subject: "s", body: "b" }),
      ),
    ).toEqual(forbidden);
    expect(await refusal(() => sendCallFollowup({ callId, actor: teammate, revision: 1 }))).toEqual(
      forbidden,
    );
    expect(emailMock).not.toHaveBeenCalled();
    expect(callFollowupFor(callId, { email: "owner@example.com", role: "owner" })).toMatchObject({
      revision: 1,
    });
    // A call with no recorded member is the owner's: no member writes its follow-up.
    const ownerCall = logCall(prospect("lee@acme.test"));
    expect(await refusal(() => draftCallFollowup({ callId: ownerCall, actor: caller }))).toEqual(
      forbidden,
    );
    expect(await refusal(() => callFollowupFor(999, OWNER))).toEqual({
      status: 404,
      message: "call not found",
    });
  });
});

const inSeconds = (s: number) => new Date(Date.now() + s * 1000);
const day = (n: number) => `2026-03-0${n}T10:00:00.000Z`;

describe("a sent follow-up among the play's other events", () => {
  const email = (
    prospectId: number,
    playName: string,
    stepIndex: number,
    at: string,
    text: string,
  ) =>
    ledger.recordSequenceEvent({
      prospectId,
      playName,
      stepIndex,
      channel: "email",
      status: "sent",
      createdAt: at,
      metadata: { subject: `${text} subject`, body: `${text} body`, label: text },
    });

  it("is not taken for the start of the cadence's current call step", () => {
    const STEPS = "__followup_steps";
    registerSequence({
      playName: STEPS,
      steps: [1, 2, 3].map((i) => ({
        dayOffset: i + 2,
        channel: "email" as const,
        label: `touch ${i}`,
        breakOnReply: true,
        builder: async () => ({ kind: "email" as const, subject: "hello", body: "hello" }),
      })),
    });
    cfg = {
      ...cfg,
      calls: { enabled: true, cadenceStep: { position: 3, delayDays: 2, holdDays: 3 } },
    };
    const id = ledger.upsertProspect({
      name: "Dana Reyes",
      email: "dana@acme.test",
      phone: "+15126531187",
    });
    enrollInCadence({ prospectId: id, playName: STEPS });
    ledger.advanceCadence({
      prospectId: id,
      playName: STEPS,
      newStep: 1,
      nextDueAt: new Date().toISOString(),
    });
    const bridged = ledger.insertCall({
      prospectId: id,
      playName: STEPS,
      startedAt: inSeconds(60).toISOString(),
      provider: "bridge",
      callRef: "CA1",
      status: "ended",
    });
    // An earlier call's follow-up goes out after this call was placed, before it is logged.
    email(id, STEPS, CALL_FOLLOWUP_STEP, inSeconds(120).toISOString(), "FOLLOWUP");
    recordCall(id, { outcome: "no_answer", callId: bridged, playName: STEPS }, inSeconds(180));
    expect(ledger.getCadence(id, STEPS)!.current_step).toBe(2);
    const steps = ledger.listSequenceEventsForProspectPlay(id, STEPS);
    expect(steps.filter((e) => e.channel === "call")).toHaveLength(1);
  });

  it("is among the three newest emails a later follow-up's writer reads, by when they were sent", async () => {
    const prospectId = prospect();
    await intro(prospectId);
    email(prospectId, PLAY, 1, inSeconds(60).toISOString(), "SECOND");
    email(prospectId, PLAY, 2, inSeconds(120).toISOString(), "THIRD");
    // An earlier call follow-up sent as a reply in this thread, and one sent in another.
    const followup = (at: Date, text: string, thread: string) =>
      ledger.recordSequenceEvent({
        prospectId,
        playName: PLAY,
        stepIndex: CALL_FOLLOWUP_STEP,
        channel: "email",
        status: "sent",
        createdAt: at.toISOString(),
        metadata: { subject: `${text} subject`, body: `${text} body`, thread },
      });
    followup(inSeconds(180), "FOLLOWUP", "mail-intro");
    followup(inSeconds(240), "ELSEWHERE", "mail-of-another-thread");
    const callId = logCall(prospectId);
    responses.push(DRAFT);
    await draftCallFollowup({ callId, actor: OWNER });
    for (const kept of ["SECOND", "THIRD", "FOLLOWUP"])
      expect(prompts[0]).toContain(`${kept} body`);
    expect(prompts[0]).not.toContain("INTRO-BODY about renewals");
    expect(prompts[0]).not.toContain("ELSEWHERE body");
  });

  it("is among the newest emails the call brief reads, and its last email sent", async () => {
    const prospectId = prospect();
    email(prospectId, PLAY, 0, day(1), "INTRO");
    email(prospectId, PLAY, 1, day(2), "SECOND");
    email(prospectId, PLAY, 2, day(3), "THIRD");
    email(prospectId, PLAY, CALL_FOLLOWUP_STEP, day(4), "FOLLOWUP");
    responses.push(
      JSON.stringify({
        opener: "Hi Dana, this is Sam. I wrote to you about renewals.",
        offer: "We get every vendor renewal signed before it lapses.",
        questions: ["How do you track renewals today?"],
        objections: [],
        voicemail: "Hi Dana, Sam here about renewals. I'll follow up by email.",
        gatekeeper: null,
      }),
    );
    const brief = await callBriefFor({ prospectId, playName: PLAY });
    for (const kept of ["SECOND", "THIRD", "FOLLOWUP"])
      expect(prompts[0]).toContain(`${kept} body`);
    expect(prompts[0]).not.toContain("INTRO body");
    expect(brief.context).toContainEqual({ label: "Last email sent", text: "FOLLOWUP subject" });
  });
});

describe("a follow-up after a call that was the first touch", () => {
  /** An approved queue row on the call channel with its offer, and its linked prospect. */
  function firstCall() {
    const id = ledger.enqueueTarget({
      playName: PLAY,
      dedupeKey: "first-call-1",
      source: "test",
      payload: {
        name: "Dana Reyes",
        email: "dana@acme.test",
        company: "Acme Freight",
        title: "Chief Operating Officer",
        phone: "+15126531187",
        offer: OFFER,
      },
    })!;
    ledger.setQueueChannel(id, "call");
    ledger.setQueueStatus({ id, status: "approved" });
    return { id, prospectId: linkFirstCallProspect(id)! };
  }
  const log = (prospectId: number, req: LogCallRequest) =>
    recordCall(prospectId, req, new Date(), null, "owner").id;

  it("is written from the call's own offer and sent as a new thread, starting no cadence", async () => {
    const { id, prospectId } = firstCall();
    const offerKey = ledger.offerVersionKey(OFFER)!;
    const callId = log(prospectId, {
      outcome: "interested",
      firstTouchQueueId: id,
      offerKey,
      ...NOTES,
    });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "sent", channel: "call" });
    responses.push(DRAFT);
    const followup = await draftCallFollowup({ callId, actor: OWNER });
    expect(followup).toMatchObject({ subject: "renewals outline", flags: [] });
    expect(followup).not.toHaveProperty("stale");
    expect(followup).not.toHaveProperty("threaded");
    expect(ledger.callFollowups.get(callId)!.offerKey).toBe(offerKey);
    expect(prompts[0]).toContain(
      `CALL OFFER (what the founder offered on the call): ${OFFER.offer}`,
    );
    expect(prompts[0]).not.toContain("CURRENT OFFER (the founder's offer");
    expect(prompts[0]).not.toContain("PRIOR EMAILS (already sent");
    expect((await sendCallFollowup({ callId, actor: OWNER, revision: 1 })).sentAt).toBeTruthy();
    expect(emailMock).toHaveBeenCalledTimes(1);
    expect(emailMock.mock.calls[0]![0]).toMatchObject({
      to: "dana@acme.test",
      subject: "renewals outline",
    });
    expect(emailMock.mock.calls[0]![0]).not.toHaveProperty("reply_to_email_id");
    // The first call stays the play's step 0; the email is a touch beside it.
    expect(ledger.listSequenceEventsForProspect(prospectId)).toMatchObject([
      { step_index: 0, channel: "call", play_name: PLAY },
      { step_index: CALL_FOLLOWUP_STEP, channel: "email", play_name: PLAY, status: "sent" },
    ]);
    expect(ledger.listCadencesForProspect(prospectId)).toEqual([]);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "sent", channel: "call" });
  });

  it("is not held for a new thread's subject that says it is following up", async () => {
    const { id, prospectId } = firstCall();
    const callId = log(prospectId, { outcome: "interested", firstTouchQueueId: id, ...NOTES });
    responses.push(DRAFT.replace("renewals outline", "Following up on our call"));
    const followup = await draftCallFollowup({ callId, actor: OWNER });
    expect(followup).toMatchObject({ subject: "Following up on our call", flags: [] });
    // One completion: no repair turn asks for another subject.
    expect(prompts).toHaveLength(1);
    expect((await sendCallFollowup({ callId, actor: OWNER, revision: 1 })).sentAt).toBeTruthy();
    expect(emailMock.mock.calls[0]![0]).toMatchObject({ subject: "Following up on our call" });
  });

  it("a later follow-up replies in the thread the first one started", async () => {
    const { id, prospectId } = firstCall();
    const first = log(prospectId, { outcome: "interested", firstTouchQueueId: id, ...NOTES });
    responses.push(DRAFT, DRAFT);
    await draftCallFollowup({ callId: first, actor: OWNER });
    await sendCallFollowup({ callId: first, actor: OWNER, revision: 1 });
    // No first email exists for this person: the earlier follow-up is the thread.
    const second = log(prospectId, { outcome: "meeting_booked", note: "Booked Tuesday at ten." });
    const followup = await draftCallFollowup({ callId: second, actor: OWNER });
    expect(followup).toMatchObject({ subject: "Re: renewals outline", threaded: true });
    expect(prompts[1]).toContain(
      "PRIOR EMAILS (already sent in the thread this email replies in):",
    );
    // The follow-up that began the thread is in it.
    expect(prompts[1]).toContain("Good to hear how the shared sheet works");
    await sendCallFollowup({ callId: second, actor: OWNER, revision: 1 });
    // The reply records the thread it went into.
    expect(JSON.parse(followupEvents(prospectId).at(-1)!.metadata_json!)).toMatchObject({
      thread: "mail-followup",
    });
    expect(emailMock.mock.calls[1]![0]).toMatchObject({
      subject: "Re: renewals outline",
      reply_to_email_id: "mail-followup",
    });
  });

  it("is not offered when the first call reached nobody", async () => {
    const { id, prospectId } = firstCall();
    const callId = log(prospectId, {
      outcome: "no_answer",
      firstTouchQueueId: id,
      note: "rang out",
    });
    // The row is back in review as an email intro.
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", channel: "email" });
    expect(await refusal(() => draftCallFollowup({ callId, actor: OWNER }))).toEqual({
      status: 409,
      message:
        "nobody spoke with the prospect on this call, so there is no conversation to follow up",
    });
    expect(callFollowupFor(callId, OWNER)).toBeNull();
    expect(prompts).toEqual([]);
    expect(emailMock).not.toHaveBeenCalled();
  });
});
