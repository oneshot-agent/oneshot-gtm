import { describe, expect, it, vi } from "vitest";
import { getLedger, type QueueRow } from "@oneshot-gtm/core";

// POST /api/queue/import and /api/queue/import/outcome on a real ledger: the
// destination records each move it imports with the row, and its answer to
// the source's question of how a move ended is final either way.

vi.mock("@oneshot-gtm/find", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/find")>("@oneshot-gtm/find")),
  rederiveQueueRow: async () => ({ ok: false, reason: "test" }),
  ensureQueueRowOffer: async (row: QueueRow) => row,
}));

const { importQueueRowRoute, importRederiveSettled, queueImportOutcomeRoute } =
  await import("../src/api/queue.ts");
const ledger = getLedger();

let serial = 0;
const key = () => `import-commit-${++serial}@example.com`;
const post = (path: string, body: unknown) =>
  new Request(`http://127.0.0.1:3030/api/queue/${path}`, {
    method: "POST",
    headers: { host: "127.0.0.1:3030" },
    body: JSON.stringify(body),
  });
const request = (dedupeKey: string, moveId: string) => ({
  playName: "show-hn",
  dedupeKey,
  source: "manual",
  payload: { name: "Ada", email: dedupeKey },
  movedFrom: { workspace: "beta", queueId: 9, moveId },
});
const imported = async (dedupeKey: string, moveId: string) => {
  const res = await importQueueRowRoute(post("import", request(dedupeKey, moveId)));
  await importRederiveSettled();
  return res;
};
const asked = async (moveId: string) =>
  (await (await queueImportOutcomeRoute(post("import/outcome", { moveId }))).json()) as {
    outcome: string;
    queueId: number | null;
  };

describe("the destination of a move", () => {
  it("answers imported, with the row, once the import landed", async () => {
    const dedupeKey = key();
    const res = await imported(dedupeKey, "landed");
    expect(res.status).toBe(201);
    const { queueId } = (await res.json()) as { queueId: number };
    expect(await asked("landed")).toEqual({
      outcome: "imported",
      queueId,
      ledger: ledger.ledgerIdentity(),
    });
  });

  it("answers refused when asked first, and then never imports that move", async () => {
    const dedupeKey = key();
    expect(await asked("late")).toMatchObject({ outcome: "refused", queueId: null });
    const res = await imported(dedupeKey, "late");
    expect(res.status).toBe(409);
    expect(ledger.getQueueRowByDedupe("show-hn", dedupeKey)).toBeFalsy();
  });

  it("leaves a row it would reopen exactly as it was when the move was refused first", async () => {
    const dedupeKey = key();
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: dedupeKey },
      dedupeKey,
      source: "manual",
    })!;
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: "earlier" });
    const before = ledger.getQueueRow(id)!;
    await asked("late-reopen");
    expect((await imported(dedupeKey, "late-reopen")).status).toBe(409);
    expect(ledger.getQueueRow(id)).toEqual(before);
  });

  it("answers a repeated delivery of a move that landed with the same row", async () => {
    const dedupeKey = key();
    const first = (await (await imported(dedupeKey, "twice")).json()) as { queueId: number };
    // Reviewed meanwhile: a replay must not reopen it or drop its draft.
    ledger.setQueueDraft({
      id: first.queueId,
      draft: { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true },
    });
    ledger.approveQueueRowAsReviewed({
      id: first.queueId,
      revision: ledger.getQueueRow(first.queueId)!.revision!,
    });
    const before = ledger.getQueueRowByDedupe("show-hn", dedupeKey);
    const again = await imported(dedupeKey, "twice");
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ queueId: first.queueId, reused: true });
    expect(ledger.getQueueRowByDedupe("show-hn", dedupeKey)).toEqual(before);
  });

  it("refuses to reopen a row whose own move out has not heard back", async () => {
    const dedupeKey = key();
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: dedupeKey },
      dedupeKey,
      source: "manual",
    })!;
    ledger.reserveQueueMove({
      moveId: "out",
      destination: "beta",
      destinationLedger: "L",
      id,
      notes: "moved to beta #0a0b0c0d",
    });
    const res = await imported(dedupeKey, "back");
    expect(res.status).toBe(409);
    expect(ledger.getQueueRow(id)!.status).toBe("rejected");
    expect((await asked("back")).outcome).toBe("refused");
  });

  it("takes a person it moved out back, releasing the hold its earlier move kept", async () => {
    const dedupeKey = key();
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: dedupeKey },
      dedupeKey,
      source: "manual",
    })!;
    ledger.reserveQueueMove({
      moveId: "away",
      destination: "beta",
      destinationLedger: "L",
      id,
      notes: "moved to beta #1a2b3c4d",
    });
    ledger.settleQueueMove({ moveId: "away", id, imported: true });
    expect(ledger.moveRefusal(ledger.getQueueRow(id)!)).toBe("moved");
    expect((await imported(dedupeKey, "home")).status).toBe(200);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", notes: "moved from beta" });
    expect(ledger.moveRefusal(ledger.getQueueRow(id)!)).toBeNull();
  });

  it("keeps the hold of a move to a workspace other than the one the person came back from", async () => {
    const dedupeKey = key();
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: dedupeKey },
      dedupeKey,
      source: "manual",
    })!;
    ledger.reserveQueueMove({
      moveId: "to-gamma",
      destination: "gamma",
      destinationLedger: "G",
      id,
      notes: "moved to gamma #2b3c4d5e",
    });
    ledger.settleQueueMove({ moveId: "to-gamma", id, imported: true });
    // An import that names beta as where the person came from.
    expect((await imported(dedupeKey, "from-beta")).status).toBe(200);
    expect(ledger.moveRefusal(ledger.getQueueRow(id)!)).toBe("moved");
  });
});
