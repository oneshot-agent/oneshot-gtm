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
const { advanceCadence, registerSequence, runCadenceStepForProspect } =
  await import("../src/_cadence.ts");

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

  it("checks the selected sender instead of a discarded thread on persistedPayload and intro preflights", async () => {
    const gmailGood: EmailIdentity = {
      id: "gmail:good@acme.example",
      provider: "gmail",
      address: "good@acme.example",
      maxPerDay: 10,
      warmup: null,
    };
    const reassignedPlay = "smartlead-reassigned-sender-test";
    const reassignedBuilder = vi.fn(async () => ({
      kind: "email" as const,
      subject: "follow up",
      body: "checking in",
    }));
    registerSequence({
      playName: reassignedPlay,
      steps: [
        {
          dayOffset: 2,
          channel: "email",
          breakOnReply: true,
          label: "value follow-up",
          builder: reassignedBuilder,
        },
      ],
    });
    core.saveConfig({
      ...core.loadConfig(),
      productBrief: null,
      productOneLiner: "",
      noOfferPlays: [reassignedPlay],
      emailIdentities: [SL_SMTP, gmailGood],
    });
    const ledger = core.getLedger();
    ledger.mailboxes.setState(`health:${SL_SMTP.id}`, {
      identityId: SL_SMTP.id,
      address: SL_SMTP.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });

    // Prospect's step-0 intro came from SL_SMTP (now credentials_missing),
    // but the prospect is now assigned to healthy gmailGood.
    const prospectId = ledger.upsertProspect({ email: "reassigned@target.example", name: "Alex" });
    ledger.assignSender("reassigned@target.example", gmailGood.id);
    const introReceiptId = ledger.recordReceipt({
      playName: reassignedPlay,
      callType: "email.send",
      senderIdentity: SL_SMTP.id,
      signedReceipt: {
        provider: "smartlead",
        transport: "smtp",
        message_id: "<intro-1@acme.example>",
      },
    });
    ledger.recordSequenceEvent({
      prospectId,
      playName: reassignedPlay,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: introReceiptId,
      metadata: { subject: "Original intro" },
    });
    ledger.enrollCadence({
      prospectId,
      playName: reassignedPlay,
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });

    // Persisted preview carries the stale SL_SMTP thread, but selected sender is healthy gmailGood:
    // preflight must NOT hold for missing credentials.
    const persistedRes = await runCadenceStepForProspect({
      prospectId,
      playName: reassignedPlay,
      dryRun: true,
      persistedPayload: {
        kind: "email",
        subject: "Re: Original intro",
        body: "follow up body",
        thread: {
          identityId: SL_SMTP.id,
          inReplyTo: "<intro-1@acme.example>",
          references: ["<intro-1@acme.example>"],
        },
      },
    });
    expect(persistedRes.note).not.toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(persistedRes.action).not.toBe("skipped");

    // Non-persisted path loads intro thread from SL_SMTP, but selected sender is healthy gmailGood:
    // intro preflight must NOT hold for missing credentials.
    const introRes = await runCadenceStepForProspect({
      prospectId,
      playName: reassignedPlay,
      dryRun: true,
    });
    expect(introRes.note).not.toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(introRes.action).not.toBe("skipped");
    expect(reassignedBuilder).toHaveBeenCalledTimes(1);

    // Reverse: persisted preview carries a healthy gmailGood thread, while the prospect is
    // actually pinned to SL_SMTP (credentials_missing): preflight MUST hold the step.
    const pinnedMissingId = ledger.upsertProspect({
      email: "reassigned-to-missing@target.example",
      name: "Jordan",
    });
    ledger.assignSender("reassigned-to-missing@target.example", SL_SMTP.id);
    ledger.enrollCadence({
      prospectId: pinnedMissingId,
      playName: reassignedPlay,
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const heldRes = await runCadenceStepForProspect({
      prospectId: pinnedMissingId,
      playName: reassignedPlay,
      dryRun: false,
      persistedPayload: {
        kind: "email",
        subject: "Re: Healthy intro",
        body: "follow up body",
        thread: {
          identityId: gmailGood.id,
          inReplyTo: "<good-1@acme.example>",
          references: ["<good-1@acme.example>"],
        },
      },
    });
    expect(heldRes.action).toBe("skipped");
    expect(heldRes.note).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(ledger.getCadence(pinnedMissingId, reassignedPlay)?.last_send_error).toBe(
      CADENCE_MAILBOX_CREDENTIALS_MISSING,
    );
  });

  it("holds an unassigned threadRequired follow-up on a credentials_missing thread mailbox even when another sender is healthy", async () => {
    const gmailGood: EmailIdentity = {
      id: "gmail:healthy@acme.example",
      provider: "gmail",
      address: "healthy@acme.example",
      maxPerDay: 50,
      warmup: null,
    };
    const threadedPlay = "test-creds-missing-unassigned-required-thread";
    const threadedBuilder = vi.fn(async () => ({
      kind: "email" as const,
      subject: "Follow up",
      body: "Body",
    }));
    registerSequence({
      playName: threadedPlay,
      threadRequired: true,
      threadsLastEmail: true,
      steps: [
        {
          dayOffset: 2,
          channel: "email",
          breakOnReply: true,
          label: "threaded follow-up",
          builder: threadedBuilder,
        },
      ],
    });
    core.saveConfig({
      ...core.loadConfig(),
      productBrief: null,
      productOneLiner: "",
      noOfferPlays: [threadedPlay],
      emailIdentities: [SL_SMTP, gmailGood],
    });
    const ledger = core.getLedger();
    ledger.mailboxes.setState(`health:${SL_SMTP.id}`, {
      identityId: SL_SMTP.id,
      address: SL_SMTP.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });

    // Unassigned prospect whose intro went out from SL_SMTP (now credentials_missing),
    // while gmailGood is healthy. Must wait for credentials without drafting or pinning.
    const email = "unassigned-threaded@target.example";
    const prospectId = ledger.upsertProspect({ email, name: "Sam" });
    const introReceiptId = ledger.recordReceipt({
      playName: threadedPlay,
      callType: "email.send",
      senderIdentity: SL_SMTP.id,
      signedReceipt: {
        provider: "smartlead",
        transport: "smtp",
        message_id: "<intro-req@acme.example>",
      },
    });
    ledger.recordSequenceEvent({
      prospectId,
      playName: threadedPlay,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: introReceiptId,
      metadata: { subject: "Required thread intro" },
    });
    ledger.enrollCadence({
      prospectId,
      playName: threadedPlay,
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const beforeWaiting = ledger.countCadencesWaitingForMailboxCredentials();
    const introRes = await runCadenceStepForProspect({
      prospectId,
      playName: threadedPlay,
      dryRun: false,
    });
    expect(introRes.action).toBe("skipped");
    expect(introRes.note).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(threadedBuilder).not.toHaveBeenCalled();
    expect(ledger.getSenderAssignment(email)).toBeNull();
    expect(ledger.getCadence(prospectId, threadedPlay)?.last_send_error).toBe(
      CADENCE_MAILBOX_CREDENTIALS_MISSING,
    );
    expect(ledger.countCadencesWaitingForMailboxCredentials()).toBe(beforeWaiting + 1);

    // Persisted preview path also waits without routing to gmailGood or pinning.
    const persistedRes = await runCadenceStepForProspect({
      prospectId,
      playName: threadedPlay,
      dryRun: false,
      persistedPayload: {
        kind: "email",
        subject: "Re: Required thread intro",
        body: "follow up body",
        thread: {
          identityId: SL_SMTP.id,
          inReplyTo: "<intro-req@acme.example>",
          references: ["<intro-req@acme.example>"],
        },
      },
    });
    expect(persistedRes.action).toBe("skipped");
    expect(persistedRes.note).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(ledger.getSenderAssignment(email)).toBeNull();
  });

  it("advanceCadence records CADENCE_MAILBOX_CREDENTIALS_MISSING for an unassigned follow-up when every identity is credentials_missing", async () => {
    const allMissingPlay = "test-creds-missing-unassigned-due-all-missing";
    const stepBuilder = vi.fn(async () => ({
      kind: "email" as const,
      subject: "Follow up",
      body: "Body",
    }));
    registerSequence({
      playName: allMissingPlay,
      threadsLastEmail: true,
      steps: [
        {
          dayOffset: 2,
          channel: "email",
          breakOnReply: true,
          label: "follow-up",
          builder: stepBuilder,
        },
      ],
    });
    core.saveConfig({
      ...core.loadConfig(),
      productBrief: null,
      productOneLiner: "",
      noOfferPlays: [allMissingPlay],
      emailIdentities: [SL_SMTP],
    });
    const ledger = core.getLedger();
    ledger.mailboxes.setState(`health:${SL_SMTP.id}`, {
      identityId: SL_SMTP.id,
      address: SL_SMTP.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });

    const email = "unassigned-all-missing@target.example";
    const prospectId = ledger.upsertProspect({ email, name: "Pat" });
    const introReceiptId = ledger.recordReceipt({
      playName: allMissingPlay,
      callType: "email.send",
      senderIdentity: SL_SMTP.id,
      signedReceipt: {
        provider: "smartlead",
        transport: "smtp",
        message_id: "<intro-all-missing@acme.example>",
      },
    });
    ledger.recordSequenceEvent({
      prospectId,
      playName: allMissingPlay,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: introReceiptId,
      metadata: { subject: "Intro from missing mailbox" },
    });
    ledger.enrollCadence({
      prospectId,
      playName: allMissingPlay,
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(ledger.getSenderAssignment(email)).toBeNull();
    expect(core.hasAnySendCapacity()).toBe(false);

    const beforeWaiting = ledger.countCadencesWaitingForMailboxCredentials();
    const out = await advanceCadence({ dryRun: false });
    const detail = out.details.find(
      (d) => d.prospectEmail === email && d.playName === allMissingPlay,
    );
    expect(detail?.action).toBe("skipped");
    expect(detail?.note).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(stepBuilder).not.toHaveBeenCalled();
    expect(ledger.getCadence(prospectId, allMissingPlay)?.last_send_error).toBe(
      CADENCE_MAILBOX_CREDENTIALS_MISSING,
    );
    expect(ledger.countCadencesWaitingForMailboxCredentials()).toBe(beforeWaiting + 1);
  });

  it("checks intro-thread missing credentials before no-offer hold for an unassigned offer-making play", async () => {
    const gmailGood: EmailIdentity = {
      id: "gmail:healthy-offer@acme.example",
      provider: "gmail",
      address: "healthy-offer@acme.example",
      maxPerDay: 50,
      warmup: null,
    };
    const offerPlay = "test-creds-missing-unassigned-offer-play";
    const stepBuilder = vi.fn(async () => ({
      kind: "email" as const,
      subject: "Follow up",
      body: "Body",
    }));
    registerSequence({
      playName: offerPlay,
      threadRequired: true,
      threadsLastEmail: true,
      steps: [
        {
          dayOffset: 2,
          channel: "email",
          breakOnReply: true,
          label: "offer follow-up",
          builder: stepBuilder,
        },
      ],
    });
    core.saveConfig({
      ...core.loadConfig(),
      productBrief: "We cut outbound bounce rates in half for B2B teams.",
      productOneLiner: "Bounce protection for outbound teams",
      noOfferPlays: [],
      emailIdentities: [SL_SMTP, gmailGood],
    });
    const ledger = core.getLedger();
    ledger.mailboxes.setState(`health:${SL_SMTP.id}`, {
      identityId: SL_SMTP.id,
      address: SL_SMTP.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });

    const email = "unassigned-no-offer@target.example";
    const prospectId = ledger.upsertProspect({ email, name: "Taylor" });
    const introReceiptId = ledger.recordReceipt({
      playName: offerPlay,
      callType: "email.send",
      senderIdentity: SL_SMTP.id,
      signedReceipt: {
        provider: "smartlead",
        transport: "smtp",
        message_id: "<intro-offer-missing@acme.example>",
      },
    });
    ledger.recordSequenceEvent({
      prospectId,
      playName: offerPlay,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: introReceiptId,
      metadata: { subject: "Offer play intro" },
    });
    ledger.enrollCadence({
      prospectId,
      playName: offerPlay,
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(ledger.getSenderAssignment(email)).toBeNull();

    const beforeWaiting = ledger.countCadencesWaitingForMailboxCredentials();
    const res = await runCadenceStepForProspect({
      prospectId,
      playName: offerPlay,
      dryRun: false,
    });
    expect(res.action).toBe("skipped");
    expect(res.note).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(stepBuilder).not.toHaveBeenCalled();
    expect(ledger.getCadence(prospectId, offerPlay)?.last_send_error).toBe(
      CADENCE_MAILBOX_CREDENTIALS_MISSING,
    );
    expect(ledger.countCadencesWaitingForMailboxCredentials()).toBe(beforeWaiting + 1);
  });

  it("records CADENCE_MAILBOX_CREDENTIALS_MISSING without drafting when all identities are credentials_missing and an email cadence has no pin or intro receipt", async () => {
    const unboundPlay = "test-unbound-all-missing-creds";
    const stepBuilder = vi.fn(async () => ({
      kind: "email" as const,
      subject: "Should not run",
      body: "unused",
    }));
    registerSequence({
      playName: unboundPlay,
      threadRequired: false,
      steps: [
        {
          dayOffset: 2,
          channel: "email",
          breakOnReply: true,
          label: "unbound follow-up",
          builder: stepBuilder,
        },
      ],
    });
    core.saveConfig({
      ...core.loadConfig(),
      emailIdentities: [SL_SMTP],
    });
    const ledger = core.getLedger();
    ledger.mailboxes.setState(`health:${SL_SMTP.id}`, {
      identityId: SL_SMTP.id,
      address: SL_SMTP.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });

    const email = "unbound-all-missing@target.example";
    const prospectId = ledger.upsertProspect({ email, name: "Jordan" });
    ledger.enrollCadence({
      prospectId,
      playName: unboundPlay,
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(ledger.getSenderAssignment(email)).toBeNull();

    const adv = await advanceCadence({ dryRun: false });
    const detail = adv.details.find((d) => d.prospectEmail === email);
    expect(detail).toMatchObject({
      action: "skipped",
      note: CADENCE_MAILBOX_CREDENTIALS_MISSING,
    });
    expect(stepBuilder).not.toHaveBeenCalled();
    expect(ledger.getCadence(prospectId, unboundPlay)?.last_send_error).toBe(
      CADENCE_MAILBOX_CREDENTIALS_MISSING,
    );
    expect(
      ledger.countCadencesWaitingForMailboxCredentials({
        missingIdentityIds: new Set([SL_SMTP.id]),
        allIdentitiesMissing: true,
      }),
    ).toBeGreaterThanOrEqual(1);
  });

  it("persists the actual blocking mailbox identity so counts, display, and reconnect cleanup agree with execution", async () => {
    const play = "test-persisted-wait-identity";
    registerSequence({
      playName: play,
      threadRequired: true,
      threadsLastEmail: true,
      steps: [
        {
          dayOffset: 2,
          channel: "email",
          breakOnReply: true,
          label: "threaded follow-up",
          builder: async () => ({
            kind: "email",
            subject: "Re: Intro",
            body: "Checking in.",
          }),
        },
      ],
    });
    const SL_OTHER: core.EmailIdentity = {
      id: "smartlead:other-healthy@acme.example",
      provider: "smartlead",
      address: "other-healthy@acme.example",
      maxPerDay: 50,
      warmup: null,
      sendVia: "smtp",
    };
    core.saveConfig({
      ...core.loadConfig(),
      emailIdentities: [SL_SMTP, SL_OTHER],
    });
    const ledger = core.getLedger();
    ledger.mailboxes.setState(`health:${SL_SMTP.id}`, {
      identityId: SL_SMTP.id,
      address: SL_SMTP.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });
    ledger.mailboxes.setState(`health:${SL_OTHER.id}`, {
      identityId: SL_OTHER.id,
      address: SL_OTHER.address,
      lastSyncAt: new Date().toISOString(),
      status: "connected",
      error: null,
      backfillRemaining: false,
      messages: 0,
    });

    // Case 1: unpinned cadence whose reviewed payload threads on SL_SMTP even though
    // a later step-0 receipt was sent from SL_OTHER.
    const email = "mismatch-thread-wait@target.example";
    const prospectId = ledger.upsertProspect({ email, name: "Taylor" });
    const latestReceiptId = ledger.recordReceipt({
      playName: play,
      callType: "email.send",
      senderIdentity: SL_OTHER.id,
    });
    ledger.recordSequenceEvent({
      prospectId,
      playName: play,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: latestReceiptId,
      metadata: { subject: "Intro" },
    });
    ledger.enrollCadence({
      prospectId,
      playName: play,
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(ledger.getSenderAssignment(email)).toBeNull();

    const res = await runCadenceStepForProspect({
      prospectId,
      playName: play,
      dryRun: false,
      persistedPayload: {
        kind: "email",
        subject: "Re: Intro",
        body: "Following up in the original thread.",
        thread: { identityId: SL_SMTP.id, inReplyTo: "<intro-1@acme.example>" },
      },
    });
    expect(res.note).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);

    const cad = ledger.getCadence(prospectId, play)!;
    expect(cad.last_send_error).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(cad.credentials_wait_identity).toBe(SL_SMTP.id);

    const missingSnap = {
      missingIds: new Set([SL_SMTP.id]),
      allMissing: false,
    };
    const missingFilter = {
      missingIdentityIds: missingSnap.missingIds,
      allIdentitiesMissing: false,
    };
    expect(core.isCadenceWaitingForMailboxCredentials(cad, missingSnap, ledger)).toBe(true);
    expect(ledger.countCadencesWaitingForMailboxCredentials(missingFilter)).toBeGreaterThanOrEqual(
      1,
    );

    // Reconnecting the other mailbox (latest step-0 receipt) must NOT clear this hold.
    ledger.clearMailboxCredentialsWaiting(SL_OTHER.id);
    expect(ledger.getCadence(prospectId, play)?.last_send_error).toBe(
      CADENCE_MAILBOX_CREDENTIALS_MISSING,
    );

    // Reconnecting the mailbox that actually owns the hold clears both error and wait identity.
    ledger.clearMailboxCredentialsWaiting(SL_SMTP.id);
    const cleared = ledger.getCadence(prospectId, play)!;
    expect(cleared.last_send_error).toBeNull();
    expect(cleared.credentials_wait_identity).toBeNull();
  });
});
