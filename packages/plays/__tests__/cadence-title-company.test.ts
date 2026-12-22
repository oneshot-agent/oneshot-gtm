import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Ledger } from "../../core/src/ledger.ts";

// A follow-up to someone whose stored title names another employer is flagged
// in its preview and never leaves the unattended runner; a confirmed single
// send, or an approval on the queue row the sequence started from, clears it.
// Real ledger, stubbed model and provider.

let ledger: Ledger;
let drafts = 0;
let whileDrafting: (() => void) | null = null;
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
    whileDrafting?.();
    return { content: JSON.stringify({ subject: "Cohort", body: "Would your members use it?" }) };
  },
}));

const {
  cadenceStepAttempted,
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
/** A result that sent nothing, for this reason. */
const held = (reason: string) => ({
  action: "skipped",
  note: expect.stringContaining(reason),
});
const flagsOf = async (input: { prospectId: number; playName: string }) => {
  const preview = await previewCadenceStep(input);
  return "flags" in preview ? preview.flags : [];
};

beforeEach(() => {
  ledger = new Ledger(":memory:");
  drafts = 0;
  whileDrafting = null;
  sent.length = recordOnly.length = 0;
});
afterEach(() => ledger.close());

it("flags the preview, and only for a conflicting title", async () => {
  expect(await flagsOf(enroll("Controller at Cedar Craft"))).toContain(FLAG);
  ledger.close();
  ledger = new Ledger(":memory:");
  expect(await flagsOf(enroll("Controller at Lumo"))).not.toContain(FLAG);
});

it("judges the stored prospect: a corrected row does not clear it, a corrected prospect does", async () => {
  ledger.upsertProspect({ email, company: "Lumo", title: "Controller at Cedar Craft" });
  const row = enroll("Controller");
  expect(await flagsOf(row)).toContain(FLAG);
  ledger.setProspectCurrentRole(row.prospectId, { title: "Controller" });
  expect(await flagsOf(row)).not.toContain(FLAG);
});

it("holds an unattended step when research lands during its draft", async () => {
  const row = enroll("Controller at Lumo");
  whileDrafting = () => ledger.setProspectCurrentRole(row.prospectId, { company: "Birch Mills" });
  const out = await runCadenceStepForProspect({ ...row, dryRun: false });
  expect(out).toMatchObject({ action: "skipped", note: expect.stringContaining(FLAG) });
  expect(drafts).toBe(1);
  expect(sent).toEqual([]);
  expect(ledger.getCadence(row.prospectId, PLAY)).toMatchObject({
    status: "active",
    current_step: 0,
  });
});

it("holds a reviewed send whose pair changed after it was confirmed", async () => {
  const row = enroll("Controller at Cedar Craft");
  ledger.setProspectCurrentRole(row.prospectId, { company: "Birch Mills" });
  const reviewed = {
    ...row,
    dryRun: false,
    persistedPayload: { kind: "email" as const, subject: "Cohort", body: "Would they use it?" },
  };
  const send = (key: string) =>
    runCadenceStepForProspect({ ...reviewed, confirmEmployer: { step: 1, key } });
  expect(await send(KEY)).toMatchObject(held("the company is Birch Mills"));
  // The page only heard "accepted": the row says why it did not go.
  expect(ledger.getCadence(row.prospectId, PLAY)?.last_send_error).toContain("Birch Mills");
  expect(sent).toEqual([]);
  await send("controller at cedar craft @ birch mills");
  expect(sent).toEqual([email]);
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
  expect(await sendCadenceStep(confirm)).toMatchObject(held("the title names Cedar Craft"));
  store([FLAG, "em-dash"]);
  const confirmEmployer = { step: 1, key: KEY };
  // The confirmation answers the title only, never the lint.
  await expect(sendCadenceStep({ ...confirm, confirmEmployer })).rejects.toThrow(
    "draft held by lint (em-dash)",
  );
  store([FLAG]);
  expect(await sendCadenceStep(confirm)).toMatchObject(held(FLAG));
  // Nor another step, or another title or company than the one confirmed.
  expect(
    await sendCadenceStep({ ...confirm, confirmEmployer: { step: 2, key: KEY } }),
  ).toMatchObject(held("moved to another step"));
  expect(
    await sendCadenceStep({ ...confirm, confirmEmployer: { step: 1, key: "cfo @ lumo" } }),
  ).toMatchObject(held(FLAG));
  expect(sent).toEqual([]);
  const out = await sendCadenceStep({ ...confirm, confirmEmployer });
  expect(out.receiptIds).toHaveLength(1);
  expect(sent).toEqual([email]);
});

/** A held prospect whose first follow-up the ledger has a send attempt for. */
function attempted(status: "submitted" | "failed" | "uncertain" | "pending", now = new Date()) {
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
    now,
  });
  if (status !== "pending") ledger.outboundSends.mark(key, status);
  return { ...row, confirmStale: true };
}
const stepOf = (row: { prospectId: number; playName: string }) =>
  ledger.getCadence(row.prospectId, row.playName)?.current_step;

it("records a held step the provider already accepted, without sending it again", async () => {
  const clicked = attempted("submitted");
  expect(cadenceStepAttempted(clicked)).toBe(true);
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
  expect(cadenceStepAttempted(row)).toBe(true);
  expect(await sendCadenceStep(row)).toMatchObject({
    note: "step 1 already sent — reconciled (advanced without re-send)",
  });
  expect(stepOf(row)).toBe(1);
  expect([...sent, ...recordOnly]).toEqual([]);
});

it("settles a held step whose send has no known outcome, and never sends it again", async () => {
  const row = attempted("pending", new Date(Date.now() - 3_600_000));
  const key = outboundSendKey({ play: PLAY, who: `prospect:${row.prospectId}`, step: 1 });
  expect(cadenceStepAttempted(row)).toBe(true);
  expect(await sendCadenceStep(row)).toMatchObject({ action: "skipped", receiptIds: [] });
  expect(ledger.outboundSends.get(key)?.status).toBe("uncertain");
  expect(stepOf(row)).toBe(0);
  expect([...sent, ...recordOnly]).toEqual([]);
});

it("still refuses a held step whose send failed: a retry is a new delivery", async () => {
  const row = attempted("failed");
  expect(cadenceStepAttempted(row)).toBe(false);
  expect(await sendCadenceStep(row)).toMatchObject(held("the title names Cedar Craft"));
  expect(stepOf(row)).toBe(0);
  expect([...sent, ...recordOnly]).toEqual([]);
});
