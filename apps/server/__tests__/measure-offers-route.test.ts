import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { getLedger, loadConfig, saveConfig } from "@oneshot-gtm/core";
import type { OfferMeasureView } from "@oneshot-gtm/shared-types";
import { measureOffers, recordOutcome } from "../src/api/measure.ts";

// `GET /api/measure/offers` and the paid pilot `POST /api/measure/outcome` records.

const named = {
  id: "stalled-deals",
  name: "Stalled deals",
  problem: "deals that went quiet for timing are never picked up again",
  question: "when a deal stalls on timing, who goes back to it later?",
  work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
  verify: "reopened deals, counted against a definition agreed before the start",
};

const raw = (): Database => new Database(`${process.env["ONESHOT_GTM_HOME"]}/ledger.sqlite`);

const offers = async (qs = ""): Promise<OfferMeasureView["offers"]> => {
  const res = measureOffers(
    new Request(`http://localhost/api/measure/offers${qs}`, {
      headers: { host: "127.0.0.1:3030" },
    }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as OfferMeasureView).offers;
};

const outcome = (body: Record<string, unknown>): Promise<Response> =>
  recordOutcome(
    new Request("http://localhost/api/measure/outcome", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3030" },
      body: JSON.stringify(body),
    }),
  );

/** A logged conversation made with `version` of the named offer `id`. */
function call(prospectId: number, id: string, version: number): void {
  getLedger().insertCall({
    prospectId,
    startedAt: "2026-11-02T10:00:00Z",
    outcome: "interested",
    offer: {
      key: `key-${id}-${version}`,
      ref: `ref-${id}-${version}`,
      offer: "reopen your stalled deals",
      steps: "review the batch",
      evidence: [],
      named: { id, version },
    },
    objection: "Budget is frozen",
  });
}

beforeEach(() => {
  getLedger();
  const db = raw();
  db.exec("DELETE FROM calls; DELETE FROM channel_events; DELETE FROM deal_outcomes;");
  db.close();
  saveConfig({ ...loadConfig(), offers: [named] });
});

describe("POST /api/measure/outcome", () => {
  it("records a paid pilot under the offer of the prospect's latest conversation", async () => {
    const prospectId = getLedger().upsertProspect({ email: "avery@acme.test" });
    call(prospectId, named.id, 2);
    const res = await outcome({ email: "avery@acme.test", outcome: "pilot_paid", amountUsd: 1500 });
    expect(res.status).toBe(200);
    const { id } = (await res.json()) as { id: number };
    const db = raw();
    try {
      expect(db.query("SELECT * FROM deal_outcomes WHERE id = ?").get(id)).toMatchObject({
        prospect_id: prospectId,
        outcome: "pilot_paid",
        amount_usd: 1500,
        named_offer_id: named.id,
        named_offer_version: 2,
        offer_key: `key-${named.id}-2`,
      });
    } finally {
      db.close();
    }
  });

  it("refuses an outcome it does not know, naming the ones it takes", async () => {
    getLedger().upsertProspect({ email: "blair@acme.test" });
    const res = await outcome({ email: "blair@acme.test", outcome: "pilot_free" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("sql_qualified, pilot_paid");
  });
});

describe("GET /api/measure/offers", () => {
  it("is empty with no calls and no deals", async () => {
    expect(await offers()).toEqual([]);
  });

  it("names a version from the offers configured now, and by its id once it is gone", async () => {
    const ledger = getLedger();
    const kept = ledger.upsertProspect({ email: "casey@acme.test" });
    const gone = ledger.upsertProspect({ email: "devon@acme.test" });
    call(kept, named.id, 1);
    call(gone, "retired-offer", 3);
    await outcome({ email: "casey@acme.test", outcome: "pilot_paid" });
    await outcome({ email: "devon@acme.test", outcome: "ghosted" });
    expect(await offers()).toEqual([
      {
        named: { id: "retired-offer", version: 3 },
        name: null,
        attempts: 1,
        conversations: 1,
        objections: [{ text: "Budget is frozen", count: 1 }],
        nextSteps: [],
        paidPilots: 0,
        openPilots: 0,
        contracts: 0,
        losses: 1,
        medianDaysToContract: null,
      },
      {
        named: { id: named.id, version: 1 },
        name: "Stalled deals",
        attempts: 1,
        conversations: 1,
        objections: [{ text: "Budget is frozen", count: 1 }],
        nextSteps: [],
        paidPilots: 1,
        openPilots: 1,
        contracts: 0,
        losses: 0,
        medianDaysToContract: null,
      },
    ]);
  });

  it("takes the call panel's filters and refuses the same bad ones", async () => {
    const prospectId = getLedger().upsertProspect({ email: "ellis@acme.test" });
    call(prospectId, named.id, 1);
    expect(await offers("?play=job-change")).toEqual([]);
    expect(await offers("?sinceDays=7")).toEqual([]);
    const bad = (qs: string): number =>
      measureOffers(new Request(`http://localhost/api/measure/offers${qs}`)).status;
    expect(bad("?sinceDays=0")).toBe(400);
    expect(bad("?sinceDays=999999999999")).toBe(400);
  });
});
