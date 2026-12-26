import { afterEach, beforeEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Database } from "bun:sqlite";
import type { CallOutcome, NamedOffer } from "@oneshot-gtm/shared-types";
import { Ledger } from "../src/ledger.ts";
import { offerRevisionEvidence } from "../src/ledger-offer-evidence.ts";

// What a revised named offer is proposed from: the conversations held under
// the offer's current wording, and only what the founder confirmed of them.

const named: NamedOffer = {
  id: "stalled-deals",
  name: "Stalled deals",
  problem: "deals that went quiet for timing are never picked up again",
  question: "when a deal stalls on timing, who goes back to it later?",
  work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
  verify: "reopened deals, counted against a definition agreed before the start",
};
const other: NamedOffer = { ...named, id: "late-invoices", problem: "invoices are chased late" };

let path: string;
let ledger: Ledger;
let people = 0;

beforeEach(() => {
  path = join(
    tmpdir(),
    `offer-evidence-${process.pid}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(path);
});
afterEach(() => {
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
});

const rawDb = (): Database => (ledger as unknown as { db: Database }).db;

function call(
  outcome: CallOutcome,
  notes: { objection?: string; currentProcess?: string; nextStep?: string } = {},
  offer: { id: string; version: number } | null = { id: named.id, version: 1 },
): number {
  return ledger.insertCall({
    prospectId: ledger.upsertProspect({ email: `p${++people}@acme.test` }),
    startedAt: `2026-11-02T10:${String(people).padStart(2, "0")}:00Z`,
    outcome,
    offer: offer && {
      key: `key-${offer.id}-${offer.version}`,
      ref: `ref-${offer.id}-${offer.version}`,
      offer: "reopen your stalled deals",
      steps: "review the batch",
      evidence: [],
      named: offer,
    },
    ...notes,
  });
}

it("is null until the offer's current body has a version", () => {
  expect(offerRevisionEvidence(rawDb(), named)).toBeNull();
});

it("counts the conversations under the current version, with their confirmed notes", () => {
  expect(ledger.ensureNamedOfferVersion(named)).toBe(1);
  const a = call("interested", {
    objection: "We already chase these by hand",
    nextStep: "Send the batch",
  });
  const b = call("not_now", { objection: "we already chase these by hand" });
  const c = call("not_interested", { currentProcess: "A weekly spreadsheet review" });
  call("meeting_booked");
  expect(offerRevisionEvidence(rawDb(), named)).toEqual({
    version: 1,
    conversations: 4,
    callIds: [a, b, c],
    outcomes: { interested: 1, not_now: 1, not_interested: 1, meeting_booked: 1 },
    objections: [{ text: "we already chase these by hand", count: 2 }],
    currentProcess: [{ text: "A weekly spreadsheet review", count: 1 }],
    nextSteps: [{ text: "Send the batch", count: 1 }],
  });
});

it("leaves out missed calls, other versions, other offers and calls with no named offer", () => {
  ledger.ensureNamedOfferVersion(named);
  ledger.ensureNamedOfferVersion({ ...named, work: "review every stalled deal each month" });
  ledger.ensureNamedOfferVersion(other);
  const kept = call("interested", { objection: "No budget before the new year" });
  call("no_answer");
  call("voicemail");
  call("gatekeeper");
  call("interested", { objection: "Under the second wording" }, { id: named.id, version: 2 });
  call("interested", { objection: "About invoices" }, { id: other.id, version: 1 });
  call("interested", { objection: "With no named offer" }, null);
  const evidence = offerRevisionEvidence(rawDb(), named);
  expect(evidence).toMatchObject({ version: 1, conversations: 1, callIds: [kept] });
  expect(evidence?.objections).toEqual([{ text: "No budget before the new year", count: 1 }]);
  // The second wording has its own evidence, and reads none of the first's.
  expect(
    offerRevisionEvidence(rawDb(), { ...named, work: "review every stalled deal each month" }),
  ).toMatchObject({
    version: 2,
    conversations: 1,
    objections: [{ text: "Under the second wording", count: 1 }],
  });
});

it("never reads the transcript or its unconfirmed suggestion", () => {
  ledger.ensureNamedOfferVersion(named);
  const confirmed = call("interested", { objection: "Timing: they are mid-migration" });
  const unconfirmed = call("interested");
  for (const id of [confirmed, unconfirmed]) {
    rawDb()
      .prepare("UPDATE calls SET summary_json = ?, transcript_json = ?, note = ? WHERE id = ?")
      .run(
        JSON.stringify({
          outcome: "not_interested",
          note: "Suggested: the price is too high",
          commitments: ["Suggested: send a quote"],
          findings: [{ label: "Concern", text: "Suggested: the price is too high" }],
        }),
        JSON.stringify([{ speaker: "prospect", text: "Transcript: the price is too high" }]),
        "A free note about pricing",
        id,
      );
  }
  const evidence = offerRevisionEvidence(rawDb(), named);
  expect(evidence).toMatchObject({
    conversations: 2,
    callIds: [confirmed],
    outcomes: { interested: 2 },
    objections: [{ text: "Timing: they are mid-migration", count: 1 }],
    currentProcess: [],
    nextSteps: [],
  });
  expect(JSON.stringify(evidence)).not.toMatch(/price|quote|pricing/i);
});
