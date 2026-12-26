import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";
import { Ledger } from "../../core/src/ledger.ts";

// Results by offer for a call as the first touch: a call from a queue row,
// with no cadence, counts under the named offer version its row's offer was
// fitted from, and a deal recorded for that prospect is stamped with it.

let ledger: Ledger;
let cfg: Record<string, unknown> = {};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return { ...actual, getLedger: () => ledger, loadConfig: () => cfg, logEvent: () => {} };
});

const { offerRevisionEvidence } = await import("../../core/src/ledger-offer-evidence.ts");
const { recordCall } = await import("../src/_calls.ts");
const { linkFirstCallProspect } = await import("../src/_first-call.ts");

const PLAY = "__first_calls";
const NAMED = { id: "stalled-deals", version: 2 };
const OFFER = { offer: "Reopen your stalled deals", steps: "review the batch", evidence: [] };
let k = 0;

/** An approved row on the call channel with its prospect linked; `email: false` leaves it no address. */
function firstCall(offer: Record<string, unknown> | null, email = true) {
  k++;
  const id = ledger.enqueueTarget({
    playName: PLAY,
    dedupeKey: `first-${k}`,
    source: "test",
    payload: {
      name: `Dana Smith ${k}`,
      ...(email ? { email: `dana${k}@acme.test` } : {}),
      company: "Acme",
      phone: "+15126531187",
      ...(offer ? { offer } : {}),
    },
  })!;
  ledger.setQueueChannel(id, "call");
  ledger.setQueueStatus({ id, status: "approved" });
  return { id, prospectId: linkFirstCallProspect(id)! };
}

const stamps = (prospectId: number) =>
  (ledger as unknown as { db: Database }).db
    .query(
      `SELECT outcome, named_offer_id, named_offer_version FROM deal_outcomes
        WHERE prospect_id = ? ORDER BY id`,
    )
    .all(prospectId);
const under = (version: number | null) => ({
  named_offer_id: version ? NAMED.id : null,
  named_offer_version: version,
});

beforeEach(() => {
  ledger = new Ledger(":memory:");
  cfg = { calls: { enabled: true }, founderName: "Sam", timezone: null };
});
afterEach(() => ledger.close());

describe("results by offer for a first call", () => {
  it("counts a first call under its row's named offer version: reached nobody is an attempt only", () => {
    const missed = firstCall({ ...OFFER, named: NAMED });
    const spoke = firstCall({ ...OFFER, named: NAMED });
    const plain = firstCall(OFFER);
    recordCall(missed.prospectId, { outcome: "no_answer", firstTouchQueueId: missed.id });
    recordCall(missed.prospectId, { outcome: "voicemail" });
    recordCall(spoke.prospectId, {
      outcome: "not_now",
      firstTouchQueueId: spoke.id,
      objection: "Budget is frozen",
    });
    recordCall(plain.prospectId, { outcome: "gatekeeper", firstTouchQueueId: plain.id });
    for (const p of [missed, spoke, plain]) {
      expect(ledger.listCadencesForProspect(p.prospectId)).toEqual([]);
    }
    expect(ledger.offerVersionStats()).toMatchObject([
      {
        named: NAMED,
        attempts: 3,
        conversations: 1,
        objections: [{ text: "Budget is frozen", count: 1 }],
      },
      { named: null, attempts: 1, conversations: 0 },
    ]);
  });

  it("stamps a deal with the version of the first call they spoke on, after the row closed", () => {
    const { id, prospectId } = firstCall({ ...OFFER, named: NAMED });
    recordCall(prospectId, { outcome: "meeting_booked", firstTouchQueueId: id });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "sent", channel: "call" });
    ledger.recordOutcome({ prospectId, outcome: "pilot_paid" });
    expect(stamps(prospectId)).toEqual([
      { outcome: "meeting_booked", ...under(2) },
      { outcome: "pilot_paid", ...under(2) },
    ]);
    expect(ledger.offerVersionStats()).toMatchObject([
      { named: NAMED, attempts: 1, conversations: 1, paidPilots: 1, openPilots: 1 },
    ]);
  });

  it("stamps a deal from the queue row's offer when no first call reached them", () => {
    const waiting = firstCall({ ...OFFER, named: NAMED });
    const missed = firstCall({ ...OFFER, named: NAMED }, false);
    const backToEmail = firstCall({ ...OFFER, named: NAMED });
    const none = firstCall(null);
    recordCall(missed.prospectId, { outcome: "no_answer", firstTouchQueueId: missed.id });
    recordCall(backToEmail.prospectId, {
      outcome: "voicemail",
      firstTouchQueueId: backToEmail.id,
    });
    expect(ledger.getQueueRow(backToEmail.id)).toMatchObject({
      status: "pending",
      channel: "email",
    });
    for (const p of [waiting, missed, backToEmail, none]) {
      ledger.recordOutcome({ prospectId: p.prospectId, outcome: "deal_won" });
    }
    expect(stamps(waiting.prospectId)).toEqual([{ outcome: "deal_won", ...under(2) }]);
    expect(stamps(missed.prospectId)).toEqual([{ outcome: "deal_won", ...under(2) }]);
    expect(stamps(backToEmail.prospectId)).toEqual([{ outcome: "deal_won", ...under(2) }]);
    expect(stamps(none.prospectId)).toEqual([{ outcome: "deal_won", ...under(null) }]);
  });

  it("a revision's evidence counts a first call like any other, and only what was confirmed", () => {
    const body = {
      id: NAMED.id,
      name: "Stalled deals",
      problem: "deals that went quiet for timing are never picked up again",
      question: "when a deal stalls on timing, who goes back to it later?",
      work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
      verify: "reopened deals, counted against a definition agreed before the start",
    };
    const named = { id: NAMED.id, version: ledger.ensureNamedOfferVersion(body) };
    const spoke = firstCall({ ...OFFER, named });
    const missed = firstCall({ ...OFFER, named });
    const call = recordCall(spoke.prospectId, {
      outcome: "interested",
      firstTouchQueueId: spoke.id,
      currentProcess: "A spreadsheet the founder checks monthly",
    });
    recordCall(missed.prospectId, { outcome: "voicemail", firstTouchQueueId: missed.id });
    const db = (ledger as unknown as { db: Database }).db;
    db.prepare("UPDATE calls SET summary_json = ?").run(
      JSON.stringify({ outcome: "interested", note: "Security review blocks it", commitments: [] }),
    );
    const evidence = offerRevisionEvidence(db, body);
    expect(evidence).toMatchObject({
      version: named.version,
      conversations: 1,
      callIds: [call.id],
      objections: [],
      currentProcess: [{ text: "A spreadsheet the founder checks monthly", count: 1 }],
    });
    expect(JSON.stringify(evidence)).not.toMatch(/security/i);
  });

  it("stamps from the row a first call closed when that call kept no offer", () => {
    const { id, prospectId } = firstCall({ ...OFFER, named: NAMED });
    recordCall(prospectId, { outcome: "interested", firstTouchQueueId: id, noOffer: true });
    ledger.recordOutcome({ prospectId, outcome: "deal_won" });
    expect(stamps(prospectId)).toEqual([{ outcome: "deal_won", ...under(2) }]);
  });
});
