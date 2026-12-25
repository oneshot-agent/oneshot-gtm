import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../../../packages/core/src/ledger.ts";
import { offerSnapshotRef } from "../../../packages/core/src/ledger-calls.ts";

// The dialler's routes on a real in-memory ledger, the Setup merge of
// `calls`, and the cadence routes on a call step. Nothing paid: a brief is
// either cached first or comes from a mocked preview.

let ledger: Ledger;
let cfg: Record<string, unknown> = {};
const previewMock = vi.fn();

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return { ...actual, getLedger: () => ledger, loadConfig: () => cfg, logEvent: () => {} };
});
vi.mock("@oneshot-gtm/plays", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
  return { ...actual, previewCadenceStep: (input: unknown) => previewMock(input) };
});

const { getCallRoute, listCallsRoute, callBriefRoute, logCallRoute, prospectCallsRoute } =
  await import("../src/api/calls.ts");
const { previewCadenceStepRoute, sendCadenceStepRoute } = await import("../src/api/cadences.ts");
const { mergeCalls, SetupValidationError } = await import("../src/api/setup.ts");

const BRIEF = {
  opener: "Hi Dana",
  offer: "We fix renewals.",
  questions: ["How?"],
  objections: [],
  voicemail: "Hi Dana, I'll email.",
  gatekeeper: null,
};

/** A cadence's stored offer, as `enrollCadence` takes it. */
const storedOffer = (text: string) => ({
  offer: { offer: text, steps: "a list in a week", return: "renewals on time", evidence: [] },
  candidates: [],
  origin: "derived" as const,
});

function post(path: string, body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    // On the host machine: the install's local owner.
    headers: { host: "localhost", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(() => {
  ledger = new Ledger(":memory:");
  cfg = { calls: { enabled: true }, cadenceOverrides: null, directMailMotions: {}, timezone: null };
  previewMock.mockReset();
});
afterEach(() => ledger.close());

describe("GET /api/calls", () => {
  it("answers enabled:false with empty lists when calls are off", async () => {
    cfg = {};
    const res = await listCallsRoute(new Request("http://localhost/api/calls"));
    expect(await res.json()).toEqual({
      enabled: false,
      dialMode: "tel",
      window: { start: "09:00", end: "17:00", weekdays: true },
      due: [],
      list: [],
    });
  });

  it("lists people with a number", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: "+15126531187" });
    const body = await (await listCallsRoute(new Request("http://localhost/api/calls"))).json();
    expect(body.list.map((r: { prospectId: number }) => r.prospectId)).toEqual([id]);
  });

  it("filters by ?role= and ?size=, and refuses an unknown value", async () => {
    const coo = ledger.upsertProspect({
      name: "Dana",
      email: "d@a.test",
      title: "COO",
      phone: "+15126531187",
    });
    ledger.upsertProspect({ name: "Lee", email: "l@b.test", title: "CEO", phone: "+15126531188" });
    const ids = async (qs: string) =>
      (
        await (await listCallsRoute(new Request(`http://localhost/api/calls?${qs}`))).json()
      ).list.map((r: { prospectId: number }) => r.prospectId);
    expect(await ids("role=operations")).toEqual([coo]);
    expect(await ids("role=operations&size=staff:1-50")).toEqual([]);
    expect(await ids("size=unknown")).toHaveLength(2);
    for (const [qs, error] of [
      ["role=boss", "unknown role filter: boss"],
      ["size=huge", "unknown size filter: huge"],
    ]) {
      const res = await listCallsRoute(new Request(`http://localhost/api/calls?${qs}`));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
    }
  });
});

describe("POST /api/prospects/:id/call", () => {
  it("validates the body", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    expect((await logCallRoute(post(`/x`, { outcome: "maybe" }), { id: String(id) })).status).toBe(
      400,
    );
    expect(
      (
        await logCallRoute(post(`/x`, { outcome: "no_answer", durationSec: -1 }), {
          id: String(id),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await logCallRoute(post(`/x`, { outcome: "not_now", holdUntil: "soon" }), {
          id: String(id),
        })
      ).status,
    ).toBe(400);
    expect((await logCallRoute(post(`/x`, { outcome: "no_answer" }), { id: "999" })).status).toBe(
      404,
    );
  });

  it("logs the call and lists it on the prospect, newest first", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: "+15126531187" });
    const first = await logCallRoute(post(`/x`, { outcome: "no_answer" }), { id: String(id) });
    expect(first.status).toBe(200);
    expect((await first.json()).call).toMatchObject({ outcome: "no_answer", provider: "tel" });
    await logCallRoute(post(`/x`, { outcome: "voicemail", note: "left one", durationSec: 25 }), {
      id: String(id),
    });
    const list = await prospectCallsRoute(new Request("http://localhost/x"), {
      id: String(id),
    }).json();
    expect(list.calls.map((c: { outcome: string }) => c.outcome).toSorted()).toEqual([
      "no_answer",
      "voicemail",
    ]);
  });

  it("refuses to change a call logged do-not-contact (409) and checks the number dialled", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: "+15126531187" });
    const params = { id: String(id) };
    expect(
      (await logCallRoute(post(`/x`, { outcome: "no_answer", phone: 15126531187 }), params)).status,
    ).toBe(400);
    const res = await logCallRoute(
      post(`/x`, { outcome: "do_not_contact", phone: "(512) 653-1187" }),
      params,
    );
    const { call } = await res.json();
    const change = await logCallRoute(
      post(`/x`, { outcome: "interested", callId: call.id }),
      params,
    );
    expect(change.status).toBe(409);
    expect(ledger.getCall(call.id)!.outcome).toBe("do_not_contact");
  });

  it("refuses a number that does not parse and keeps the stored one", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: "+15126531187" });
    const res = await logCallRoute(post(`/x`, { outcome: "wrong_number", phone: "call me" }), {
      id: String(id),
    });
    expect(res.status).toBe(400);
    expect(ledger.getProspectById(id)!.phone).toBe("+15126531187");
    expect(ledger.listCallsForProspect(id)).toEqual([]);
  });

  it("writes one call for a save retried with its key, and checks the key and step", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: "+15126531187" });
    const params = { id: String(id) };
    const save = { outcome: "voicemail", clientKey: "save-0123456789abcdef" };
    expect((await logCallRoute(post(`/x`, save), params)).status).toBe(200);
    expect((await logCallRoute(post(`/x`, save), params)).status).toBe(200);
    expect(ledger.listCallsForProspect(id)).toHaveLength(1);
    expect(
      (await logCallRoute(post(`/x`, { outcome: "voicemail", clientKey: "bad key" }), params))
        .status,
    ).toBe(400);
    expect(
      (await logCallRoute(post(`/x`, { outcome: "voicemail", currentStep: -1 }), params)).status,
    ).toBe(400);
  });
});

describe("POST /api/prospects/:id/call: the offer and the confirmed notes", () => {
  const log = async (id: number, body: Record<string, unknown>) => {
    const res = await logCallRoute(post("/x", body), { id: String(id) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const keyOf = (text: string) => ledger.offerVersionKey(storedOffer(text).offer)!;

  it("validates the offer key and each confirmed note", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    for (const bad of [
      { offerKey: "not-a-key" },
      { offerKey: 7 },
      { offerRef: "0123456789ABCDEF" },
      { offerRef: 7 },
      { objection: 7 },
      { currentProcess: ["x"] },
      { nextStep: "x".repeat(1001) },
      { suggestedNotes: "objection" },
      { suggestedNotes: ["objection", "note"] },
      { noOffer: "yes" },
      { noOffer: true, offerKey: "0123456789abcdef" },
      { noOffer: true, offerRef: "0123456789abcdef" },
      { offerUnrecorded: "yes" },
      { offerUnrecorded: true, offerKey: "0123456789abcdef" },
      { offerUnrecorded: true, noOffer: true },
      { noteSuggested: "yes" },
      { read: ["objection"] },
      { read: { outcome: "maybe" } },
      { read: { objection: 7 } },
      { read: { note: 7 } },
      { read: { commitments: "Send terms" } },
      { read: { holdUntil: 7 } },
      { read: { hold: "x" } },
    ])
      expect((await log(id, { outcome: "interested", ...bad })).status).toBe(400);
    expect(ledger.listCallsForProspect(id)).toEqual([]);
    expect((await log(id, { outcome: "interested", nextStep: "x".repeat(1000) })).status).toBe(200);
  });

  it("returns the offer the call was made with: the shown brief's, else the current one", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    ledger.enrollCadence({
      prospectId: id,
      playName: "p",
      nextDueAt: "2026-11-20T10:00:00Z",
      offer: storedOffer("Cut one vendor"),
    });
    // The brief on screen was written from an earlier offer.
    const kept = {
      key: keyOf("Audit your renewals"),
      ...storedOffer("Audit your renewals").offer,
    };
    const shown = { ...kept, ref: offerSnapshotRef(kept) };
    ledger.saveCallBrief({
      prospectId: id,
      playName: "p",
      brief: { ...BRIEF, offerSnapshot: shown },
    });
    const body = { outcome: "no_answer", playName: "p" };
    const matching = await log(id, { ...body, offerKey: shown.key });
    expect(matching.body.call.offer).toEqual({ key: shown.key, offer: "Audit your renewals" });
    const current = { key: keyOf("Cut one vendor"), offer: "Cut one vendor" };
    // A brief nothing kept: the current offer, said to be only that.
    expect(
      (await log(id, { ...body, offerRef: "e".repeat(16), offerKey: "f".repeat(16) })).body.call
        .offer,
    ).toEqual({ ...current, unverified: true });
    // No brief named at all: the same.
    expect((await log(id, body)).body.call.offer).toEqual({ ...current, unverified: true });
    // The ref names one brief among those shown, whatever the key says.
    const earlier = { ...kept, evidence: ["31 vendors"] };
    const earlierShown = { ...earlier, ref: offerSnapshotRef(earlier) };
    ledger.recordOfferShown({ prospectId: id, playName: "p", offer: earlierShown });
    const byRef = await log(id, { ...body, offerRef: earlierShown.ref, offerKey: shown.key });
    expect(ledger.getCallOffer(byRef.body.call.id)).toEqual(earlierShown);
    // A later switch leaves every logged call as it was.
    ledger.setCadenceOffer({ prospectId: id, playName: "p", offer: storedOffer("Third").offer });
    const list = await (
      await prospectCallsRoute(new Request("http://localhost/x"), { id: String(id) })
    ).json();
    expect(list.calls.map((c: { offer: { offer: string } }) => c.offer.offer)).toEqual([
      "Audit your renewals",
      "Cut one vendor",
      "Cut one vendor",
      "Audit your renewals",
    ]);
    const bare = ledger.upsertProspect({ name: "Lee", email: "l@b.test" });
    expect((await log(bare, { outcome: "no_answer" })).body.call).not.toHaveProperty("offer");
  });

  it("saves the confirmed notes trimmed and returns them on the call and in the history", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    const { status, body } = await log(id, {
      outcome: "not_now",
      objection: "  Budget is frozen ",
      currentProcess: "A shared spreadsheet",
      nextStep: " ",
    });
    expect(status).toBe(200);
    const notes = { objection: "Budget is frozen", currentProcess: "A shared spreadsheet" };
    expect(body.call).toMatchObject(notes);
    expect(body.call).not.toHaveProperty("nextStep");
    const list = await (
      await prospectCallsRoute(new Request("http://localhost/x"), { id: String(id) })
    ).json();
    expect(list.calls).toMatchObject([notes]);
    // A missed call carries none, whatever the request says.
    const missed = await log(id, { outcome: "voicemail", objection: "Too busy" });
    expect(missed.body.call).not.toHaveProperty("objection");
  });

  it("a later save clears a note sent null or blank, and keeps one it leaves out", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    const first = await log(id, {
      outcome: "not_now",
      objection: "Budget is frozen",
      currentProcess: "A shared spreadsheet",
      nextStep: "Call again in March",
    });
    const callId = first.body.call.id as number;
    const clear = { outcome: "not_now", callId, objection: null, currentProcess: "  " };
    // A page that never read those notes is told to reload, and nothing is cleared.
    const unread = await log(id, clear);
    expect(unread.status).toBe(409);
    expect(unread.body).toEqual({
      error: "this call has saved notes this page has not loaded; reload the page and save again",
      code: "call_read_required",
    });
    expect((await log(id, { outcome: "no_answer", callId })).body.code).toBe("call_read_required");
    expect(ledger.getCall(callId)).toMatchObject({
      outcome: "not_now",
      objection: "Budget is frozen",
    });
    const again = await log(id, {
      ...clear,
      read: { objection: "Budget is frozen", currentProcess: "A shared spreadsheet" },
    });
    expect(again.status).toBe(200);
    expect(again.body.call).toMatchObject({ nextStep: "Call again in March" });
    expect(again.body.call).not.toHaveProperty("objection");
    expect(again.body.call).not.toHaveProperty("currentProcess");
  });

  it("keeps no offer when the brief read had none, and refuses a save over a changed call", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    ledger.enrollCadence({
      prospectId: id,
      playName: "p",
      nextDueAt: "2026-11-20T10:00:00Z",
      offer: storedOffer("Cut one vendor"),
    });
    const first = await log(id, { outcome: "interested", playName: "p", noOffer: true });
    expect(first.status).toBe(200);
    expect(first.body.call).not.toHaveProperty("offer");
    const older = await log(id, { outcome: "no_answer", playName: "p", offerUnrecorded: true });
    expect(older.body.call.offer).toMatchObject({ offer: "Cut one vendor", unverified: true });
    const callId = first.body.call.id as number;
    await log(id, { outcome: "interested", callId, objection: "Timing" });
    // A panel that read the call before that change.
    const stale = await log(id, {
      outcome: "interested",
      callId,
      objection: "Price",
      read: { outcome: "interested", objection: null },
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({
      error: "this call was changed elsewhere; reload it and save again",
      code: "call_changed",
    });
    expect(ledger.getCall(callId)!.objection).toBe("Timing");
    const reread = await log(id, {
      outcome: "interested",
      callId,
      objection: "Price",
      read: { outcome: "interested", objection: "Timing" },
    });
    expect(reread.body.call.objection).toBe("Price");
    // The free-text note is under the same check once the save says what it read of it.
    const note = { outcome: "interested", callId, note: "Mine" };
    expect((await log(id, { ...note, note: "Theirs" })).body.call.note).toBe("Theirs");
    const staleNote = await log(id, { ...note, read: { note: null } });
    expect(staleNote.status).toBe(409);
    expect(staleNote.body.code).toBe("call_changed");
    expect(ledger.getCall(callId)!.note).toBe("Theirs");
    expect((await log(id, { ...note, read: { note: "Theirs" } })).body.call.note).toBe("Mine");
  });

  it("a not-now save and the call's own read both carry the hold it left", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    ledger.enrollCadence({ prospectId: id, playName: "p", nextDueAt: new Date().toISOString() });
    const day = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const saved = await log(id, { outcome: "not_now", playName: "p", holdUntil: day });
    expect(saved.body.call.holdUntil).toBe(`${day}T00:00:00.000Z`);
    const read = await getCallRoute(post("/x"), { id: String(saved.body.call.id) });
    expect(((await read.json()) as { holdUntil?: string }).holdUntil).toBe(`${day}T00:00:00.000Z`);
    // Sent again, the same date passes; another date over a hold it did not read is refused.
    const stale = await log(id, {
      outcome: "not_now",
      callId: saved.body.call.id,
      holdUntil: day,
      read: { holdUntil: null },
    });
    expect(stale.status).toBe(200);
    const later = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
    const refused = await log(id, {
      outcome: "not_now",
      callId: saved.body.call.id,
      holdUntil: later,
      read: { holdUntil: null },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("call_changed");
  });

  it("does not write a suggested note once the call's recording was deleted", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    const callId = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-18T10:00:00Z",
      provider: "oneshot",
      callRef: "CA1",
      status: "ended",
    });
    ledger.markRecordingDiscard(callId);
    const { status, body } = await log(id, {
      outcome: "interested",
      callId,
      objection: "Read off the transcript",
      nextStep: "Typed by the member",
      suggestedNotes: ["objection", "objection"],
    });
    expect(status).toBe(200);
    expect(body.call).toMatchObject({ nextStep: "Typed by the member" });
    expect(body.call).not.toHaveProperty("objection");
  });
});

describe("POST /api/calls/brief", () => {
  it("refuses while calls are off, needs a prospect, and returns the cached brief unpaid", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    cfg = {};
    expect((await callBriefRoute(post("/api/calls/brief", { prospectId: id }))).status).toBe(409);
    cfg = { calls: { enabled: true } };
    expect((await callBriefRoute(post("/api/calls/brief", {}))).status).toBe(400);
    expect(
      (await callBriefRoute(post("/api/calls/brief", { prospectId: id, technique: "bogus" })))
        .status,
    ).toBe(400);
    expect((await callBriefRoute(post("/api/calls/brief", { prospectId: 999 }))).status).toBe(404);
    ledger.saveCallBrief({ prospectId: id, playName: null, brief: BRIEF });
    const res = await callBriefRoute(post("/api/calls/brief", { prospectId: id }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ brief: BRIEF });
  });
});

describe("cadence routes on a call step", () => {
  it("the preview carries the brief", async () => {
    previewMock.mockResolvedValue({
      subject: "Call brief",
      body: "Opener: Hi Dana",
      flags: [],
      draftedAt: "now",
      stepLabel: "Call",
      isBreakup: false,
      payload: { kind: "call", toPhone: "+15126531187", brief: BRIEF },
    });
    const res = await previewCadenceStepRoute(post("/api/cadences/7/preview-next?play=p"), {
      id: "7",
    });
    expect(await res.json()).toMatchObject({ kind: "call", brief: BRIEF, toPhone: "+15126531187" });
  });

  it("send-next refuses a stored call brief with a 409", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test" });
    ledger.enrollCadence({ prospectId: id, playName: "p", nextDueAt: new Date().toISOString() });
    ledger.setCadenceDraft({
      prospectId: id,
      playName: "p",
      draft: {
        subject: "Call brief",
        body: "b",
        flags: [],
        payload: { kind: "call", toPhone: "", brief: BRIEF },
      },
    });
    const res = await sendCadenceStepRoute(post(`/api/cadences/${id}/send-next?play=p`), {
      id: String(id),
    });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("A call step is logged from the Calls page");
  });
});

describe("mergeCalls", () => {
  const bridge = {
    provider: "oneshot" as const,
    maxMinutes: 15,
  };

  it("keeps the stored object, including a bridge, when untouched or partly changed", () => {
    const current = { enabled: false, bridge };
    expect(mergeCalls(undefined, current)).toBe(current);
    expect(
      mergeCalls(
        {
          enabled: true,
          cadenceStep: { position: 3, delayDays: 5, holdDays: 3 },
          window: { start: "09:30", end: "16:00", weekdays: true },
        },
        current,
      ),
    ).toEqual({
      enabled: true,
      bridge,
      cadenceStep: { position: 3, delayDays: 5, holdDays: 3 },
      window: { start: "09:30", end: "16:00", weekdays: true },
    });
    expect(mergeCalls({ cadenceStep: null }, { enabled: true })).toEqual({
      enabled: true,
      cadenceStep: null,
    });
    // A change to one bridge setting retains the other.
    expect(
      mergeCalls({ maxMinutes: 60 }, { ...current, bridge: { ...bridge, record: false } }),
    ).toEqual({
      enabled: false,
      bridge: { provider: "oneshot", maxMinutes: 60, record: false },
    });
    expect(() => mergeCalls({ maxMinutes: 5 }, { enabled: true, bridge: null })).toThrow(
      SetupValidationError,
    );
    expect(mergeCalls({ record: false }, current)).toEqual({
      enabled: false,
      bridge: { ...bridge, record: false },
    });
    expect(mergeCalls({ record: "always" }, { enabled: true })).toEqual({
      enabled: true,
      bridge: { provider: "oneshot", record: "always" },
    });
    // The legacy true is read the safe way: ask first.
    expect(mergeCalls({ record: true }, { enabled: true })).toEqual({
      enabled: true,
      bridge: { provider: "oneshot", record: "ask" },
    });
    expect(() => mergeCalls({ record: true }, { enabled: true, bridge: null })).toThrow(
      SetupValidationError,
    );
  });

  it.each([
    [{ enabled: "yes" }],
    [{ cadenceStep: { position: 1, delayDays: 2 } }],
    [{ cadenceStep: { position: 3, delayDays: -1 } }],
    [{ cadenceStep: { position: 3, delayDays: 2, holdDays: 0 } }],
    [{ cadenceStep: { position: 3, delayDays: 366 } }],
    [{ cadenceStep: { position: 3, delayDays: 2, holdDays: 1e9 } }],
    [{ window: { start: "17:00", end: "09:00" } }],
    [{ window: { start: "9am", end: "5pm" } }],
    [{ record: "no" }],
    [{ maxMinutes: 0 }],
    [{ maxMinutes: 2.5 }],
    [{ maxMinutes: 61 }],
    [{ maxMinutes: "5" }],
  ])("refuses %j", (incoming) => {
    expect(() => mergeCalls(incoming as never, undefined)).toThrow(SetupValidationError);
  });

  it("keeps the first touch it is given, and refuses anything but email or call", () => {
    const current = { enabled: true };
    expect(mergeCalls({ firstTouch: "call" }, current)).toEqual({
      enabled: true,
      firstTouch: "call",
    });
    // A save that names no first touch leaves the stored one.
    expect(mergeCalls({ enabled: false }, { enabled: true, firstTouch: "call" })).toEqual({
      enabled: false,
      firstTouch: "call",
    });
    expect(mergeCalls({ firstTouch: "email" }, { enabled: true, firstTouch: "call" })).toEqual({
      enabled: true,
      firstTouch: "email",
    });
    for (const bad of ["sms", true, null]) {
      expect(() => mergeCalls({ firstTouch: bad } as never, current)).toThrow(
        "calls.firstTouch must be email or call",
      );
    }
  });
});
