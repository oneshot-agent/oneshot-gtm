import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Ledger } from "../../core/src/ledger.ts";

// A follow-up to someone whose stored title names another employer is flagged
// in its preview and never leaves the unattended runner; a confirmed single
// send, or an approval on the queue row the sequence started from, clears it.
// Real ledger, stubbed model and provider.

let ledger: Ledger;
let drafts = 0;
const sent: string[] = [];
/** Replays asked for as a reply with no thread: those can deliver nothing. */
const recordOnly: string[] = [];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    loadConfig: () => ({
      founderName: "Founder",
      productOneLiner: "thing",
      cadenceOverrides: null,
      directMailMotions: { multiplier: null },
      linkedinContinuation: false,
    }),
    sendEmail: async (input: { to: string; requireThread?: boolean; thread?: unknown }) => {
      (input.requireThread && !input.thread ? recordOnly : sent).push(input.to);
      const receiptId = ledger.recordReceipt({
        playName: PLAY,
        callType: "email",
        costUsd: 0,
        status: "ok",
      } as never);
      return { receiptId, result: {} };
    },
  };
});
vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  complete: async () => {
    drafts++;
    return { content: JSON.stringify({ subject: "Cohort", body: "Would your members use it?" }) };
  },
}));

const {
  cadenceStepAccepted,
  enrollInCadence,
  previewCadenceStep,
  runCadenceStepForProspect,
  sendCadenceStep,
} = await import("../src/_cadence.ts");
const { outboundSendKey } = await import("@oneshot-gtm/core");
await import("../src/multiplier.ts"); // registers the sequence

const PLAY = "multiplier";
const FLAG = "title-company-conflict";
const email = "jo@lumo.example";
const KEY = "controller at cedar craft @ lumo";

function enroll(title: string, approved?: string): { prospectId: number; playName: string } {
  const prospectId = ledger.upsertProspect({ name: "Jo Park", email, company: "Lumo", title });
  const queueId = ledger.enqueueTarget({
    playName: PLAY,
    payload: { email, company: "Lumo", title, ...(approved && { titleCompanyApproved: approved }) },
    dedupeKey: email,
    source: "find:x",
  })!;
  ledger.setQueueStatus({ id: queueId, status: "sent" });
  enrollInCadence({ prospectId, playName: PLAY, queueId });
  return { prospectId, playName: PLAY };
}
const flagsOf = async (input: { prospectId: number; playName: string }) => {
  const preview = await previewCadenceStep(input);
  return "flags" in preview ? preview.flags : [];
};

beforeEach(() => {
  ledger = new Ledger(":memory:");
  drafts = 0;
  sent.length = recordOnly.length = 0;
});
afterEach(() => ledger.close());

it("flags the preview, and only for a conflicting title", async () => {
  expect(await flagsOf(enroll("Controller at Cedar Craft"))).toContain(FLAG);
  ledger.close();
  ledger = new Ledger(":memory:");
  expect(await flagsOf(enroll("Controller at Lumo"))).not.toContain(FLAG);
});

it("clears for a title corrected on the row, though the prospect was stored with the old one", async () => {
  ledger.upsertProspect({ email, company: "Lumo", title: "Controller at Cedar Craft" });
  const row = enroll("Controller");
  expect(ledger.getProspectById(row.prospectId)?.title).toBe("Controller at Cedar Craft");
  expect(await flagsOf(row)).not.toContain(FLAG);
});

it("holds again when later research moves the prospect to another company", async () => {
  const row = enroll("Controller at Lumo");
  ledger.setProspectCurrentRole(row.prospectId, { company: "Birch Mills" });
  ledger.setProspectDossier(
    row.prospectId,
    JSON.stringify({ person: { researchedAt: "2026-11-02T00:00:00Z" }, product: null }),
  );
  expect(await flagsOf(row)).toContain(FLAG);
});

it("carries over the approval given on the queue row", async () => {
  const row = enroll("Controller at Cedar Craft", KEY);
  expect(await flagsOf(row)).not.toContain(FLAG);
});

it("holds the unattended run before a draft is paid for", async () => {
  const out = await runCadenceStepForProspect({
    ...enroll("Controller at Cedar Craft"),
    dryRun: false,
  });
  expect(out).toMatchObject({
    action: "skipped",
    note: "held: title-company-conflict: the title names Cedar Craft, but the company is Lumo — preview it on /cadences",
  });
  expect(drafts).toBe(0);
  expect(sent).toEqual([]);
});

it("refuses Send until it is confirmed, whether or not the stored preview has the flag", async () => {
  const row = enroll("Controller at Cedar Craft");
  const store = (flags: string[]) =>
    ledger.setCadenceDraft({
      ...row,
      draft: {
        subject: "Cohort",
        body: "Would your members use it?",
        flags,
        payload: { kind: "email", subject: "Cohort", body: "Would your members use it?" },
      },
    });
  const confirm = { ...row, confirmStale: true };
  store([]);
  await expect(sendCadenceStep(confirm)).rejects.toThrow("the title names Cedar Craft");
  store([FLAG, "em-dash"]);
  const confirmEmployer = { step: 1, key: KEY };
  // The confirmation answers the title only, never the lint.
  await expect(sendCadenceStep({ ...confirm, confirmEmployer })).rejects.toThrow(
    "draft held by lint (em-dash)",
  );
  store([FLAG]);
  await expect(sendCadenceStep(confirm)).rejects.toThrow(FLAG);
  // Nor another step, or another title or company than the one confirmed.
  await expect(
    sendCadenceStep({ ...confirm, confirmEmployer: { step: 2, key: KEY } }),
  ).rejects.toThrow("moved to another step");
  await expect(
    sendCadenceStep({ ...confirm, confirmEmployer: { step: 1, key: "cfo @ lumo" } }),
  ).rejects.toThrow(FLAG);
  expect(sent).toEqual([]);
  const out = await sendCadenceStep({ ...confirm, confirmEmployer });
  expect(out.receiptIds).toHaveLength(1);
  expect(sent).toEqual([email]);
});

/** A held prospect whose first follow-up the ledger has a send attempt for. */
function attempted(status: "submitted" | "failed" | "uncertain") {
  const row = enroll("Controller at Cedar Craft");
  const payload = { kind: "email" as const, subject: "Cohort", body: "Would they use it?" };
  ledger.setCadenceDraft({
    ...row,
    draft: { subject: payload.subject, body: payload.body, flags: [FLAG], payload },
  });
  const key = outboundSendKey({ play: PLAY, who: `prospect:${row.prospectId}`, step: 1 });
  ledger.outboundSends.claim({
    key,
    identityId: "id-1",
    transport: "smtp",
    recipient: email,
    subject: payload.subject,
    body: payload.body,
    messageId: null,
    sentEvidence: false,
  });
  ledger.outboundSends.mark(key, status);
  return row;
}
const stepOf = (row: { prospectId: number; playName: string }) =>
  ledger.getCadence(row.prospectId, row.playName)?.current_step;

it("records a held step the provider already accepted, without sending it again", async () => {
  const clicked = attempted("submitted");
  expect(cadenceStepAccepted(clicked)).toBe(true);
  expect(await sendCadenceStep(clicked)).toMatchObject({
    note: "accepted email reconciled without re-send",
  });
  expect(ledger.hasSentSequenceEvent(clicked.prospectId, PLAY, 1)).toBe(true);
  expect(stepOf(clicked)).toBe(1);
  ledger.close();
  ledger = new Ledger(":memory:");
  const unattended = attempted("submitted");
  await runCadenceStepForProspect({ ...unattended, dryRun: false });
  expect(stepOf(unattended)).toBe(1);
  expect(recordOnly).toEqual([email, email]);
  expect(sent).toEqual([]);
  expect(drafts).toBe(0);
});

it("moves on a held step whose event was already recorded", async () => {
  const row = attempted("failed");
  ledger.recordSequenceEvent({
    ...row,
    stepIndex: 1,
    channel: "email",
    status: "sent",
    metadata: {},
  });
  expect(cadenceStepAccepted(row)).toBe(true);
  expect(await sendCadenceStep(row)).toMatchObject({
    note: "already sent — reconciled without re-send",
  });
  expect(stepOf(row)).toBe(1);
  expect([...sent, ...recordOnly]).toEqual([]);
});

it.each(["failed", "uncertain"] as const)(
  "still refuses a held step whose send is %s",
  async (status) => {
    const row = attempted(status);
    expect(cadenceStepAccepted(row)).toBe(false);
    await expect(sendCadenceStep(row)).rejects.toThrow("the title names Cedar Craft");
    expect(stepOf(row)).toBe(0);
    expect([...sent, ...recordOnly]).toEqual([]);
  },
);
