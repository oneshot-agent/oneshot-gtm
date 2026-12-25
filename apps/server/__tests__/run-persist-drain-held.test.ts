import { expect, it, vi } from "vitest";
import { getLedger } from "@oneshot-gtm/core";
import {
  mismatchedQueueTargets,
  persistDraftsToQueue,
  queueOffersFor,
  queueRevisionsFor,
  queueRowsAtIntake,
} from "../src/api/run.ts";

// A /run preview replaces an approved row's draft; the drain's live-refusal
// marker must survive it, or each preview would hand the row another redraft.

function rowWithDraft(key: string, drainHeld: boolean): void {
  const ledger = getLedger();
  const id = ledger.enqueueTarget({
    playName: "stack-consolidation",
    payload: { name: "Sam", email: `${key}@acme.example` },
    dedupeKey: key,
    source: "test",
  })!;
  ledger.setQueueDraft({
    id,
    draft: {
      subject: "hi",
      body: "body",
      flags: ["ai-vocab"],
      sent: false,
      receiptIds: [],
      dryRun: false,
      ...(drainHeld ? { drainHeld: true } : {}),
    },
  });
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
}

function preview(key: string): Record<string, unknown> {
  persistDraftsToQueue({
    playName: "stack-consolidation",
    drafted: [{ subject: "hi", body: "new body", flags: [], receiptIds: [], sent: false }],
    dryRun: true,
    indexToDedupeKey: new Map([[0, key]]),
  });
  const row = getLedger().getQueueRowByDedupe("stack-consolidation", key)!;
  return JSON.parse(row.last_draft_json!) as Record<string, unknown>;
}

it("a /run preview of a row a live drain held keeps the marker", () => {
  rowWithDraft("held", true);
  const draft = preview("held");
  expect(draft["body"]).toBe("new body");
  expect(draft["drainHeld"]).toBe(true);
});

it("a /run preview of a row no live drain held adds none", () => {
  rowWithDraft("clean", false);
  expect("drainHeld" in preview("clean")).toBe(false);
});

it("the marker comes from the draft being replaced, not an earlier read of the row", () => {
  rowWithDraft("stale", true);
  const ledger = getLedger();
  const stale = ledger.getQueueRowByDedupe("stack-consolidation", "stale")!;
  // Another process clears the saved draft after /run read the held row.
  ledger.setQueueDraft({
    id: stale.id,
    draft: { subject: "hi", body: "reset", flags: [], sent: false, receiptIds: [], dryRun: false },
  });
  const byDedupe = ledger.getQueueRowByDedupe.bind(ledger);
  ledger.getQueueRowByDedupe = () => stale;
  try {
    persistDraftsToQueue({
      playName: "stack-consolidation",
      drafted: [{ subject: "hi", body: "new body", flags: [], receiptIds: [], sent: false }],
      dryRun: true,
      indexToDedupeKey: new Map([[0, "stale"]]),
    });
  } finally {
    ledger.getQueueRowByDedupe = byDedupe;
  }
  const saved = JSON.parse(ledger.getQueueRow(stale.id)!.last_draft_json!) as Record<
    string,
    unknown
  >;
  expect(saved["body"]).toBe("new body");
  expect("drainHeld" in saved).toBe(false);
});

const OLD = {
  offer: "old",
  steps: "a",
  evidence: [],
  stage: "startup",
  level: "role" as const,
  version: "offer-v1",
  inputHash: "h",
  derivedAt: "2026-12-01T00:00:00.000Z",
};
const NEW = { ...OLD, offer: "new" };
const RERUN = "Reload the queue rows and run this row again.";

function queued(key: string, offer: typeof OLD | null, channel?: "linkedin" | "x"): number {
  return getLedger().enqueueTarget({
    playName: "stack-consolidation",
    payload: {
      name: "Sam",
      email: `${key}@acme.example`,
      handle: key,
      ...(offer ? { offer } : {}),
    },
    dedupeKey: key,
    source: "test",
    ...(channel ? { channel } : {}),
  })!;
}
const draftOf = (id: number) => {
  const json = getLedger().getQueueRow(id)!.last_draft_json;
  return json ? (JSON.parse(json) as Record<string, unknown>) : null;
};
const drafted = { subject: "hi", body: "written from the old offer", flags: [], receiptIds: [] };

it("a /run draft finished after its row's offer was edited is refused; with no edit it is stored", () => {
  const ledger = getLedger();
  const [edited, kept] = [queued("edited", OLD), queued("kept", OLD)];
  const body = {
    dryRun: true,
    targets: [{ offer: OLD }, { offer: OLD }],
    dedupeKeys: ["edited", "kept"],
  };
  // Read when drafting starts; the offer of one row is edited before its draft comes back.
  const revisions = queueRevisionsFor("stack-consolidation", body);
  const edit = { id: edited, patch: { offer: { offer: "new" } } };
  expect(ledger.patchLiveQueuePayload({ ...edit, discardDraftOnOfferChange: true })).toBe(true);
  // Research landing on the other row changes it, not its offer.
  expect(ledger.patchLiveQueuePayload({ id: kept, patch: { companyResearch: "late" } })).toBe(true);
  const refused = persistDraftsToQueue({
    playName: "stack-consolidation",
    drafted: [
      { ...drafted, sent: false },
      { ...drafted, sent: false },
    ],
    dryRun: true,
    indexToDedupeKey: new Map([
      [0, "edited"],
      [1, "kept"],
    ]),
    revisions,
    submittedOffers: queueOffersFor(body),
  });
  expect(refused).toEqual([
    { index: 0, reason: `The row's offer changed after this page loaded it. ${RERUN}` },
  ]);
  expect(draftOf(edited)).toBeNull();
  expect(draftOf(kept)).toMatchObject({ body: "written from the old offer" });
});

it("a /run submitted from a page loaded before the offer changed is refused, whatever the play wrote", () => {
  // The row's offer was edited after the page loaded; the run is sent with the old one.
  const stale = queued("stale-grid", NEW);
  const current = queued("current-grid", NEW);
  const store = (key: string, submitted: unknown, written: typeof OLD) => {
    const sent = { dryRun: true, targets: [{ offer: submitted }], dedupeKeys: [key] };
    return persistDraftsToQueue({
      playName: "stack-consolidation",
      drafted: [{ ...drafted, sent: false, offer: written }],
      dryRun: true,
      indexToDedupeKey: new Map([[0, key]]),
      // Unchanged since the run was sent: the revision check alone lets it through.
      revisions: queueRevisionsFor("stack-consolidation", sent),
      submittedOffers: queueOffersFor(sent),
    });
  };
  const reason = `The row's offer changed after this page loaded it. ${RERUN}`;
  // The page sends objects as JSON text; the play even wrote from the row's current offer.
  expect(store("stale-grid", JSON.stringify(OLD), NEW)).toEqual([{ index: 0, reason }]);
  expect(draftOf(stale)).toBeNull();
  expect(store("current-grid", NEW, NEW)).toEqual([]);
  expect(draftOf(current)).toMatchObject({ body: "written from the old offer" });
  // A target that names no offer asserts none: the row's revision alone decides.
  for (const none of [undefined, null, " "]) {
    const key = `names-none-${String(none)}`;
    const id = queued(key, NEW);
    expect(store(key, none, NEW)).toEqual([]);
    expect(draftOf(id)).not.toBeNull();
  }
});

it("two targets that name one row are each judged by the offer they were submitted with", () => {
  const id = queued("named-twice", NEW);
  // The first carries the old offer, the second the row's own.
  const sent = {
    dryRun: true,
    targets: [{ offer: OLD }, { offer: NEW }],
    dedupeKeys: ["named-twice", "named-twice"],
  };
  const refused = persistDraftsToQueue({
    playName: "stack-consolidation",
    drafted: [
      { ...drafted, sent: false, body: "from the old offer" },
      { ...drafted, sent: false, body: "from the row's offer" },
    ],
    dryRun: true,
    indexToDedupeKey: new Map([
      [0, "named-twice"],
      [1, "named-twice"],
    ]),
    revisions: queueRevisionsFor("stack-consolidation", sent),
    submittedOffers: queueOffersFor(sent),
  });
  expect(refused).toEqual([
    { index: 0, reason: `The row's offer changed after this page loaded it. ${RERUN}` },
  ]);
  expect(draftOf(id)).toMatchObject({ body: "from the row's offer" });
});

const OWN_OFFER =
  "This run wrote a new offer for this row. Refresh the row's offer in the queue, then run it again.";

it("a /run that wrote an offer of its own leaves the row as it is and is refused", () => {
  const ledger = getLedger();
  const run = (key: string, submitted: unknown, written: typeof OLD) => {
    const sent = { dryRun: true, targets: [{ offer: submitted }], dedupeKeys: [key] };
    return persistDraftsToQueue({
      playName: "stack-consolidation",
      drafted: [{ ...drafted, sent: false, offer: written, offerCandidates: [written, OLD] }],
      dryRun: true,
      indexToDedupeKey: new Map([[0, key]]),
      revisions: queueRevisionsFor("stack-consolidation", sent),
      submittedOffers: queueOffersFor(sent),
    });
  };
  // The page held the row's offer or named none: the same each time.
  for (const [key, rowOffer, submitted] of [
    ["own-over-current", OLD, OLD],
    ["own-over-unnamed", OLD, undefined],
  ] as const) {
    const id = queued(key, rowOffer);
    const before = ledger.getQueueRow(id)!;
    expect(run(key, submitted, NEW)).toEqual([{ index: 0, reason: OWN_OFFER }]);
    const row = ledger.getQueueRow(id)!;
    expect(row.payload_json).toBe(before.payload_json);
    expect(row.last_draft_json).toBeNull();
  }
  // A row with no offer keeps the draft, and still gets no offer written.
  const bare = queued("own-over-none", null);
  const bareBefore = ledger.getQueueRow(bare)!.payload_json;
  expect(run("own-over-none", undefined, NEW)).toEqual([]);
  expect(draftOf(bare)).toMatchObject({ dryRun: true });
  expect(ledger.getQueueRow(bare)!.payload_json).toBe(bareBefore);
  // Written from the row's own offer: stored, with the row's offer as it was.
  const id = queued("own-is-current", OLD);
  const before = ledger.getQueueRow(id)!.payload_json;
  expect(run("own-is-current", undefined, OLD)).toEqual([]);
  expect(draftOf(id)).toMatchObject({ body: "written from the old offer", dryRun: true });
  expect(ledger.getQueueRow(id)!.payload_json).toBe(before);
});

it("a /run draft for a row on another channel is stored as before, whatever its offer", () => {
  const id = queued("on-linkedin", NEW, "linkedin");
  const sent = { dryRun: true, targets: [{ offer: OLD }], dedupeKeys: ["on-linkedin"] };
  const revisions = queueRevisionsFor("stack-consolidation", sent);
  getLedger().patchLiveQueuePayload({ id, patch: { offer: { steps: "b" } } });
  const refused = persistDraftsToQueue({
    playName: "stack-consolidation",
    drafted: [{ ...drafted, sent: false, offer: OLD }],
    dryRun: true,
    indexToDedupeKey: new Map([[0, "on-linkedin"]]),
    revisions,
    submittedOffers: queueOffersFor(sent),
  });
  expect(refused).toEqual([]);
  expect(draftOf(id)).toMatchObject({ body: "written from the old offer" });
  expect(
    (JSON.parse(getLedger().getQueueRow(id)!.payload_json) as (typeof sent.targets)[0]).offer,
  ).toMatchObject({ offer: "new" });
});

it("a /run never writes an offer onto a row that did not exist when it was checked", () => {
  const ledger = getLedger();
  const sent = { dryRun: true, targets: [{ offer: OLD }], dedupeKeys: ["appears-later"] };
  // Checked before the row exists: there is no revision to bind the draft to.
  const revisions = queueRevisionsFor("stack-consolidation", sent);
  const submittedOffers = queueOffersFor(sent);
  expect(revisions.size).toBe(0);
  const id = queued("appears-later", OLD);
  const refused = persistDraftsToQueue({
    playName: "stack-consolidation",
    drafted: [{ ...drafted, sent: false, offer: NEW, offerCandidates: [NEW] }],
    dryRun: true,
    indexToDedupeKey: new Map([[0, "appears-later"]]),
    revisions,
    submittedOffers,
  });
  // As on main: the draft is stored, and the row's offer is its own.
  expect(refused).toEqual([]);
  expect(draftOf(id)).toMatchObject({ body: "written from the old offer" });
  expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({
    offer: { offer: "old" },
  });
});

it("a /run whose one read of its rows fails still checks each row against its target", () => {
  queued("paired", OLD);
  const body = {
    dryRun: true,
    targets: [{ name: "Someone Else", email: "other@acme.example", handle: "other" }],
    dedupeKeys: ["paired"],
  };
  const failed = vi.spyOn(getLedger(), "inTransaction").mockImplementationOnce(() => {
    throw new Error("database is locked");
  });
  const intake = queueRowsAtIntake("stack-consolidation", body);
  failed.mockRestore();
  expect(intake).toBeUndefined();
  expect(mismatchedQueueTargets("stack-consolidation", body, intake)).toEqual([0]);
});
