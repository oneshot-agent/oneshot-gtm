import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Ledger } from "../../core/src/ledger.ts";

// A follow-up to someone whose stored title names another employer is flagged
// in its preview and never leaves the unattended runner; a confirmed single
// send, or an approval on the queue row the sequence started from, clears it.
// Real ledger, stubbed model and provider.

let ledger: Ledger;
let drafts = 0;
const sent: string[] = [];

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
    sendEmail: async (input: { to: string }) => {
      sent.push(input.to);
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

const { enrollInCadence, previewCadenceStep, runCadenceStepForProspect, sendCadenceStep } =
  await import("../src/_cadence.ts");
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
  sent.length = 0;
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
