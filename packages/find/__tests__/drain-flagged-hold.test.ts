import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueRow } from "@oneshot-gtm/core";

// The drain against the real ledger, pass after pass: only the play's draft
// and send (and the offer lookup before it) are fakes. A row a send-time
// check keeps flagging must not be redrafted on every drain lease, ahead of
// newer rows.

const runMock = vi.fn();

vi.mock("@oneshot-gtm/plays", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
  return {
    ...actual,
    PLAYS: { ...actual.PLAYS, "stack-consolidation": { run: (o: unknown) => runMock(o) } },
  };
});

/** A test's stand-in for the drain's own offer write: the row as that write left it. */
let prepare: ((row: QueueRow) => QueueRow) | null = null;

vi.mock("../src/queue-offer.ts", () => ({
  researchRefusedRows: async (rows: QueueRow[]) => ({ rows, tried: new Set(), running: null }),
  resolveQueueTargetWithOffer: async (row: QueueRow) =>
    JSON.parse((prepare?.(row) ?? row).payload_json),
}));

const { CONTACT_TOUCH_WINDOW_MS, getLedger, getSharedDb, outboundSendKey } =
  await import("@oneshot-gtm/core");
const { introThreadFor } = await import("@oneshot-gtm/plays");
const { CADENCE_SEND_UNRESOLVED } = await import("@oneshot-gtm/shared-types");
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
  runMock.mockReset();
  prepare = null;
  const ledger = getLedger();
  for (const row of ledger.listQueue({ status: "approved", limit: 10_000 }))
    ledger.setQueueStatus({ id: row.id, status: "rejected", decidedBy: "human" });
});

afterEach(() => {
  vi.useRealTimers();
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

  function acceptedFrom(
    recipient: string,
    origin: (id: number) => number,
    playName = PLAY,
    extra = {},
  ) {
    const ledger = getLedger();
    const id = ledger.enqueueTarget({
      playName,
      payload: { email: recipient, offer, offerCandidates: [offer], ...extra },
      dedupeKey: recipient,
      source: "test",
    })!;
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
    ledger.setQueueDraft({
      id,
      draft: { ...intro, flags: [], sent: false, receiptIds: [], dryRun: false },
    });
    const key = outboundSendKey({ play: playName, who: recipient, step: 0 });
    ledger.outboundSends.claim({
      key,
      recipient,
      identityId: "smtp:a",
      transport: "smtp",
      ...intro,
      messageId: `<${recipient}>`,
      sentEvidence: true,
      queueId: origin(id),
    });
    ledger.outboundSends.mark(key, "submitted");
    return id;
  }

  it("records the notice response deadline on recovered sources-sought step zero", async () => {
    const ledger = getLedger();
    const playName = "sources-sought";
    const responseDeadline = "2026-07-01";
    const id = acceptedFrom("notice@acme.example", (row) => row, playName, { responseDeadline });
    expect(await drainQueue({ playName, dryRun: false })).toMatchObject({ sent: 1, errors: [] });
    const prospectId = ledger.getQueueRow(id)!.prospect_id!;
    const [event] = ledger.listSequenceEventsForProspectPlay(prospectId, playName);
    expect(event!.step_index).toBe(0);
    expect(JSON.parse(event!.metadata_json!)).toMatchObject({ responseDeadline });
  });

  it("enrolls the cadence with the row's offer when the send was claimed for that row", async () => {
    const ledger = getLedger();
    const id = acceptedFrom("proven@acme.example", (row) => row);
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

  it("settles the intro without starting a second live cadence across workspaces", async () => {
    const ledger = getLedger();
    const email = "overlap@acme.example";
    const id = acceptedFrom(email, (row) => row);
    getSharedDb().syncCadencePresence(
      "other-workspace",
      [{ prospectId: 1, playName: PLAY, email, linkedinUrl: null, status: "active" }],
      { prospectIds: [1] },
    );
    expect(await drainNextLease()).toMatchObject({
      sent: 1,
      held: { "cadence-review": 1 },
      errors: [],
    });
    const row = ledger.getQueueRow(id)!;
    expect(JSON.parse(row.last_draft_json!)).toMatchObject({
      sent: true,
      flags: ["cadence-review", "live-elsewhere"],
    });
    expect(ledger.hasSentSequenceEvent(row.prospect_id!, PLAY, 0)).toBe(true);
    expect(ledger.getCadence(row.prospect_id!, PLAY)).toBeNull();
  });

  it("holds follow-ups after an offer edit that kept the accepted draft", async () => {
    const ledger = getLedger();
    const id = acceptedFrom("edited@acme.example", (row) => row);
    const draft = ledger.getQueueRow(id)!.last_draft_json;
    expect(
      ledger.patchLiveQueuePayload({
        id,
        patch: { offer: { offer: "Replacement", steps: "Different steps" } },
      }),
    ).toBe(true);
    expect(ledger.getQueueRow(id)!.last_draft_json).toBe(draft);
    expect(await drainNextLease()).toMatchObject({
      sent: 1,
      held: { "cadence-review": 1 },
      errors: [],
    });
    const row = ledger.getQueueRow(id)!;
    expect(ledger.hasSentSequenceEvent(row.prospect_id!, PLAY, 0)).toBe(true);
    expect(ledger.getCadence(row.prospect_id!, PLAY)).toBeNull();
  });

  it("holds the cadence when the send was claimed for another row", async () => {
    const ledger = getLedger();
    const id = acceptedFrom("unproven@acme.example", (row) => row + 1000);
    expect(await drainNextLease()).toMatchObject({ sent: 1, held: { "cadence-review": 1 } });
    const row = ledger.getQueueRow(id)!;
    expect(JSON.parse(row.last_draft_json!).flags).toEqual(["cadence-review"]);
    expect(ledger.getCadence(row.prospect_id!, PLAY)).toBeNull();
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

  it("a dry run drops a draft written from a row edited meanwhile, and stores it otherwise", async () => {
    const id = approve();
    runMock.mockImplementationOnce(async () => {
      // The founder edits the offer once the lease lapsed: the row has no draft before or after.
      vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
      const edit = { id, patch: { offer: { offer: "another offer" } } };
      expect(getLedger().patchLiveQueuePayload({ ...edit, discardDraftOnOfferChange: true })).toBe(
        true,
      );
      return drafted([]);
    });
    const dry = await drainQueue({ playName: PLAY, dryRun: true });
    expect(dry.errors).toEqual([
      {
        id,
        message: "the row's offer or draft changed during this dry run; its draft was not kept",
      },
    ]);
    expect(getLedger().getQueueRow(id)!.last_draft_json).toBeNull();

    // The next pass drafts from the row as it is, and nothing changes under it.
    vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
    runMock.mockResolvedValueOnce(drafted([]));
    expect((await drainQueue({ playName: PLAY, dryRun: true })).errors).toEqual([]);
    expect(JSON.parse(getLedger().getQueueRow(id)!.last_draft_json!)).toMatchObject({
      body: "body",
      dryRun: true,
    });
  });

  it("a dry run keeps its draft when preparation wrote an offer it could not store on the row", async () => {
    // The drain's own claim holds the row, so the offer it derives stays off it.
    prepare = (row) => ({
      ...row,
      payload_json: JSON.stringify({
        ...JSON.parse(row.payload_json),
        offer: { offer: "derived, not stored", steps: "a" },
      }),
    });
    const id = approve();
    const before = getLedger().getQueueRow(id)!.payload_json;
    runMock.mockResolvedValueOnce(drafted([]));
    expect((await drainQueue({ playName: PLAY, dryRun: true })).errors).toEqual([]);
    expect(JSON.parse(getLedger().getQueueRow(id)!.last_draft_json!)).toMatchObject({
      body: "body",
      dryRun: true,
    });
    expect(getLedger().getQueueRow(id)!.payload_json).toBe(before);
  });

  it("a dry run drops a draft written from the offer the row held before an edit made while it was prepared", async () => {
    // The offer is edited after the drain took the row and before its target is built from it.
    prepare = (row) => {
      vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
      const edit = { id: row.id, patch: { offer: { offer: "edited while preparing" } } };
      expect(getLedger().patchLiveQueuePayload({ ...edit, discardDraftOnOfferChange: true })).toBe(
        true,
      );
      return row;
    };
    const id = approve();
    runMock.mockResolvedValueOnce(drafted([]));
    expect((await drainQueue({ playName: PLAY, dryRun: true })).errors).toEqual([
      {
        id,
        message: "the row's offer or draft changed during this dry run; its draft was not kept",
      },
    ]);
    expect(getLedger().getQueueRow(id)!.last_draft_json).toBeNull();
  });

  it("a dry run keeps its draft when the row changed but its offer did not", async () => {
    const id = approve();
    runMock.mockImplementationOnce(async () => {
      // Research lands on the row while the draft is being written.
      vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
      expect(
        getLedger().patchLiveQueuePayload({ id, patch: { companyResearch: "landed late" } }),
      ).toBe(true);
      return drafted([]);
    });
    expect((await drainQueue({ playName: PLAY, dryRun: true })).errors).toEqual([]);
    expect(JSON.parse(getLedger().getQueueRow(id)!.last_draft_json!)).toMatchObject({
      body: "body",
      dryRun: true,
    });
  });

  it("a dry run keeps the draft it wrote after its own offer write, and drops it for anyone else's", async () => {
    // The drain's offer preparation writes the row's offer (its lease no longer holds the row).
    prepare = (row) => {
      vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
      const own = { id: row.id, patch: { offer: { offer: "written by the drain", steps: "a" } } };
      expect(getLedger().patchLiveQueuePayload(own)).toBe(true);
      return getLedger().getQueueRow(row.id)!;
    };
    const id = approve();
    runMock.mockResolvedValueOnce(drafted([]));
    expect((await drainQueue({ playName: PLAY, dryRun: true })).errors).toEqual([]);
    expect(JSON.parse(getLedger().getQueueRow(id)!.last_draft_json!)).toMatchObject({
      body: "body",
      dryRun: true,
    });

    // Someone edits the offer after that write, while the draft is being written.
    getLedger().setQueueStatus({ id, status: "rejected", decidedBy: "human" });
    const other = approve();
    runMock.mockImplementationOnce(async () => {
      const edit = { id: other, patch: { offer: { offer: "edited elsewhere" } } };
      expect(getLedger().patchLiveQueuePayload({ ...edit, discardDraftOnOfferChange: true })).toBe(
        true,
      );
      return drafted([]);
    });
    vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
    expect((await drainQueue({ playName: PLAY, dryRun: true })).errors).toEqual([
      {
        id: other,
        message: "the row's offer or draft changed during this dry run; its draft was not kept",
      },
    ]);
    expect(getLedger().getQueueRow(other)!.last_draft_json).toBeNull();
  });

  it("an offer change after a live refusal keeps the one redraft spent", async () => {
    const id = approve();
    runMock.mockResolvedValue(drafted(["ai-vocab"]));
    await drainNextLease();
    expect(getLedger().getQueueRow(id)!.status).toBe("approved");
    // The founder changes the offer: the copy goes, the drain's marker stays.
    vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
    const edit = { id, patch: { offer: { offer: "another offer" } } };
    expect(getLedger().patchLiveQueuePayload({ ...edit, discardDraftOnOfferChange: true })).toBe(
      true,
    );
    expect(JSON.parse(getLedger().getQueueRow(id)!.last_draft_json!)).toEqual({
      flags: [],
      sent: false,
      drainHeld: true,
    });
    // Flagged again: it is not given a second redraft.
    const second = await drainNextLease();
    expect(second).toMatchObject({ drained: 1, sent: 0, held: { flagged: 1 } });
    expect(getLedger().getQueueRow(id)!.status).toBe("pending");
  });

  it("an offer change on a row waiting out another workspace's contact leaves it waiting", async () => {
    const id = approve();
    getSharedDb().recordTouch({ email: `sam${n}@acme.example`, workspace: "beta", playName: "p" });
    runMock
      .mockResolvedValueOnce(drafted(["contacted-elsewhere"]))
      .mockResolvedValueOnce(drafted([], true));
    await drainNextLease();
    vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
    const edit = { id, patch: { offer: { offer: "another offer" } } };
    expect(getLedger().patchLiveQueuePayload({ ...edit, discardDraftOnOfferChange: true })).toBe(
      true,
    );
    expect(JSON.parse(getLedger().getQueueRow(id)!.last_draft_json!)).toEqual({
      flags: ["contacted-elsewhere"],
      sent: false,
    });
    // Still inside the window: not drafted again.
    await drainNextLease();
    await drainNextLease();
    expect(runMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(Date.now() + CONTACT_TOUCH_WINDOW_MS));
    expect((await drainNextLease()).sent).toBe(1);
    expect(runMock).toHaveBeenCalledTimes(2);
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
      {
        id,
        message: "the row's offer or draft changed during this dry run; its draft was not kept",
      },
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

it("skips a first touch the sweep could not confirm: no draft, no batch pause, reported every lease", async () => {
  const unconfirmed = approve();
  const recipient = `sam${n}@acme.example`;
  const next = approve();
  const ledger = getLedger();
  const key = outboundSendKey({ play: PLAY, who: recipient, step: 0 });
  ledger.outboundSends.claim({
    key,
    recipient,
    identityId: "smtp:a",
    transport: "smtp",
    subject: "Intro",
    body: "Hello",
    messageId: "<unconfirmed@acme.example>",
    sentEvidence: true,
  });
  ledger.outboundSends.mark(key, "uncertain");
  ledger.outboundSends.mark(key, "not_found", { error: "outcome still unknown; not resent" });
  runMock.mockResolvedValue(drafted([], true));
  for (let pass = 0; pass < 2; pass++) {
    expect((await drainNextLease()).errors).toEqual([
      { id: unconfirmed, message: CADENCE_SEND_UNRESOLVED },
    ]);
  }
  expect(draftedIds()).toEqual([next]);
  expect(ledger.getQueueRow(unconfirmed)?.status).toBe("approved");
  expect(ledger.getQueueRow(next)?.status).toBe("sent");
  expect(ledger.outboundSends.get(key)).toMatchObject({ status: "not_found", receiptId: null });
});
