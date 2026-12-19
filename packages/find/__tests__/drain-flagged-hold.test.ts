import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueRow } from "@oneshot-gtm/core";

// The drain against the real ledger, pass after pass: only the play's draft
// and send (and the offer lookup before it) are fakes. A row a send-time
// check keeps flagging must not be redrafted on every drain lease, ahead of
// newer rows.

const runMock = vi.fn();
const sdk = vi.hoisted(() => ({ sent: 0 }));

// A reviewed Send's own keyed send runs for real; the provider accepts it.
// This package does not depend on the SDK: it is named where core loads it from.
vi.mock("../../core/node_modules/@oneshot-agent/sdk", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  OneShot: class {
    address = "0x-test-wallet";
    email = async () => {
      const id = `os-mail-${++sdk.sent}`;
      return {
        status: "sent",
        request_id: `os-req-${sdk.sent}`,
        cost: 0,
        email: { id, provider_message_id: id, status: "sent" },
      };
    };
  },
}));

vi.mock("@oneshot-gtm/plays", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
  return {
    ...actual,
    PLAYS: { ...actual.PLAYS, "stack-consolidation": { run: (o: unknown) => runMock(o) } },
  };
});

vi.mock("../src/queue-offer.ts", () => ({
  resolveQueueTargetWithOffer: async (row: QueueRow) => JSON.parse(row.payload_json),
}));

const {
  CONTACT_TOUCH_WINDOW_MS,
  getLedger,
  getSharedDb,
  outboundSendKey,
  sendEmail,
  withSendFence,
} = await import("@oneshot-gtm/core");
const { getSequence, introThreadFor } = await import("@oneshot-gtm/plays");
const { drainQueue } = await import("../src/drain.ts");

const PLAY = "stack-consolidation";
/** Past the drain's 15-minute claim lease. */
const NEXT_LEASE_MS = 16 * 60 * 1000;
let n = 0;

function approve(): number {
  const ledger = getLedger();
  n++;
  const id = ledger.enqueueTarget({
    playName: PLAY,
    payload: { name: `Sam ${n}`, email: `sam${n}@acme.example`, company: "Acme" },
    dedupeKey: `flagged-${n}`,
    source: "test",
  })!;
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
  return id;
}

function drafted(flags: string[], sent = false) {
  return { drafted: [{ subject: "hi", body: "body", flags, sent, receiptIds: [] }] };
}

function draftedIds(): number[] {
  return runMock.mock.calls.map(([o]) => (o as { queueId: number }).queueId);
}

async function drainNextLease(limit = 10) {
  vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
  return drainQueue({ playName: PLAY, dryRun: false, limit });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("AGENT_PRIVATE_KEY", `0x${"1".repeat(8)}`);
  runMock.mockReset();
  const ledger = getLedger();
  for (const row of ledger.listQueue({ status: "approved", limit: 10_000 }))
    ledger.setQueueStatus({ id: row.id, status: "rejected", decidedBy: "human" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("settles later acceptances but stops dispatching after an uncertain send", async () => {
  const first = approve();
  const next = approve();
  const accepted = approve();
  const recipient = `sam${n}@acme.example`;
  const ledger = getLedger();
  const key = outboundSendKey({ play: PLAY, who: recipient, step: 0 });
  ledger.outboundSends.claim({
    key,
    recipient,
    identityId: "smtp:a",
    transport: "smtp",
    subject: "Intro",
    body: "Hello",
    messageId: "<later@acme.example>",
    sentEvidence: true,
  });
  ledger.outboundSends.mark(key, "submitted");
  runMock.mockRejectedValueOnce(
    Object.assign(new Error("unknown"), { name: "UncertainSendError" }),
  );
  expect(await drainNextLease()).toMatchObject({
    sent: 1,
    deferred: 2,
    held: { "cadence-review": 1 },
    errors: [],
  });
  expect(draftedIds()).toEqual([first]);
  expect(ledger.getQueueRow(next)?.status).toBe("approved");
  expect(ledger.outboundSends.get(key)?.receiptId).toBeTypeOf("number");
  const prospectId = ledger.getQueueRow(accepted)!.prospect_id!;
  expect(ledger.hasSentSequenceEvent(prospectId, PLAY, 0)).toBe(true);
  expect(ledger.getCadence(prospectId, PLAY)).toBeNull();
});

it("retries accepted settlement atomically but holds cadence when the queue offer changed", async () => {
  const ledger = getLedger();
  const recipient = "accepted@acme.example";
  const offer = { offer: "Audit", steps: "Review the stack" };
  const id = ledger.enqueueTarget({
    playName: PLAY,
    payload: { email: recipient, offer, offerCandidates: [offer] },
    dedupeKey: recipient,
    source: "test",
  })!;
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
  const key = outboundSendKey({ play: PLAY, who: recipient, step: 0 });
  const messageId = "<intro@acme.example>";
  ledger.outboundSends.claim({
    key,
    recipient,
    identityId: "smtp:a",
    transport: "smtp",
    subject: "Intro",
    body: "Hello",
    messageId,
    sentEvidence: true,
    queueId: id,
  });
  ledger.outboundSends.mark(key, "submitted");
  const submittedAt = ledger.outboundSends.get(key)!.submittedAt;
  vi.setSystemTime(new Date(Date.now() + CONTACT_TOUCH_WINDOW_MS));
  const persist = vi.spyOn(ledger, "setQueueDraft").mockImplementationOnce(() => {
    throw new Error("settlement interrupted");
  });
  try {
    expect((await drainNextLease()).errors).toEqual([{ id, message: "settlement interrupted" }]);
    expect(ledger.getQueueRow(id)?.status).toBe("approved");
    expect(ledger.outboundSends.get(key)?.receiptId).toBeNull();
    expect(getSharedDb().touchesFor(recipient)).toEqual([]);
  } finally {
    persist.mockRestore();
  }
  ledger.updateQueuePayload({
    id,
    payload: { email: recipient, offer: { offer: "Replacement", steps: "Different steps" } },
  });
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
  expect(await drainNextLease()).toMatchObject({
    sent: 1,
    held: { "cadence-review": 1 },
    errors: [],
  });
  expect(getSharedDb().touchesFor(recipient)).toMatchObject([{ sent_at: submittedAt }]);
  expect(getSharedDb().recentTouchElsewhere(recipient, "beta")).toBeNull();
  expect(runMock).not.toHaveBeenCalled();
  const prospectId = ledger.getQueueRow(id)!.prospect_id!;
  const receiptId = ledger.outboundSends.get(key)!.receiptId;
  expect(receiptId).toBeTypeOf("number");
  expect(JSON.parse(ledger.getQueueRow(id)!.last_draft_json!)).toMatchObject({
    receiptIds: [receiptId],
    sent: true,
    flags: ["cadence-review"],
  });
  expect(ledger.listSequenceEventsForProspectPlay(prospectId, PLAY)).toMatchObject([
    { step_index: 0, receipt_id: receiptId },
  ]);
  expect(await introThreadFor(prospectId, PLAY)).toMatchObject({ inReplyTo: messageId });
  expect(ledger.getCadence(prospectId, PLAY)).toBeNull();
});

describe("an accepted intro whose saved draft is the email that went out", () => {
  const offer = { offer: "Audit", steps: "Review the stack" };
  const intro = { subject: "Intro", body: "Hello" };

  /** A reviewed draft, then the approval that covers it: the order a founder's send follows. */
  function reviewed(
    recipient: string,
    opts: { play?: string; payload?: Record<string, unknown>; dedupeKey?: string } = {},
  ) {
    const ledger = getLedger();
    const id = ledger.enqueueTarget({
      playName: opts.play ?? PLAY,
      payload: { email: recipient, offer, offerCandidates: [offer], ...opts.payload },
      dedupeKey: opts.dedupeKey ?? recipient,
      source: "test",
    })!;
    ledger.setQueueDraft({
      id,
      draft: { ...intro, flags: [], sent: false, receiptIds: [], dryRun: false },
    });
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
    return id;
  }

  /**
   * The keyed send a Send click makes under its claim of `queueId`, sending
   * row `read` as stored; the provider accepts it and nothing else is recorded.
   */
  async function accept(recipient: string, queueId: number, play = PLAY, read = queueId) {
    const ledger = getLedger();
    const key = outboundSendKey({ play, who: recipient, step: 0 });
    await withSendFence(
      {
        ledger: ledger.ledgerFile(),
        queueId,
        marker: "claimed",
        revision: ledger.getQueueRow(read)!.revision ?? null,
      },
      () => sendEmail({ to: recipient, ...intro, idempotencyKey: key }, { playName: play }),
      () => true,
    );
    expect(ledger.outboundSends.get(key)).toMatchObject({ ...intro, status: "confirmed" });
    return key;
  }

  async function acceptedFrom(recipient: string, origin: (id: number) => number) {
    const id = reviewed(recipient);
    await accept(recipient, origin(id), PLAY, id);
    return id;
  }

  it("enrolls the cadence with the row's offer when the send was claimed for that row", async () => {
    const ledger = getLedger();
    const id = await acceptedFrom("proven@acme.example", (row) => row);
    const out = await drainNextLease();
    expect(out).toMatchObject({ sent: 1, errors: [] });
    expect(out.held).toBeUndefined();
    expect(runMock).not.toHaveBeenCalled();
    const row = ledger.getQueueRow(id)!;
    expect(JSON.parse(row.last_draft_json!)).toMatchObject({ sent: true, flags: [] });
    const cadence = ledger.getCadence(row.prospect_id!, PLAY)!;
    expect(cadence).toMatchObject({ status: "active", queue_id: id });
    expect(JSON.parse(cadence.offer_json!)).toMatchObject({ offer, candidates: [offer] });
  });

  it("holds the cadence when the send was claimed for another row", async () => {
    const ledger = getLedger();
    const id = await acceptedFrom("unproven@acme.example", (row) => row + 1000);
    expect(await drainNextLease()).toMatchObject({ sent: 1, held: { "cadence-review": 1 } });
    const row = ledger.getQueueRow(id)!;
    expect(JSON.parse(row.last_draft_json!).flags).toEqual(["cadence-review"]);
    expect(ledger.getCadence(row.prospect_id!, PLAY)).toBeNull();
  });

  it("enrolls a retry that replaced another row's definitely failed draft", async () => {
    const ledger = getLedger();
    const recipient = "retried@acme.example";
    const key = outboundSendKey({ play: PLAY, who: recipient, step: 0 });
    ledger.outboundSends.claim({
      key,
      recipient,
      identityId: "smtp:a",
      transport: "smtp",
      subject: "Earlier draft",
      body: "Rejected at the server",
      messageId: `<${recipient}>`,
      sentEvidence: true,
      queueId: 9000,
    });
    ledger.outboundSends.mark(key, "failed", { error: "550" });
    const id = reviewed(recipient);
    await accept(recipient, id);
    expect(ledger.outboundSends.get(key)).toMatchObject({ ...intro, attempts: 2, queueId: id });

    const out = await drainNextLease();
    expect(out).toMatchObject({ sent: 1, errors: [] });
    expect(out.held).toBeUndefined();
    const row = ledger.getQueueRow(id)!;
    const receiptId = ledger.outboundSends.get(key)!.receiptId;
    expect(receiptId).toBeTypeOf("number");
    expect(ledger.listSequenceEventsForProspectPlay(row.prospect_id!, PLAY)).toMatchObject([
      { step_index: 0, receipt_id: receiptId },
    ]);
    expect(ledger.getCadence(row.prospect_id!, PLAY)).toMatchObject({
      status: "active",
      queue_id: id,
    });
  });

  it("holds the cadence when the claim for the row recorded no revision", async () => {
    const ledger = getLedger();
    const recipient = "unrecorded@acme.example";
    const id = reviewed(recipient);
    const key = outboundSendKey({ play: PLAY, who: recipient, step: 0 });
    ledger.outboundSends.claim({
      key,
      recipient,
      identityId: "smtp:a",
      transport: "smtp",
      ...intro,
      messageId: `<${recipient}>`,
      sentEvidence: true,
      queueId: id,
    });
    ledger.outboundSends.mark(key, "submitted");

    expect(await drainNextLease()).toMatchObject({ sent: 1, held: { "cadence-review": 1 } });
    expect(ledger.getCadence(ledger.getQueueRow(id)!.prospect_id!, PLAY)).toBeNull();
  });

  it("holds the cadence when the row's offer was replaced after acceptance, its draft unchanged", async () => {
    const ledger = getLedger();
    const recipient = "patched@acme.example";
    const id = reviewed(recipient);
    await accept(recipient, id);
    const replacement = { offer: "Replacement", steps: "Different steps" };
    expect(
      ledger.patchLiveQueuePayload({
        id,
        patch: { offer: replacement, offerCandidates: [replacement] },
      }),
    ).toBe(true);
    const patched = ledger.getQueueRow(id)!;
    expect(patched.status).toBe("approved");
    expect(JSON.parse(patched.last_draft_json!)).toMatchObject(intro);

    expect(await drainNextLease()).toMatchObject({ sent: 1, held: { "cadence-review": 1 } });
    const row = ledger.getQueueRow(id)!;
    expect(JSON.parse(row.last_draft_json!).flags).toEqual(["cadence-review"]);
    expect(ledger.getCadence(row.prospect_id!, PLAY)).toBeNull();
  });

  it("holds the cadence when the row was approved again after acceptance", async () => {
    const ledger = getLedger();
    const recipient = "reapproved@acme.example";
    const id = reviewed(recipient);
    const key = await accept(recipient, id);
    ledger.updateQueuePayload({
      id,
      payload: { email: recipient, offer: { offer: "Replacement", steps: "Different steps" } },
    });
    ledger.setQueueDraft({
      id,
      draft: { ...intro, flags: [], sent: false, receiptIds: [], dryRun: false },
    });
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
    const again = ledger.getQueueRow(id)!;
    expect(again.approved_revision).toBe(again.revision);
    // The clock never moved: the approval carries the send's own instant.
    expect(again.decided_at).toBe(ledger.outboundSends.get(key)!.lastAttemptAt);

    expect(await drainNextLease()).toMatchObject({ sent: 1, held: { "cadence-review": 1 } });
    expect(ledger.getCadence(ledger.getQueueRow(id)!.prospect_id!, PLAY)).toBeNull();
  });

  it("keeps a sources-sought notice's response deadline on the recovered step 0", async () => {
    const ledger = getLedger();
    const play = "sources-sought";
    const recipient = "officer@agency.example";
    const notice = {
      agency: "GSA",
      noticeNumber: "N-1",
      noticeType: "Sources Sought",
      responseDeadline: "2020-01-01",
    };
    const id = reviewed(recipient, { play, payload: notice });
    await accept(recipient, id, play);

    const out = await drainQueue({ playName: play, dryRun: false, limit: 10 });
    expect(out).toMatchObject({ sent: 1, errors: [] });
    expect(out.held).toBeUndefined();
    const prospectId = ledger.getQueueRow(id)!.prospect_id!;
    expect(ledger.getCadence(prospectId, play)).toMatchObject({ status: "active" });
    const [step0] = ledger.listSequenceEventsForProspectPlay(prospectId, play);
    expect(JSON.parse(step0!.metadata_json!)).toMatchObject({ ...intro, ...notice });
    // The follow-up builder reads the closed window and writes nothing.
    const followUp = getSequence(play)!.steps[0]!;
    expect(await followUp.builder({ prospect: { id: prospectId } } as never)).toBeNull();
  });

  it("settles the row the intro was sent from before an older row for the same address", async () => {
    const ledger = getLedger();
    const play = "sources-sought";
    const recipient = "shared@agency.example";
    const notice = { agency: "GSA", noticeNumber: "N-2", responseDeadline: "2020-01-01" };
    const key = outboundSendKey({ play, who: recipient, step: 0 });
    // The older row's own send failed definitely; the newer row's retry was accepted.
    const older = reviewed(recipient, { play, payload: { noticeNumber: "N-1" } });
    ledger.outboundSends.claim({
      key,
      recipient,
      identityId: "smtp:a",
      transport: "smtp",
      ...intro,
      messageId: `<${recipient}>`,
      sentEvidence: true,
      queueId: older,
      queueRevision: ledger.getQueueRow(older)!.revision ?? null,
    });
    ledger.outboundSends.mark(key, "failed", { error: "550" });
    const owner = reviewed(recipient, { play, payload: notice, dedupeKey: "newer-row" });
    expect(owner).toBeGreaterThan(older);
    await accept(recipient, owner, play);
    expect(ledger.outboundSends.get(key)).toMatchObject({ attempts: 2, queueId: owner });

    const first = await drainQueue({ playName: play, dryRun: false, limit: 10 });
    expect(first).toMatchObject({ sent: 1, deferred: 1, errors: [] });
    expect(first.held).toBeUndefined();
    expect(ledger.getQueueRow(older)).toMatchObject({ status: "approved", send_started_at: null });
    const prospectId = ledger.getQueueRow(owner)!.prospect_id!;
    expect(ledger.getCadence(prospectId, play)).toMatchObject({
      status: "active",
      queue_id: owner,
    });
    const step0 = () =>
      JSON.parse(ledger.listSequenceEventsForProspectPlay(prospectId, play)[0]!.metadata_json!);
    expect(step0()).toMatchObject({ ...intro, ...notice });
    const followUp = getSequence(play)!.steps[0]!;
    expect(await followUp.builder({ prospect: { id: prospectId } } as never)).toBeNull();

    // The older row then settles against the owner's event and sequence, and takes neither.
    vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
    const second = await drainQueue({ playName: play, dryRun: false, limit: 10 });
    expect(second).toMatchObject({ sent: 1, errors: [] });
    expect(second.held).toBeUndefined();
    expect(ledger.getQueueRow(older)!.status).toBe("sent");
    expect(step0()).toMatchObject({ ...intro, ...notice });
    expect(ledger.getCadence(prospectId, play)).toMatchObject({ queue_id: owner });
  });

  it("holds the cadence when step 0 was already written without the row's evidence", async () => {
    const ledger = getLedger();
    const play = "sources-sought";
    const recipient = "consumed@agency.example";
    const notice = { agency: "GSA", noticeNumber: "N-3", responseDeadline: "2020-01-01" };
    const id = reviewed(recipient, { play, payload: notice });
    const key = await accept(recipient, id, play);
    // Another row's settlement of the same accepted email: its receipt, none of the notice.
    const prospectId = ledger.upsertProspect({ email: recipient });
    ledger.recordSequenceEvent({
      prospectId,
      playName: play,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: ledger.outboundSends.get(key)!.receiptId!,
      metadata: intro,
    });

    expect(await drainQueue({ playName: play, dryRun: false, limit: 10 })).toMatchObject({
      sent: 1,
      held: { "cadence-review": 1 },
    });
    expect(ledger.getCadence(prospectId, play)).toBeNull();
    expect(JSON.parse(ledger.getQueueRow(id)!.last_draft_json!).flags).toEqual(["cadence-review"]);
  });

  it("counts a row sent as an earlier attempt's email as held for cadence review", async () => {
    const id = approve();
    runMock.mockResolvedValueOnce(drafted(["cadence-review"], true));
    expect(await drainNextLease()).toMatchObject({ sent: 1, held: { "cadence-review": 1 } });
    const row = getLedger().getQueueRow(id)!;
    expect(row.status).toBe("sent");
    expect(JSON.parse(row.last_draft_json!)).toMatchObject({
      sent: true,
      flags: ["cadence-review"],
    });
  });
});

it("keeps the original event without taking a later row's trigger or offer", async () => {
  const ledger = getLedger();
  const recipient = "earlier@acme.example";
  const key = outboundSendKey({ play: PLAY, who: recipient, step: 0 });
  const intro = { subject: "Intro", body: "Hello" };
  ledger.outboundSends.claim({
    key,
    recipient,
    identityId: "smtp:a",
    transport: "smtp",
    ...intro,
    messageId: "<earlier@acme.example>",
    sentEvidence: true,
  });
  ledger.outboundSends.mark(key, "submitted");
  const prospectId = ledger.upsertProspect({ email: recipient });
  const metadata = { ...intro, offer: "Audit", offerSteps: "Review the stack" };
  ledger.recordSequenceEvent({
    prospectId,
    playName: PLAY,
    stepIndex: 0,
    channel: "email",
    status: "sent",
    metadata,
  });
  const id = ledger.enqueueTarget({
    playName: PLAY,
    payload: { email: recipient, offer: { offer: "Replacement", steps: "Different steps" } },
    dedupeKey: recipient,
    source: "trigger:later",
  })!;
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
  const lookup = vi.spyOn(ledger, "latestQueueSource");
  try {
    expect(await drainNextLease()).toMatchObject({ sent: 1, held: { "cadence-review": 1 } });
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
  }
  expect(ledger.getCadence(prospectId, PLAY)).toBeNull();
  expect(ledger.listSequenceEventsForProspectPlay(prospectId, PLAY)).toMatchObject([
    { metadata_json: JSON.stringify(metadata) },
  ]);
});

describe("drainQueue: an approved row a send-time check keeps flagging", () => {
  it("one a redraft cannot clear goes back to pending on its first pass and is never drafted again", async () => {
    const id = approve();
    runMock.mockResolvedValue(drafted(["off-icp"]));

    const first = await drainNextLease();
    expect(first).toMatchObject({ drained: 1, sent: 0, errors: [], held: { flagged: 1 } });
    const row = getLedger().getQueueRow(id)!;
    expect(row.status).toBe("pending");
    expect(JSON.parse(row.last_draft_json!).flags).toEqual(["off-icp"]);
    expect(row.send_started_at).toBeNull();

    const second = await drainNextLease();
    expect(second.drained).toBe(0);
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it("a copy flag gets one redraft: flagged again, it goes back to pending and the drain stops drafting it", async () => {
    const id = approve();
    runMock.mockResolvedValue(drafted(["ai-vocab"]));

    const first = await drainNextLease();
    expect(first.held).toBeUndefined();
    expect(getLedger().getQueueRow(id)!.status).toBe("approved");

    const second = await drainNextLease();
    expect(second).toMatchObject({ drained: 1, sent: 0, held: { flagged: 1 } });
    expect(getLedger().getQueueRow(id)!.status).toBe("pending");

    await drainNextLease();
    await drainNextLease();
    expect(runMock).toHaveBeenCalledTimes(2);
  });

  it("a flagged preview draft does not spend the one redraft: the first live pass leaves it approved", async () => {
    const id = approve();
    getLedger().setQueueDraft({
      id,
      draft: {
        subject: "hi",
        body: "body",
        flags: ["ai-vocab"],
        sent: false,
        receiptIds: [],
        dryRun: true,
      },
    });
    runMock.mockResolvedValue(drafted(["ai-vocab"]));

    const first = await drainNextLease();

    expect(first.held).toBeUndefined();
    expect(getLedger().getQueueRow(id)!.status).toBe("approved");
  });

  it("a flagged drain dry run does not spend the one redraft: the first live pass leaves it approved", async () => {
    const id = approve();
    runMock.mockResolvedValue(drafted(["ai-vocab"]));

    vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
    await drainQueue({ playName: PLAY, dryRun: true });
    const live = await drainNextLease();

    expect(runMock).toHaveBeenCalledTimes(2);
    expect(live.held).toBeUndefined();
    expect(getLedger().getQueueRow(id)!.status).toBe("approved");

    const next = await drainNextLease();
    expect(next.held).toEqual({ flagged: 1 });
    expect(getLedger().getQueueRow(id)!.status).toBe("pending");
  });

  it("a copy flag the redraft clears sends as usual", async () => {
    const id = approve();
    runMock.mockResolvedValueOnce(drafted(["ai-vocab"])).mockResolvedValueOnce(drafted([], true));

    await drainNextLease();
    const second = await drainNextLease();

    expect(second).toMatchObject({ drained: 1, sent: 1 });
    expect(getLedger().getQueueRow(id)!.status).toBe("sent");
  });

  it("a held row stops taking the batch: the next pass reaches the newer row", async () => {
    const stuck = approve();
    const fresh = approve();
    runMock.mockImplementation(async (o: { queueId: number }) =>
      o.queueId === stuck ? drafted(["already-contacted"]) : drafted([], true),
    );

    await drainNextLease(1);
    await drainNextLease(1);

    expect(draftedIds()).toEqual([stuck, fresh]);
    expect(getLedger().getQueueRow(stuck)!.status).toBe("pending");
    expect(getLedger().getQueueRow(fresh)!.status).toBe("sent");
  });

  it("a flagged drain dry run after a live refusal keeps the redraft spent", async () => {
    const id = approve();
    runMock.mockResolvedValue(drafted(["ai-vocab"]));

    await drainNextLease();
    vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
    await drainQueue({ playName: PLAY, dryRun: true });
    const live = await drainNextLease();

    expect(live.held).toEqual({ flagged: 1 });
    expect(getLedger().getQueueRow(id)!.status).toBe("pending");
  });

  it("a dry run never writes its snapshot, or its marker, over a draft regenerated meanwhile", async () => {
    const id = approve();
    runMock.mockResolvedValueOnce(drafted(["ai-vocab"]));
    await drainNextLease();
    runMock.mockImplementationOnce(async () => {
      getLedger().setQueueDraft({
        id,
        draft: {
          subject: "new",
          body: "regenerated",
          flags: [],
          sent: false,
          receiptIds: [],
          dryRun: true,
        },
      });
      return drafted(["ai-vocab"]);
    });

    vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
    const dry = await drainQueue({ playName: PLAY, dryRun: true });

    expect(dry.errors).toEqual([
      { id, message: "the row's draft changed during this dry run; its draft was not kept" },
    ]);
    const saved = JSON.parse(getLedger().getQueueRow(id)!.last_draft_json!);
    expect(saved.body).toBe("regenerated");
    expect(saved.drainHeld).toBeUndefined();

    runMock.mockResolvedValueOnce(drafted(["ai-vocab"]));
    const live = await drainNextLease();
    expect(live.held).toBeUndefined();
    expect(getLedger().getQueueRow(id)!.status).toBe("approved");
  });

  it("an error draft between two refusals keeps the redraft spent", async () => {
    const id = approve();
    runMock
      .mockResolvedValueOnce(drafted(["ai-vocab"]))
      .mockResolvedValueOnce(drafted(["error: provider timed out"]))
      .mockResolvedValueOnce(drafted(["ai-vocab"]));

    await drainNextLease();
    await drainNextLease();
    expect(getLedger().getQueueRow(id)!.status).toBe("approved");
    const third = await drainNextLease();

    expect(third.held).toEqual({ flagged: 1 });
    expect(getLedger().getQueueRow(id)!.status).toBe("pending");
  });

  it("contacted elsewhere: stays approved, is not redrafted inside the window, sends once it lapses", async () => {
    const id = approve();
    getSharedDb().recordTouch({ email: `sam${n}@acme.example`, workspace: "beta", playName: "p" });
    runMock
      .mockResolvedValueOnce(drafted(["contacted-elsewhere"]))
      .mockResolvedValueOnce(drafted([], true));

    const first = await drainNextLease();
    expect(first.held).toBeUndefined();
    expect(getLedger().getQueueRow(id)!.status).toBe("approved");

    await drainNextLease();
    await drainNextLease();
    expect(runMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(Date.now() + CONTACT_TOUCH_WINDOW_MS));
    const later = await drainNextLease();
    expect(runMock).toHaveBeenCalledTimes(2);
    expect(later.sent).toBe(1);
    expect(getLedger().getQueueRow(id)!.status).toBe("sent");
  });

  it("re-approved after review, it is drafted once more, not on every lease", async () => {
    const id = approve();
    runMock.mockResolvedValue(drafted(["already-contacted"]));

    await drainNextLease();
    getLedger().setQueueStatus({ id, status: "approved", decidedBy: "human" });
    await drainNextLease();
    await drainNextLease();

    expect(runMock).toHaveBeenCalledTimes(2);
    expect(getLedger().getQueueRow(id)!.status).toBe("pending");
  });

  it("an error draft stays approved for the next drain to retry", async () => {
    const id = approve();
    runMock.mockResolvedValue(drafted(["error: provider timed out"]));

    await drainNextLease();
    await drainNextLease();

    expect(runMock).toHaveBeenCalledTimes(2);
    expect(getLedger().getQueueRow(id)!.status).toBe("approved");
  });

  it("a dry run leaves a flagged row approved", async () => {
    const id = approve();
    runMock.mockResolvedValue(drafted(["off-icp"]));

    vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
    const out = await drainQueue({ playName: PLAY, dryRun: true });

    expect(out.held).toBeUndefined();
    expect(getLedger().getQueueRow(id)!.status).toBe("approved");
  });
});
