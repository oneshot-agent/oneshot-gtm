import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = { sendEmail: 0, llm: 0 };
// The intro carried an offer (the cadence's own); every follow-up opens on it.
const OFFER = "get every vendor renewal signed before it lapses";
const OFFER_JSON = JSON.stringify({
  offer: { offer: OFFER, steps: "" },
  candidates: [],
  origin: "intro",
});
const BODY =
  "I can get every vendor renewal signed before it lapses, start to finish. Your ops lead gets back the hours spent chasing them, counted per renewal. Worth trying on the next one?";

let cadenceRows: Array<{
  prospect_id: number;
  play_name: string;
  current_step: number;
  status: string;
  enrolled_at: string;
  next_due_at: string | null;
  last_polled_at: string | null;
  next_step_draft_json: string | null;
  next_step_drafted_at: string | null;
  prospect_email: string | null;
  prospect_name: string | null;
  prospect_company: string | null;
}> = [];
let persistedDrafts: Map<string, unknown> = new Map();

function k(pid: number, play: string): string {
  return `${pid}|${play}`;
}

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      walletMode: "cdp",
      llmProvider: "anthropic",
      llmModel: "x",
      telemetryEnabled: false,
      founderName: "J",
      founderEmail: null,
      productOneLiner: "thing",
      productDomain: null,
      sendingDomain: null,
      icpOneLiner: null,
      cadenceOverrides: null,
      founderCredentials: null,
      productPortfolio: null,
      partners: null,
      mobileSignature: false,
      clientId: null,
    }),
    sendEmail: async () => {
      calls.sendEmail++;
      return { receiptId: 1 };
    },
    listInbox: async () => ({ emails: [], has_more: false }),
    getLedger: () => ({
      inTransaction: <T>(fn: () => T) => fn(),
      getCadencePlan: () => null,
      findDirectMail: () => null,
      // Opener-frequency cap: no send history in these fakes, so nothing is worn out.
      recentSentEmailBodies: () => [],
      // Reply-poll plumbing: no watermark, nothing to record (inbox is stubbed empty).
      getPollWatermark: () => null,
      setPollWatermark: () => {},
      recordProspectReply: () => [],
      // No prior hard bounce: these tests exercise the normal send path.
      suppressionFor: () => null,
      contactSuppressionFor: () => null,
      latestMeetingOutcomeFor: () => null,
      listAllCadences: () => cadenceRows,
      listActiveCadences: () => cadenceRows.filter((c) => c.status === "active"),
      listCadencesForProspect: (prospectId: number) =>
        cadenceRows.filter((c) => c.prospect_id === prospectId),
      // The intro carried the offer: the cadence holds it.
      getCadence: (prospectId: number, playName: string) => {
        const row = cadenceRows.find(
          (c) => c.prospect_id === prospectId && c.play_name === playName,
        );
        return row ? { ...row, offer_json: OFFER_JSON, queue_id: null } : null;
      },
      getProspectById: (id: number) => {
        const row = cadenceRows.find((c) => c.prospect_id === id);
        return row
          ? {
              id: row.prospect_id,
              name: row.prospect_name,
              email: row.prospect_email,
              company: row.prospect_company,
              linkedin_url: null,
              dossier_json: null,
              source: "test",
              phone: null,
              created_at: "now",
            }
          : null;
      },
      findProspectByEmail: () => null,
      listCallsForProspect: () => [],
      // No LinkedIn history: the pre-send LinkedIn reply check finds nothing.
      listSequenceEventsForProspect: () => [],
      listSequenceEventsForProspectPlay: () => [
        { step_index: 0, status: "sent", metadata_json: JSON.stringify({}) },
      ],
      recordSequenceEvent: () => 0,
      hasSentSequenceEvent: () => false,
      setCadenceStatus: () => {},
      advanceCadence: (input: { prospectId: number; playName: string; newStep: number }) => {
        const row = cadenceRows.find(
          (c) => c.prospect_id === input.prospectId && c.play_name === input.playName,
        );
        if (row) {
          row.current_step = input.newStep;
          row.next_step_draft_json = null;
        }
        persistedDrafts.delete(k(input.prospectId, input.playName));
      },
      setCadenceDraft: (input: {
        prospectId: number;
        playName: string;
        draft: { subject: string; body: string; flags: string[]; payload: unknown };
      }) => {
        persistedDrafts.set(k(input.prospectId, input.playName), {
          ...input.draft,
          draftedAt: new Date().toISOString(),
        });
        const row = cadenceRows.find(
          (c) => c.prospect_id === input.prospectId && c.play_name === input.playName,
        );
        if (row) row.next_step_draft_json = JSON.stringify(input.draft);
      },
      getCadenceDraft: (input: { prospectId: number; playName: string }) =>
        persistedDrafts.get(k(input.prospectId, input.playName)) ?? null,
      cadenceOfferKey: () => "[null,null,null]",
      cadenceOfferKeyOf: () => "[null,null,null]",
      clearCadenceDraft: (input: { prospectId: number; playName: string }) => {
        persistedDrafts.delete(k(input.prospectId, input.playName));
      },
      db: {
        query: (_sql: string) => ({
          get: (id: number) => {
            const row = cadenceRows.find((c) => c.prospect_id === id);
            return row
              ? {
                  id: row.prospect_id,
                  name: row.prospect_name,
                  email: row.prospect_email,
                  company: row.prospect_company,
                  linkedin_url: null,
                  dossier_json: null,
                  source: "test",
                  created_at: new Date().toISOString(),
                }
              : null;
          },
        }),
      },
    }),
  };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: () => "system",
    complete: async () => {
      calls.llm++;
      return {
        content: JSON.stringify({ subject: "subj", body: BODY }),
        provider: "test",
        model: "test",
      };
    },
  };
});

const { previewCadenceStepBatch, sendCadenceStepBatch } = await import("../src/_cadence.ts");
await import("../src/stack-consolidation.ts");
const { draftConfigKey } = await import("../src/_draft-config.ts");
const { loadConfig } = await import("@oneshot-gtm/core");
/** Today's key for these follow-ups: a preview carrying it is current. */
const KEY = (): string =>
  draftConfigKey(
    loadConfig(),
    { surface: { channel: "email", stage: "follow_up" }, playName: "stack-consolidation" },
    null,
  );

beforeEach(() => {
  calls.sendEmail = 0;
  calls.llm = 0;
  persistedDrafts = new Map();
  cadenceRows = [
    {
      prospect_id: 1,
      play_name: "stack-consolidation",
      current_step: 0,
      status: "active",
      enrolled_at: new Date().toISOString(),
      next_due_at: new Date(Date.now() - 1000).toISOString(),
      last_polled_at: null,
      next_step_draft_json: null,
      next_step_drafted_at: null,
      prospect_email: "a@x.dev",
      prospect_name: "A",
      prospect_company: "AC",
    },
    {
      prospect_id: 2,
      play_name: "stack-consolidation",
      current_step: 0,
      status: "replied",
      enrolled_at: new Date().toISOString(),
      next_due_at: null,
      last_polled_at: null,
      next_step_draft_json: null,
      next_step_drafted_at: null,
      prospect_email: "b@x.dev",
      prospect_name: "B",
      prospect_company: "BC",
    },
    {
      prospect_id: 3,
      play_name: "stack-consolidation",
      current_step: 0,
      status: "active",
      enrolled_at: new Date().toISOString(),
      next_due_at: new Date(Date.now() - 1000).toISOString(),
      last_polled_at: null,
      next_step_draft_json: null,
      next_step_drafted_at: null,
      prospect_email: "c@x.dev",
      prospect_name: "C",
      prospect_company: "CC",
    },
  ];
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("previewCadenceStepBatch", () => {
  it("counts drafts accepted earlier in the same batch, so a batch cannot agree on one opener", async () => {
    // Every mocked draft opens the same way. With an empty ledger the cap has
    // no history to measure, so without carrying accepted drafts forward the
    // whole batch would pass and ship one identical opener.
    for (let id = 4; id <= 15; id++) {
      cadenceRows.push({
        prospect_id: id,
        play_name: "stack-consolidation",
        current_step: 0,
        status: "active",
        enrolled_at: new Date().toISOString(),
        next_due_at: new Date(Date.now() - 1000).toISOString(),
        last_polled_at: null,
        next_step_draft_json: null,
        next_step_drafted_at: null,
        prospect_email: `p${id}@x.dev`,
        prospect_name: `P${id}`,
        prospect_company: "PC",
      });
    }
    const out = await previewCadenceStepBatch(
      cadenceRows
        .filter((c) => c.status === "active")
        .map((c) => ({ prospectId: c.prospect_id, playName: c.play_name })),
    );
    const flagged = out.filter((r) => r.preview?.flags.includes("opener-overused"));
    expect(out[0]?.preview?.flags ?? []).not.toContain("opener-overused");
    expect(flagged.length).toBeGreaterThan(0);
  });

  it("processes all items; a non-active row records ok:false but the rest succeed", async () => {
    const out = await previewCadenceStepBatch([
      { prospectId: 1, playName: "stack-consolidation" },
      { prospectId: 2, playName: "stack-consolidation" },
      { prospectId: 3, playName: "stack-consolidation" },
    ]);
    expect(out).toHaveLength(3);
    expect(out[0]?.ok).toBe(true);
    expect(out[1]?.ok).toBe(false);
    expect(out[1]?.error).toMatch(/replied/);
    expect(out[2]?.ok).toBe(true);
    // 2 LLM calls (skipped the replied one).
    expect(calls.llm).toBe(2);
    expect(calls.sendEmail).toBe(0);
  });

  it("never throws — even when every item fails", async () => {
    cadenceRows.forEach((c) => (c.status = "completed"));
    const out = await previewCadenceStepBatch([
      { prospectId: 1, playName: "stack-consolidation" },
      { prospectId: 3, playName: "stack-consolidation" },
    ]);
    expect(out).toHaveLength(2);
    expect(out.every((r) => !r.ok)).toBe(true);
    expect(calls.sendEmail).toBe(0);
  });
});

describe("sendCadenceStepBatch", () => {
  it("serial: each row sends in input order using its persisted draft", async () => {
    // Pre-seed previews so send can proceed.
    persistedDrafts.set(k(1, "stack-consolidation"), {
      subject: "s1",
      body: "b1",
      flags: [],
      payload: { kind: "email", subject: "s1", body: "b1" },
      draftedAt: new Date().toISOString(),
      configKey: KEY(),
    });
    persistedDrafts.set(k(3, "stack-consolidation"), {
      subject: "s3",
      body: "b3",
      flags: [],
      payload: { kind: "email", subject: "s3", body: "b3" },
      draftedAt: new Date().toISOString(),
      configKey: KEY(),
    });

    const out = await sendCadenceStepBatch([
      { prospectId: 1, playName: "stack-consolidation" },
      { prospectId: 3, playName: "stack-consolidation" },
    ]);

    expect(out).toHaveLength(2);
    expect(out.every((r) => r.ok)).toBe(true);
    expect(calls.sendEmail).toBe(2);
  });

  it("missing preview is captured as a per-row error; others still send", async () => {
    persistedDrafts.set(k(3, "stack-consolidation"), {
      subject: "s3",
      body: "b3",
      flags: [],
      payload: { kind: "email", subject: "s3", body: "b3" },
      draftedAt: new Date().toISOString(),
      configKey: KEY(),
    });

    const out = await sendCadenceStepBatch([
      { prospectId: 1, playName: "stack-consolidation" }, // no preview persisted
      { prospectId: 3, playName: "stack-consolidation" },
    ]);

    expect(out[0]?.ok).toBe(false);
    expect(out[0]?.error).toMatch(/no persisted preview/);
    expect(out[1]?.ok).toBe(true);
    expect(calls.sendEmail).toBe(1);
  });

  it("refuses a preview written under an older setup, or before previews carried a key", async () => {
    for (const configKey of ["0ld0ld0ld0ld", undefined]) {
      calls.sendEmail = 0;
      persistedDrafts.set(k(1, "stack-consolidation"), {
        subject: "s1",
        body: "b1",
        flags: [],
        payload: { kind: "email", subject: "s1", body: "b1" },
        draftedAt: new Date().toISOString(),
        ...(configKey ? { configKey } : {}),
      });
      const out = await sendCadenceStepBatch([{ prospectId: 1, playName: "stack-consolidation" }]);
      expect(out[0]?.ok).toBe(false);
      expect(out[0]?.error).toMatch(/^stale-config: draft written under an older setup/);
      expect(calls.sendEmail).toBe(0);
    }
  });

  it("a preview it writes carries today's key, so it sends", async () => {
    await previewCadenceStepBatch([{ prospectId: 1, playName: "stack-consolidation" }]);
    expect(persistedDrafts.get(k(1, "stack-consolidation"))).toMatchObject({ configKey: KEY() });
  });

  it("never throws", async () => {
    const out = await sendCadenceStepBatch([
      { prospectId: 1, playName: "stack-consolidation" },
      { prospectId: 2, playName: "stack-consolidation" },
    ]);
    expect(out.every((r) => !r.ok)).toBe(true);
  });

  it("fires onItemSettled per item, in order, with the matching result", async () => {
    persistedDrafts.set(k(1, "stack-consolidation"), {
      subject: "s1",
      body: "b1",
      flags: [],
      payload: { kind: "email", subject: "s1", body: "b1" },
      draftedAt: new Date().toISOString(),
      configKey: KEY(),
    });
    persistedDrafts.set(k(3, "stack-consolidation"), {
      subject: "s3",
      body: "b3",
      flags: [],
      payload: { kind: "email", subject: "s3", body: "b3" },
      draftedAt: new Date().toISOString(),
      configKey: KEY(),
    });

    const settledOrder: Array<{ pid: number; ok: boolean }> = [];
    await sendCadenceStepBatch(
      [
        { prospectId: 1, playName: "stack-consolidation" },
        { prospectId: 2, playName: "stack-consolidation" }, // 'replied' → no draft → fails
        { prospectId: 3, playName: "stack-consolidation" },
      ],
      (item, result) => {
        settledOrder.push({ pid: item.prospectId, ok: result.ok });
      },
    );

    expect(settledOrder).toEqual([
      { pid: 1, ok: true },
      { pid: 2, ok: false },
      { pid: 3, ok: true },
    ]);
  });
});
