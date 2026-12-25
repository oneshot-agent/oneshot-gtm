import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "@oneshot-gtm/core";
import type { CallListResponse } from "@oneshot-gtm/shared-types";

// A call as the first touch, through the routes the dashboard uses: the
// queue's channel and approve routes, the Calls page's list and log routes,
// and the production drain. A real in-memory ledger per test and the real
// play; the models, the send and the phone lookup are stubbed, so nothing is
// dialled, sent or paid for.

let db: Ledger;

const h = vi.hoisted(() => ({
  cfg: {} as Record<string, unknown>,
  /** Every prompt the intro writer was given (system and user text). */
  drafts: [] as string[],
  sent: [] as Array<{ to: string; subject: string; body: string }>,
  findPhone: vi.fn(),
  /** Runs while the intro writer is "writing": something that happens mid-run. */
  duringDraft: null as (() => void) | null,
}));
const BASE = {
  founderName: "Founder",
  productOneLiner: "thing",
  productBrief: "Thing drafts quotes, checks price lists and sends them for approval.",
  pilotOffer: "a month on one team",
  cadenceOverrides: null,
};
const OFFERS = [
  {
    offer: "get every renewal quote out the same day it is asked for",
    steps: "drafts the quote, checks the price list and sends it for approval",
    evidence: ["renewal quotes"],
    stage: "enterprise",
    level: "researched",
    return: "renewals closed before the customer shops around",
  },
  {
    offer: "chase every quote that got no answer after a week",
    steps: "lists the quiet quotes and drafts one follow-up each",
    evidence: [],
    stage: "enterprise",
    level: "researched",
  },
];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => db,
    loadConfig: () => h.cfg,
    isDraining: () => false,
    demoMode: () => false,
    getCachedNewsfeed: () => null,
    recentTouchElsewhere: () => null,
    liveCadenceElsewhere: () => null,
    hasAnySendCapacity: () => true,
    senderCredentialIssue: () => null,
    pinnedSenderHold: () => null,
    tryReserveDailySpend: () => ({ granted: true, status: {}, release: () => {} }),
    dailySpendStatus: () => ({ ceilingReached: false }),
    findPhone: h.findPhone,
    enrichProfile: async () => ({ result: { profile: { note: "renewal quotes" } }, receiptId: 0 }),
    sendEmail: async (input: { to: string; subject: string; body: string }) => {
      // The real send's own backstop (`dispatchEmail`): an opted-out address is refused.
      if (db.contactSuppressionFor(input.to))
        throw new actual.SuppressedRecipientError(`${input.to} asked not to be contacted`);
      h.sent.push({ to: input.to, subject: input.subject, body: input.body });
      const receiptId = db.recordReceipt({
        playName: "x",
        callType: "email.send",
        signedReceipt: { provider: "test" },
      });
      return { receiptId, result: { status: "sent", cost: 0 }, subject: input.subject };
    },
  };
});

const reply = (content: string) => ({ content, provider: "t", model: "t" });
const BRIEF = {
  opener: "Hi Jamie, this is Founder.",
  offer: "We get renewal quotes out the same day.",
  questions: ["Who sends renewal quotes today?"],
  objections: [],
  voicemail: "Hi Jamie, Founder here about renewal quotes.",
  gatekeeper: null,
};
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: (name: string) => name,
    complete: async (input: { messages: Array<{ role: string; content: string }> }) => {
      const name = (input.messages[0]?.content ?? "").split(/\s/)[0]!;
      if (name === "prospect-offer") return reply(JSON.stringify({ offers: OFFERS }));
      if (name === "prospect-offer-judge") {
        return reply(
          JSON.stringify({
            judgements: OFFERS.map((_, i) => ({ offer: i + 1, label: "relevant", why: "t" })),
          }),
        );
      }
      if (name === "offer-angles") return reply(JSON.stringify({ angles: [] }));
      if (name === "call-brief") return reply(JSON.stringify(BRIEF));
      h.drafts.push(input.messages.map((m) => m.content).join("\n"));
      h.duringDraft?.();
      return reply(
        JSON.stringify({
          subject: "renewal quotes",
          body: "I can get every renewal quote out the same day, start to finish. Worth trying on one team?\n\nFounder",
        }),
      );
    },
  };
});
vi.mock("../src/telemetry.ts", () => ({ reportServerExecution: () => {} }));

const { drainQueue } = await import("@oneshot-gtm/find");
const { recordCall } = await import("@oneshot-gtm/plays");
const {
  approveAllRoute,
  approveQueueRoute,
  listQueueRoute,
  markSentRoute,
  regenerateDraftRoute,
  sendDraftRoute,
  setQueueChannelRoute,
  toView,
} = await import("../src/api/queue.ts");
const { queueOfferRoute } = await import("../src/api/queue-offer.ts");
const { _resetPhoneLookups, findQueuePhoneRoute } = await import("../src/api/queue-phone.ts");
const { callBriefRoute, callOfferRoute, listCallsRoute, logCallRoute } =
  await import("../src/api/calls.ts");
const { firstCallTargets, runPlay } = await import("../src/api/run.ts");

const PLAY = "design-partner-loi";
const PHONE = "+15126531187";
const ledger = () => db;
let n = 0;

function payload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  n++;
  return {
    name: "Jamie Buyer",
    email: `jamie${n}@enterprise-corp.example`,
    company: "Enterprise Corp",
    title: "COO",
    buyerType: "enterprise",
    yourEdge: "quotes the same day",
    linkedinUrl: `https://www.linkedin.com/in/jamie-buyer-${n}`,
    phone: PHONE,
    offer: OFFERS[0],
    offerCandidates: OFFERS,
    ...extra,
  };
}
function queued(extra: Record<string, unknown> = {}): number {
  const p = payload(extra);
  return ledger().enqueueTarget({
    playName: PLAY,
    payload: p,
    dedupeKey: `call-first-${n}`,
    source: "find:test",
  })!;
}
const row = (id: number) => ledger().getQueueRow(id)!;
const post = (path: string, body?: unknown) =>
  new Request(`http://127.0.0.1:3030/api/${path}`, {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const toCall = (id: number) =>
  setQueueChannelRoute(post(`queue/${id}/channel`, { channel: "call" }), { id: String(id) });
const approve = (id: number) =>
  approveQueueRoute(post(`queue/${id}/approve`, { revision: toView(row(id)).revision }), {
    id: String(id),
  });
const log = (prospectId: number, body: Record<string, unknown>) =>
  logCallRoute(post(`prospects/${prospectId}/call`, body), { id: String(prospectId) });
async function calls(): Promise<CallListResponse> {
  const res = await listCallsRoute(new Request("http://127.0.0.1:3030/api/calls"));
  return (await res.json()) as CallListResponse;
}
/** A row put on the call channel and approved through the routes: a first call. */
async function firstCall(extra: Record<string, unknown> = {}) {
  const id = queued(extra);
  expect((await toCall(id)).status).toBe(200);
  expect((await approve(id)).status).toBe(200);
  return { id, prospectId: row(id).prospect_id! };
}
const drain = () => drainQueue({ playName: PLAY, dryRun: false });
/** A real run of queue rows, as the Run page posts them; answers its events. */
async function run(ids: number[]): Promise<Array<Record<string, unknown>>> {
  const res = await runPlay(
    new Request(`http://127.0.0.1:3030/api/run/${PLAY}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:3030" },
      body: JSON.stringify({
        dryRun: false,
        targets: ids.map((id) => JSON.parse(row(id).payload_json)),
        dedupeKeys: ids.map((id) => row(id).dedupe_key),
      }),
    }),
    { playName: PLAY },
  );
  const text = await new Response(res.body).text();
  return text
    .split("\n\n")
    .map((b) => b.replace(/^data: /, "").trim())
    .filter(Boolean)
    .map((d) => JSON.parse(d) as Record<string, unknown>);
}

beforeEach(() => {
  db = new Ledger(":memory:");
  h.cfg = { ...BASE, calls: { enabled: true } };
  h.drafts.length = 0;
  h.sent.length = 0;
  h.findPhone.mockReset();
  h.duringDraft = null;
  _resetPhoneLookups();
});
afterEach(() => db.close());

describe("putting a row on the call channel", () => {
  it("a new prospect: switched, approved, listed under first, and never drained, drafted or sent", async () => {
    const id = queued();
    expect((await toCall(id)).status).toBe(200);
    // Pending: on the call channel, with nobody to list yet.
    expect(row(id)).toMatchObject({ channel: "call", status: "pending", prospect_id: null });
    expect((await calls()).first).toEqual([]);

    expect((await approve(id)).status).toBe(200);
    const prospectId = row(id).prospect_id!;
    expect(ledger().getProspectById(prospectId)).toMatchObject({
      name: "Jamie Buyer",
      company: "Enterprise Corp",
      title: "COO",
    });
    expect(toView(row(id))).toMatchObject({
      channel: "call",
      sender: "manual",
      status: "approved",
      sendHold: null,
      prospectId,
      lastDraft: null,
    });
    const page = await calls();
    expect(page.first).toMatchObject([
      { prospectId, queueId: id, playName: PLAY, phone: PHONE, section: "first" },
    ]);
    expect(page.list).toEqual([]);

    expect(await drain()).toMatchObject({ drained: 0, sent: 0, errors: [] });
    const refused = [
      await regenerateDraftRoute(post(`queue/${id}/regenerate`), { id: String(id) }),
      await sendDraftRoute(post(`queue/${id}/send-draft`), { id: String(id) }),
      await markSentRoute(post(`queue/${id}/mark-sent`), { id: String(id) }),
    ];
    for (const res of refused) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("log it on the Calls page");
    }
    // A run loaded from the queue leaves the row out too.
    expect(
      firstCallTargets(PLAY, {
        dryRun: true,
        targets: [{}, {}],
        dedupeKeys: [row(id).dedupe_key, null],
      }),
    ).toEqual([0]);
    expect(row(id)).toMatchObject({ status: "approved", last_draft_json: null, sent_at: null });
    expect(h.drafts).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(ledger().listSequenceEventsForProspect(prospectId)).toEqual([]);
    expect(ledger().listCadencesForProspect(prospectId)).toEqual([]);
  });

  it("is refused for a row with no phone, and while calls are off", async () => {
    const noPhone = queued({ phone: undefined });
    const res = await toCall(noPhone);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "this person has no phone number" });
    h.cfg = { ...BASE };
    const off = await toCall(queued());
    expect(off.status).toBe(400);
    expect(await off.json()).toEqual({ error: "calls are off for this workspace" });
    expect(row(noPhone).channel).toBe("email");
  });

  it("an approved email row switched to call is linked then; a bulk approval links too", async () => {
    const id = queued();
    expect((await approve(id)).status).toBe(200);
    expect(row(id).prospect_id).toBeNull();
    expect((await toCall(id)).status).toBe(200);
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
    expect(row(id).prospect_id).not.toBeNull();

    const bulk = queued();
    await toCall(bulk);
    const res = await approveAllRoute(
      post("queue/approve-all", { play: PLAY, queueRevision: ledger().queueRevision() }),
    );
    expect(await res.json()).toMatchObject({ approved: 1 });
    expect(row(bulk).prospect_id).not.toBeNull();
    expect(((await calls()).first ?? []).map((r) => r.queueId).toSorted()).toEqual(
      [id, bulk].toSorted(),
    );
  });
});

describe("the outcome of a first call", () => {
  it("no answer: the row returns to review, and the intro then drafted and sent never mentions the call", async () => {
    const { id, prospectId } = await firstCall();
    const res = await log(prospectId, {
      outcome: "no_answer",
      playName: PLAY,
      firstTouchQueueId: id,
      note: "rang out twice, tried the front desk",
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { call: object }).call).not.toHaveProperty("notice");
    // Back in the queue as a pending email row: nothing goes out unreviewed.
    expect(row(id)).toMatchObject({ status: "pending", channel: "email", sent_at: null });
    expect((await calls()).first).toEqual([]);
    expect(await drain()).toMatchObject({ drained: 0, sent: 0 });
    expect(h.sent).toEqual([]);
    const listed = await listQueueRoute(
      new Request(`http://127.0.0.1:3030/api/queue?status=pending&play=${PLAY}`),
    );
    const view = ((await listed.json()) as { rows: Array<Record<string, unknown>> }).rows[0]!;
    expect(view).toMatchObject({ id, channel: "email", firstCall: { outcome: "no_answer" } });

    // The founder reads the draft, approves, and the drain sends it.
    const drafted = await regenerateDraftRoute(post(`queue/${id}/regenerate`), { id: String(id) });
    expect(drafted.status).toBe(200);
    expect((await approve(id)).status).toBe(200);
    expect(await drain()).toMatchObject({ sent: 1, errors: [] });
    expect(row(id).status).toBe("sent");
    // What the intro writer read: the same inputs as any cold intro, with
    // nothing about the call, its note or its outcome.
    expect(h.drafts.length).toBeGreaterThan(0);
    for (const prompt of h.drafts) {
      expect(prompt).not.toMatch(/PRIOR CALLS|no.answer|voicemail|rang out|front desk/i);
      expect(prompt).not.toMatch(/\bcall(s|ed|ing)?\b/i);
    }
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.body).not.toMatch(/\bcall(s|ed|ing)?\b|voicemail|phone/i);
    // The email is the play's step 0; the call left only its own log.
    const events = ledger().listSequenceEventsForProspectPlay(prospectId, PLAY);
    expect(events).toMatchObject([{ step_index: 0, channel: "email", status: "sent" }]);
    expect(ledger().listCallsForProspect(prospectId)).toMatchObject([{ outcome: "no_answer" }]);
  });

  it("a later conversation leaves the row in review; the save says so when it names the row", async () => {
    const { id, prospectId } = await firstCall();
    await log(prospectId, { outcome: "voicemail", firstTouchQueueId: id });
    // Rung again from the call list: nothing about the row changes, and nothing is said.
    const fromList = await log(prospectId, { outcome: "interested", firstTouchQueueId: null });
    expect(((await fromList.json()) as { call: object }).call).not.toHaveProperty("notice");
    // Rung again from a panel still open on the row: the answer says where the row is.
    const fromRow = await log(prospectId, { outcome: "interested", firstTouchQueueId: id });
    const saved = (await fromRow.json()) as {
      call: { notice: string; firstTouchQueueId?: number };
    };
    expect(saved.call.notice).toBe(
      "This call was not linked to their queue row: it is back in review, on email. Reject the row in the queue if the intro should not go out.",
    );
    expect(saved.call.firstTouchQueueId).toBeUndefined();
    // Nothing goes out until the founder approves it again.
    expect(row(id)).toMatchObject({ status: "pending", channel: "email" });
    expect(await drain()).toMatchObject({ drained: 0, sent: 0 });
    expect(h.sent).toEqual([]);
  });

  it("a conversation corrected to a missed call reopens the row; the route passes a notice on when it cannot", async () => {
    const { id, prospectId } = await firstCall();
    const first = (await (
      await log(prospectId, { outcome: "interested", firstTouchQueueId: id })
    ).json()) as {
      call: { id: number };
    };
    const corrected = await log(prospectId, { outcome: "no_answer", callId: first.call.id });
    expect(((await corrected.json()) as { call: object }).call).not.toHaveProperty("notice");
    expect(row(id)).toMatchObject({ status: "pending", channel: "email" });

    const kept = await firstCall();
    const spoke = (await (
      await log(kept.prospectId, { outcome: "not_now", firstTouchQueueId: kept.id })
    ).json()) as {
      call: { id: number };
    };
    ledger().recordSequenceEvent({
      prospectId: kept.prospectId,
      playName: PLAY,
      stepIndex: 1,
      channel: "email",
      status: "sent",
    });
    const refused = await log(kept.prospectId, { outcome: "no_answer", callId: spoke.call.id });
    expect(refused.status).toBe(200);
    expect(((await refused.json()) as { call: { notice: string } }).call.notice).toMatch(
      /no intro email will go out/,
    );
    expect(row(kept.id)).toMatchObject({ status: "sent", channel: "call" });
  });

  it("interested: the row is sent by the call, and no intro email ever follows", async () => {
    const { id, prospectId } = await firstCall();
    expect((await log(prospectId, { outcome: "interested", firstTouchQueueId: id })).status).toBe(
      200,
    );
    expect(row(id)).toMatchObject({ status: "sent", channel: "call" });
    expect(ledger().listSequenceEventsForProspectPlay(prospectId, PLAY)).toMatchObject([
      { step_index: 0, channel: "call", status: "replied" },
    ]);
    expect(ledger().listCadencesForProspect(prospectId)).toEqual([]);
    expect(await drain()).toMatchObject({ drained: 0, sent: 0 });
    // A second row for the same person on this play is refused at the send, not emailed.
    const again = queued({ email: JSON.parse(row(id).payload_json).email, phone: undefined });
    await approve(again);
    expect(await drain()).toMatchObject({ sent: 0 });
    expect(h.sent).toEqual([]);
    expect(row(again).status).not.toBe("sent");
  });

  it("do not contact: the row is rejected and a later email to them is blocked", async () => {
    const { id, prospectId } = await firstCall();
    const email = JSON.parse(row(id).payload_json).email as string;
    expect(
      (await log(prospectId, { outcome: "do_not_contact", firstTouchQueueId: id })).status,
    ).toBe(200);
    expect(row(id)).toMatchObject({ status: "rejected", decision_reason: "other" });
    expect(row(id).notes).toMatch(/^do not contact: they asked on the first call/);
    // What every send reads before it dispatches.
    expect(ledger().contactSuppressionFor(email)).toMatchObject({ kind: "unsubscribe" });
    expect((await calls()).first).toEqual([]);

    const later = queued({ email, phone: undefined });
    await approve(later);
    expect(await drain()).toMatchObject({ sent: 0 });
    expect(h.sent).toEqual([]);
    expect(row(later).status).not.toBe("sent");
  });
});

describe("the offer before any cadence", () => {
  const offerOf = async (prospectId: number) => {
    const res = callOfferRoute(
      new Request(`http://127.0.0.1:3030/api/prospects/${prospectId}/call-offer?play=${PLAY}`),
      { id: String(prospectId) },
    );
    return ((await res.json()) as { offer: Record<string, unknown> | null }).offer;
  };
  const brief = async (prospectId: number) => {
    const res = await callBriefRoute(post("calls/brief", { prospectId, playName: PLAY }));
    expect(res.status).toBe(200);
    return (await res.json()) as {
      brief: { contextKey: string; offerSnapshot?: { key: string; offer: string } };
      offer?: { at: string; queueId: number | null };
    };
  };

  it("the brief says where the offer is kept, and a switch through the queue route rewrites it", async () => {
    const { id, prospectId } = await firstCall();
    expect(await offerOf(prospectId)).toMatchObject({
      at: "queue",
      queueId: id,
      playName: PLAY,
      fixed: false,
      offer: { offer: OFFERS[0]!.offer },
      candidates: [{ active: true }, { offer: OFFERS[1]!.offer, active: false }],
    });
    const before = await brief(prospectId);
    expect(before.offer).toMatchObject({ at: "queue", queueId: id });
    expect(before.brief.offerSnapshot!.offer).toBe(OFFERS[0]!.offer);

    const picked = await queueOfferRoute(post(`queue/${id}/offer`, { select: 1 }), {
      id: String(id),
    });
    expect(picked.status).toBe(200);
    // The row stays an approved first call; only its offer moved.
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
    expect(await offerOf(prospectId)).toMatchObject({
      offer: { offer: OFFERS[1]!.offer },
      candidates: [{ active: false }, { active: true }],
    });
    const after = await brief(prospectId);
    expect(after.brief.contextKey).not.toBe(before.brief.contextKey);
    expect(after.brief.offerSnapshot!.offer).toBe(OFFERS[1]!.offer);

    // The call keeps the offer it was made with.
    const call = recordCall(prospectId, {
      outcome: "not_now",
      playName: PLAY,
      offerKey: after.brief.offerSnapshot!.key,
    });
    expect(call.offer).toEqual({
      key: after.brief.offerSnapshot!.key,
      offer: OFFERS[1]!.offer,
    });
  });

  it("after a conversation closed the row, the offer is still served, read-only", async () => {
    const { id, prospectId } = await firstCall();
    expect((await log(prospectId, { outcome: "interested", firstTouchQueueId: id })).status).toBe(
      200,
    );
    expect(row(id).status).toBe("sent");
    // The second call's brief restates the same offer, and says where it is kept.
    const second = await brief(prospectId);
    expect(second.brief.offerSnapshot!.offer).toBe(OFFERS[0]!.offer);
    expect(second.offer).toMatchObject({ at: "queue", queueId: id });
    expect(await offerOf(prospectId)).toMatchObject({
      at: "queue",
      queueId: id,
      fixed: true,
      closed: true,
      offer: { offer: OFFERS[0]!.offer },
    });
    // The queue's offer route changes only a pending or approved row.
    const refused = await queueOfferRoute(post(`queue/${id}/offer`, { select: 1 }), {
      id: String(id),
    });
    expect(refused.status).toBe(409);
    expect(JSON.parse(row(id).payload_json).offer.offer).toBe(OFFERS[0]!.offer);
  });

  it("answers no offer for an unknown prospect or one with nothing queued", async () => {
    const res = callOfferRoute(
      new Request("http://127.0.0.1:3030/api/prospects/99999/call-offer"),
      {
        id: "99999",
      },
    );
    expect(res.status).toBe(404);
    const bare = ledger().upsertProspect({
      name: "Lee Park",
      email: "lee@enterprise-corp.example",
    });
    expect(await offerOf(bare)).toBeNull();
  });
});

/** Let a background phone lookup take its turn. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("calls.firstTouch as the workspace default", () => {
  const lookUp = async (id: number) => {
    const res = await findQueuePhoneRoute(post(`queue/${id}/find-phone`, { force: true }), {
      id: String(id),
    });
    expect(res.status).toBe(202);
    for (let i = 0; i < 5; i++) await settle();
  };

  it("an approved row that gets a phone becomes a first call, once", async () => {
    h.cfg = { ...BASE, calls: { enabled: true, firstTouch: "call" } };
    h.findPhone.mockResolvedValue({ phone: PHONE, lookup: "found", receiptId: 1, cost: 0 });
    const id = queued({ phone: undefined });
    await approve(id);
    expect(row(id)).toMatchObject({ channel: "email", prospect_id: null });
    await lookUp(id);
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
    const prospectId = row(id).prospect_id!;
    expect((await calls()).first).toMatchObject([{ prospectId, queueId: id, phone: PHONE }]);

    // The first call reached nobody: the row is an email row from now on,
    // whatever number is found for it later.
    await log(prospectId, { outcome: "voicemail", firstTouchQueueId: id });
    expect(row(id)).toMatchObject({ status: "pending", channel: "email" });
    await approve(id);
    h.findPhone.mockResolvedValue({
      phone: "+15126531199",
      lookup: "found",
      receiptId: 2,
      cost: 0,
    });
    await lookUp(id);
    expect(JSON.parse(row(id).payload_json).phone).toBe("+15126531199");
    expect(row(id)).toMatchObject({ status: "approved", channel: "email" });
  });

  it("without it, a phone found for an approved row changes nothing and the intro is drained as before", async () => {
    h.findPhone.mockResolvedValue({ phone: PHONE, lookup: "found", receiptId: 1, cost: 0 });
    const id = queued({ phone: undefined });
    await approve(id);
    await lookUp(id);
    expect(row(id)).toMatchObject({ status: "approved", channel: "email", prospect_id: null });
    expect((await calls()).first).toEqual([]);
    expect(await drain()).toMatchObject({ drained: 1, sent: 1, errors: [] });
    expect(row(id).status).toBe("sent");
    expect(h.sent).toHaveLength(1);
  });
});

describe("review fixes", () => {
  it("a row with only a founder's address can go back from call to email", async () => {
    const id = queued({ email: undefined, founderEmail: "jamie@enterprise-corp.example" });
    expect((await toCall(id)).status).toBe(200);
    const back = await setQueueChannelRoute(post(`queue/${id}/channel`, { channel: "email" }), {
      id: String(id),
    });
    expect(back.status).toBe(200);
    expect(row(id).channel).toBe("email");
    // A phone is still what a call needs.
    const noPhone = queued({
      email: undefined,
      founderEmail: "sam@enterprise-corp.example",
      phone: undefined,
    });
    expect((await toCall(noPhone)).status).toBe(400);
  });

  it("a run holds each row's send claim: the row cannot be moved to a call while it is emailed", async () => {
    const id = queued();
    await approve(id);
    const moves: string[] = [];
    h.duringDraft = () => moves.push(ledger().setQueueChannel(id, "call"));
    const events = await run([id]);
    expect(moves.length).toBeGreaterThan(0);
    expect(new Set(moves)).toEqual(new Set(["busy"]));
    expect(events.some((e) => e["kind"] === "send")).toBe(true);
    expect(row(id)).toMatchObject({ status: "sent", channel: "email", send_started_at: null });
    expect(h.sent).toHaveLength(1);
  });

  it("a run leaves out a row it cannot claim, and releases its claims", async () => {
    const pending = queued();
    const held = queued();
    await approve(held);
    h.duringDraft = () => {
      throw new Error("model down");
    };
    const events = await run([pending, held]);
    const dropped = events.find((e) => e["kind"] === "verify") as {
      dropped: Array<{ reason: string }>;
    };
    expect(dropped.dropped.map((d) => d.reason)).toEqual(["not approved, or being sent elsewhere"]);
    expect(h.sent).toEqual([]);
    expect(row(pending)).toMatchObject({ status: "pending", send_started_at: null });
    // The row whose draft failed is unsent, and its claim is released.
    expect(row(held)).toMatchObject({ status: "approved", send_started_at: null });
  });

  it("the Run page's list leaves call rows out before its page is cut", async () => {
    const call = (await firstCall()).id;
    const email = queued();
    await approve(email);
    const list = async (query: string) => {
      const res = await listQueueRoute(
        new Request(`http://127.0.0.1:3030/api/queue?status=approved&play=${PLAY}&${query}`),
      );
      return (await res.json()) as { rows: Array<{ id: number }>; total?: number };
    };
    // The call row is the first approved row listed, the email row the second.
    expect((await list("limit=1")).rows.map((r) => r.id)).toEqual([call]);
    const forRun = await list("forRun=1&limit=1");
    expect(forRun.rows.map((r) => r.id)).toEqual([email]);
    expect(forRun.total).toBe(1);
    expect((await list(`forRun=1&ids=${call},${email}`)).rows.map((r) => r.id)).toEqual([email]);
  });

  it("a call row that names nobody is not approved, alone or in a batch, nor moved to call once approved", async () => {
    const nobody = { name: undefined, email: undefined, linkedinUrl: undefined };
    const id = queued(nobody);
    await toCall(id);
    const res = await approve(id);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("names no person to call");
    expect(row(id)).toMatchObject({ status: "pending", channel: "call", prospect_id: null });

    const named = queued();
    await toCall(named);
    const bulk = await approveAllRoute(
      post("queue/approve-all", { play: PLAY, queueRevision: ledger().queueRevision() }),
    );
    expect(await bulk.json()).toMatchObject({ approved: 1, notApproved: { count: 1 } });
    expect(row(id)).toMatchObject({ status: "pending", prospect_id: null });
    expect(row(named).status).toBe("approved");
    expect(row(named).prospect_id).not.toBeNull();

    const approvedEmail = queued(nobody);
    ledger().setQueueStatus({ id: approvedEmail, status: "approved" });
    const moved = await toCall(approvedEmail);
    expect(moved.status).toBe(400);
    expect(row(approvedEmail)).toMatchObject({ status: "approved", channel: "email" });
  });

  it("an approval is undone when its prospect cannot be linked", async () => {
    const id = queued();
    await toCall(id);
    const link = vi.spyOn(ledger(), "linkFirstCallProspect").mockImplementation(() => {
      throw new Error("disk full");
    });
    await expect(approve(id)).rejects.toThrow("disk full");
    expect(row(id)).toMatchObject({ status: "pending", prospect_id: null });
    const bulk = approveAllRoute(
      post("queue/approve-all", { play: PLAY, queueRevision: ledger().queueRevision() }),
    );
    await expect(bulk).rejects.toThrow("disk full");
    expect(row(id).status).toBe("pending");
    link.mockRestore();
    expect((await approve(id)).status).toBe(200);
    expect(row(id).prospect_id).not.toBeNull();
  });

  it("the log and start routes refuse a first-touch row id that is not one", async () => {
    const { prospectId } = await firstCall();
    for (const firstTouchQueueId of ["7", 0, 1.5, {}]) {
      const res = await log(prospectId, { outcome: "no_answer", firstTouchQueueId });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "firstTouchQueueId must be a queue row id" });
    }
    expect(ledger().listCallsForProspect(prospectId)).toEqual([]);
  });

  it("the log route refuses a call from a first-call row that names another play", async () => {
    const { id, prospectId } = await firstCall();
    const res = await log(prospectId, {
      outcome: "interested",
      firstTouchQueueId: id,
      playName: "another-play",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: `This call was opened from their ${PLAY} row: it belongs to that play, not another-play.`,
    });
    expect(ledger().listCallsForProspect(prospectId)).toEqual([]);
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
    const own = await log(prospectId, {
      outcome: "interested",
      firstTouchQueueId: id,
      playName: PLAY,
    });
    expect(own.status).toBe(200);
    expect(row(id)).toMatchObject({ status: "sent", channel: "call" });
  });

  it("a save sent again answers that its row was not linked, as the first answer did", async () => {
    const { id, prospectId } = await firstCall();
    await log(prospectId, { outcome: "voicemail", firstTouchQueueId: id });
    const save = { outcome: "interested", firstTouchQueueId: id, clientKey: "retry-key-1" };
    const answers: Array<{ call: { id: number; notice?: string } }> = [];
    for (let i = 0; i < 2; i++)
      answers.push((await (await log(prospectId, save)).json()) as (typeof answers)[number]);
    expect(answers[0]!.call.notice).toMatch(/^This call was not linked to their queue row/);
    expect(answers[1]!.call).toMatchObject(answers[0]!.call);
    expect(ledger().listCallsForProspect(prospectId)).toHaveLength(2);
    expect(row(id)).toMatchObject({ status: "pending", channel: "email" });
  });

  it("correcting an earlier call leaves a row that was approved for a call again; the latest call closes it", async () => {
    const { id, prospectId } = await firstCall();
    type Saved = { call: { id: number; notice?: string } };
    const one = (await (
      await log(prospectId, { outcome: "voicemail", firstTouchQueueId: id })
    ).json()) as Saved;
    expect(row(id)).toMatchObject({ status: "pending", channel: "email" });
    // Back on Call and approved again, then rung again from the row.
    expect((await toCall(id)).status).toBe(200);
    expect((await approve(id)).status).toBe(200);
    const two = (await (
      await log(prospectId, { outcome: "no_answer", firstTouchQueueId: id })
    ).json()) as Saved;
    const before = row(id);
    const fixed = (await (
      await log(prospectId, { outcome: "interested", callId: one.call.id })
    ).json()) as Saved;
    expect(fixed.call.notice).toMatch(/moved on to a later first-call attempt/);
    expect(row(id)).toEqual(before);
    const latest = (await (
      await log(prospectId, { outcome: "interested", callId: two.call.id })
    ).json()) as Saved;
    expect(latest.call).not.toHaveProperty("notice");
    expect(row(id)).toMatchObject({ status: "sent", channel: "call" });
    expect(await drain()).toMatchObject({ drained: 0, sent: 0 });
    expect(h.sent).toEqual([]);
  });

  it("a missed call corrected to a conversation never takes a row a send holds, and never promises to", async () => {
    const { id, prospectId } = await firstCall();
    const missed = (await (
      await log(prospectId, { outcome: "voicemail", firstTouchQueueId: id })
    ).json()) as { call: { id: number } };
    await regenerateDraftRoute(post(`queue/${id}/regenerate`), { id: String(id) });
    await approve(id);
    ledger().claimQueueSendingMarker({ id, startedAtIso: "2026-12-24T10:00:00.000Z" });
    const res = await log(prospectId, { outcome: "interested", callId: missed.call.id });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as { call: { notice: string; outcome: string } };
    expect(saved.call.outcome).toBe("interested");
    expect(saved.call.notice).toMatch(
      /is being sent, or was already sent, and could not be stopped/,
    );
    expect(saved.call.notice).not.toMatch(/will not go out/);
    expect(row(id)).toMatchObject({
      status: "approved",
      channel: "email",
      send_started_at: "2026-12-24T10:00:00.000Z",
    });
    expect(row(id).last_draft_json).not.toBeNull();
    // The same save again (its answer was lost): the same warning, and the row as it was.
    const held = row(id);
    const again = await log(prospectId, { outcome: "interested", callId: missed.call.id });
    expect(((await again.json()) as typeof saved).call.notice).toBe(saved.call.notice);
    expect(row(id)).toEqual(held);
    // The send that holds the row goes on as it would have: nothing here stops or closes it.
    ledger().clearQueueSendingMarker(id);
    expect(await drain()).toMatchObject({ sent: 1, errors: [] });
    expect(row(id)).toMatchObject({ status: "sent", channel: "email" });
  });
});
