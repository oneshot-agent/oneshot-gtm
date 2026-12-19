import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configDir,
  getLedger,
  getSharedDb,
  loadConfig,
  outboundSendKey,
  saveConfig,
} from "@oneshot-gtm/core";
import { getSequence, sequenceOfferRecord } from "@oneshot-gtm/plays";

// A founder's Send that stopped between the provider's acceptance and its own
// records, then the drain that settles it: the production Send route, keyed
// send, ledger and drain. Only the OneShot SDK's email call is a fake.

const sdk = vi.hoisted(() => ({ email: vi.fn(), sent: 0 }));
vi.mock("@oneshot-agent/sdk", async (original) => ({
  ...(await original<typeof import("@oneshot-agent/sdk")>()),
  OneShot: class {
    address = "0x-test-wallet";
    email = sdk.email;
  },
}));
vi.mock("../src/telemetry.ts", () => ({ reportServerExecution: () => {} }));
// The span a first touch sends and records under opens after its already-sent
// check: stopping a Send at its start overlaps two requests past that check.
const span = vi.hoisted(() => ({ hold: null as (() => Promise<void>) | null }));
type Tracked = { trackSend: <T>(fn: () => Promise<T>) => Promise<T> };
vi.mock("../../../packages/core/src/inflight.ts", async (original) => {
  const actual = await original<Tracked>();
  return {
    ...actual,
    trackSend: <T>(fn: () => Promise<T>) =>
      actual.trackSend(async () => {
        await span.hold?.();
        return fn();
      }),
  } satisfies Tracked;
});

const { ValidationError } = await import("@oneshot-agent/sdk");
const { drainQueueRoute, sendDraftRoute } = await import("../src/api/queue.ts");

const PLAY = "stack-consolidation";
const NOTICES = "sources-sought";
const A = { offer: "Audit the stack", steps: "Review every vendor" };
const B = { offer: "Replace the stack", steps: "Migrate every vendor" };
const INTRO = { subject: "Intro", body: "Hello there" };
const NOTICE = {
  agency: "GSA",
  noticeNumber: "N-1",
  noticeType: "Sources Sought",
  responseDeadline: "2020-01-01",
};
const T0 = Date.parse("2026-06-01T12:00:00.000Z");
const ledger = getLedger();
let n = 0;

const draftOf = (text: typeof INTRO) => ({
  ...text,
  flags: [],
  sent: false,
  receiptIds: [],
  dryRun: false,
});

/** A row whose draft the founder read, then approved. */
function reviewed(play = PLAY, payload: Record<string, unknown> = {}) {
  const email =
    typeof payload["email"] === "string" ? payload["email"] : `buyer${++n}@acme.example`;
  const id = ledger.enqueueTarget({
    playName: play,
    payload: { email, offer: A, offerCandidates: [A], ...payload },
    dedupeKey: `${email}#${++n}`,
    source: "test",
  })!;
  ledger.setQueueDraft({ id, draft: draftOf(INTRO) });
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
  return { id, email, key: outboundSendKey({ play, who: email, step: 0 }) };
}

function click(id: number): Promise<Response> {
  return sendDraftRoute(
    new Request(`http://localhost/api/queue/${id}/send-draft`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmStale: true }),
    }),
    { id: String(id) },
  );
}

/** A Send stopped past its already-sent check, ahead of its keyed send and step 0. */
async function clickHeld(id: number) {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((done) => (arrive = done));
  const held = new Promise<void>((done) => (release = done));
  span.hold = () => {
    span.hold = null;
    arrive();
    return held;
  };
  const response = click(id);
  // A Response here is a Send that ended without reaching its send.
  expect(await Promise.race([arrived, response])).toBeUndefined();
  return { response, release };
}

/** A Send the provider accepts, whose process stops before recording the first touch. */
async function acceptedThenInterrupted(id: number): Promise<void> {
  const stop = vi.spyOn(ledger, "upsertProspect").mockImplementationOnce(() => {
    throw new Error("interrupted");
  });
  try {
    expect((await click(id)).status).toBe(400);
    expect(stop).toHaveBeenCalledTimes(1);
  } finally {
    stop.mockRestore();
  }
  expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", send_started_at: null });
}

/** The founder replaces the offer, keeps the draft's text, and approves the row again. */
function replaceOffer(id: number, extra: Record<string, unknown> = {}): void {
  expect(
    ledger.patchLiveQueuePayload({ id, patch: { offer: B, offerCandidates: [B], ...extra } }),
  ).toBe(true);
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
  const row = ledger.getQueueRow(id)!;
  expect(row.approved_revision).toBe(row.revision);
  expect(JSON.parse(row.last_draft_json!)).toMatchObject(INTRO);
}

async function drain(play = PLAY) {
  const res = await drainQueueRoute(
    new Request("http://localhost/api/queue/drain", {
      method: "POST",
      body: JSON.stringify({ playName: play }),
    }),
  );
  return (await res.json()) as { sent: number; errors: unknown[]; held?: Record<string, number> };
}

const savedDraft = (id: number): Record<string, unknown> =>
  JSON.parse(ledger.getQueueRow(id)!.last_draft_json!);
const prospectOf = (id: number): number => ledger.getQueueRow(id)!.prospect_id!;
const step0 = (id: number, play = PLAY): Record<string, unknown> =>
  JSON.parse(ledger.listSequenceEventsForProspectPlay(prospectOf(id), play)[0]!.metadata_json!);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(T0));
  vi.stubEnv("AGENT_PRIVATE_KEY", `0x${"1".repeat(8)}`);
  saveConfig({ ...loadConfig(), founderName: "Jane Doe", productOneLiner: "Planning tools." });
  sdk.email.mockReset();
  sdk.email.mockImplementation(async () => {
    const id = `os-mail-${++sdk.sent}`;
    return {
      status: "sent",
      request_id: `os-req-${sdk.sent}`,
      cost: 0,
      email: { id, provider_message_id: id, status: "sent" },
    };
  });
  for (const row of ledger.listQueue({ status: "approved", limit: 10_000 }))
    ledger.setQueueStatus({ id: row.id, status: "rejected", decidedBy: "human" });
});

afterEach(() => {
  span.hold = null;
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("a Send accepted by the provider and interrupted before its records", () => {
  it("is settled by the drain with the offer the reviewed intro went out with", async () => {
    const { id, key } = reviewed();
    const revision = ledger.getQueueRow(id)!.revision;
    await acceptedThenInterrupted(id);
    expect(ledger.outboundSends.get(key)).toMatchObject({
      ...INTRO,
      status: "confirmed",
      queueId: id,
      queueRevision: revision,
    });

    const out = await drain();
    expect(out).toMatchObject({ sent: 1, errors: [] });
    expect(out.held).toBeUndefined();
    expect(sdk.email).toHaveBeenCalledTimes(1);
    expect(ledger.getQueueRow(id)!.status).toBe("sent");
    expect(ledger.getCadence(prospectOf(id), PLAY)).toMatchObject({
      status: "active",
      queue_id: id,
    });
    expect(sequenceOfferRecord({ prospectId: prospectOf(id), playName: PLAY })).toMatchObject({
      queueRowId: id,
      offer: A,
      offerCandidates: [A],
    });
  });

  it.each([
    ["in the same instant as the send", 0],
    ["under a clock set back past the send", -60 * 60 * 1000],
    ["a minute after the send", 60 * 1000],
  ])("holds the sequence when the offer was replaced and approved %s", async (_when, skew) => {
    const { id, key } = reviewed(NOTICES, NOTICE);
    await acceptedThenInterrupted(id);
    vi.setSystemTime(new Date(T0 + skew));
    replaceOffer(id, { responseDeadline: "2099-01-01" });
    const send = ledger.outboundSends.get(key)!;
    const approvedAt = Date.parse(ledger.getQueueRow(id)!.decided_at!);
    expect(approvedAt - Date.parse(send.lastAttemptAt)).toBe(skew);

    expect(await drain(NOTICES)).toMatchObject({
      sent: 1,
      errors: [],
      held: { "cadence-review": 1 },
    });
    expect(ledger.getCadence(prospectOf(id), NOTICES)).toBeNull();
    expect(step0(id, NOTICES)).toMatchObject(INTRO);
    expect(step0(id, NOTICES)).not.toHaveProperty("responseDeadline");
    expect(JSON.parse(ledger.getQueueRow(id)!.last_draft_json!)).toMatchObject({
      sent: true,
      flags: ["cadence-review"],
    });
  });

  it("keeps a sources-sought notice's response deadline on the recovered step 0", async () => {
    const { id } = reviewed(NOTICES, NOTICE);
    await acceptedThenInterrupted(id);

    const out = await drain(NOTICES);
    expect(out).toMatchObject({ sent: 1, errors: [] });
    expect(out.held).toBeUndefined();
    expect(ledger.getCadence(prospectOf(id), NOTICES)).toMatchObject({ status: "active" });
    expect(step0(id, NOTICES)).toMatchObject({ ...INTRO, ...NOTICE });
    // The follow-up builder reads the closed window and writes nothing.
    const followUp = getSequence(NOTICES)!.steps[0]!;
    expect(await followUp.builder({ prospect: { id: prospectOf(id) } } as never)).toBeNull();
  });
});

describe("a second Send of an intro the provider already accepted", () => {
  it("settles the unchanged row with its own offer and trigger, without sending again", async () => {
    const { id } = reviewed(NOTICES, NOTICE);
    await acceptedThenInterrupted(id);

    expect((await click(id)).status).toBe(200);
    expect(sdk.email).toHaveBeenCalledTimes(1);
    expect(ledger.getQueueRow(id)!.status).toBe("sent");
    expect(step0(id, NOTICES)).toMatchObject({ ...INTRO, ...NOTICE });
    expect(ledger.getCadence(prospectOf(id), NOTICES)).toMatchObject({ status: "active" });
    expect(sequenceOfferRecord({ prospectId: prospectOf(id), playName: NOTICES })).toMatchObject({
      queueRowId: id,
      offer: A,
    });
  });

  it("holds the sequence when the offer and deadline were replaced since, the text kept", async () => {
    const { id } = reviewed(NOTICES, NOTICE);
    await acceptedThenInterrupted(id);
    replaceOffer(id, { responseDeadline: "2099-01-01" });

    expect((await click(id)).status).toBe(200);
    expect(sdk.email).toHaveBeenCalledTimes(1);
    expect(ledger.getQueueRow(id)!.status).toBe("sent");
    expect(ledger.getCadence(prospectOf(id), NOTICES)).toBeNull();
    expect(step0(id, NOTICES)).toEqual(INTRO);
    expect(JSON.parse(ledger.getQueueRow(id)!.last_draft_json!)).toMatchObject({
      ...INTRO,
      sent: true,
      flags: ["cadence-review"],
    });
  });

  it("leaves the row it was sent from held when another row's Send settled it first", async () => {
    const older = reviewed(NOTICES, { noticeNumber: "N-0" });
    sdk.email.mockRejectedValueOnce(new ValidationError("recipient refused", "to"));
    expect((await click(older.id)).status).toBe(400);
    const owner = reviewed(NOTICES, { ...NOTICE, email: older.email });
    await acceptedThenInterrupted(owner.id);
    expect(ledger.outboundSends.get(older.key)).toMatchObject({ attempts: 2, queueId: owner.id });

    // The older row's Send replays the owner's accepted email: no notice is its evidence.
    expect((await click(older.id)).status).toBe(200);
    expect(sdk.email).toHaveBeenCalledTimes(2);
    expect(step0(older.id, NOTICES)).toEqual(INTRO);
    expect(ledger.getCadence(prospectOf(older.id), NOTICES)).toBeNull();

    expect(await drain(NOTICES)).toMatchObject({
      sent: 1,
      errors: [],
      held: { "cadence-review": 1 },
    });
    expect(ledger.getQueueRow(owner.id)!.status).toBe("sent");
    expect(ledger.getCadence(prospectOf(owner.id), NOTICES)).toBeNull();
    expect(step0(owner.id, NOTICES)).not.toHaveProperty("responseDeadline");
  });

  it("holds the row it was sent from when its own Send overlaps another row's", async () => {
    const older = reviewed(NOTICES, { noticeNumber: "N-0" });
    sdk.email.mockRejectedValueOnce(new ValidationError("recipient refused", "to"));
    expect((await click(older.id)).status).toBe(400);
    const owner = reviewed(NOTICES, { ...NOTICE, email: older.email });
    await acceptedThenInterrupted(owner.id);

    // Both requests are past the already-sent check before either records step 0.
    const first = await clickHeld(older.id);
    const second = await clickHeld(owner.id);
    expect(ledger.findProspectByEmail(owner.email)).toBeNull();
    for (const row of [older, owner])
      expect(ledger.getQueueRow(row.id)).toMatchObject({
        status: "approved",
        send_started_at: expect.any(String),
      });

    // The older row's request finishes first: step 0 is its replay, with no notice.
    first.release();
    expect((await first.response).status).toBe(200);
    expect(step0(older.id, NOTICES)).toEqual(INTRO);
    expect(ledger.getQueueRow(owner.id)).toMatchObject({ status: "approved", prospect_id: null });

    second.release();
    const res = await second.response;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      sent: true,
      held: "cadence-review",
      resent: { subject: INTRO.subject },
    });
    expect(sdk.email).toHaveBeenCalledTimes(2);
    expect(ledger.getQueueRow(owner.id)!.status).toBe("sent");
    // The step 0 on record is the older row's: it has no deadline to gate a follow-up.
    expect(step0(owner.id, NOTICES)).toEqual(INTRO);
    expect(step0(owner.id, NOTICES)).not.toHaveProperty("responseDeadline");
    expect(ledger.getCadence(prospectOf(owner.id), NOTICES)).toBeNull();
    expect(savedDraft(owner.id)).toMatchObject({ ...INTRO, sent: true, flags: ["cadence-review"] });

    // Nothing later enrolls it either: both rows are settled, the sequence unstarted.
    expect(prospectOf(older.id)).toBe(prospectOf(owner.id));
    expect(await drain(NOTICES)).toMatchObject({ sent: 0, errors: [] });
    expect(ledger.getCadence(prospectOf(owner.id), NOTICES)).toBeNull();
  });

  it("records none of a rewritten draft's angle or format, its text kept", async () => {
    const { id } = reviewed();
    await acceptedThenInterrupted(id);
    ledger.setQueueDraft({
      id,
      draft: {
        ...draftOf(INTRO),
        angle: { text: "An argument the sent email never made", index: 1, count: 2 },
        formatKey: "question-first",
      },
    });
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });

    expect(await drain()).toMatchObject({ sent: 1, errors: [], held: { "cadence-review": 1 } });
    expect(step0(id)).toEqual(INTRO);
    expect(savedDraft(id)).not.toHaveProperty("angle");
    expect(ledger.getCadence(prospectOf(id), PLAY)).toBeNull();
  });
});

describe("a Send whose row or key cannot go out as read", () => {
  it("sends nothing when the draft was replaced and approved before the claim", async () => {
    const { id, key } = reviewed();
    const rewritten = { subject: "Second draft", body: "Hello again" };
    const claim = ledger.claimQueueSendingMarker.bind(ledger);
    const raced = vi.spyOn(ledger, "claimQueueSendingMarker").mockImplementationOnce((input) => {
      ledger.setQueueDraft({ id, draft: draftOf(rewritten) });
      ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
      return claim(input);
    });
    try {
      const res = await click(id);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("row changed") });
      expect(raced).toHaveBeenCalledTimes(1);
    } finally {
      raced.mockRestore();
    }
    expect(sdk.email).not.toHaveBeenCalled();
    expect(ledger.outboundSends.get(key)).toBeNull();
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", send_started_at: null });

    // The next Send reads the replacement and sends that.
    expect((await click(id)).status).toBe(200);
    expect(ledger.outboundSends.get(key)).toMatchObject(rewritten);
  });

  it("releases its claim when the row has no recipient, so an address can be added and sent", async () => {
    const id = ledger.enqueueTarget({
      playName: PLAY,
      payload: { company: "Acme", offer: A, offerCandidates: [A] },
      dedupeKey: `no-address#${++n}`,
      source: "test",
    })!;
    ledger.setQueueDraft({ id, draft: draftOf(INTRO) });
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });

    const res = await click(id);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "row has no recipient email" });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", send_started_at: null });

    const email = `found${++n}@acme.example`;
    expect(ledger.patchLiveQueuePayload({ id, patch: { email } })).toBe(true);
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
    expect((await click(id)).status).toBe(200);
    expect(sdk.email).toHaveBeenCalledTimes(1);
    expect(ledger.getQueueRow(id)!.status).toBe("sent");
  });

  it("refuses a key whose earlier attempt was never confirmed accepted, and records no send", async () => {
    const { id, email, key } = reviewed();
    sdk.email.mockRejectedValueOnce(new Error("socket hang up"));
    expect((await click(id)).status).toBe(429);
    for (const hold of getSharedDb().paymentHolds())
      getSharedDb().releasePayment(hold.key, hold.claim_token);
    // The sweep's last verdict on an outcome it could never read.
    ledger.outboundSends.mark(key, "not_found", { error: "outcome still unknown; not resent" });
    expect(ledger.outboundSends.get(key)).toMatchObject({ status: "not_found", submittedAt: null });

    const res = await click(id);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining("could not be confirmed"),
    });
    expect(sdk.email).toHaveBeenCalledTimes(1);
    expect(ledger.outboundSends.get(key)).toMatchObject({ status: "not_found", receiptId: null });
    expect(ledger.findProspectByEmail(email)).toBeNull();
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "approved",
      send_started_at: null,
      prospect_id: null,
    });

    // The refusal is logged for diagnosis with the recipient's domain only.
    const events = readFileSync(join(configDir(), "events.jsonl"), "utf8");
    expect(events).toContain("…@acme.example could not be confirmed");
    expect(events).not.toContain(email);

    // The drain drafts nothing for a key no send can use: back to the founder, once.
    expect(await drain()).toMatchObject({ sent: 0, errors: [], held: { flagged: 1 } });
    expect(sdk.email).toHaveBeenCalledTimes(1);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", send_started_at: null });
    expect(savedDraft(id)).toMatchObject({ ...INTRO, sent: false, flags: ["unconfirmed-send"] });
    const later = await drain();
    expect(later).toMatchObject({ sent: 0, errors: [] });
    expect(later.held).toBeUndefined();
  });
});

describe("a Send retried after an earlier attempt of the same email", () => {
  it("after a definite rejection, names the row as the retry read it", async () => {
    const { id, key } = reviewed();
    const first = ledger.getQueueRow(id)!.revision;
    sdk.email.mockRejectedValueOnce(new ValidationError("recipient refused", "to"));
    expect((await click(id)).status).toBe(400);
    expect(ledger.outboundSends.get(key)).toMatchObject({
      status: "failed",
      queueId: id,
      queueRevision: first,
    });

    vi.setSystemTime(new Date(T0 + 60_000));
    const rewritten = { subject: "Second try", body: "Hello again" };
    ledger.setQueueDraft({ id, draft: draftOf(rewritten) });
    expect(ledger.patchLiveQueuePayload({ id, patch: { offer: B, offerCandidates: [B] } })).toBe(
      true,
    );
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
    const second = ledger.getQueueRow(id)!.revision;
    expect(second).not.toBe(first);
    await acceptedThenInterrupted(id);
    expect(ledger.outboundSends.get(key)).toMatchObject({
      ...rewritten,
      attempts: 2,
      exactResend: false,
      queueId: id,
      queueRevision: second,
    });

    const out = await drain();
    expect(out).toMatchObject({ sent: 1, errors: [] });
    expect(out.held).toBeUndefined();
    expect(step0(id)).toMatchObject(rewritten);
    expect(sequenceOfferRecord({ prospectId: prospectOf(id), playName: PLAY })).toMatchObject({
      queueRowId: id,
      offer: B,
      offerCandidates: [B],
    });
  });

  it("after an unknown outcome, resends the first attempt under the revision it read", async () => {
    const { id, key } = reviewed();
    const first = ledger.getQueueRow(id)!.revision;
    sdk.email.mockRejectedValueOnce(new Error("socket hang up"));
    expect((await click(id)).status).toBe(429);
    expect(ledger.outboundSends.get(key)).toMatchObject({ status: "uncertain", exactResend: true });
    // Reconciliation's verdict: the first attempt was neither charged nor delivered.
    for (const hold of getSharedDb().paymentHolds())
      getSharedDb().releasePayment(hold.key, hold.claim_token);
    ledger.outboundSends.mark(key, "failed", { error: "not delivered" });

    vi.setSystemTime(new Date(T0 + 60_000));
    replaceOffer(id);
    vi.setSystemTime(new Date(T0 + 120_000));
    await acceptedThenInterrupted(id);
    const send = ledger.outboundSends.get(key)!;
    expect(send).toMatchObject({ ...INTRO, attempts: 2, queueId: id, queueRevision: first });
    // The approval of the replacement is older than this attempt.
    expect(Date.parse(ledger.getQueueRow(id)!.decided_at!)).toBeLessThan(
      Date.parse(send.lastAttemptAt),
    );

    expect(await drain()).toMatchObject({ sent: 1, errors: [], held: { "cadence-review": 1 } });
    expect(ledger.getCadence(prospectOf(id), PLAY)).toBeNull();
  });

  it("after an unknown outcome, settles an uninterrupted resend as the first attempt's email", async () => {
    const { id, key } = reviewed(NOTICES, NOTICE);
    sdk.email.mockRejectedValueOnce(new Error("socket hang up"));
    expect((await click(id)).status).toBe(429);
    for (const hold of getSharedDb().paymentHolds())
      getSharedDb().releasePayment(hold.key, hold.claim_token);
    ledger.outboundSends.mark(key, "failed", { error: "not delivered" });

    vi.setSystemTime(new Date(T0 + 60_000));
    replaceOffer(id, { responseDeadline: "2099-01-01" });
    ledger.setQueueDraft({ id, draft: draftOf({ subject: "Second try", body: "Hello again" }) });
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });

    const res = await click(id);
    expect(res.status).toBe(200);
    // The answer says which email went out: not the draft just reviewed.
    const answer = (await res.json()) as { receiptIds: number[] };
    expect(answer).toEqual({
      sent: true,
      receiptIds: [expect.any(Number)],
      resent: { subject: INTRO.subject },
      held: "cadence-review",
    });
    // So does the receipt's audit context: the subject sent, not the replacement's.
    expect(JSON.parse(ledger.getReceipt(answer.receiptIds[0]!)!.decision_context!)).toMatchObject({
      source: "play.initial",
      subject: INTRO.subject,
    });
    expect(sdk.email).toHaveBeenCalledTimes(2);
    expect(ledger.outboundSends.get(key)).toMatchObject({ ...INTRO, attempts: 2 });
    expect(step0(id, NOTICES)).toEqual(INTRO);
    expect(ledger.getCadence(prospectOf(id), NOTICES)).toBeNull();
    expect(JSON.parse(ledger.getQueueRow(id)!.last_draft_json!)).toMatchObject({
      ...INTRO,
      sent: true,
      flags: ["cadence-review"],
    });
  });

  it("answers a first Send of the reviewed draft with no resent marker", async () => {
    const { id } = reviewed();
    const res = await click(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true, receiptIds: [expect.any(Number)] });
  });

  it("keeps the row approved when its settling write stops midway, for the drain to settle", async () => {
    const { id, key } = reviewed(NOTICES, NOTICE);
    sdk.email.mockRejectedValueOnce(new Error("socket hang up"));
    expect((await click(id)).status).toBe(429);
    for (const hold of getSharedDb().paymentHolds())
      getSharedDb().releasePayment(hold.key, hold.claim_token);
    ledger.outboundSends.mark(key, "failed", { error: "not delivered" });
    const rewritten = { subject: "Second try", body: "Hello again" };
    ledger.setQueueDraft({ id, draft: draftOf(rewritten) });
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });

    // The first attempt's email goes out; the write of the row's sent draft fails.
    const stop = vi.spyOn(ledger, "setQueueDraft").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    try {
      const res = await click(id);
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("disk full") });
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      stop.mockRestore();
    }
    expect(sdk.email).toHaveBeenCalledTimes(2);
    // Not sent with the draft that never went out: still approved, unclaimed.
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", send_started_at: null });
    expect(savedDraft(id)).toMatchObject({ ...rewritten, sent: false });

    expect(await drain(NOTICES)).toMatchObject({
      sent: 1,
      errors: [],
      held: { "cadence-review": 1 },
    });
    expect(sdk.email).toHaveBeenCalledTimes(2);
    expect(ledger.getQueueRow(id)!.status).toBe("sent");
    expect(savedDraft(id)).toMatchObject({ ...INTRO, sent: true, flags: ["cadence-review"] });
  });
});
