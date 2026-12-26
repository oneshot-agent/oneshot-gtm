import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import type { CallOfferSnapshot, CallOutcome, DealOutcome } from "@oneshot-gtm/shared-types";
import { adoptLedgerBunRelease, Ledger } from "../src/ledger.ts";
import { LEDGER_MIGRATIONS, LEDGER_SCHEMA_VERSION } from "../src/ledger-schema.ts";
import { outcomeToValueTag } from "../src/oneshot.ts";

// Results by offer: a call counts under the named offer version it kept, a
// deal outcome under the one stamped on it when it was recorded.

const named = {
  id: "stalled-deals",
  name: "Stalled deals",
  problem: "deals that went quiet for timing are never picked up again",
  question: "when a deal stalls on timing, who goes back to it later?",
  work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
  verify: "reopened deals, counted against a definition agreed before the start",
};

let path: string;
let ledger: Ledger;
let people = 0;

beforeEach(() => {
  path = join(tmpdir(), `offer-stats-${process.pid}-${Math.random().toString(36).slice(2)}.sqlite`);
  ledger = new Ledger(path);
});

afterEach(() => {
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
});

const rawDb = (): Database => (ledger as unknown as { db: Database }).db;
const prospect = (): number => ledger.upsertProspect({ email: `p${++people}@acme.test` });

/** The offer a call keeps: fitted from `version` of the named offer, or from none. */
function snapshot(version: number | null, text = "reopen your stalled deals"): CallOfferSnapshot {
  return {
    key: `key-${version ?? "none"}`,
    ref: `ref-${version ?? "none"}`,
    offer: text,
    steps: "review the batch",
    evidence: [],
    ...(version ? { named: { id: named.id, version } } : {}),
  };
}

function call(
  prospectId: number,
  outcome: CallOutcome,
  opts: {
    version?: number | null;
    at?: string;
    objection?: string;
    nextStep?: string;
  } = {},
): number {
  return ledger.insertCall({
    prospectId,
    startedAt: opts.at ?? "2026-11-02T10:00:00Z",
    outcome,
    offer: opts.version === undefined ? null : snapshot(opts.version),
    ...(opts.objection ? { objection: opts.objection } : {}),
    ...(opts.nextStep ? { nextStep: opts.nextStep } : {}),
  });
}

/** Record a deal outcome as if at `at` (`YYYY-MM-DD HH:MM:SS`, the form the column keeps). */
function deal(prospectId: number, outcome: DealOutcome, at: string): number {
  const id = ledger.recordOutcome({ prospectId, outcome });
  rawDb().prepare("UPDATE deal_outcomes SET recorded_at = ? WHERE id = ?").run(at, id);
  return id;
}

const stamp = (id: number) =>
  rawDb()
    .query("SELECT named_offer_id, named_offer_version FROM deal_outcomes WHERE id = ?")
    .get(id);

const row = (version: number | null) =>
  ledger.offerVersionStats().find((r) => (r.named?.version ?? null) === version);

describe("migration 73", () => {
  it("adds the offer columns to a v71 ledger and leaves its deal outcomes as they were", () => {
    expect(LEDGER_MIGRATIONS.find((m) => m.name === "deal-outcome-offer")?.version).toBe(73);
    const prospectId = prospect();
    ledger.recordOutcome({ prospectId, outcome: "deal_won", amountUsd: 900, notes: "signed" });
    ledger.close();
    const raw = new Database(path);
    const before = raw.query("SELECT * FROM deal_outcomes").all() as Record<string, unknown>[];
    for (const column of ["named_offer_id", "named_offer_version"]) {
      raw.exec(`ALTER TABLE deal_outcomes DROP COLUMN ${column}`);
      for (const r of before) delete r[column];
    }
    raw.exec("PRAGMA user_version = 71");
    raw.close();
    adoptLedgerBunRelease(path);
    ledger = new Ledger(path);
    const db = rawDb();
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: LEDGER_SCHEMA_VERSION });
    expect(db.query("SELECT * FROM deal_outcomes").all()).toEqual(
      before.map((r) => ({ ...r, named_offer_id: null, named_offer_version: null })),
    );
    expect(before).toMatchObject([{ outcome: "deal_won", amount_usd: 900, notes: "signed" }]);
  });
});

describe("the offer a deal outcome is recorded under", () => {
  const sequence = (prospectId: number, playName: string, version: number | null) =>
    ledger.enrollCadence({
      prospectId,
      playName,
      nextDueAt: "2026-11-03T10:00:00Z",
      offer: {
        offer: {
          offer: "reopen your stalled deals",
          steps: "review the batch",
          ...(version ? { named: { id: named.id, version } } : {}),
        },
        candidates: [],
        origin: "derived",
      },
    });

  it("is the one their latest conversation call kept, whatever their sequence carries now", () => {
    const p = prospect();
    sequence(p, "job-change", 3);
    call(p, "interested", { version: 1, at: "2026-11-01T10:00:00Z" });
    call(p, "not_now", { version: 2, at: "2026-11-02T10:00:00Z" });
    // A later call where nobody spoke is not what the deal came from.
    call(p, "voicemail", { version: 3, at: "2026-11-03T10:00:00Z" });
    expect(stamp(ledger.recordOutcome({ prospectId: p, outcome: "pilot_paid" }))).toEqual({
      named_offer_id: named.id,
      named_offer_version: 2,
    });
  });

  it("is their sequence's offer when they have no conversation call", () => {
    const p = prospect();
    sequence(p, "job-change", 2);
    call(p, "no_answer", { version: 1 });
    const id = ledger.recordOutcome({ prospectId: p, outcome: "deal_won" });
    expect(stamp(id)).toEqual({ named_offer_id: named.id, named_offer_version: 2 });
  });

  it("reads the play named, and is null for an offer fitted from no named offer", () => {
    const p = prospect();
    sequence(p, "job-change", 2);
    sequence(p, "show-hn", null);
    const lost = ledger.recordOutcome({ prospectId: p, playName: "show-hn", outcome: "deal_lost" });
    expect(stamp(lost)).toEqual({ named_offer_id: null, named_offer_version: null });
    const won = ledger.recordOutcome({
      prospectId: p,
      playName: "job-change",
      outcome: "deal_won",
    });
    expect(stamp(won)).toEqual({ named_offer_id: named.id, named_offer_version: 2 });
  });

  it("is their sent queue row's offer when they have no sequence, of the play named", () => {
    const p = prospect();
    const sent = (playName: string, version: number) => {
      const id = ledger.enqueueTarget({
        playName,
        dedupeKey: `${playName}:${p}`,
        source: "test",
        payload: {
          offer: {
            offer: "reopen your stalled deals",
            steps: "review the batch",
            named: { id: named.id, version },
          },
        },
      })!;
      ledger.setQueueProspectId(id, p);
      ledger.setQueueStatus({ id, status: "sent" });
    };
    sent("job-change", 2);
    sent("show-hn", 3);
    const id = ledger.recordOutcome({ prospectId: p, playName: "job-change", outcome: "deal_won" });
    expect(stamp(id)).toEqual({ named_offer_id: named.id, named_offer_version: 2 });
    // A sequence comes first, whatever the row says.
    sequence(p, "job-change", 1);
    const later = ledger.recordOutcome({
      prospectId: p,
      playName: "job-change",
      outcome: "deal_won",
    });
    expect(stamp(later)).toEqual({ named_offer_id: named.id, named_offer_version: 1 });
  });

  it("is null with no call and no sequence offer", () => {
    const p = prospect();
    ledger.enrollCadence({
      prospectId: p,
      playName: "job-change",
      nextDueAt: "2026-11-03T10:00:00Z",
    });
    call(p, "interested");
    expect(stamp(ledger.recordOutcome({ prospectId: p, outcome: "ghosted" }))).toEqual({
      named_offer_id: null,
      named_offer_version: null,
    });
  });
});

describe("pilot_paid among the deal outcomes", () => {
  it("ranks between qualified and won, and a loss still ranks nowhere", () => {
    const rank = (outcomes: DealOutcome[]): number | null => {
      const p = prospect();
      const id = ledger.enqueueTarget({
        playName: "job-change",
        payload: { name: "x" },
        dedupeKey: `k-${p}`,
        source: "test",
      })!;
      ledger.setQueueProspectId(id, p);
      ledger.setQueueStatus({ id, status: "sent" });
      for (const outcome of outcomes) ledger.recordOutcome({ prospectId: p, outcome });
      return ledger.listSentOutcomeRows().find((r) => r.id === id)!.deal_rank;
    };
    expect(rank(["sql_qualified"])).toBe(3);
    expect(rank(["sql_qualified", "pilot_paid"])).toBe(4);
    expect(rank(["pilot_paid", "deal_won"])).toBe(5);
    expect(rank(["pilot_paid", "deal_lost"])).toBe(4);
    expect(rank(["deal_lost"])).toBeNull();
  });

  it("tags as qualified, never as revenue, and is no loss by play", () => {
    expect(outcomeToValueTag("pilot_paid", 4000)).toEqual({
      type: "qualified",
      label: "paid pilot",
    });
    ledger.recordOutcome({ prospectId: prospect(), playName: "job-change", outcome: "pilot_paid" });
    expect(ledger.outcomesByPlay()).toMatchObject([{ won: 0, lost: 0, ghosted: 0 }]);
  });
});

describe("offerVersionStats", () => {
  it("counts attempts and conversations per version, and a call with no named offer apart", () => {
    const [a, b, c] = [prospect(), prospect(), prospect()] as const;
    call(a, "no_answer", { version: 1 });
    call(a, "interested", { version: 1 });
    call(b, "voicemail", { version: 2 });
    call(b, "not_interested", { version: 2 });
    call(b, "meeting_booked", { version: 2 });
    call(c, "not_now", { version: null });
    call(c, "gatekeeper");
    // Not logged yet: no attempt.
    ledger.insertCall({ prospectId: c, startedAt: "2026-11-02T11:00:00Z", offer: snapshot(1) });
    expect(ledger.offerVersionStats().map((r) => [r.named, r.attempts, r.conversations])).toEqual([
      [{ id: named.id, version: 1 }, 2, 1],
      [{ id: named.id, version: 2 }, 3, 2],
      [null, 2, 1],
    ]);
  });

  it("keeps a call under the version it was made with after the named offer is edited", () => {
    const p = prospect();
    const v1 = ledger.ensureNamedOfferVersion(named);
    call(p, "interested", { version: v1 });
    const v2 = ledger.ensureNamedOfferVersion({ ...named, question: "who owns a quiet deal?" });
    expect([v1, v2]).toEqual([1, 2]);
    call(p, "not_now", { version: v2, at: "2026-11-05T10:00:00Z" });
    deal(p, "pilot_paid", "2026-11-06 10:00:00");
    expect(row(1)).toMatchObject({ attempts: 1, conversations: 1, paidPilots: 0 });
    expect(row(2)).toMatchObject({ attempts: 1, conversations: 1, paidPilots: 1 });
  });

  it("reads objections and next steps from the confirmed columns, never the suggestion", () => {
    const [a, b] = [prospect(), prospect()] as const;
    const first = call(a, "not_now", {
      version: 1,
      at: "2026-11-01T10:00:00Z",
      objection: "  Budget is frozen ",
      nextStep: "Call back in March",
    });
    call(b, "not_interested", {
      version: 1,
      at: "2026-11-02T10:00:00Z",
      objection: "budget is FROZEN",
    });
    call(b, "interested", {
      version: 1,
      at: "2026-11-03T10:00:00Z",
      objection: "Already has a tool",
    });
    call(a, "interested", { version: 1, at: "2026-11-04T10:00:00Z", objection: "No owner for it" });
    // The transcript's unconfirmed suggestion names another objection and next step.
    rawDb()
      .prepare("UPDATE calls SET summary_json = ? WHERE id = ?")
      .run(
        JSON.stringify({
          outcome: "not_now",
          note: "Security review blocks it",
          commitments: ["Send the security questionnaire"],
          findings: [
            { label: "Concern", text: "Security review blocks it" },
            { label: "Next step", text: "Send the security questionnaire" },
          ],
        }),
        first,
      );
    const stats = row(1)!;
    // Grouped without case or outer spaces, worded as last written; ties go to the latest.
    expect(stats.objections).toEqual([
      { text: "budget is FROZEN", count: 2 },
      { text: "No owner for it", count: 1 },
      { text: "Already has a tool", count: 1 },
    ]);
    expect(stats.nextSteps).toEqual([{ text: "Call back in March", count: 1 }]);
    expect(JSON.stringify(stats)).not.toMatch(/security/i);
  });

  it("keeps the five most frequent notes", () => {
    const p = prospect();
    for (let i = 1; i <= 6; i++) {
      for (let n = 0; n < i; n++) call(p, "not_now", { version: 1, objection: `objection ${i}` });
    }
    expect(row(1)!.objections.map((o) => o.count)).toEqual([6, 5, 4, 3, 2]);
  });

  it("tells an open pilot from one closed by a later won, lost or ghosted", () => {
    const all = [prospect(), prospect(), prospect(), prospect(), prospect()] as const;
    const [open, won, lost, ghosted, reopened] = all;
    for (const p of all) call(p, "interested", { version: 1 });
    deal(open, "pilot_paid", "2026-11-10 10:00:00");
    deal(won, "pilot_paid", "2026-11-10 10:00:00");
    deal(won, "deal_won", "2026-11-20 10:00:00");
    deal(lost, "pilot_paid", "2026-11-10 10:00:00");
    deal(lost, "deal_lost", "2026-11-20 10:00:00");
    deal(ghosted, "pilot_paid", "2026-11-10 10:00:00");
    deal(ghosted, "ghosted", "2026-11-20 10:00:00");
    // Lost first, then a pilot: the pilot is open, and the earlier loss no longer counts.
    deal(reopened, "deal_lost", "2026-11-05 10:00:00");
    deal(reopened, "pilot_paid", "2026-11-10 10:00:00");
    expect(row(1)).toMatchObject({ paidPilots: 5, openPilots: 2, contracts: 1, losses: 2 });
  });

  it("never counts an open pilot as a loss, and a pilot closed in the same second is closed", () => {
    const [open, closed] = [prospect(), prospect()] as const;
    deal(open, "pilot_paid", "2026-11-10 10:00:00");
    expect(row(null)).toMatchObject({ paidPilots: 1, openPilots: 1, contracts: 0, losses: 0 });
    deal(closed, "pilot_paid", "2026-11-10 10:00:00");
    deal(closed, "ghosted", "2026-11-10 10:00:00");
    expect(row(null)).toMatchObject({ paidPilots: 2, openPilots: 1, contracts: 0, losses: 1 });
  });

  it("counts no loss once a pilot or a contract follows it", () => {
    const [viaPilot, direct] = [prospect(), prospect()] as const;
    deal(viaPilot, "ghosted", "2026-11-01 10:00:00");
    deal(viaPilot, "pilot_paid", "2026-11-05 10:00:00");
    deal(viaPilot, "deal_won", "2026-11-09 10:00:00");
    expect(row(null)).toMatchObject({ paidPilots: 1, openPilots: 0, contracts: 1, losses: 0 });
    deal(direct, "ghosted", "2026-11-01 10:00:00");
    deal(direct, "deal_won", "2026-11-09 10:00:00");
    expect(row(null)).toMatchObject({ contracts: 2, losses: 0 });
  });

  it("still counts a loss recorded after a win, beside the contract", () => {
    const p = prospect();
    deal(p, "deal_won", "2026-11-01 10:00:00");
    deal(p, "deal_lost", "2026-11-09 10:00:00");
    expect(row(null)).toMatchObject({ contracts: 1, losses: 1 });
  });

  it("counts a pilot that was then lost as a loss, and not as open", () => {
    const p = prospect();
    deal(p, "pilot_paid", "2026-11-01 10:00:00");
    deal(p, "deal_lost", "2026-11-09 10:00:00");
    expect(row(null)).toMatchObject({ paidPilots: 1, openPilots: 0, contracts: 0, losses: 1 });
  });

  it("keeps only a prospect's latest pilot open when they paid under two versions", () => {
    const p = prospect();
    call(p, "interested", { version: 1, at: "2026-11-01T10:00:00Z" });
    deal(p, "pilot_paid", "2026-11-02 10:00:00");
    call(p, "interested", { version: 2, at: "2026-11-03T10:00:00Z" });
    deal(p, "pilot_paid", "2026-11-04 10:00:00");
    expect(row(1)).toMatchObject({ paidPilots: 1, openPilots: 0 });
    expect(row(2)).toMatchObject({ paidPilots: 1, openPilots: 1 });
  });

  it("gives the median days from first call to contract for 1, 2 and 3 contracts, else null", () => {
    const contract = (days: number): void => {
      const p = prospect();
      call(p, "no_answer", { version: 1, at: "2026-11-01T10:00:00Z" });
      call(p, "interested", { version: 1, at: "2026-11-02T10:00:00Z" });
      const at = new Date(Date.parse("2026-11-01T10:00:00Z") + days * 86_400_000);
      deal(p, "deal_won", at.toISOString().slice(0, 19).replace("T", " "));
    };
    call(prospect(), "interested", { version: 1 });
    expect(row(1)).toMatchObject({ contracts: 0, medianDaysToContract: null });
    contract(10);
    expect(row(1)).toMatchObject({ contracts: 1, medianDaysToContract: 10 });
    contract(21);
    expect(row(1)).toMatchObject({ contracts: 2, medianDaysToContract: 15.5 });
    contract(40.5);
    expect(row(1)).toMatchObject({ contracts: 3, medianDaysToContract: 21 });
    // It is its own figure: the counts beside it are what they were.
    expect(row(1)).toMatchObject({ attempts: 7, conversations: 4, losses: 0 });
  });

  it("measures a contract only from a call made with that same version", () => {
    const p = prospect();
    call(p, "interested", { version: 1, at: "2026-11-01T10:00:00Z" });
    call(p, "interested", { version: 2, at: "2026-11-11T10:00:00Z" });
    deal(p, "deal_won", "2026-11-15 10:00:00");
    expect(row(2)).toMatchObject({ contracts: 1, medianDaysToContract: 4 });
    expect(row(1)).toMatchObject({ contracts: 0, medianDaysToContract: null });
  });

  it("filters by date, and puts unstamped outcomes with no named offer", () => {
    const [a, b] = [prospect(), prospect()] as const;
    call(a, "interested", { version: 1, at: "2026-11-01T10:00:00Z" });
    call(b, "interested", { version: 1, at: "2026-11-20T10:00:00Z" });
    deal(a, "pilot_paid", "2026-11-02 10:00:00");
    deal(b, "deal_won", "2026-11-25 10:00:00");
    rawDb().exec("UPDATE deal_outcomes SET named_offer_id = NULL, named_offer_version = NULL");
    expect(ledger.offerVersionStats().map((r) => [r.named?.version ?? null, r.attempts])).toEqual([
      [1, 2],
      [null, 0],
    ]);
    expect(row(null)).toMatchObject({ paidPilots: 1, openPilots: 1, contracts: 1 });
    expect(ledger.offerVersionStats({ sinceIso: "2026-11-10T00:00:00.000Z" })).toMatchObject([
      { named: { version: 1 }, attempts: 1 },
      { named: null, paidPilots: 0, contracts: 1 },
    ]);
    expect(ledger.offerVersionStats({ sinceIso: "2026-12-01T00:00:00.000Z" })).toEqual([]);
  });
});
