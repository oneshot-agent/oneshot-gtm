import { expect, it } from "vitest";
import { getLedger } from "@oneshot-gtm/core";
import { persistDraftsToQueue, queueRevisionsFor } from "../src/api/run.ts";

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

it("a /run draft finished after its row's offer was edited is not stored; with no edit it is", () => {
  const ledger = getLedger();
  const queued = (key: string) =>
    ledger.enqueueTarget({
      playName: "stack-consolidation",
      payload: { name: "Sam", email: `${key}@acme.example`, offer: { offer: "old", steps: "a" } },
      dedupeKey: key,
      source: "test",
    })!;
  const [edited, kept] = [queued("edited"), queued("kept")];
  const body = { dryRun: true, targets: [{}, {}], dedupeKeys: ["edited", "kept"] };
  // Read when drafting starts; the offer of one row is edited before its draft comes back.
  const revisions = queueRevisionsFor("stack-consolidation", body);
  const edit = { id: edited, patch: { offer: { offer: "new" } } };
  expect(ledger.patchLiveQueuePayload({ ...edit, discardDraftOnOfferChange: true })).toBe(true);
  const draft = { subject: "hi", body: "from the old offer", flags: [], receiptIds: [] };
  persistDraftsToQueue({
    playName: "stack-consolidation",
    drafted: [
      { ...draft, sent: false },
      { ...draft, sent: false },
    ],
    dryRun: true,
    indexToDedupeKey: new Map([
      [0, "edited"],
      [1, "kept"],
    ]),
    revisions,
  });
  expect(ledger.getQueueRow(edited)!.last_draft_json).toBeNull();
  expect(JSON.parse(ledger.getQueueRow(kept)!.last_draft_json!)).toMatchObject({
    body: "from the old offer",
  });
});

it("a /run draft written from an offer its row no longer has is not stored; from the current one it is", () => {
  const ledger = getLedger();
  const old = {
    offer: "old",
    steps: "a",
    evidence: [],
    stage: "startup",
    level: "role" as const,
    version: "offer-v1",
    inputHash: "h",
    derivedAt: "2026-12-01T00:00:00.000Z",
  };
  const now = { ...old, offer: "new" };
  // The grid was loaded with the old offer; the row's was edited before the run was sent.
  const id = ledger.enqueueTarget({
    playName: "stack-consolidation",
    payload: { name: "Sam", email: "grid@acme.example", offer: now },
    dedupeKey: "grid",
    source: "test",
  })!;
  const body = { dryRun: true, targets: [{}], dedupeKeys: ["grid"] };
  const store = (offer: typeof old, text: string) =>
    persistDraftsToQueue({
      playName: "stack-consolidation",
      drafted: [{ subject: "hi", body: text, flags: [], receiptIds: [], sent: false, offer }],
      dryRun: true,
      indexToDedupeKey: new Map([[0, "grid"]]),
      // Unchanged since the run was sent: the revision check alone lets it through.
      revisions: queueRevisionsFor("stack-consolidation", body),
    });
  store(old, "from the old offer");
  expect(ledger.getQueueRow(id)!.last_draft_json).toBeNull();
  store(now, "from the current offer");
  expect(JSON.parse(ledger.getQueueRow(id)!.last_draft_json!)).toMatchObject({
    body: "from the current offer",
    offerKey: ledger.offerVersionKey(now),
  });
  // And it never replaces a draft the row already has.
  store(old, "from the old offer");
  expect(JSON.parse(ledger.getQueueRow(id)!.last_draft_json!).body).toBe("from the current offer");
});
