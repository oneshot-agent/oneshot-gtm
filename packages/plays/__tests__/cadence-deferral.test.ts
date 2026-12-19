import { CADENCE_SEND_UNCONFIRMED } from "@oneshot-gtm/shared-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Sender-rotation deferral semantics in advanceCadence: when daily caps are
// exhausted, steps must stay due (no advance, no error state, no LLM spend):
// not fail. Covers both the pre-pass capacity gate and a mid-pass
// SendDeferredError thrown by sendEmail.

const calls = { sendEmail: 0, llm: 0 };
let capacityAvailable = true;
let missingMailbox: string | null = null;
let sendEmailDefers = false;
let sendEmailUncertain = false;
let cadenceClaimable = true;

let cadenceRows: Array<{
  prospect_id: number;
  play_name: string;
  current_step: number;
  status: string;
  enrolled_at: string;
  sending_started_at: string | null;
  next_due_at: string | null;
  last_polled_at: string | null;
  next_step_draft_json: string | null;
  next_step_drafted_at: string | null;
  prospect_email: string | null;
  prospect_name: string | null;
  prospect_company: string | null;
}> = [];
const advanceCalls: Array<{ prospectId: number; playName: string }> = [];
const sendErrors: string[] = [];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      walletMode: "cdp",
      llmProvider: "anthropic",
      llmModel: "test",
      telemetryEnabled: false,
      founderName: "J",
      founderEmail: "j@x.dev",
      productOneLiner: "TestProduct",
      productDomain: null,
      sendingDomain: null,
      emailProvider: "oneshot",
      emailIdentities: null,
      icpOneLiner: null,
      cadenceOverrides: null,
      founderCredentials: null,
      productPortfolio: null,
      partners: null,
      mobileSignature: false,
      clientId: null,
    }),
    hasAnySendCapacity: () => capacityAvailable,
    mailboxHealth: () => (missingMailbox ? [{ status: "credentials_missing" }] : []),
    senderCredentialIssue: (to: string) =>
      missingMailbox && to === "p@x.dev" ? `Missing credentials for ${missingMailbox}` : null,
    sendEmail: async () => {
      calls.sendEmail++;
      if (sendEmailDefers) {
        throw new actual.SendDeferredError("all sender identities have reached their daily cap");
      }
      if (sendEmailUncertain) {
        throw new actual.UncertainSendError(
          "the send to p@x.dev may have gone out — checking Sent before any retry",
        );
      }
      return { receiptId: 7 };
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
      claimCadenceSendingMarker: (input: {
        prospectId: number;
        playName: string;
        startedAtIso: string;
      }) => {
        if (!cadenceClaimable) return false;
        const row = cadenceRows.find(
          (c) => c.prospect_id === input.prospectId && c.play_name === input.playName,
        );
        if (!row) return false;
        row.sending_started_at = input.startedAtIso;
        return true;
      },
      clearCadenceSendingMarker: () => {},
      recordCadenceSendError: (input: { error: string }) => {
        sendErrors.push(input.error);
      },
      listCadencesForProspect: (prospectId: number) =>
        cadenceRows.filter((c) => c.prospect_id === prospectId),
      // The intro carried an offer, so the unattended runner may draft the follow-up.
      getCadence: (prospectId: number, playName: string) => {
        const row = cadenceRows.find(
          (c) => c.prospect_id === prospectId && c.play_name === playName,
        );
        return row
          ? {
              ...row,
              offer_json: JSON.stringify({
                offer: { offer: "an offer", steps: "" },
                candidates: [],
                origin: "intro",
              }),
              queue_id: null,
            }
          : null;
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
      outboundSends: { get: () => null },
      setCadenceStatus: () => {},
      advanceCadence: (input: { prospectId: number; playName: string }) => {
        advanceCalls.push(input);
      },
      setCadenceDraft: () => {},
      getCadenceDraft: () => null,
      clearCadenceDraft: () => {},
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
        content: JSON.stringify({ subject: "fresh subject", body: "fresh body" }),
        provider: "test",
        model: "test",
      };
    },
  };
});

const { advanceCadence } = await import("../src/_cadence.ts");
// Register stack-consolidation's sequence so the due step has a real builder.
await import("../src/stack-consolidation.ts");

function seedOverdueCadence(): void {
  cadenceRows = [
    {
      prospect_id: 1,
      play_name: "stack-consolidation",
      current_step: 0,
      status: "active",
      enrolled_at: new Date().toISOString(),
      sending_started_at: null,
      next_due_at: new Date(Date.now() - 1000).toISOString(),
      last_polled_at: null,
      next_step_draft_json: null,
      next_step_drafted_at: null,
      prospect_email: "p@x.dev",
      prospect_name: "Pat",
      prospect_company: "Acme",
    },
  ];
}

beforeEach(() => {
  calls.sendEmail = 0;
  calls.llm = 0;
  capacityAvailable = true;
  missingMailbox = null;
  sendEmailDefers = false;
  sendEmailUncertain = false;
  cadenceClaimable = true;
  advanceCalls.length = 0;
  sendErrors.length = 0;
  seedOverdueCadence();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("advanceCadence — daily-cap deferral", () => {
  it.each([true, false])(
    "holds a pinned mailbox before drafting (other capacity: %s)",
    async (available) => {
      capacityAvailable = available;
      missingMailbox = "me@example.com";
      const result = await advanceCadence({ dryRun: false });
      expect(result.details).toMatchObject([
        { action: "skipped", note: "Missing credentials for me@example.com" },
      ]);
      expect(sendErrors).toEqual(["Missing credentials for me@example.com"]);
      expect(calls).toEqual({ llm: 0, sendEmail: 0 });
      expect(advanceCalls).toEqual([]);
    },
  );

  it("capacity gate: skips ALL due steps without LLM drafting or sends; steps stay due", async () => {
    capacityAvailable = false;
    const result = await advanceCadence({ dryRun: false });
    expect(result.stepsExecuted).toBe(0);
    expect(calls.llm).toBe(0);
    expect(calls.sendEmail).toBe(0);
    expect(advanceCalls).toEqual([]);
    const detail = result.details.find((d) => d.playName === "stack-consolidation");
    expect(detail?.action).toBe("skipped");
    expect(detail?.note).toMatch(/deferred: daily send caps reached/);
  });

  it("mid-pass deferral: SendDeferredError from sendEmail marks the step skipped, never advances it", async () => {
    sendEmailDefers = true;
    const result = await advanceCadence({ dryRun: false });
    expect(calls.sendEmail).toBe(1);
    expect(result.stepsExecuted).toBe(0);
    expect(advanceCalls).toEqual([]); // step NOT advanced: stays due for tomorrow
    const detail = result.details.find((d) => d.playName === "stack-consolidation");
    expect(detail?.action).toBe("skipped");
    expect(detail?.note).toMatch(/deferred: daily send caps reached/);
    expect(sendErrors).toEqual([]);
  });

  it("an unknown send outcome leaves the step due, with the reason in the note", async () => {
    sendEmailUncertain = true;
    const result = await advanceCadence({ dryRun: false });
    expect(calls.sendEmail).toBe(1);
    expect(advanceCalls).toEqual([]);
    const detail = result.details.find((d) => d.playName === "stack-consolidation");
    expect(detail?.action).toBe("skipped");
    expect(detail?.note).toMatch(/deferred: .*checking Sent before any retry/);
    // The card shows why Send is refused until Sent has been checked.
    expect(sendErrors).toEqual([CADENCE_SEND_UNCONFIRMED]);
  });

  it("dry-run ignores the capacity gate (no sends happen anyway)", async () => {
    capacityAvailable = false;
    const result = await advanceCadence({ dryRun: true });
    const detail = result.details.find((d) => d.playName === "stack-consolidation");
    expect(detail).toBeDefined();
    expect(detail?.note ?? "").not.toMatch(/deferred/);
    expect(calls.sendEmail).toBe(0);
  });

  it("does not draft or send when Stop wins the scheduler claim race", async () => {
    cadenceClaimable = false;
    const result = await advanceCadence({ dryRun: false });
    expect(result.stepsExecuted).toBe(0);
    expect(result.details).toMatchObject([
      { action: "skipped", note: "cadence changed or is already sending" },
    ]);
    expect(calls.llm).toBe(0);
    expect(calls.sendEmail).toBe(0);
  });
});
