import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CadencesResult } from "@oneshot-gtm/shared-types";

// A follow-up whose own mailbox is paused (daily cap 0) or full, on the
// ledger and config of the test's home: the list says why and leaves a paused
// one out of the overdue count, and Send answers with the reason up front.

const sendStep = vi.fn(async () => ({ action: "skipped", payload: null, receiptIds: [] }));
const sendBatch = vi.fn(async () => []);
vi.mock("@oneshot-gtm/plays", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
  return { ...actual, sendCadenceStep: sendStep, sendCadenceStepBatch: sendBatch };
});

const { getLedger, loadConfig, saveConfig } = await import("@oneshot-gtm/core");
const { draftConfigKey, enrollInCadence } = await import("@oneshot-gtm/plays");
const { listCadences, sendCadenceBatchRoute, sendCadenceStepRoute } =
  await import("../src/api/cadences.ts");

const PLAY = "job-change";
const A = "gmail:a@alpha.example";
const B = "gmail:b@alpha.example";
let ids: { a: number; b: number };

function caps(a: number, b: number): void {
  saveConfig({
    ...loadConfig(),
    emailProvider: "gmail",
    emailIdentities: [
      { id: A, provider: "gmail", address: "a@alpha.example", maxPerDay: a, warmup: null },
      { id: B, provider: "gmail", address: "b@alpha.example", maxPerDay: b, warmup: null },
    ],
  });
}
function dueRow(email: string, sender: string): number {
  const ledger = getLedger();
  const prospectId = ledger.upsertProspect({ name: "Sam Roe", email });
  ledger.assignSender(email, sender);
  enrollInCadence({ prospectId, playName: PLAY });
  ledger.postponeCadence({
    prospectId,
    playName: PLAY,
    nextDueAt: new Date(Date.now() - 3600_000).toISOString(),
  });
  ledger.setCadenceDraft({
    prospectId,
    playName: PLAY,
    draft: {
      subject: "s",
      body: "b",
      flags: [],
      payload: { kind: "email", subject: "s", body: "b" },
      configKey: draftConfigKey(loadConfig(), {
        surface: { channel: "email", stage: "follow_up" },
        playName: PLAY,
      }),
    },
  });
  return prospectId;
}
const request = (body?: unknown) =>
  new Request(`http://localhost/api/cadences?play=${PLAY}`, {
    headers: { host: "127.0.0.1:3030", "content-type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
const list = async () => (await listCadences(request()).json()) as CadencesResult;
const send = (id: number) => sendCadenceStepRoute(request({}), { id: String(id) });

beforeEach(() => {
  sendStep.mockClear();
  sendBatch.mockClear();
  caps(0, 5);
  ids ??= { a: dueRow("p1@beta.example", A), b: dueRow("p2@beta.example", B) };
});

describe("a follow-up held by its own mailbox", () => {
  it("lists the paused one with its reason and does not count it overdue", async () => {
    const body = await list();
    const holdOf = (id: number) => body.cadences.find((c) => c.prospectId === id)!.senderHold;
    expect(holdOf(ids.a)).toEqual({ kind: "paused", reason: expect.stringContaining("paused") });
    expect(holdOf(ids.b)).toBeNull();
    expect(body.counts).toMatchObject({ active: 2, overdue: 1 });
  });

  it("clears by itself when the cap is raised", async () => {
    caps(5, 5);
    const body = await list();
    expect(body.cadences.every((c) => c.senderHold === null)).toBe(true);
    expect(body.counts.overdue).toBe(2);
  });

  it("a single Send answers 429 with the reason and starts nothing", async () => {
    const res = await send(ids.a);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: expect.stringContaining("paused"), deferred: true });
    expect(sendStep).not.toHaveBeenCalled();
    expect(getLedger().getCadence(ids.a, PLAY)!.sending_started_at).toBeNull();
  });

  it("a batch skips it with the reason and sends the rest", async () => {
    const item = (prospectId: number) => ({ prospectId, playName: PLAY });
    const res = await sendCadenceBatchRoute(request({ items: [item(ids.a), item(ids.b)] }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      accepted: 1,
      skipped: [{ ...item(ids.a), reason: expect.stringContaining("paused") }],
    });
    const only = await sendCadenceBatchRoute(request({ items: [item(ids.a)] }));
    expect(only.status).toBe(409);
    expect(await only.json()).toMatchObject({ error: expect.stringContaining("paused") });
  });
});
