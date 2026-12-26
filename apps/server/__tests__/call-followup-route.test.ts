import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../../../packages/core/src/ledger.ts";
import { getSharedDb } from "@oneshot-gtm/core";

// The follow-up routes over a real in-memory ledger: what each answers, who
// gets past the 403, and what a refusal carries. The model and the send are
// stubbed; the send path itself is covered in plays (call-followup.test.ts).

let ledger: Ledger;
let draining = false;
const responses: string[] = [];
const sendMock = vi.fn(async (input: { subject: string }) => ({
  result: { request_id: "req-1" },
  receiptId: 7,
  subject: input.subject,
  to: "dana@acme.test",
}));

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    loadConfig: () => ({ founderName: "Sam Vale", productOneLiner: "Renewal tracking" }),
    logEvent: () => {},
    isDraining: () => draining,
    sendEmail: (input: { subject: string }) => sendMock(input),
  };
});
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    complete: async () => {
      const next = responses.shift();
      if (next === undefined) throw new Error("no more responses");
      return { content: next, provider: "t", model: "t" };
    },
  };
});

const routes = await import("../src/api/call-followup.ts");

const HOST = "gtm.example.ts.net";
const DRAFT = JSON.stringify({
  subject: "renewals outline",
  body: "Hi Dana,\n\nThe outline we talked about is on its way by Friday.\n\nSam Vale",
});

/** A request as the local owner, or as `who` signed in through the allowed host. */
function req(method: string, body?: unknown, who?: string): Request {
  return new Request(who ? `https://${HOST}/x` : "http://localhost/x", {
    method,
    headers: {
      host: who ? HOST : "localhost",
      "content-type": "application/json",
      ...(who ? { "tailscale-user-login": who } : {}),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

function loggedCall(extra: Record<string, unknown> = { note: "Send the outline by Friday." }) {
  const prospectId = ledger.upsertProspect({ name: "Dana Reyes", email: "dana@acme.test" });
  return ledger.insertCall({
    prospectId,
    startedAt: "2026-03-02T10:00:00.000Z",
    outcome: "interested",
    provider: "tel",
    ...extra,
  });
}

const id = (callId: number) => ({ id: String(callId) });
const get = (callId: number, who?: string) =>
  routes.getCallFollowupRoute(req("GET", undefined, who), id(callId));
const draft = (callId: number, body?: unknown, who?: string) =>
  routes.draftCallFollowupRoute(req("POST", body, who), id(callId));
const save = (callId: number, body: unknown, who?: string) =>
  routes.saveCallFollowupRoute(req("PUT", body, who), id(callId));
const send = (callId: number, body: unknown, who?: string) =>
  routes.sendCallFollowupRoute(req("POST", body, who), id(callId));

let shared: string;
const sharedBefore = process.env["ONESHOT_GTM_SHARED"];

beforeEach(() => {
  shared = mkdtempSync(join(tmpdir(), "oneshot-gtm-followup-route-"));
  process.env["ONESHOT_GTM_SHARED"] = shared;
  ledger = new Ledger(":memory:");
  draining = false;
  responses.length = 0;
  sendMock.mockClear();
});
afterEach(() => {
  ledger.close();
  process.env["ONESHOT_GTM_SHARED"] = sharedBefore;
  rmSync(shared, { recursive: true, force: true });
});

describe("the call follow-up routes", () => {
  it("drafts, reads, edits and sends one follow-up", async () => {
    const callId = loggedCall();
    expect(await (await get(callId)).json()).toEqual({ followup: null });
    responses.push(DRAFT);
    const drafted = await draft(callId);
    expect(drafted.status).toBe(200);
    expect((await drafted.json()).followup).toMatchObject({
      callId,
      subject: "renewals outline",
      revision: 1,
      flags: [],
    });
    const edited = await save(callId, {
      revision: 1,
      subject: "the outline",
      body: "Hi Dana, mine.",
    });
    expect((await edited.json()).followup).toMatchObject({ revision: 2, subject: "the outline" });
    expect((await (await get(callId)).json()).followup).toMatchObject({ body: "Hi Dana, mine." });
    const sent = await send(callId, { revision: 2 });
    expect(sent.status).toBe(200);
    expect((await sent.json()).followup.sentAt).toBeTruthy();
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0]![0]).toMatchObject({
      subject: "the outline",
      body: "Hi Dana, mine.",
    });
  });

  it("answers a refusal with 409 and its reason, and a stale write with its code", async () => {
    const missed = loggedCall({ outcome: "voicemail", note: "left a message" });
    const refused = await draft(missed);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error:
        "nobody spoke with the prospect on this call, so there is no conversation to follow up",
    });
    const bare = await draft(loggedCall({}));
    expect(bare.status).toBe(409);
    expect((await bare.json()).error).toContain("save your notes on this call first");
    const callId = loggedCall();
    responses.push(DRAFT);
    await draft(callId);
    const stale = await save(callId, { revision: 4, subject: "s", body: "b" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: "this follow-up was changed elsewhere; reload it and try again",
      code: "call_changed",
    });
    expect((await send(callId, { revision: 4 })).status).toBe(409);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("validates the id and the body", async () => {
    const callId = loggedCall();
    responses.push(DRAFT);
    await draft(callId);
    expect((await routes.getCallFollowupRoute(req("GET"), { id: "x" })).status).toBe(400);
    expect((await get(999)).status).toBe(404);
    expect((await draft(callId, "not json")).status).toBe(400);
    expect((await draft(callId, { revision: "1" })).status).toBe(400);
    for (const body of [
      { subject: "s", body: "b" },
      { revision: 1, subject: 3, body: "b" },
      { revision: 1, subject: "s", body: "  " },
      { revision: 1, subject: "s".repeat(201), body: "b" },
      { revision: 1, subject: "s", body: "b".repeat(5001) },
    ])
      expect((await save(callId, body)).status).toBe(400);
    expect((await send(callId, {})).status).toBe(400);
    expect((await send(callId, { revision: 1, acknowledgeUnconfirmed: "yes" })).status).toBe(400);
    expect((await send(loggedCall(), { revision: 1 })).status).toBe(404);
    expect((await ledger.callFollowups.get(callId))?.revision).toBe(1);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("starts no send while the server is draining", async () => {
    const callId = loggedCall();
    responses.push(DRAFT);
    await draft(callId);
    draining = true;
    expect((await send(callId, { revision: 1 })).status).toBe(503);
    expect(sendMock).not.toHaveBeenCalled();
    expect(ledger.callFollowups.get(callId)?.sendStartedAt).toBeNull();
  });

  it("answers a model failure with 502 and stores nothing", async () => {
    const callId = loggedCall();
    const failed = await draft(callId);
    expect(failed.status).toBe(502);
    responses.push("not a draft");
    expect((await draft(callId)).status).toBe(502);
    expect(ledger.callFollowups.get(callId)).toBeNull();
  });

  it("lets the call's member and an owner through, and no one else", async () => {
    getSharedDb().addMember({ email: "owner@example.com", role: "owner" });
    getSharedDb().addMember({ email: "jo@example.com", role: "member" });
    getSharedDb().addMember({ email: "mia@example.com", role: "member" });
    getSharedDb().allowHost(HOST);
    const callId = loggedCall({ note: "Send the outline.", member: "jo@example.com" });
    const forbidden = {
      error: "only the member who placed this call, or an owner, can write its follow-up",
    };
    for (const refused of [
      await get(callId, "mia@example.com"),
      await draft(callId, {}, "mia@example.com"),
      await save(callId, { revision: 1, subject: "s", body: "b" }, "mia@example.com"),
      await send(callId, { revision: 1 }, "mia@example.com"),
    ]) {
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual(forbidden);
    }
    // Signed in as nobody on the members list.
    expect((await get(callId, "stranger@example.com")).status).toBe(403);
    responses.push(DRAFT);
    expect((await draft(callId, {}, "jo@example.com")).status).toBe(200);
    expect((await get(callId, "owner@example.com")).status).toBe(200);
    expect((await send(callId, { revision: 1 }, "owner@example.com")).status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });
});
