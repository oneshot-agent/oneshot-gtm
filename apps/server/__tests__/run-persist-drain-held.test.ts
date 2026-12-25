import { expect, it } from "vitest";
import { getLedger } from "@oneshot-gtm/core";
import { persistDraftsToQueue } from "../src/api/run.ts";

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
