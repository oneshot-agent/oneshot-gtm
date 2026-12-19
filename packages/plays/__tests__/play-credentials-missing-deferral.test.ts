import { beforeEach, describe, expect, it, vi } from "vitest";
import { SendDeferredError } from "@oneshot-gtm/core";

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  sendSms: vi.fn(),
}));

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      llmProvider: "anthropic",
      llmModel: "test",
      telemetryEnabled: false,
      founderName: "Jane Doe",
      founderEmail: "jane@acme.example",
      productOneLiner: "TestProduct",
      icpOneLiner: "Engineers",
      clientId: "test",
    }),
    sendEmail: (input: { to: string }) => mocks.sendEmail(input),
    sendSms: (input: { to: string; message: string }) => mocks.sendSms(input),
    logEvent: () => {},
    recentTouchElsewhere: () => null,
    liveCadenceElsewhere: () => null,
    getLedger: () => ({
      upsertProspect: () => 1,
      recordSequenceEvent: () => 1,
      hasSentSequenceEvent: () => false,
      findProspectByEmail: () => null,
      getProspectById: () => null,
      listSequenceEventsForProspectPlay: () => [],
      prospectHasFirstTouch: () => false,
      getApprovedLearnings: () => [],
      getVoiceCard: () => null,
      findQueueRowByDedupe: () => null,
      getQueueRowByDedupe: () => null,
      enqueueLead: () => ({ id: 1, inserted: true }),
      setQueueDraft: () => {},
      setQueueStatus: () => {},
      upsertCadenceState: () => {},
      getCadenceState: () => null,
    }),
    receiptUrlForId: (id: number) => `oneshot://receipt/${id}`,
  };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: () => "system prompt",
    complete: async () => ({
      content: JSON.stringify({
        message: "Missed you on our call — happy to reschedule.",
        subject: "Quick note on your pipeline",
        body: "Saw your update and thought this could help.\n\nWorth a quick look?",
      }),
    }),
  };
});

const { runEmailPlay } = await import("../src/_run-play.ts");
const { runBreakupRevive } = await import("../src/breakup-revive.ts");
const { runDemoNoShow } = await import("../src/demo-no-show.ts");

interface SimpleTarget {
  email: string;
  name: string;
  company: string;
}

const simplePlayDef = {
  playName: "profile-intro",
  promptName: "profile-intro",
  maxBodyWords: 120,
  toEmail: (t: SimpleTarget) => t.email,
  prospectMeta: (t: SimpleTarget) => ({
    name: t.name,
    email: t.email,
    company: t.company,
    source: "profile-intro",
  }),
  prepare: async () => ({ dossier: "", receiptIds: [] }),
  buildInputBlock: (t: SimpleTarget) => `PROSPECT: ${t.name} at ${t.company}`,
};

beforeEach(() => {
  mocks.sendEmail.mockReset();
  mocks.sendSms.mockReset();
});

describe("play runner handling of per-target credentials_missing deferrals", () => {
  it("runEmailPlay treats a per-target credentials_missing deferral as per-target so healthy targets still send", async () => {
    mocks.sendEmail.mockImplementation(async (input: { to: string }) => {
      if (input.to === "pinned-missing@target.example") {
        throw new SendDeferredError(
          "sender identity 'smartlead:missing@acme.example' is missing direct mailbox credentials",
          { reason: "credentials_missing", identityId: "smartlead:missing@acme.example" },
        );
      }
      return { receiptId: 42 };
    });

    const out = await runEmailPlay(simplePlayDef, {
      dryRun: false,
      targets: [
        { email: "pinned-missing@target.example", name: "Alex", company: "MissingCo" },
        { email: "healthy@target.example", name: "Sam", company: "HealthyCo" },
      ],
    });

    expect(out.drafted).toHaveLength(2);
    expect(out.drafted[0]?.sent).toBe(false);
    expect(out.drafted[0]?.flags[0]).toMatch(/^error:/);
    expect(out.drafted[0]?.sendDeferred).toBe("credentials_missing");
    expect(out.drafted[1]?.sendDeferred).toBeUndefined();
    expect(out.drafted[1]?.sent).toBe(true);
    expect(out.drafted[1]?.receiptIds).toEqual([42]);
  });

  it("runBreakupRevive treats a per-target credentials_missing deferral as per-target so later prospects still send", async () => {
    mocks.sendEmail.mockImplementation(async (input: { to: string }) => {
      if (input.to === "pinned-missing@target.example") {
        throw new SendDeferredError(
          "sender identity 'smartlead:missing@acme.example' is missing direct mailbox credentials",
          { reason: "credentials_missing", identityId: "smartlead:missing@acme.example" },
        );
      }
      return { receiptId: 99 };
    });

    const out = await runBreakupRevive({
      dryRun: false,
      targets: [
        {
          email: "pinned-missing@target.example",
          name: "Alex",
          company: "MissingCo",
          daysCold: 70,
          lastEventAt: "2026-06-01T00:00:00.000Z",
        },
        {
          email: "healthy@target.example",
          name: "Sam",
          company: "HealthyCo",
          daysCold: 72,
          lastEventAt: "2026-06-01T00:00:00.000Z",
        },
      ],
    });

    expect(out.drafted).toHaveLength(2);
    expect(out.drafted[0]?.sent).toBe(false);
    expect(out.drafted[0]?.flags[0]).toMatch(/^error:/);
    expect(out.drafted[0]?.sendDeferred).toBe("credentials_missing");
    expect(out.drafted[1]?.sendDeferred).toBeUndefined();
    expect(out.drafted[1]?.sent).toBe(true);
    expect(out.drafted[1]?.receiptIds).toEqual([99]);
  });

  it("still propagates pool-wide deferrals and single-row drain credentials_missing deferrals", async () => {
    const poolWide = new SendDeferredError(
      "no sender identities with available mailbox credentials",
      { reason: "credentials_missing" },
    );
    mocks.sendEmail.mockRejectedValueOnce(poolWide);
    await expect(
      runBreakupRevive({
        dryRun: false,
        targets: [
          {
            email: "a@target.example",
            name: "A",
            company: "Co",
            daysCold: 70,
            lastEventAt: "2026-06-01T00:00:00.000Z",
          },
          {
            email: "b@target.example",
            name: "B",
            company: "Co",
            daysCold: 70,
            lastEventAt: "2026-06-01T00:00:00.000Z",
          },
        ],
      }),
    ).rejects.toBe(poolWide);

    const perTarget = new SendDeferredError(
      "sender identity 'smartlead:missing@acme.example' is missing direct mailbox credentials",
      { reason: "credentials_missing", identityId: "smartlead:missing@acme.example" },
    );
    mocks.sendEmail.mockRejectedValueOnce(perTarget);
    await expect(
      runEmailPlay(simplePlayDef, {
        dryRun: false,
        queueId: 77,
        targets: [{ email: "pinned-missing@target.example", name: "Alex", company: "MissingCo" }],
      }),
    ).rejects.toBe(perTarget);
  });

  it("runDemoNoShow preserves an already-sent SMS and its receiptIds when the follow-up email defers on per-target credentials_missing", async () => {
    mocks.sendSms.mockResolvedValueOnce({ receiptId: 77 });
    mocks.sendEmail.mockRejectedValueOnce(
      new SendDeferredError(
        "sender identity 'smartlead:missing@acme.example' is missing direct mailbox credentials",
        { reason: "credentials_missing", identityId: "smartlead:missing@acme.example" },
      ),
    );

    const out = await runDemoNoShow({
      dryRun: false,
      targets: [
        {
          name: "Alex",
          email: "pinned-missing@target.example",
          phone: "+15551234567",
          company: "MissingCo",
          missedAt: "2026-10-01T15:00:00Z",
          rescheduleLink: "https://cal.example/reschedule",
        },
      ],
    });

    expect(out.outcomes).toHaveLength(1);
    expect(out.outcomes[0]?.sms).toMatchObject({ sent: true });
    expect(out.outcomes[0]?.email.sent).toBe(false);
    expect(out.outcomes[0]?.receiptIds).toEqual([77]);
  });

  it("runDemoNoShow preserves SMS outcomes and continues texting later targets on a pool-wide credentials_missing deferral", async () => {
    mocks.sendSms.mockResolvedValueOnce({ receiptId: 81 }).mockResolvedValueOnce({ receiptId: 82 });
    mocks.sendEmail.mockRejectedValue(
      new SendDeferredError(
        "no sender identities with available mailbox credentials — send deferred until credentials are connected",
        { reason: "credentials_missing" },
      ),
    );

    const out = await runDemoNoShow({
      dryRun: false,
      targets: [
        {
          name: "Alex",
          email: "first@target.example",
          phone: "+15551234567",
          company: "FirstCo",
          missedAt: "2026-10-01T15:00:00Z",
          rescheduleLink: "https://cal.example/reschedule",
        },
        {
          name: "Sam",
          email: "second@target.example",
          phone: "+15559876543",
          company: "SecondCo",
          missedAt: "2026-10-01T16:00:00Z",
          rescheduleLink: "https://cal.example/reschedule",
        },
      ],
    });

    expect(out.outcomes).toHaveLength(2);
    expect(out.outcomes[0]?.sms).toMatchObject({ sent: true });
    expect(out.outcomes[0]?.email.sent).toBe(false);
    expect(out.outcomes[0]?.receiptIds).toEqual([81]);
    expect(out.outcomes[1]?.sms).toMatchObject({ sent: true });
    expect(out.outcomes[1]?.email.sent).toBe(false);
    expect(out.outcomes[1]?.receiptIds).toEqual([82]);
  });
});
