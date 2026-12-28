import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLedger, loadConfig, saveConfig } from "@oneshot-gtm/core";
import type { AudienceMeasureView } from "@oneshot-gtm/shared-types";
import { measureAudiences } from "../src/api/measure.ts";
import { queueOfferRoute } from "../src/api/queue-offer.ts";
import { setQueueAudienceRoute } from "../src/api/queue.ts";

// `POST /api/queue/:id/audience` and `GET /api/measure/audiences`.

const PLAY = "design-partner-loi";
const base = loadConfig();
const ledger = getLedger();
const raw = (): Database => new Database(`${process.env["ONESHOT_GTM_HOME"]}/ledger.sqlite`);
let n = 0;

beforeEach(() => {
  const db = raw();
  db.exec("DELETE FROM target_queue; DELETE FROM sequence_events; DELETE FROM inbox_replies;");
  db.exec("DELETE FROM calls;");
  db.close();
  saveConfig({
    ...base,
    productBrief: "Chases overdue invoices.",
    audiences: [
      { id: "a", name: "First", who: "Owners" },
      { id: "b", name: "Second", who: "Finance leads" },
    ],
  });
});
afterEach(() => saveConfig(base));

const queue = (payload: Record<string, unknown>): number =>
  ledger.enqueueTarget({ playName: PLAY, payload, dedupeKey: `k${++n}`, source: "test" })!;
const change = async (id: number, body: unknown) => {
  const res = await setQueueAudienceRoute(
    new Request(`http://localhost/api/queue/${id}/audience`, {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3030" },
      body: JSON.stringify(body),
    }),
    { id: String(id) },
  );
  return { status: res.status, body: (await res.json()) as { error?: string } };
};
const payloadOf = (id: number) =>
  JSON.parse(ledger.getQueueRow(id)!.payload_json) as Record<string, unknown>;

describe("changing a row's audience", () => {
  it("drops the offer, its evidence and the draft written for the old one", async () => {
    const id = queue({
      name: "P",
      audience: "a",
      audienceEvidence: "has an Owner",
      offer: { offer: "x" },
      offerCandidates: [],
      offerSkip: { why: "y" },
      icpVerdict: "reject",
      icpVerdictReason: "not an owner",
      fitReason: "f",
    });
    ledger.setQueueDraft({
      id,
      draft: { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true },
    });
    expect(await change(id, { audience: "b" })).toMatchObject({ status: 200 });
    expect(payloadOf(id)).toEqual({ name: "P", audience: "b" });
    expect(ledger.getQueueRow(id)!.last_draft_json).toBeNull();
    expect(await change(id, { audience: null })).toMatchObject({ status: 200 });
    expect(payloadOf(id)).toEqual({ name: "P" });
  });

  it("an offer written for the old audience cannot land after the change", async () => {
    const id = queue({ name: "P", audience: "a" });
    const read = ledger.getQueueRow(id)!;
    await change(id, { audience: "b" });
    // The offer route read the row before the change and writes after it.
    const stale = vi.spyOn(ledger, "getQueueRow").mockReturnValueOnce(read);
    const res = await queueOfferRoute(
      new Request(`http://localhost/api/queue/${id}/offer`, {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3030" },
        body: JSON.stringify({ offer: "chase each overdue invoice until it is paid" }),
      }),
      { id: String(id) },
    );
    stale.mockRestore();
    expect(res.status).toBe(409);
    expect(payloadOf(id)).toEqual({ name: "P", audience: "b" });
  });

  it("refuses an unknown audience, a bad body and a row that is not pending", async () => {
    const id = queue({ name: "P", audience: "a" });
    expect((await change(id, { audience: "gone" })).status).toBe(400);
    expect((await change(id, {})).status).toBe(400);
    expect((await change(id, null)).status).toBe(400);
    expect((await change(99_999, { audience: "a" })).status).toBe(404);
    ledger.setQueueStatus({ id, status: "approved" });
    expect((await change(id, { audience: "b" })).status).toBe(409);
    expect(payloadOf(id)["audience"]).toBe("a");
  });
});

describe("results by audience", () => {
  const read = async (qs = "") => {
    const res = measureAudiences(
      new Request(`http://localhost/api/measure/audiences${qs}`, {
        headers: { host: "127.0.0.1:3030" },
      }),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as AudienceMeasureView).audiences;
  };
  /** Someone emailed `daysAgo`, from a queue row in `audience`. */
  const contacted = (email: string, audience: string | null, emails: number, daysAgo = 1) => {
    const prospectId = ledger.upsertProspect({ name: email, email, source: "t" });
    const id = queue({ email, ...(audience ? { audience } : {}) });
    ledger.setQueueProspectId(id, prospectId);
    ledger.setQueueStatus({ id, status: "sent" });
    const db = raw();
    for (let step = 0; step < emails; step++) {
      db.query(
        `INSERT INTO sequence_events(prospect_id, play_name, step_index, channel, status, created_at)
         VALUES (?, ?, ?, 'email', 'sent', datetime('now', ?))`,
      ).run(prospectId, PLAY, step, `-${daysAgo} days`);
    }
    db.close();
    return prospectId;
  };
  const reply = (prospectId: number, kind: string | null, intent: string | null, at: string) => {
    const db = raw();
    db.query(
      `INSERT INTO inbox_replies(id, thread_key, prospect_id, from_email, body, received_at, kind, intent)
       VALUES (?, 't', ?, 'x', 'b', ?, ?, ?)`,
    ).run(`r${++n}`, prospectId, at, kind, intent);
    db.close();
  };

  it("counts people once, by their latest own reply, and firms by domain", async () => {
    const one = contacted("one@acme.example", "a", 2);
    contacted("two@acme.example", "a", 1);
    const auto = contacted("three@beta.example", "a", 1);
    const out = contacted("four@gamma.example", "b", 1);
    contacted("five@delta.example", null, 1);
    reply(one, "human", "not_now", "2026-12-01T10:00:00Z");
    reply(one, "human", "interested", "2026-12-02T10:00:00Z");
    reply(auto, "auto", null, "2026-12-01T10:00:00Z");
    reply(out, "human", "unsubscribe", "2026-12-01T10:00:00Z");
    ledger.insertCall({
      prospectId: one,
      startedAt: "2026-12-03T10:00:00Z",
      outcome: "interested",
    });
    expect(await read()).toEqual([
      {
        audience: "a",
        name: "First",
        firms: 2,
        people: 3,
        emails: 4,
        replied: 1,
        labels: [{ label: "interested", count: 1 }],
        calls: 1,
        conversations: 1,
      },
      expect.objectContaining({ audience: "b", name: "Second", people: 1, replied: 0, labels: [] }),
      expect.objectContaining({ audience: null, name: null, people: 1 }),
    ]);
  });

  it("reads the latest reply by its instant, an old or half-labelled one too", async () => {
    const one = contacted("one@acme.example", "a", 1);
    reply(one, "human", "not_now", "2026-12-01T12:00:00+02:00");
    reply(one, "human", "interested", "2026-12-01T11:00:00Z");
    const two = contacted("two@beta.example", "a", 1);
    reply(two, "human", "__triage_pending__", "2026-12-01T10:00:00Z");
    const three = contacted("three@gamma.example", "a", 1);
    reply(three, null, null, "2026-12-01T10:00:00Z");
    expect((await read())[0]).toMatchObject({
      replied: 3,
      labels: [
        { label: null, count: 2 },
        { label: "interested", count: 1 },
      ],
    });
  });

  it("puts a person under the audience of the row sent last, whichever was queued first", async () => {
    const id = contacted("one@acme.example", "a", 1);
    const older = queue({ email: "one@acme.example", audience: "b" });
    ledger.setQueueProspectId(older, id);
    ledger.setQueueStatus({ id: older, status: "sent" });
    const db = raw();
    db.query("UPDATE target_queue SET sent_at = '2026-12-01T10:00:00Z' WHERE id = ?").run(older);
    db.close();
    expect(await read()).toEqual([expect.objectContaining({ audience: "a", people: 1 })]);
  });

  it("keeps someone whose send was marked replied since", async () => {
    contacted("called@acme.example", "a", 1);
    const db = raw();
    db.exec("UPDATE sequence_events SET status = 'replied'");
    db.close();
    expect(await read()).toEqual([expect.objectContaining({ people: 1, emails: 1 })]);
  });

  it("keeps to people first contacted in the window, and is empty without audiences", async () => {
    contacted("new@sigma.example", "b", 1);
    contacted("old@omega.example", "b", 1, 40);
    const second = { audience: "b", people: 2 };
    expect(await read()).toContainEqual(expect.objectContaining(second));
    expect(await read("?sinceDays=30")).toContainEqual(
      expect.objectContaining({ ...second, people: 1 }),
    );
    saveConfig(base);
    expect(await read()).toEqual([]);
  });
});
