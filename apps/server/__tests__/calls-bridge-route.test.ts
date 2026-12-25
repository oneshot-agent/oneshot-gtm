import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../../../packages/core/src/ledger.ts";
import { getSharedDb, type BridgeCallState, type CallBridge } from "@oneshot-gtm/core";

// Drive the real routes, member checks, ledger and call workflow with an in-memory OneShot bridge.

let ledger: Ledger;
let cfg: Record<string, unknown> = {};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    loadConfig: () => cfg,
    logEvent: () => {},
    callBridgeFromEnv: () => (walletReady ? bridge : null),
  };
});

const routes = await import("../src/api/calls.ts");
const { settleBridgedCallWork } = await import("@oneshot-gtm/plays");

const WALLET = "test-wallet";
const MEMBER = "+14155550111";
const PROSPECT = "+15126531187";

function fakeBridge() {
  let state: BridgeCallState = {
    status: "ringing_founder",
    answered: "human",
    answerPending: false,
    prospectAnswered: false,
    durationSec: null,
    record: "ask",
  };
  return {
    wallet: vi.fn(async () => WALLET),
    verifyCallerId: vi.fn(async () => ({ validationCode: "246810", callerId: "caller-1" })),
    isVerified: vi.fn(async () => false),
    removeCallerId: vi.fn(async () => {}),
    start: vi.fn(async () => ({ callId: "CA1" })),
    connect: vi.fn(async () => {
      state = { ...state, status: "ringing_prospect" };
    }),
    hangUp: vi.fn(async () => {
      state = { ...state, status: "ended" };
    }),
    setRecordingPaused: vi.fn(async () => {}),
    status: vi.fn(async () => state),
    transcript: vi.fn(async () => ({ status: "pending" as const })),
    deleteRecording: vi.fn(async () => true),
  } satisfies CallBridge;
}
let bridge: ReturnType<typeof fakeBridge>;
let walletReady = false;

function expectNoActions() {
  for (const [name, method] of Object.entries(bridge)) {
    if (name !== "wallet") expect(method, name).not.toHaveBeenCalled();
  }
}

function req(path: string, init: { method?: string; body?: unknown; member?: boolean } = {}) {
  return new Request(`http://127.0.0.1${path}`, {
    method: init.method ?? "GET",
    // No Host header: the request is nobody's.
    headers: {
      ...(init.member === false ? {} : { host: "127.0.0.1" }),
      "content-type": "application/json",
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

beforeEach(() => {
  ledger = new Ledger(":memory:");
  cfg = { calls: { enabled: true } };
  walletReady = true;
  bridge = fakeBridge();
  getSharedDb().forCallingWallet(WALLET).deleteMemberPhone("");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("unexpected network request");
    }),
  );
});
afterEach(async () => {
  await settleBridgedCallWork();
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  ledger.close();
});

describe("bridged-call routes", () => {
  it("returns the manual call list when a configured wallet cannot initialize", async () => {
    bridge.wallet.mockRejectedValue(new Error("wallet unavailable"));
    const list = await routes.listCallsRoute(req("/api/calls"));
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ dialMode: "tel" });
    expect(bridge.wallet).toHaveBeenCalled();
    expect((await routes.callsMeRoute(req("/api/calls/me"))).status).toBeGreaterThanOrEqual(400);
    expect(bridge.start).not.toHaveBeenCalled();
  });

  it("refuse a request that is nobody's", async () => {
    const nobody = { member: false };
    const responses = [
      await routes.callsMeRoute(req("/api/calls/me", nobody)),
      await routes.verifyPhoneRoute(
        req("/x", { ...nobody, method: "POST", body: { phone: MEMBER } }),
      ),
      await routes.checkPhoneRoute(req("/x", { ...nobody, method: "POST" })),
      await routes.removePhoneRoute(req("/x", { ...nobody, method: "DELETE" })),
      await routes.startCallRoute(
        req("/x", { ...nobody, method: "POST", body: { prospectId: 1 } }),
      ),
      await routes.getCallRoute(req("/x", nobody), { id: "1" }),
      await routes.hangUpCallRoute(req("/x", { ...nobody, method: "POST" }), { id: "1" }),
      await routes.recordCallRoute(req("/x", { ...nobody, method: "POST" }), { id: "1" }),
      await routes.discardRecordingRoute(req("/x", { ...nobody, method: "POST" }), { id: "1" }),
      await routes.stopRecordingRoute(req("/x", { ...nobody, method: "POST" }), { id: "1" }),
    ];
    expect(responses.map((r) => r.status)).toEqual([
      403, 403, 403, 403, 403, 403, 403, 403, 403, 403,
    ]);
    expectNoActions();
  });

  it("direct verify, start, and hang-up to OneShot setup when the wallet is missing", async () => {
    walletReady = false;
    cfg = { calls: { enabled: true, bridge: { provider: "oneshot", record: "ask" } } };
    const missingKeys = "Connect a OneShot wallet in Setup before verifying your phone or calling.";
    expect(await (await routes.callsMeRoute(req("/api/calls/me"))).json()).toEqual({
      bridgeReady: false,
      record: "ask",
      phone: { phone: null, status: "none", validationCode: null, verifiedAt: null, error: null },
    });
    const verify = await routes.verifyPhoneRoute(
      req("/x", { method: "POST", body: { phone: MEMBER } }),
    );
    expect(verify.status).toBe(409);
    expect((await verify.json()).error).toBe(missingKeys);
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: PROSPECT });
    const start = await routes.startCallRoute(
      req("/x", { method: "POST", body: { prospectId: id } }),
    );
    expect(start.status).toBe(409);
    expect((await start.json()).error).toBe(missingKeys);
    const callId = ledger.insertCall({
      prospectId: id,
      startedAt: new Date().toISOString(),
      provider: "oneshot",
      callRef: "CA1",
      status: "connected",
    });
    const hangUp = await routes.hangUpCallRoute(req("/x", { method: "POST" }), {
      id: String(callId),
    });
    expect(hangUp.status).toBe(409);
    expect((await hangUp.json()).error).toBe(missingKeys);
    expectNoActions();
  });

  it("verify the member's phone, ring it, dial the prospect, and record once they agree", async () => {
    expect((await routes.verifyPhoneRoute(req("/x", { method: "POST", body: {} }))).status).toBe(
      400,
    );
    const verifying = await routes.verifyPhoneRoute(
      req("/x", { method: "POST", body: { phone: "(415) 555-0111" } }),
    );
    expect(await verifying.json()).toMatchObject({
      phone: MEMBER,
      status: "verifying",
      validationCode: "246810",
    });
    expect(bridge.verifyCallerId).toHaveBeenCalledWith(MEMBER);
    const list = async () => (await routes.listCallsRoute(req("/api/calls"))).json();
    expect((await list()).dialMode).toBe("tel");
    bridge.isVerified.mockResolvedValue(true);
    expect(
      await (await routes.checkPhoneRoute(req("/x", { method: "POST" }))).json(),
    ).toMatchObject({ status: "verified" });
    expect(bridge.isVerified).toHaveBeenCalledWith(MEMBER, "caller-1");
    expect((await list()).dialMode).toBe("bridge");
    bridge.wallet.mockResolvedValueOnce("other-wallet");
    expect((await list()).dialMode).toBe("tel");

    const id = ledger.upsertProspect({
      name: "Dana Smith",
      email: "d@a.test",
      company: "R&D <Labs>",
      phone: PROSPECT,
    });
    // Any hour: the window is every day, all day.
    cfg = { calls: { enabled: true, window: { start: "00:00", end: "23:59", weekdays: false } } };
    const started = await routes.startCallRoute(
      req("/x", { method: "POST", body: { prospectId: id, playName: "renewals" } }),
    );
    expect(started.status).toBe(200);
    const call = await started.json();
    expect(call).toMatchObject({
      prospectId: id,
      playName: "renewals",
      member: null,
      provider: "oneshot",
      status: "ringing_founder",
      transcriptStatus: "none",
    });
    expect(bridge.start).toHaveBeenCalledWith(
      expect.objectContaining({
        memberPhone: MEMBER,
        prospectPhone: PROSPECT,
        record: "ask",
        maxMinutes: 10,
        idempotencyKey: expect.any(String),
      }),
    );
    expect(bridge.connect).not.toHaveBeenCalled();

    // A person answers. The next poll confirms the connection once.
    const polled = await routes.getCallRoute(req(`/api/calls/${call.id}`), { id: String(call.id) });
    expect(await polled.json()).toMatchObject({ id: call.id, status: "ringing_prospect" });
    expect(bridge.connect).toHaveBeenCalledWith("CA1");
    expect(bridge.setRecordingPaused).not.toHaveBeenCalled();
    await routes.getCallRoute(req(`/api/calls/${call.id}`), { id: String(call.id) });
    expect(bridge.connect).toHaveBeenCalledTimes(1);
    const record = () =>
      routes.recordCallRoute(req("/x", { method: "POST" }), { id: String(call.id) });
    expect((await record()).status).toBe(409);
    bridge.status.mockResolvedValueOnce({
      status: "connected",
      answered: "human",
      answerPending: false,
      durationSec: 1,
      prospectAnswered: true,
      record: "ask",
    });
    const recording = await record();
    expect(await recording.json()).toMatchObject({ transcriptStatus: "pending" });
    expect(bridge.setRecordingPaused).toHaveBeenCalledWith("CA1", false);

    const hung = await routes.hangUpCallRoute(req("/x", { method: "POST" }), {
      id: String(call.id),
    });
    expect(hung.status).toBe(200);
    expect(bridge.hangUp).toHaveBeenCalledWith("CA1");
    expect(
      await (await routes.removePhoneRoute(req("/x", { method: "DELETE" }))).json(),
    ).toMatchObject({ status: "none", phone: null });
    expect(bridge.removeCallerId).toHaveBeenCalledWith(MEMBER, "caller-1");
    expect((await list()).dialMode).toBe("tel");
  });

  it("answer the provider's refusal as 502 and a bad id as 400", async () => {
    getSharedDb()
      .forCallingWallet(WALLET)
      .setMemberPhone({ member: "", phone: MEMBER, status: "verified", callerId: "caller-1" });
    cfg = { calls: { enabled: true, window: { start: "00:00", end: "23:59", weekdays: false } } };
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: PROSPECT });
    bridge.isVerified.mockResolvedValue(true);
    bridge.start.mockRejectedValueOnce(new Error("Verify your phone in Setup → Calls first."));
    const res = await routes.startCallRoute(
      req("/x", { method: "POST", body: { prospectId: id } }),
    );
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe("Verify your phone in Setup → Calls first.");
    expect(ledger.listCallsForProspect(id)).toEqual([]);
    expect((await routes.getCallRoute(req("/x"), { id: "me" })).status).toBe(400);
    expect((await routes.getCallRoute(req("/x"), { id: "999" })).status).toBe(404);
    expect(
      (await routes.startCallRoute(req("/x", { method: "POST", body: { prospectId: "x" } })))
        .status,
    ).toBe(400);
    // The brief's offer is named by 16-hex ids only.
    for (const bad of [
      { offerKey: "nope" },
      { offerRef: "nope" },
      { offerRef: 7 },
      { noOffer: 1 },
      { noOffer: true, offerKey: "0123456789abcdef" },
      { offerUnrecorded: true, noOffer: true },
      { offerUnrecorded: true, offerRef: "0123456789abcdef" },
    ])
      expect(
        (
          await routes.startCallRoute(
            req("/x", { method: "POST", body: { prospectId: id, ...bad } }),
          )
        ).status,
      ).toBe(400);
  });

  it("log a bridged call's confirmed promises, and delete its recording on its own", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: PROSPECT });
    const callId = ledger.insertCall({
      prospectId: id,
      startedAt: new Date().toISOString(),
      provider: "oneshot",
      callRef: "CA1",
      status: "ended",
      transcriptStatus: "pending",
    });
    ledger.claimBridge(callId, new Date().toISOString());
    ledger.updateBridgedCall(callId, { recordingId: "RE1" });
    const log = (body: Record<string, unknown>) =>
      routes.logCallRoute(req("/x", { method: "POST", body: { outcome: "interested", ...body } }), {
        id: String(id),
      });
    expect((await log({ callId, commitments: "send terms" })).status).toBe(400);
    expect((await log({ callId, commitments: ["x".repeat(301)] })).status).toBe(400);
    const kept = await (await log({ callId, commitments: [" send terms ", ""] })).json();
    expect(kept.call.commitments).toEqual(["send terms"]);

    const discard = (callIdText: string) =>
      routes.discardRecordingRoute(req("/x", { method: "POST" }), { id: callIdText });
    expect((await discard("x")).status).toBe(400);
    expect((await discard("999")).status).toBe(404);
    const declined = await discard(String(callId));
    expect(declined.status).toBe(200);
    const out = await declined.json();
    expect(out).toMatchObject({
      outcome: "interested",
      transcriptStatus: "none",
      transcript: null,
    });
    expect(out).not.toHaveProperty("commitments");
    expect(bridge.deleteRecording).toHaveBeenCalledWith("CA1");
    expect(ledger.getBridgedCall(callId)?.discardPending).toBe(false);
  });

  it("acknowledge a declined recording once it is stored, even when OneShot is down", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: PROSPECT });
    const callId = ledger.insertCall({
      prospectId: id,
      startedAt: new Date().toISOString(),
      provider: "oneshot",
      callRef: "CA1",
      status: "ended",
      transcriptStatus: "pending",
    });
    ledger.updateBridgedCall(callId, { recordingId: "RE1" });
    bridge.deleteRecording.mockRejectedValueOnce(new Error("provider unavailable"));
    const res = await routes.discardRecordingRoute(req("/x", { method: "POST" }), {
      id: String(callId),
    });
    expect(res.status).toBe(200);
    expect(ledger.getBridgedCall(callId)?.discardPending).toBe(true);
  });

  it("refuse hang-up and Record on another member's call before touching OneShot", async () => {
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: PROSPECT });
    const callId = ledger.insertCall({
      prospectId: id,
      startedAt: new Date().toISOString(),
      provider: "oneshot",
      callRef: "CA1",
      status: "connected",
      member: "sam@example.com",
    });
    const post = (route: typeof routes.hangUpCallRoute) =>
      route(req("/x", { method: "POST" }), { id: String(callId) });
    const hang = await post(routes.hangUpCallRoute);
    expect(hang.status).toBe(403);
    expect((await hang.json()).error).toMatch(/only the member who placed this call/);
    expect((await post(routes.recordCallRoute)).status).toBe(403);
    expect((await post(routes.stopRecordingRoute)).status).toBe(403);
    expectNoActions();
    // The local owner may still delete its recording.
    expect((await post(routes.discardRecordingRoute)).status).toBe(200);
  });

  it("list live calls for the bar: off when calls are off, a teammate's call as stored", async () => {
    expect((await routes.liveCallsRoute(req("/api/calls/live", { member: false }))).status).toBe(
      403,
    );
    cfg = { calls: { enabled: false } };
    expect(await (await routes.liveCallsRoute(req("/api/calls/live"))).json()).toEqual({
      enabled: false,
      record: false,
      calls: [],
    });
    cfg = { calls: { enabled: true } };
    const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: PROSPECT });
    const callId = ledger.insertCall({
      prospectId: id,
      startedAt: new Date().toISOString(),
      provider: "oneshot",
      callRef: "CA1",
      status: "connected",
      member: "sam@example.com",
    });
    const res = await routes.liveCallsRoute(req("/api/calls/live"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      enabled: true,
      record: "ask",
      calls: [{ id: callId, prospectName: "Dana", mine: false, status: "connected" }],
    });
    // Someone else's call is theirs to read from OneShot.
    expectNoActions();
  });

  it("log a tel: call with the member who logged it", async () => {
    // Its own shared database: the install's last owner can never be removed.
    const sharedBefore = process.env["ONESHOT_GTM_SHARED"];
    const dir = mkdtempSync(join(tmpdir(), "oneshot-gtm-calls-member-"));
    process.env["ONESHOT_GTM_SHARED"] = dir;
    getSharedDb().addMember({ email: "owner@example.com", role: "owner" });
    try {
      const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: PROSPECT });
      const res = await routes.logCallRoute(
        req("/x", { method: "POST", body: { outcome: "no_answer" } }),
        { id: String(id) },
      );
      expect((await res.json()).call).toMatchObject({
        member: "owner@example.com",
        provider: "tel",
      });
    } finally {
      if (sharedBefore === undefined) delete process.env["ONESHOT_GTM_SHARED"];
      else process.env["ONESHOT_GTM_SHARED"] = sharedBefore;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a teammate writing the confirmed notes of a call, and lets an owner", async () => {
    const sharedBefore = process.env["ONESHOT_GTM_SHARED"];
    const dir = mkdtempSync(join(tmpdir(), "oneshot-gtm-calls-notes-"));
    process.env["ONESHOT_GTM_SHARED"] = dir;
    const host = "gtm.example.ts.net";
    getSharedDb().addMember({ email: "owner@example.com", role: "owner" });
    getSharedDb().addMember({ email: "mia@example.com", role: "member" });
    getSharedDb().allowHost(host);
    try {
      const id = ledger.upsertProspect({ name: "Dana", email: "d@a.test", phone: PROSPECT });
      const callId = ledger.insertCall({
        prospectId: id,
        startedAt: "2026-11-11T10:00:00Z",
        outcome: "interested",
        provider: "tel",
        member: "jo@example.com",
        objection: "Price",
      });
      const log = (who: string, body: Record<string, unknown>) =>
        routes.logCallRoute(
          new Request(`https://${host}/x`, {
            method: "POST",
            headers: { host, "tailscale-user-login": who, "content-type": "application/json" },
            body: JSON.stringify({ outcome: "interested", callId, ...body }),
          }),
          { id: String(id) },
        );
      const edit = { objection: "Budget", read: { objection: "Price" } };
      const refused = await log("mia@example.com", edit);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({
        error:
          "only the member who placed this call, or an owner, can change its objection, current process or next step",
      });
      expect(ledger.getCall(callId)!.objection).toBe("Price");
      // The outcome is still a teammate's to correct.
      expect((await log("mia@example.com", { outcome: "meeting_booked" })).status).toBe(200);
      const byOwner = await log("owner@example.com", { outcome: "meeting_booked", ...edit });
      expect((await byOwner.json()).call).toMatchObject({ objection: "Budget" });
      // The owner's own log names no member: it is the owner's, not any member's.
      const unattributed = ledger.insertCall({
        prospectId: id,
        startedAt: "2026-11-12T10:00:00Z",
        outcome: "interested",
        provider: "tel",
        member: null,
        objection: "Price",
      });
      const theirs = { callId: unattributed, ...edit };
      expect((await log("mia@example.com", theirs)).status).toBe(403);
      expect((await log("mia@example.com", { ...theirs, outcome: "no_answer" })).status).toBe(403);
      expect(ledger.getCall(unattributed)!.objection).toBe("Price");
      expect((await log("owner@example.com", theirs)).status).toBe(200);
      expect(ledger.getCall(unattributed)!.objection).toBe("Budget");
    } finally {
      if (sharedBefore === undefined) delete process.env["ONESHOT_GTM_SHARED"];
      else process.env["ONESHOT_GTM_SHARED"] = sharedBefore;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
