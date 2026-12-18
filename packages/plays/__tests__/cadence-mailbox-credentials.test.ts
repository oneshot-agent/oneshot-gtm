import { CADENCE_MAILBOX_CREDENTIALS_MISSING } from "@oneshot-gtm/shared-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailIdentity } from "@oneshot-gtm/core";

// End-to-end unit test against the real workspace config, real SQLite ledger,
// real Smartlead mailbox sync, real send-routing, and real cadence runner with
// a Smartlead `/api/v1/email-accounts/` response that has `password: null`:
//  1. Sync records `credentials_missing` + prefill host/port defaults.
//  2. Rotation & daily-cap exclude that SMTP identity.
//  3. A threaded follow-up pinned to that mailbox waits with a clear
//     `lastSendError` (zero LLM builder calls) and counts toward
//     `countCadencesWaitingForMailboxCredentials()`.

const builderCalls = vi.fn();

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    listInbox: async () => ({ emails: [], has_more: false }),
    listBounces: async () => ({ bounces: [], failedSources: [] }),
  };
});

const core = await import("@oneshot-gtm/core");
const { resetMailboxConnections } = await import("../../core/src/mailbox-config.ts");
const { advanceCadence, registerSequence } = await import("../src/_cadence.ts");

const PLAY = "smartlead-null-password-test";
registerSequence({
  playName: PLAY,
  steps: [
    {
      dayOffset: 2,
      channel: "email",
      breakOnReply: true,
      label: "value follow-up",
      builder: async () => {
        builderCalls();
        return { kind: "email", subject: "follow up", body: "checking in" };
      },
    },
  ],
});

const SL_SMTP: EmailIdentity = {
  id: "smartlead:founder@acme.example",
  provider: "smartlead",
  address: "founder@acme.example",
  maxPerDay: 30,
  warmup: null,
  sendVia: "smtp",
};

beforeEach(() => {
  builderCalls.mockReset();
  resetMailboxConnections();
  core.saveConfig({
    ...core.loadConfig(),
    productBrief: null,
    productOneLiner: "",
    emailIdentities: [SL_SMTP],
  });
  vi.stubEnv("SMARTLEAD_API_KEY", "test-sl-key");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            from_email: "founder@acme.example",
            username: "founder@acme.example",
            smtp_host: "smtp.gmail.com",
            smtp_port: 587,
            imap_host: "imap.gmail.com",
            imap_port: 993,
            password: null,
            imap_password: null,
          },
        ]),
      ),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Smartlead password: null — threaded follow-up waiting state", () => {
  it("records credentials_missing on sync, skips LLM drafting, sets clear lastSendError, and counts waiting cadences", async () => {
    const ledger = core.getLedger();
    await core.syncSmartleadMailboxes(true);

    const [health] = core.mailboxHealth();
    expect(health).toMatchObject({
      identityId: SL_SMTP.id,
      status: "credentials_missing",
      defaults: {
        imap: { host: "imap.gmail.com", port: 993, secure: true, user: "founder@acme.example" },
        smtp: { host: "smtp.gmail.com", port: 587, secure: false, user: "founder@acme.example" },
      },
    });
    expect(core.hasAnySendCapacity()).toBe(false);
    expect(core.poolSendCapacity()).toEqual({ sentToday: 0, capToday: 0 });

    const prospectId = ledger.upsertProspect({ email: "buyer@target.example", name: "Pat" });
    ledger.assignSender("buyer@target.example", SL_SMTP.id);
    ledger.enrollCadence({
      prospectId,
      playName: PLAY,
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const pass = await advanceCadence({ dryRun: false });
    expect(builderCalls).not.toHaveBeenCalled();
    expect(pass.stepsExecuted).toBe(0);
    expect(pass.details).toContainEqual(
      expect.objectContaining({
        prospectEmail: "buyer@target.example",
        playName: PLAY,
        action: "skipped",
        note: CADENCE_MAILBOX_CREDENTIALS_MISSING,
      }),
    );

    const cad = ledger.getCadence(prospectId, PLAY);
    expect(cad?.status).toBe("active");
    expect(cad?.current_step).toBe(0);
    expect(cad?.last_send_error).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(ledger.countCadencesWaitingForMailboxCredentials()).toBe(1);
  });

  it("preserves credentials_missing lastSendError and funnel waiting count when pinned routing defers inside dispatchStep in a mixed pool", async () => {
    const gmailGood: EmailIdentity = {
      id: "gmail:good@acme.example",
      provider: "gmail",
      address: "good@acme.example",
      maxPerDay: 10,
      warmup: null,
    };
    const racePlay = "smartlead-null-password-race-test";
    core.saveConfig({
      ...core.loadConfig(),
      productBrief: null,
      productOneLiner: "",
      noOfferPlays: [racePlay],
      emailIdentities: [SL_SMTP, gmailGood],
    });
    const ledger = core.getLedger();
    // Clear any earlier active cadence from previous tests in this file.
    for (const active of ledger.listActiveCadences({
      dueByIso: new Date(Date.now() + 86_400_000).toISOString(),
    })) {
      ledger.setCadenceStatus({
        prospectId: active.prospect_id,
        playName: active.play_name,
        status: "completed",
      });
    }
    // Start connected so the pre-draft check passes, then flip to credentials_missing
    // inside the builder so sendEmail -> resolveSenderSlot throws typed SendDeferredError.
    ledger.mailboxes.setState(`health:${SL_SMTP.id}`, {
      identityId: SL_SMTP.id,
      address: SL_SMTP.address,
      lastSyncAt: new Date().toISOString(),
      status: "connected",
      error: null,
      backfillRemaining: false,
      messages: 0,
    });

    registerSequence({
      playName: racePlay,
      steps: [
        {
          dayOffset: 2,
          channel: "email",
          breakOnReply: true,
          label: "value follow-up",
          builder: async () => {
            ledger.mailboxes.setState(`health:${SL_SMTP.id}`, {
              identityId: SL_SMTP.id,
              address: SL_SMTP.address,
              lastSyncAt: null,
              status: "credentials_missing",
              error: "Direct mailbox credentials are unavailable.",
              backfillRemaining: true,
              messages: 0,
            });
            return { kind: "email", subject: "follow up", body: "checking in" };
          },
        },
      ],
    });

    const prospectId = ledger.upsertProspect({ email: "race-buyer@target.example", name: "Pat" });
    ledger.assignSender("race-buyer@target.example", SL_SMTP.id);
    ledger.enrollCadence({
      prospectId,
      playName: racePlay,
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const pass = await advanceCadence({ dryRun: false });
    expect(pass.stepsExecuted).toBe(0);
    expect(pass.details).toContainEqual(
      expect.objectContaining({
        prospectEmail: "race-buyer@target.example",
        playName: racePlay,
        action: "skipped",
        note: CADENCE_MAILBOX_CREDENTIALS_MISSING,
      }),
    );

    const cad = ledger.getCadence(prospectId, racePlay);
    expect(cad?.status).toBe("active");
    expect(cad?.current_step).toBe(0);
    expect(cad?.last_send_error).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(ledger.getSenderAssignment("race-buyer@target.example")).toBe(SL_SMTP.id);
    expect(ledger.liveSendReservations().byGroup.size).toBe(0);
    expect(ledger.countCadencesWaitingForMailboxCredentials()).toBe(1);
  });
});
