import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueRow } from "@oneshot-gtm/core";

function row(id: number, payload: Record<string, unknown> = {}): QueueRow {
  return {
    id,
    play_name: "stack-consolidation",
    channel: "email",
    payload_json: JSON.stringify({
      name: "Sam",
      email: `s${id}@x.dev`,
      company: "Acme",
      vendorStack: "playwright",
      yourEdge: "x",
      ...payload,
    }),
    dedupe_key: `k${id}`,
    source: "test",
    status: "approved",
    found_at: "now",
    reviewed_at: null,
    sent_at: null,
    notes: null,
    prospect_id: null,
    last_draft_json: null,
    last_drafted_at: null,
    send_started_at: null,
    priority_json: null,
    decision: null,
    decided_at: null,
    decided_by: null,
  };
}

const ledgerStub = {
  outboundSends: { get: vi.fn() },
  getSenderAssignment: vi.fn<(email: string) => string | null>(() => null),
  getCadence: vi.fn(),
  getTrigger: vi.fn(),
  dequeueApproved: vi.fn<(opts: { playName: string; limit?: number }) => QueueRow[]>(),
  setQueueDraft: vi.fn(),
  setQueueStatus: vi.fn(),
  setQueueProspectId: vi.fn(),
  upsertProspect: vi.fn(() => 42),
  setProspectIcpVerdict: vi.fn(),
  hasSentSequenceEvent: vi.fn(() => false),
  recordSequenceEvent: vi.fn(),
  findProspectByEmail: vi.fn(() => null),
  claimQueueSendingMarker: vi.fn<(input: { id: number; startedAtIso: string }) => boolean>(
    () => true,
  ),
  clearQueueSendingMarker: vi.fn(),
  ledgerFile: () => ":memory:",
  inTransaction: <T>(fn: () => T): T => fn(),
  /** The row as the ledger holds it at the claim: by default, as the batch read it. */
  getQueueRow: vi.fn<(id: number) => QueueRow | null>(),
};

const runStackConsolidationMock = vi.fn();
const runXAmplifyDmMock = vi.fn();
const draftLinkedInNoteMock = vi.fn();
const draftXDmMock = vi.fn();
const sendLinkedInInviteMock = vi.fn();
const knownConnectionMock = vi.fn<(url: string | null) => { readAt: string } | null>(() => null);
const recordKnownConnectionMock = vi.fn();
const capacity = vi.fn(() => true);
const credentials = vi.fn<(to: string | null) => string | null>(() => null);
const pinnedHold = vi.fn<(to: string) => { reason: string } | null>(() => null);

vi.mock("@oneshot-gtm/core", async () => ({
  // Everything not faked below is the real thing, so a new import needs no edit here.
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  getLedger: () => ledgerStub,
  cadenceGoalId: () => "goal",
  recoverAcceptedEmailReceipt: () => 8,
  recordContactTouch: vi.fn(),
  hasAnySendCapacity: capacity,
  senderCredentialIssue: credentials,
  pinnedSenderHold: pinnedHold,
  currentWorkspaceName: () => "alpha",
  CONTACTED_ELSEWHERE_FLAG: "contacted-elsewhere",
  recentTouchElsewhere: vi.fn(() => null),
  liveCadenceElsewhere: vi.fn(() => null),
  isSendDeferred: (err: unknown) => err instanceof Error && err.name === "SendDeferredError",
  isLinkedInSendPending: (err: unknown) =>
    err instanceof Error && err.name === "LinkedInSendPendingError",
  DEFAULT_DRAIN_ROW_RESERVATION_USD: 2,
  // Daily spend ceiling (issue #481): the drain test suite exercises drain
  // dispatch/persistence behavior, not the ceiling gate itself (that's
  // covered in daily-spend.test.ts and registry-claim.test.ts), so every
  // reservation here is granted with a no-op release by default. The
  // "downsizes the batch to headroom" test below overrides this per-call to
  // exercise the refusal + retry path.
  tryReserveDailySpend: vi.fn(() => ({ granted: true, status: {}, release: () => {} })),
}));

vi.mock("@oneshot-gtm/plays", async () => {
  const PLAYS: Record<string, { run: (o: unknown) => unknown }> = {
    "stack-consolidation": { run: (opts: unknown) => runStackConsolidationMock(opts) },
    "show-hn": { run: vi.fn() },
    "job-change": { run: vi.fn() },
    "post-funding": { run: vi.fn() },
    "accelerator-batch": { run: vi.fn() },
    "hiring-signal": { run: vi.fn() },
    "podcast-guest": { run: vi.fn() },
    "competitor-switch": { run: vi.fn() },
    "breakup-revive": { run: vi.fn() },
    "x-amplify-dm": { run: (opts: unknown) => runXAmplifyDmMock(opts) },
    influencer: { run: vi.fn() },
  };
  return {
    ...(await import("../../plays/src/_email-first-touch.ts")),
    enrollInCadence: vi.fn(),
    getSequence: () => ({ steps: [{}] }),
    offerOf: () => null,
    PLAYS,
    draftLinkedInNote: (...args: unknown[]) => draftLinkedInNoteMock(...args),
    draftXDm: (...args: unknown[]) => draftXDmMock(...args),
    sendLinkedInInvite: (...args: unknown[]) => sendLinkedInInviteMock(...args),
    knownConnection: (url: string | null) => knownConnectionMock(url),
    knownConnectionDraft: (c: { readAt: string }) => ({
      subject: "LinkedIn: already connected",
      body: `Already connected (profile read ${c.readAt.slice(0, 10)}): no connection request.`,
      flags: [],
      knownConnection: c,
    }),
    linkedInProfileOf: (p: Record<string, unknown>) =>
      typeof p["linkedinUrl"] === "string" ? p["linkedinUrl"] : null,
    recordKnownConnection: (...args: unknown[]) => recordKnownConnectionMock(...args),
    MANUAL_PLAYS: { "x-amplify-dm": { channel: "x" } },
    isSupportedPlay: (name: string) => Object.prototype.hasOwnProperty.call(PLAYS, name),
    // Prospect offers are covered in queue-offer.test.ts; here no row gets one.
    playMakesOffer: () => false,
    ensureOffer: async () => null,
    ensureOfferSet: async () => null,
    WEAK_OFFER_FLAG: "weak-offer",
    NO_OFFER_FLAG: "no-offer",
    EMAIL_MISMATCH_FLAG: "email-mismatch",
    isRedraftProofFlag: (f: string) =>
      ["off-icp", "already-enrolled", "already-contacted"].includes(f),
    // Today's draft config key is "cfg-now"; a draft without it reads stale.
    queueDraftConfigKey: () => "cfg-now",
    draftIsStale: (d: { configKey?: unknown } | null, current: string) => d?.configKey !== current,
  };
});

const { drainQueue, idsForSentDrafts } = await import("../src/drain.ts");
const {
  outboundSendKey,
  recentTouchElsewhere,
  recordContactTouch,
  tryReserveDailySpend: tryReserveDailySpendMock,
} = await import("@oneshot-gtm/core");
const { CADENCE_SEND_UNRESOLVED } = await import("@oneshot-gtm/shared-types");

beforeEach(() => {
  vi.mocked(recordContactTouch).mockClear();
  credentials.mockReset();
  ledgerStub.outboundSends.get.mockReset();
  ledgerStub.getSenderAssignment.mockReset();
  ledgerStub.getTrigger.mockReset();
  ledgerStub.dequeueApproved.mockReset();
  ledgerStub.setQueueDraft.mockReset();
  ledgerStub.setQueueStatus.mockReset();
  ledgerStub.setQueueProspectId.mockReset();
  ledgerStub.findProspectByEmail.mockReset().mockReturnValue(null);
  ledgerStub.claimQueueSendingMarker.mockReset().mockReturnValue(true);
  ledgerStub.clearQueueSendingMarker.mockReset();
  // The row as the batch read it, carrying the marker of the last claim on it that held.
  ledgerStub.getQueueRow.mockReset().mockImplementation((id) => {
    const read = ledgerStub.dequeueApproved.mock.results
      .flatMap((r) => (r.type === "return" ? r.value : []))
      .find((r) => r.id === id);
    if (!read) return null;
    const { calls, results } = ledgerStub.claimQueueSendingMarker.mock;
    let marker: string | null = null;
    calls.forEach(([claim], i) => {
      const result = results[i];
      if (claim.id === id && result?.type === "return" && result.value) marker = claim.startedAtIso;
    });
    return { ...read, send_started_at: marker };
  });
  runStackConsolidationMock.mockReset();
  runXAmplifyDmMock.mockReset();
  vi.mocked(tryReserveDailySpendMock).mockReset();
  vi.mocked(tryReserveDailySpendMock).mockReturnValue({
    granted: true,
    id: 1,
    expiresAtMs: Date.now() + 60_000,
    status: {} as never,
    release: () => {},
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("idsForSentDrafts", () => {
  it("maps positionally even when middle drafts didn't send (the bug)", () => {
    const rows = [row(10), row(20), row(30)];
    const drafted = [{ sent: true }, { sent: false }, { sent: true }];
    expect(idsForSentDrafts(drafted, rows, false)).toEqual([10, 30]);
  });

  it("returns every row's id in dry-run, even when sent=false", () => {
    const rows = [row(10), row(20), row(30)];
    const drafted = [{ sent: false }, { sent: false }, { sent: false }];
    expect(idsForSentDrafts(drafted, rows, true)).toEqual([10, 20, 30]);
  });

  it("returns nothing when no draft sent and not dry-run", () => {
    const rows = [row(10), row(20)];
    const drafted = [{ sent: false }, { sent: false }];
    expect(idsForSentDrafts(drafted, rows, false)).toEqual([]);
  });

  it("ignores rows without a matching draft (defensive)", () => {
    const rows = [row(10), row(20), row(30)];
    const drafted = [{ sent: true }, { sent: true }];
    expect(idsForSentDrafts(drafted, rows, false)).toEqual([10, 20]);
  });
});

describe("drainQueue per-target dispatch + persistence", () => {
  it("holds a lint-flagged row on its weak offer too: back to pending, counted", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(41)]);
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [
        {
          subject: "hi",
          body: "leverage robust delve",
          flags: ["ai-vocab", "weak-offer"],
          sent: false,
          receiptIds: [],
        },
      ],
    });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out).toMatchObject({ sent: 0, errors: [], held: { "weak-offer": 1 } });
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
      id: 41,
      status: "pending",
      decidedBy: "machine",
      sendingMarker: expect.any(String),
    });
  });

  it("holds a row whose intro got no offer: back to pending, counted, never sent", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(42)]);
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [
        { subject: "hi", body: "clean body", flags: ["no-offer"], sent: false, receiptIds: [] },
      ],
    });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out).toMatchObject({ drained: 1, sent: 0, errors: [], held: { "no-offer": 1 } });
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
      id: 42,
      status: "pending",
      decidedBy: "machine",
      sendingMarker: expect.any(String),
    });
  });

  it("holds a row the send gate stopped on its title, by email or LinkedIn", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(44)]);
    const flags = ["title-company-conflict"];
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [{ subject: "hi", body: "clean body", flags, sent: false, receiptIds: [] }],
    });
    const held = { drained: 1, sent: 0, errors: [], held: { "title-company-conflict": 1 } };
    const pending = expect.objectContaining({ status: "pending", decidedBy: "machine" });

    expect(await drainQueue({ playName: "stack-consolidation", dryRun: false })).toMatchObject(
      held,
    );
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith(pending);

    ledgerStub.setQueueStatus.mockClear();
    ledgerStub.dequeueApproved.mockReturnValue([{ ...row(45), channel: "linkedin" }]);
    draftLinkedInNoteMock.mockResolvedValueOnce({ subject: "n", body: "note", flags: [] });
    sendLinkedInInviteMock.mockResolvedValueOnce({ sent: false, flags });
    const linkedIn = { accountId: "a", workspace: "w", call: async () => ({}) } as never;
    expect(
      await drainQueue({ playName: "stack-consolidation", dryRun: false, linkedIn }),
    ).toMatchObject(held);
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith(pending);
  });

  it("holds a row the send gate stopped on its address: back to pending, counted, never sent", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(43)]);
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [
        {
          subject: "hi",
          body: "clean body",
          flags: ["email-mismatch"],
          sent: false,
          receiptIds: [],
        },
      ],
    });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out).toMatchObject({ drained: 1, sent: 0, errors: [], held: { "email-mismatch": 1 } });
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
      id: 43,
      status: "pending",
      decidedBy: "machine",
      sendingMarker: expect.any(String),
    });
  });

  it("holds a row another workspace's live sequence stopped: back to pending, counted, never sent", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(44)]);
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [
        {
          subject: "hi",
          body: "clean body",
          flags: ["live-elsewhere"],
          sent: false,
          receiptIds: [],
        },
      ],
    });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out).toMatchObject({ drained: 1, sent: 0, errors: [], held: { "live-elsewhere": 1 } });
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
      id: 44,
      status: "pending",
      decidedBy: "machine",
      sendingMarker: expect.any(String),
    });
  });

  it("holds a row the send gate stopped on its weak offer: back to pending, counted, never sent", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(40)]);
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [
        { subject: "hi", body: "clean body", flags: ["weak-offer"], sent: false, receiptIds: [] },
      ],
    });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out).toMatchObject({ drained: 1, sent: 0, errors: [], held: { "weak-offer": 1 } });
    expect(ledgerStub.setQueueDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 40,
        draft: expect.objectContaining({ body: "clean body", flags: ["weak-offer"], sent: false }),
      }),
    );
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
      id: 40,
      status: "pending",
      decidedBy: "machine",
      sendingMarker: expect.any(String),
    });
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "sent" }),
    );
  });

  it("claims each row's sending marker just before its send, skips a row it cannot claim, and releases the rest", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20)]);
    // Row 10 was moved, rejected or sent after the batch was read.
    ledgerStub.claimQueueSendingMarker.mockImplementation(({ id }) => id !== 10);
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [{ subject: "ok", body: "clean body", flags: [], sent: true, receiptIds: [101] }],
    });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out).toMatchObject({ drained: 1, sent: 1, errors: [] });
    expect(runStackConsolidationMock).toHaveBeenCalledTimes(1);
    expect(runStackConsolidationMock.mock.calls[0]![0]).toMatchObject({ queueId: 20 });
    expect(ledgerStub.setQueueDraft).toHaveBeenCalledTimes(1);
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 20, status: "sent" });
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalledWith(expect.objectContaining({ id: 10 }));
    // Only the claim this drain made is released, never another sender's.
    const claimed = ledgerStub.claimQueueSendingMarker.mock.calls.find(([c]) => c.id === 20)![0];
    expect(ledgerStub.clearQueueSendingMarker).toHaveBeenCalledWith(
      20,
      (claimed as { startedAtIso: string }).startedAtIso,
    );
    expect(ledgerStub.clearQueueSendingMarker).not.toHaveBeenCalledWith(10, expect.anything());
  });

  it.each([
    ["channel", { channel: "x" }],
    ["content", { revision: 9 }],
  ] as const)(
    "skips a row whose %s changed after the batch read it, and releases the claim",
    async (_what, change) => {
      const stale = row(40);
      ledgerStub.dequeueApproved.mockReturnValue([stale]);
      // The re-read carries this drain's own marker: only the change decides.
      ledgerStub.getQueueRow.mockImplementation(() => ({
        ...stale,
        ...change,
        send_started_at: ledgerStub.claimQueueSendingMarker.mock.calls.at(-1)![0].startedAtIso,
      }));
      const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
      expect(out).toMatchObject({ drained: 0, sent: 0, errors: [] });
      expect(runStackConsolidationMock).not.toHaveBeenCalled();
      expect(ledgerStub.clearQueueSendingMarker).toHaveBeenCalledWith(40, expect.any(String));
    },
  );

  it("records a claim that throws against its row and drains the rest", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(50), row(60)]);
    ledgerStub.claimQueueSendingMarker.mockImplementation(({ id }) => {
      if (id === 50) throw new Error("database is locked");
      return true;
    });
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [{ subject: "ok", body: "clean body", flags: [], sent: true, receiptIds: [1] }],
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out.errors).toEqual([{ id: 50, message: "database is locked" }]);
    expect(out.sent).toBe(1);
  });

  it("keeps a send's result when releasing its marker throws", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(70)]);
    ledgerStub.clearQueueSendingMarker.mockImplementation(() => {
      throw new Error("disk I/O error");
    });
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [{ subject: "ok", body: "clean body", flags: [], sent: true, receiptIds: [1] }],
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out.sent).toBe(1);
    expect(out.errors).toEqual([{ id: 70, message: "disk I/O error" }]);
  });

  it("releases its claim when the re-read after it throws", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(90)]);
    ledgerStub.getQueueRow.mockImplementation(() => {
      throw new Error("database is locked");
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out.errors).toEqual([{ id: 90, message: "database is locked" }]);
    expect(ledgerStub.clearQueueSendingMarker).toHaveBeenCalledWith(90, expect.any(String));
    expect(runStackConsolidationMock).not.toHaveBeenCalled();
  });

  it("never reaches the provider once a stalled drain's claim was taken over", async () => {
    const { assertSendClaim } =
      await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
    const provider = vi.fn();
    ledgerStub.dequeueApproved.mockReturnValue([row(97)]);
    runStackConsolidationMock.mockImplementationOnce(async () => {
      // Drafting stalls; meanwhile another sender takes the row's claim over.
      ledgerStub.getQueueRow.mockReturnValue({ ...row(97), send_started_at: "someone else" });
      assertSendClaim("email to s97@x.dev"); // the provider boundary in core
      provider();
      return { drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [1] }] };
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(provider).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalledWith({ id: 97, status: "sent" });
    expect(out.errors[0]).toMatchObject({
      id: 97,
      message: expect.stringMatching(/another sender/),
    });
  });

  it("keeps no unsent draft once another sender took the row over", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(95)]);
    runStackConsolidationMock.mockImplementationOnce(async () => {
      // The drain outlived its claim: another sender holds the row now.
      ledgerStub.getQueueRow.mockReturnValue({ ...row(95), send_started_at: "someone else" });
      return {
        drafted: [{ subject: "s", body: "b", flags: ["weak-offer"], sent: false, receiptIds: [] }],
      };
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(ledgerStub.setQueueDraft).not.toHaveBeenCalled();
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalled();
    expect(out.errors).toEqual([{ id: 95, message: expect.stringMatching(/took the row over/) }]);
  });

  it("drafts nothing for a row whose marker another sender holds by the time of its re-read", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(96)]);
    ledgerStub.getQueueRow.mockReturnValue({ ...row(96), send_started_at: "someone else" });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out.drained).toBe(0);
    expect(runStackConsolidationMock).not.toHaveBeenCalled();
  });

  it("releases its marker on a row whose send threw", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(30)]);
    runStackConsolidationMock.mockRejectedValueOnce(new Error("boom"));
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out.errors).toEqual([{ id: 30, message: "boom" }]);
    expect(ledgerStub.clearQueueSendingMarker).toHaveBeenCalledWith(30, expect.any(String));
  });

  it("setQueueDraft for every row (sent + held); setQueueStatus only on actual sends", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20)]);
    runStackConsolidationMock
      .mockResolvedValueOnce({
        drafted: [{ subject: "ok", body: "clean body", flags: [], sent: true, receiptIds: [101] }],
      })
      .mockResolvedValueOnce({
        drafted: [
          {
            subject: "held",
            body: "leverage robust delve",
            flags: ["ai-vocab"],
            sent: false,
            receiptIds: [],
          },
        ],
      });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out.drained).toBe(2);
    expect(out.sent).toBe(1);
    expect(out.errors).toEqual([]);

    expect(ledgerStub.setQueueDraft).toHaveBeenCalledTimes(2);
    expect(ledgerStub.setQueueDraft).toHaveBeenNthCalledWith(1, {
      id: 10,
      draft: {
        subject: "ok",
        body: "clean body",
        flags: [],
        sent: true,
        receiptIds: [101],
        dryRun: false,
      },
      sentBy: "machine",
    });
    expect(ledgerStub.setQueueDraft).toHaveBeenNthCalledWith(2, {
      id: 20,
      draft: {
        subject: "held",
        body: "leverage robust delve",
        flags: ["ai-vocab"],
        sent: false,
        receiptIds: [],
        dryRun: false,
        // An unsent draft carries the config it was written under.
        configKey: "cfg-now",
        drainHeld: true,
      },
      sentBy: "machine",
    });
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledTimes(1);
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 10, status: "sent" });
  });

  it("settles an accepted first touch before capacity or credentials, but not an unconfirmed one", async () => {
    const play = "stack-consolidation";
    const email = "founder@x.dev";
    const key = outboundSendKey({ play, who: email, step: 0 });
    ledgerStub.dequeueApproved.mockReturnValue([
      row(10, {
        email: "",
        founderEmail: email,
        title: "Founder",
        icpVerdict: "pass",
        icpVerdictReason: "decision maker",
        offer: { offer: "Later offer", steps: "New steps" },
      }),
      row(20),
      row(30),
      row(40),
    ]);
    const unconfirmedKey = outboundSendKey({ play, who: "s40@x.dev", step: 0 });
    ledgerStub.outboundSends.get.mockImplementation((lookup) =>
      lookup === key
        ? {
            status: "submitted",
            recipient: email,
            submittedAt: "2026-04-02T10:00:00.000Z",
            subject: "sent subject",
            body: "sent body",
            receiptId: 7,
            queueId: 5,
          }
        : lookup === unconfirmedKey
          ? { status: "not_found", submittedAt: null }
          : null,
    );
    capacity.mockReturnValueOnce(false).mockReturnValueOnce(true);
    credentials.mockReturnValueOnce("Missing credentials for me@example.com");
    const out = await drainQueue({ playName: play, dryRun: false });
    expect(out).toMatchObject({
      sent: 1,
      deferred: 2,
      errors: [{ id: 40, message: CADENCE_SEND_UNRESOLVED }],
    });
    expect(capacity).toHaveBeenCalledTimes(2);
    expect(tryReserveDailySpendMock).not.toHaveBeenCalled();
    expect(credentials).toHaveBeenCalledWith("s30@x.dev");
    expect(recordContactTouch).toHaveBeenCalledExactlyOnceWith(
      email,
      play,
      "2026-04-02T10:00:00.000Z",
    );
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledBefore(vi.mocked(recordContactTouch));
    expect(runStackConsolidationMock).not.toHaveBeenCalled();
    expect(ledgerStub.upsertProspect).toHaveBeenCalledWith(
      expect.objectContaining({
        email,
        name: "Sam",
        company: "Acme",
        title: "Founder",
        source: play,
      }),
    );
    expect(ledgerStub.setProspectIcpVerdict).toHaveBeenCalledWith(42, "pass", "decision maker");
    expect(ledgerStub.recordSequenceEvent).toHaveBeenCalledWith({
      prospectId: 42,
      playName: play,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: 7,
      createdAt: "2026-04-02T10:00:00.000Z",
      metadata: { subject: "sent subject", body: "sent body" },
    });
    expect(ledgerStub.recordSequenceEvent).toHaveBeenCalledBefore(ledgerStub.setQueueStatus);
    expect((await import("@oneshot-gtm/plays")).enrollInCadence).not.toHaveBeenCalled();
    expect(out.held).toEqual({ "cadence-review": 1 });
    expect(ledgerStub.setQueueProspectId).toHaveBeenCalledWith(10, 42);
    expect(ledgerStub.setQueueDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 10,
        draft: expect.objectContaining({
          subject: "sent subject",
          body: "sent body",
          sent: true,
          receiptIds: [7],
        }),
      }),
    );
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 10, status: "sent" });
  });

  it("settles an accepted override while another workspace's touch still holds redrafts", async () => {
    const saved = { flags: ["contacted-elsewhere"], sent: false };
    ledgerStub.dequeueApproved.mockReturnValue([
      { ...row(10), last_draft_json: JSON.stringify(saved) },
    ]);
    vi.mocked(recentTouchElsewhere).mockReturnValueOnce({
      workspace: "beta",
      play_name: "other",
      sent_at: new Date().toISOString(),
      status: "sent",
    });
    ledgerStub.outboundSends.get.mockReturnValue({
      status: "submitted",
      subject: "hi",
      body: "body",
    });
    expect(await drainQueue({ playName: "stack-consolidation", dryRun: false })).toMatchObject({
      sent: 1,
      errors: [],
    });
    expect(runStackConsolidationMock).not.toHaveBeenCalled();
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 10, status: "sent" });
  });

  it("retries interrupted acceptance bookkeeping without recording step zero twice", async () => {
    const playName = "stack-consolidation";
    ledgerStub.dequeueApproved.mockReturnValue([row(10)]);
    ledgerStub.outboundSends.get.mockReturnValue({
      status: "confirmed",
      subject: "hi",
      body: "body",
    });
    ledgerStub.recordSequenceEvent.mockImplementationOnce(() => {
      throw new Error("event write failed");
    });
    expect(await drainQueue({ playName, dryRun: false })).toMatchObject({
      sent: 0,
      errors: [{ id: 10, message: "event write failed" }],
    });
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalled();
    ledgerStub.recordSequenceEvent.mockClear();
    expect((await drainQueue({ playName, dryRun: false })).sent).toBe(1);
    ledgerStub.hasSentSequenceEvent.mockReturnValueOnce(true);
    ledgerStub.getCadence.mockReturnValueOnce({ queue_id: 5 });
    const settled = await drainQueue({ playName, dryRun: false });
    expect(settled.sent).toBe(1);
    expect(settled.held).toBeUndefined();
    expect(ledgerStub.hasSentSequenceEvent).toHaveBeenCalledWith(42, playName, 0);
    expect(ledgerStub.recordSequenceEvent).toHaveBeenCalledTimes(1);
    expect(runStackConsolidationMock).not.toHaveBeenCalled();
  });

  it("bypasses pool capacity only for healthy pinned senders", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20), row(30)]);
    ledgerStub.getSenderAssignment.mockImplementation((email) =>
      email === "s30@x.dev" ? null : "pinned",
    );
    credentials.mockImplementation((email) =>
      email === "s20@x.dev" ? "Missing credentials" : null,
    );
    capacity.mockReturnValueOnce(false);
    runStackConsolidationMock.mockResolvedValue({
      drafted: [{ subject: "ok", body: "body", flags: [], sent: true, receiptIds: [1] }],
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out).toMatchObject({ sent: 1, deferred: 2, errors: [] });
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledExactlyOnceWith({ id: 10, status: "sent" });
    expect(capacity).toHaveBeenCalledTimes(1);
    expect(tryReserveDailySpendMock).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("defers email before drafting for a missing pin or an empty pool", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20), row(30)]);
    credentials.mockReturnValueOnce("Missing credentials for me@example.com");
    capacity.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(false);
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [{ subject: "ok", body: "body", flags: [], sent: true, receiptIds: [1] }],
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out).toMatchObject({ sent: 1, deferred: 2, errors: [] });
    expect(credentials).toHaveBeenCalledWith("s10@x.dev");
    expect(runStackConsolidationMock).toHaveBeenCalledTimes(1);
    expect(ledgerStub.setQueueDraft).toHaveBeenCalledTimes(1);
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 20, status: "sent" });
  });

  it("claims past a full slice pinned to unavailable mailboxes without bypassing accepted sends", async () => {
    ledgerStub.dequeueApproved
      .mockReturnValueOnce([row(10), row(20)])
      .mockReturnValueOnce([row(30), row(40)]);
    const key = outboundSendKey({ play: "stack-consolidation", who: "s30@x.dev", step: 0 });
    ledgerStub.outboundSends.get.mockImplementation((lookup) =>
      lookup === key ? { status: "submitted", subject: "hi", body: "body", receiptId: 7 } : null,
    );
    credentials.mockImplementation((to) =>
      to === "s40@x.dev" ? null : "Missing credentials for me@example.com",
    );
    runStackConsolidationMock.mockResolvedValueOnce({
      drafted: [{ subject: "ok", body: "body", flags: [], sent: true, receiptIds: [1] }],
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false, limit: 2 });
    expect(out).toMatchObject({ drained: 2, sent: 2, deferred: 2, errors: [] });
    expect(runStackConsolidationMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ queueId: 40 }),
    );
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 30, status: "sent" });
  });

  it("a late credentials deferral leaves only that sender's draft untouched", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20)]);
    const deferred = new Error("Missing credentials for me@example.com");
    deferred.name = "SendDeferredError";
    runStackConsolidationMock.mockRejectedValueOnce(deferred).mockResolvedValueOnce({
      drafted: [{ subject: "ok", body: "body", flags: [], sent: true, receiptIds: [1] }],
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out).toMatchObject({ sent: 1, deferred: 1, errors: [] });
    expect(ledgerStub.setQueueDraft).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 20 }),
    );
  });

  it("a row pinned to a paused mailbox waits undrafted, with the reason, and the rest go", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20)]);
    ledgerStub.getSenderAssignment.mockImplementation((email) =>
      email === "s10@x.dev" ? "paused" : null,
    );
    pinnedHold.mockImplementation((to) =>
      to === "s10@x.dev" ? { reason: "a@x.com is paused" } : null,
    );
    runStackConsolidationMock.mockResolvedValue({
      drafted: [{ subject: "ok", body: "body", flags: [], sent: true, receiptIds: [1] }],
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    pinnedHold.mockReset().mockReturnValue(null);
    expect(out).toMatchObject({
      sent: 1,
      deferred: 1,
      deferredReasons: { "a@x.com is paused": 1 },
      errors: [],
    });
    expect(runStackConsolidationMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ queueId: 20 }),
    );
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledExactlyOnceWith({ id: 20, status: "sent" });
  });

  it("a late hold on one row's own mailbox does not stop the batch", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20)]);
    const deferred = Object.assign(new Error("a@x.com has reached its daily cap"), {
      name: "SendDeferredError",
      senderHold: { kind: "cap", identityId: "a", reason: "a@x.com has reached its daily cap" },
    });
    runStackConsolidationMock.mockRejectedValueOnce(deferred).mockResolvedValueOnce({
      drafted: [{ subject: "ok", body: "body", flags: [], sent: true, receiptIds: [1] }],
    });
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out).toMatchObject({ sent: 1, deferred: 1, errors: [] });
    expect(ledgerStub.setQueueDraft).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 20 }),
    );
  });

  it("daily-cap deferral stops the batch and leaves remaining rows untouched (no draft stomp)", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20), row(30)]);
    const deferred = new Error("all sender identities have reached their daily cap");
    deferred.name = "SendDeferredError";
    runStackConsolidationMock
      .mockResolvedValueOnce({
        drafted: [{ subject: "ok-1", body: "b1", flags: [], sent: true, receiptIds: [1] }],
      })
      .mockRejectedValueOnce(deferred);

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out.sent).toBe(1); // only row 10 shipped
    expect(out.deferred).toBe(2); // rows 20 + 30 left for tomorrow
    expect(out.errors).toEqual([]); // deferral is not an error
    // Row 20's reviewed draft was NOT overwritten with an "(error)" stub, and
    // row 30 was never dispatched (loop broke).
    expect(ledgerStub.setQueueDraft).toHaveBeenCalledTimes(1);
    expect(runStackConsolidationMock).toHaveBeenCalledTimes(2);
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledTimes(1);
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 10, status: "sent" });
  });

  it("a throw on one target persists an error flag, the rest of the batch keeps going", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20), row(30)]);
    runStackConsolidationMock
      .mockResolvedValueOnce({
        drafted: [{ subject: "ok-1", body: "b1", flags: [], sent: true, receiptIds: [1] }],
      })
      .mockRejectedValueOnce(new Error("Job timed out"))
      .mockResolvedValueOnce({
        drafted: [{ subject: "ok-3", body: "b3", flags: [], sent: true, receiptIds: [3] }],
      });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out.drained).toBe(3);
    expect(out.sent).toBe(2); // rows 10 and 30
    expect(out.errors).toEqual([{ id: 20, message: "Job timed out" }]);

    expect(ledgerStub.setQueueDraft).toHaveBeenCalledTimes(3);
    expect(ledgerStub.setQueueDraft.mock.calls[1]?.[0]).toEqual({
      id: 20,
      draft: {
        subject: "(error)",
        body: "",
        flags: ["error: Job timed out"],
        sent: false,
        receiptIds: [],
        dryRun: false,
        configKey: "cfg-now",
      },
      sentBy: "machine",
    });
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledTimes(2);
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 10, status: "sent" });
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 30, status: "sent" });
  });

  it("dry-run: persists drafts (dryRun:true), never flips status", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20)]);
    runStackConsolidationMock
      .mockResolvedValueOnce({
        drafted: [{ subject: "a", body: "a", flags: [], sent: false, receiptIds: [] }],
      })
      .mockResolvedValueOnce({
        drafted: [{ subject: "b", body: "b", flags: ["ai-vocab"], sent: false, receiptIds: [] }],
      });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: true });

    expect(out.drained).toBe(2);
    expect(out.sent).toBe(2); // would-be-sent count in dryRun
    expect(ledgerStub.setQueueDraft).toHaveBeenCalledTimes(2);
    expect(ledgerStub.setQueueDraft.mock.calls[0]?.[0]).toMatchObject({ draft: { dryRun: true } });
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalled();
  });

  it("an unsupported play fails the drain up-front (the only global precondition left)", async () => {
    // No play needs drain-level options any more. Every finder row is
    // self-contained, so the only up-front failure is an unknown play.
    ledgerStub.dequeueApproved.mockReturnValue([row(10)]);
    const out = await drainQueue({ playName: "no-such-play", dryRun: false });
    expect(out.errors[0]?.id).toBe(-1);
    expect(out.errors[0]?.message).toMatch(/unsupported/);
    expect(ledgerStub.setQueueDraft).not.toHaveBeenCalled();
  });

  it.each([0, 3])(
    "settles a trailing acceptance with $%i left for paid dispatch",
    async (remainingUsd) => {
      const playName = "stack-consolidation";
      const key = outboundSendKey({ play: playName, who: "s30@x.dev", step: 0 });
      ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20), row(30)]);
      ledgerStub.outboundSends.get.mockImplementation((lookup) =>
        lookup === key ? { status: "submitted", subject: "intro", body: "accepted" } : null,
      );
      vi.mocked(tryReserveDailySpendMock).mockReturnValueOnce({
        granted: false,
        reason: "ceiling",
        status: { remainingUsd } as never,
      });
      runStackConsolidationMock.mockResolvedValue({
        drafted: [{ subject: "new", body: "body", flags: [], sent: true, receiptIds: [1] }],
      });
      const result = await drainQueue({ playName, dryRun: false });
      expect(result.errors).toEqual([]);
      expect(result.sent).toBe(remainingUsd ? 2 : 1);
      expect(result.haltedReason).toBe(remainingUsd ? undefined : "ceiling");
      expect(vi.mocked(tryReserveDailySpendMock).mock.calls).toEqual(
        remainingUsd ? [[4], [2]] : [[4]],
      );
      expect(runStackConsolidationMock).toHaveBeenCalledTimes(remainingUsd ? 1 : 0);
      expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({ id: 30, status: "sent" });
      expect(ledgerStub.setQueueDraft).toHaveBeenCalledWith(
        expect.objectContaining({ id: 30, draft: expect.objectContaining({ receiptIds: [8] }) }),
      );
    },
  );

  it("downsizes the batch to headroom instead of refusing outright (issue #481 finding)", async () => {
    // $10 ceiling, $0 spent, 10 rows at $2/row = a $20 ask that the ceiling
    // refuses outright. remainingUsd=10 means 4 rows ($8) fit under the
    // strict `<` reservation check (5 rows = $10 would land AT the ceiling).
    const rows = Array.from({ length: 10 }, (_, i) => row((i + 1) * 10));
    ledgerStub.dequeueApproved.mockReturnValue(rows);
    vi.mocked(tryReserveDailySpendMock)
      .mockReturnValueOnce({
        granted: false,
        reason: "daily spend ceiling reached ($0.00/$10.00 spent or reserved today)",
        status: { remainingUsd: 10 } as never,
      })
      .mockReturnValueOnce({
        granted: true,
        id: 1,
        expiresAtMs: Date.now() + 60_000,
        status: {} as never,
        release: () => {},
      });
    runStackConsolidationMock.mockResolvedValue({
      drafted: [{ subject: "ok", body: "b", flags: [], sent: true, receiptIds: [1] }],
    });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    // Only the affordable 4 rows were dispatched, not zero.
    expect(out.drained).toBe(4);
    expect(runStackConsolidationMock).toHaveBeenCalledTimes(4);
    expect(out.haltedReason).toBeUndefined();
    // Second reservation call asked for the downsized batch's cost (4 * $2 = $8).
    expect(tryReserveDailySpendMock).toHaveBeenCalledTimes(2);
    expect(tryReserveDailySpendMock).toHaveBeenNthCalledWith(1, 10 * 2);
    expect(tryReserveDailySpendMock).toHaveBeenNthCalledWith(2, 4 * 2);
  });

  it("still refuses outright when even the downsized batch doesn't fit (no headroom)", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([row(10), row(20)]);
    vi.mocked(tryReserveDailySpendMock).mockReturnValue({
      granted: false,
      reason: "daily spend ceiling reached ($10.00/$10.00 spent or reserved today)",
      status: { remainingUsd: 0 } as never,
    });

    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });

    expect(out.drained).toBe(0);
    expect(out.haltedReason).toContain("daily spend ceiling reached");
    expect(runStackConsolidationMock).not.toHaveBeenCalled();
    // No retry attempted: affordableRows was 0.
    expect(tryReserveDailySpendMock).toHaveBeenCalledTimes(1);
  });

  it("manual-play rows with a clean draft are left alone — no re-draft, no stomp", async () => {
    // x-amplify-dm rows stay approved until the founder hand-sends, so the
    // drain lease re-claims them every cycle. Once drafted, they must not be
    // dispatched again: that would pay the LLM twice and overwrite a draft the
    // founder may have already copied.
    const drafted = { ...row(10), play_name: "x-amplify-dm", channel: "x" };
    drafted.last_draft_json = JSON.stringify({ subject: "X DM → @a", body: "dm text", flags: [] });
    ledgerStub.dequeueApproved.mockReturnValue([drafted]);
    const out = await drainQueue({ playName: "x-amplify-dm", dryRun: false });
    expect(runXAmplifyDmMock).not.toHaveBeenCalled();
    expect(ledgerStub.setQueueDraft).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
  });

  it("manual-play rows without a draft (or with an errored one) still get drafted, never sent", async () => {
    runXAmplifyDmMock.mockResolvedValue({
      drafted: [{ subject: "X DM → @a", body: "dm text", flags: [], sent: false, receiptIds: [] }],
    });
    const errored = { ...row(20), play_name: "x-amplify-dm", channel: "x" };
    errored.last_draft_json = JSON.stringify({
      subject: "(error)",
      body: "",
      flags: ["error: provider down"],
    });
    ledgerStub.dequeueApproved.mockReturnValue([
      { ...row(10), play_name: "x-amplify-dm", channel: "x" },
      errored,
    ]);
    const out = await drainQueue({ playName: "x-amplify-dm", dryRun: false });
    expect(runXAmplifyDmMock).toHaveBeenCalledTimes(2);
    expect(ledgerStub.setQueueDraft).toHaveBeenCalledTimes(2);
    // sent:false drafts leave the rows approved for the hand-send flow.
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
  });
});

it("drains with current source edges without rewriting the queue payload", async () => {
  const queued = row(91);
  queued.source = "find:github-topics";
  const original = queued.payload_json;
  ledgerStub.dequeueApproved.mockReturnValue([queued]);
  ledgerStub.getTrigger.mockReturnValue({
    config_json: JSON.stringify({ yourEdge: "the product is the playbook" }),
  });
  runStackConsolidationMock.mockResolvedValue({
    drafted: [{ subject: "s", body: "b", flags: [], sent: false, receiptIds: [] }],
  });
  const result = await drainQueue({ playName: "stack-consolidation", dryRun: true });
  expect(result.errors).toEqual([]);
  expect(runStackConsolidationMock).toHaveBeenCalledWith({
    dryRun: true,
    targets: [{ ...JSON.parse(original), yourEdge: "the product is the playbook" }],
    // The drained row's source rides along so cadence enrollment reads its
    // trigger, and its id so the sequence links the row.
    queueSource: "find:github-topics",
    queueId: 91,
  });
  expect(queued.payload_json).toBe(original);
});

const refusal = (reason: string) => ({
  sent: false,
  flags: [`${reason}: why`],
  guard: reason,
});

describe("drainQueue LinkedIn rows", () => {
  const linkedInRow = (over: Partial<QueueRow> = {}): QueueRow => ({
    ...row(30, { email: undefined, linkedinUrl: "https://www.linkedin.com/in/dana" }),
    play_name: "stack-consolidation",
    channel: "linkedin",
    ...over,
  });
  const sender = { accountId: "acct-1", call: vi.fn() };

  beforeEach(() => {
    draftLinkedInNoteMock.mockReset();
    sendLinkedInInviteMock.mockReset();
    knownConnectionMock.mockReset().mockReturnValue(null);
    recordKnownConnectionMock.mockReset().mockReturnValue({
      sent: true,
      status: "already_connected",
      prospectId: 78,
    });
    draftLinkedInNoteMock.mockResolvedValue({
      subject: "LinkedIn invite → Sam",
      body: "fresh note",
      flags: [],
      voiceKey: null,
    });
    sendLinkedInInviteMock.mockResolvedValue({
      sent: true,
      status: "sent",
      invitationId: "inv-1",
      prospectId: 77,
    });
  });

  it("sends a reviewed note as it stands and links the prospect the send recorded", async () => {
    const reviewed = linkedInRow({
      last_draft_json: JSON.stringify({
        subject: "LinkedIn invite → Sam",
        body: "reviewed note",
        flags: [],
        configKey: "cfg-now",
      }),
    });
    ledgerStub.dequeueApproved.mockReturnValue([reviewed]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: sender,
    });
    expect(draftLinkedInNoteMock).not.toHaveBeenCalled();
    expect(runStackConsolidationMock).not.toHaveBeenCalled();
    expect(sendLinkedInInviteMock.mock.calls[0]![0]).toMatchObject({
      note: "reviewed note",
      workspace: "alpha",
    });
    expect(out.sent).toBe(1);
    expect(ledgerStub.setQueueProspectId).toHaveBeenCalledWith(30, 77);
  });

  it("a reviewed note written under an older setup is drafted again and waits for review", async () => {
    for (const configKey of ["cfg-old", undefined]) {
      draftLinkedInNoteMock.mockClear();
      sendLinkedInInviteMock.mockClear();
      ledgerStub.setQueueStatus.mockClear();
      ledgerStub.dequeueApproved.mockReturnValue([
        linkedInRow({
          last_draft_json: JSON.stringify({
            subject: "LinkedIn invite → Sam",
            body: "reviewed note",
            flags: [],
            ...(configKey ? { configKey } : {}),
          }),
        }),
      ]);
      const out = await drainQueue({
        playName: "stack-consolidation",
        dryRun: false,
        linkedIn: sender,
      });
      expect(draftLinkedInNoteMock).toHaveBeenCalledTimes(1);
      expect(sendLinkedInInviteMock).not.toHaveBeenCalled();
      expect(out.sent).toBe(0);
      expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
        id: 30,
        status: "pending",
        decidedBy: "machine",
        sendingMarker: expect.any(String),
      });
      const saved = ledgerStub.setQueueDraft.mock.calls.at(-1)![0] as {
        draft: { configKey?: string; sent: boolean };
      };
      expect(saved.draft).toMatchObject({ sent: false, configKey: "cfg-now" });
    }
  });

  it("a known connection is recorded, never drafted a note or sent an invite", async () => {
    knownConnectionMock.mockReturnValue({ readAt: "2026-10-20T09:00:00.000Z" });
    ledgerStub.dequeueApproved.mockReturnValue([linkedInRow()]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: sender,
    });
    expect(knownConnectionMock).toHaveBeenCalledWith("https://www.linkedin.com/in/dana");
    expect(draftLinkedInNoteMock).not.toHaveBeenCalled();
    expect(sendLinkedInInviteMock).not.toHaveBeenCalled();
    expect(recordKnownConnectionMock.mock.calls[0]![0]).toMatchObject({
      connection: { readAt: "2026-10-20T09:00:00.000Z" },
      sender,
      workspace: "alpha",
    });
    expect(out.sent).toBe(1);
    expect(ledgerStub.setQueueProspectId).toHaveBeenCalledWith(30, 78);
    const saved = ledgerStub.setQueueDraft.mock.calls.at(-1)![0] as {
      draft: { subject: string; flags: string[]; knownConnection?: unknown };
    };
    expect(saved.draft).toMatchObject({
      subject: "LinkedIn: already connected",
      flags: [],
      knownConnection: { readAt: "2026-10-20T09:00:00.000Z" },
    });
  });

  it("a known connection the guard refuses goes back to pending with its reason", async () => {
    knownConnectionMock.mockReturnValue({ readAt: "2026-10-20T09:00:00.000Z" });
    recordKnownConnectionMock.mockReturnValue({
      sent: false,
      flags: ["opted-out: they opted out of contact"],
      guard: "opted-out",
    });
    ledgerStub.dequeueApproved.mockReturnValue([linkedInRow()]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: sender,
    });
    expect(out.sent).toBe(0);
    expect(out.skipped).toEqual({ "opted-out": 1 });
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
      id: 30,
      status: "pending",
      decidedBy: "machine",
      sendingMarker: expect.any(String),
    });
  });

  it("a row drafted as a known connection whose read no longer says so gets a note for review, unsent", async () => {
    const stale = linkedInRow({
      last_draft_json: JSON.stringify({
        subject: "LinkedIn: already connected",
        body: "Already connected (profile read 2026-09-01): no connection request.",
        flags: [],
        knownConnection: { readAt: "2026-09-01T09:00:00.000Z" },
      }),
    });
    ledgerStub.dequeueApproved.mockReturnValue([stale]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: sender,
    });
    expect(draftLinkedInNoteMock).toHaveBeenCalledTimes(1);
    expect(sendLinkedInInviteMock).not.toHaveBeenCalled();
    expect(recordKnownConnectionMock).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
    const saved = ledgerStub.setQueueDraft.mock.calls.at(-1)![0] as { draft: { body: string } };
    expect(saved.draft.body).toBe("fresh note");
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
      id: 30,
      status: "pending",
      decidedBy: "machine",
      sendingMarker: expect.any(String),
    });
  });

  it("drafts a note when the row has none, and never sends without a LinkedIn account", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([linkedInRow()]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: null,
    });
    expect(draftLinkedInNoteMock).toHaveBeenCalledTimes(1);
    expect(sendLinkedInInviteMock).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
    const saved = ledgerStub.setQueueDraft.mock.calls.at(-1)![0] as { draft: { flags: string[] } };
    expect(saved.draft.flags[0]).toMatch(/^linkedin-not-connected/);
  });

  it("a saved note that still carries a flag is not treated as reviewed", async () => {
    const flagged = linkedInRow({
      last_draft_json: JSON.stringify({
        subject: "s",
        body: "too long note",
        flags: ["note-too-long: 230/200 characters"],
      }),
    });
    ledgerStub.dequeueApproved.mockReturnValue([flagged]);
    await drainQueue({ playName: "stack-consolidation", dryRun: false, linkedIn: sender });
    expect(draftLinkedInNoteMock).toHaveBeenCalledTimes(1);
    expect(sendLinkedInInviteMock.mock.calls[0]![0]).toMatchObject({ note: "fresh note" });
  });

  it("a deferred invite (workspace share or account cap) leaves the row approved with its draft intact", async () => {
    const deferred = new Error("LinkedIn invites paused for today (workspace share of 3 used)");
    deferred.name = "SendDeferredError";
    sendLinkedInInviteMock.mockRejectedValue(deferred);
    ledgerStub.dequeueApproved.mockReturnValue([linkedInRow()]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: sender,
    });
    expect(out.sent).toBe(0);
    expect(out.deferred).toBe(1);
    expect(out.errors).toEqual([]);
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalled();
    expect(ledgerStub.setQueueDraft).not.toHaveBeenCalled();
  });

  it("a refused invite goes back to pending with its flag, not round the drain again", async () => {
    sendLinkedInInviteMock.mockResolvedValue({ sent: false, flags: ["linkedin-email-required"] });
    ledgerStub.dequeueApproved.mockReturnValue([linkedInRow()]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: sender,
    });
    expect(out.sent).toBe(0);
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
      id: 30,
      status: "pending",
      decidedBy: "machine",
      sendingMarker: expect.any(String),
    });
    const saved = ledgerStub.setQueueDraft.mock.calls.at(-1)![0] as { draft: { flags: string[] } };
    expect(saved.draft.flags).toEqual(["linkedin-email-required"]);
  });

  it("counts rows the invite guard refused, per reason, and sends none of them (#787)", async () => {
    sendLinkedInInviteMock
      .mockResolvedValueOnce(refusal("not-a-person"))
      .mockResolvedValueOnce(refusal("not-a-person"))
      .mockResolvedValueOnce(refusal("already-invited"))
      .mockResolvedValueOnce({ sent: false, flags: ["linkedin-email-required"] });
    ledgerStub.dequeueApproved.mockReturnValue([
      linkedInRow({ id: 31 }),
      linkedInRow({ id: 32 }),
      linkedInRow({ id: 33 }),
      linkedInRow({ id: 34 }),
    ]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: sender,
    });
    expect(out.sent).toBe(0);
    // A provider refusal is not a guard refusal: it is not counted here.
    expect(out.skipped).toEqual({ "not-a-person": 2, "already-invited": 1 });
    // Each refused row is back in front of the founder with its reason, not dropped.
    for (const id of [31, 32, 33, 34]) {
      expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith({
        id,
        status: "pending",
        decidedBy: "machine",
        sendingMarker: expect.any(String),
      });
    }
    const flags = ledgerStub.setQueueDraft.mock.calls.map(
      (c) => (c[0] as { draft: { flags: string[] } }).draft.flags[0],
    );
    expect(flags).toContain("not-a-person: why");
    expect(flags).toContain("already-invited: why");
  });

  it("reports no skipped counts on a drain the guard never refused", async () => {
    ledgerStub.dequeueApproved.mockReturnValue([linkedInRow()]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: sender,
    });
    expect(out.sent).toBe(1);
    expect(out.skipped).toBeUndefined();
  });

  it("keeps a flagged note as a draft instead of sending it", async () => {
    draftLinkedInNoteMock.mockResolvedValue({
      subject: "s",
      body: "x".repeat(230),
      flags: ["note-too-long: 230/200 characters"],
      voiceKey: null,
    });
    ledgerStub.dequeueApproved.mockReturnValue([linkedInRow()]);
    const out = await drainQueue({
      playName: "stack-consolidation",
      dryRun: false,
      linkedIn: sender,
    });
    expect(sendLinkedInInviteMock).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
  });
});

describe("drainQueue X rows", () => {
  it("drafts an X DM for a non-amplifier row and never sends it", async () => {
    draftXDmMock.mockReset();
    draftXDmMock.mockResolvedValue({
      subject: "X DM → @sam",
      body: "dm",
      flags: [],
      voiceKey: null,
    });
    ledgerStub.dequeueApproved.mockReturnValue([
      { ...row(40, { twitterUrl: "https://x.com/sam" }), channel: "x" },
    ]);
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(draftXDmMock).toHaveBeenCalledTimes(1);
    expect(runStackConsolidationMock).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
    const saved = ledgerStub.setQueueDraft.mock.calls.at(-1)![0] as { draft: { body: string } };
    expect(saved.draft.body).toBe("dm");
  });

  it.each(["influencer:currency-amount", "influencer:free", "influencer:no-recent-post"])(
    "returns an influencer DM with %s to pending review",
    async (flag) => {
      draftXDmMock.mockResolvedValue({ subject: "X DM → @sam", body: "dm", flags: [flag] });
      ledgerStub.dequeueApproved.mockReturnValue([
        { ...row(41, { handle: "sam" }), play_name: "influencer", channel: "x" },
      ]);
      const out = await drainQueue({ playName: "influencer", dryRun: false });
      expect(out).toMatchObject({ sent: 0, errors: [] });
      expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith(
        expect.objectContaining({ id: 41, status: "pending" }),
      );
      expect(ledgerStub.setQueueDraft).toHaveBeenCalledWith(
        expect.objectContaining({ draft: expect.objectContaining({ flags: [flag], sent: false }) }),
      );
    },
  );

  it("stores the ask an influencer DM makes on the row's draft", async () => {
    draftXDmMock.mockReset();
    draftXDmMock.mockResolvedValue({
      subject: "X DM → @sam",
      body: "dm",
      flags: [],
      voiceKey: null,
      askKey: "paid",
    });
    ledgerStub.dequeueApproved.mockReturnValue([
      { ...row(41, { handle: "sam" }), play_name: "influencer", channel: "x" },
    ]);
    const out = await drainQueue({ playName: "influencer", dryRun: false });
    expect(out.sent).toBe(0);
    const saved = ledgerStub.setQueueDraft.mock.calls.at(-1)![0] as {
      draft: { askKey?: string; sent: boolean };
    };
    expect(saved.draft).toMatchObject({ askKey: "paid", sent: false });
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalled();
  });
});

it("public reply drains only draft and later drains preserve a clean draft", async () => {
  const { PLAYS } = await import("@oneshot-gtm/plays");
  const draft = {
    subject: "Public reply",
    body: "A helpful answer",
    flags: [],
    sent: false,
    receiptIds: [],
  };
  const run = vi.fn().mockResolvedValue({ drafted: [draft] });
  PLAYS["community-reply"] = { run };
  try {
    const item = { ...row(90), play_name: "community-reply", channel: "reddit" };
    ledgerStub.dequeueApproved.mockReturnValueOnce([item]);
    const out = await drainQueue({ playName: "community-reply", dryRun: false });
    expect(out.sent).toBe(0);
    expect(run).toHaveBeenCalledOnce();
    expect(ledgerStub.setQueueDraft).toHaveBeenCalled();
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalled();
    run.mockClear();
    ledgerStub.dequeueApproved.mockReturnValueOnce([
      { ...item, last_draft_json: JSON.stringify(draft) },
    ]);
    await drainQueue({ playName: "community-reply", dryRun: false });
    expect(run).not.toHaveBeenCalled();
  } finally {
    delete PLAYS["community-reply"];
  }
});

describe("drainQueue rows waiting for a first call", () => {
  it("leaves a call row alone, dry run or not, and drains the email row beside it", async () => {
    runStackConsolidationMock.mockResolvedValue({
      drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [7] }],
    });
    const call = { ...row(60, { phone: "+15126531187" }), channel: "call" };
    for (const dryRun of [true, false]) {
      ledgerStub.dequeueApproved.mockReturnValue([call]);
      const out = await drainQueue({ playName: "stack-consolidation", dryRun });
      expect(out).toMatchObject({ drained: 0, sent: 0, deferred: 0, errors: [] });
    }
    expect(runStackConsolidationMock).not.toHaveBeenCalled();
    expect(ledgerStub.claimQueueSendingMarker).not.toHaveBeenCalled();
    expect(ledgerStub.setQueueDraft).not.toHaveBeenCalled();
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalled();

    ledgerStub.dequeueApproved.mockReturnValue([call, row(61)]);
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out).toMatchObject({ drained: 1, sent: 1, errors: [] });
    expect(runStackConsolidationMock).toHaveBeenCalledTimes(1);
    expect(ledgerStub.setQueueStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: 61, status: "sent" }),
    );
    expect(ledgerStub.setQueueDraft).not.toHaveBeenCalledWith(expect.objectContaining({ id: 60 }));
  });
});

describe("drainQueue rows a call already answered", () => {
  const answered = new Set<number>();
  const closed: number[] = [];
  const withCalls = ledgerStub as typeof ledgerStub & {
    rowAnsweredByCall?: (id: number) => boolean;
    closeRowForBoundCall?: (id: number) => string | null;
  };
  beforeEach(() => {
    answered.clear();
    closed.length = 0;
    withCalls.rowAnsweredByCall = (id) => answered.has(id);
    withCalls.closeRowForBoundCall = (id) => (closed.push(id), "reached");
  });
  afterEach(() => {
    delete withCalls.rowAnsweredByCall;
    delete withCalls.closeRowForBoundCall;
  });

  it("closes the row under its claim instead of drafting or emailing it", async () => {
    runStackConsolidationMock.mockResolvedValue({
      drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [7] }],
    });
    answered.add(70);
    ledgerStub.dequeueApproved.mockReturnValue([row(70), row(71)]);
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out).toMatchObject({ drained: 1, sent: 1, errors: [] });
    expect(closed).toEqual([70]);
    expect(runStackConsolidationMock).toHaveBeenCalledTimes(1);
    expect(ledgerStub.setQueueDraft).not.toHaveBeenCalledWith(expect.objectContaining({ id: 70 }));
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalledWith(expect.objectContaining({ id: 70 }));
  });

  it("a conversation logged while the row was drafted keeps the draft off it", async () => {
    // The play returns unsent (its send was stopped at the provider), and by then the call is logged.
    runStackConsolidationMock.mockImplementation(async () => {
      answered.add(72);
      return {
        drafted: [
          { subject: "s", body: "b", flags: ["error: stopped"], sent: false, receiptIds: [] },
        ],
      };
    });
    ledgerStub.dequeueApproved.mockReturnValue([row(72)]);
    const out = await drainQueue({ playName: "stack-consolidation", dryRun: false });
    expect(out.sent).toBe(0);
    expect(closed).toEqual([72]);
    expect(ledgerStub.setQueueDraft).not.toHaveBeenCalled();
    expect(ledgerStub.setQueueStatus).not.toHaveBeenCalled();
  });
});
