import { expect, it } from "vitest";
import { getLedger } from "@oneshot-gtm/core";
import { persistDraftsToQueue, queueOffersFor, queueRevisionsFor } from "../src/api/run.ts";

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
  });
  expect(refused).toEqual([
    { index: 0, reason: `The row changed while its draft was being written. ${RERUN}` },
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

it("a /run that wrote a fresh offer stores it on the row with the draft written from it", () => {
  const ledger = getLedger();
  const id = queued("refreshed", OLD);
  const sent = { dryRun: true, targets: [{ offer: OLD }], dedupeKeys: ["refreshed"] };
  const refused = persistDraftsToQueue({
    playName: "stack-consolidation",
    // The page's offer was the row's; the play replaced it and drafted from the new one.
    drafted: [{ ...drafted, sent: false, offer: NEW, offerCandidates: [NEW, OLD] }],
    dryRun: true,
    indexToDedupeKey: new Map([[0, "refreshed"]]),
    revisions: queueRevisionsFor("stack-consolidation", sent),
    submittedOffers: queueOffersFor(sent),
  });
  expect(refused).toEqual([]);
  const payload = JSON.parse(ledger.getQueueRow(id)!.payload_json) as {
    offer: { offer: string };
    offerCandidates: Array<{ offer: string }>;
  };
  expect(payload.offer.offer).toBe("new");
  expect(payload.offerCandidates.map((o) => o.offer)).toEqual(["new", "old"]);
  expect(draftOf(id)).toMatchObject({ body: "written from the old offer", dryRun: true });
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

it("a /run target that named no offer never replaces the offer its row has", () => {
  const ledger = getLedger();
  const offerOf = (id: number) =>
    (JSON.parse(ledger.getQueueRow(id)!.payload_json) as { offer?: { offer: string } }).offer;
  const run = (key: string, written: typeof OLD) => {
    // The target omits the offer: the page loaded the row before it had one.
    const sent = { dryRun: true, targets: [{}], dedupeKeys: [key] };
    return persistDraftsToQueue({
      playName: "stack-consolidation",
      drafted: [{ ...drafted, sent: false, offer: written, offerCandidates: [written] }],
      dryRun: true,
      indexToDedupeKey: new Map([[0, key]]),
      revisions: queueRevisionsFor("stack-consolidation", sent),
      submittedOffers: queueOffersFor(sent),
    });
  };
  // The row gained an offer before the request; the play wrote another from scratch.
  const gained = queued("gained-offer", NEW);
  expect(run("gained-offer", OLD)).toEqual([
    { index: 0, reason: `The row has an offer this run did not load. ${RERUN}` },
  ]);
  expect(offerOf(gained)).toMatchObject({ offer: "new" });
  expect(draftOf(gained)).toBeNull();
  // The play wrote from the row's own offer: nothing to replace, the draft is stored.
  expect(run("gained-offer", NEW)).toEqual([]);
  expect(draftOf(gained)).not.toBeNull();
  // A row with no offer has none to replace: the one the play wrote goes on with its draft.
  const bare = queued("no-offer-yet", null);
  expect(run("no-offer-yet", NEW)).toEqual([]);
  expect(offerOf(bare)).toMatchObject({ offer: "new" });
  expect(draftOf(bare)).not.toBeNull();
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
