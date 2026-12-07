import { describe, expect, it, vi } from "vitest";
import { currentWorkspaceName, getLedger, type QueueRow } from "@oneshot-gtm/core";

// POST /api/queue/import on a real ledger: an import whose sender has stopped
// waiting commits nothing, and a row moved back to the workspace that moved it
// out ends that move, so the move's late acknowledgement rejects nothing.

vi.mock("@oneshot-gtm/find", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/find")>("@oneshot-gtm/find")),
  rederiveQueueRow: async () => ({ ok: false, reason: "test" }),
  ensureQueueRowOffer: async (row: QueueRow) => row,
}));

const { importQueueRowRoute, importRederiveSettled } = await import("../src/api/queue.ts");
const ledger = getLedger();

let serial = 0;
const key = () => `import-commit-${++serial}@example.com`;
const post = (body: unknown) =>
  new Request("http://127.0.0.1:3030/api/queue/import", {
    method: "POST",
    headers: { host: "127.0.0.1:3030" },
    body: JSON.stringify(body),
  });
const request = (dedupeKey: string, extra: Record<string, unknown> = {}) => ({
  playName: "show-hn",
  dedupeKey,
  source: "manual",
  payload: { name: "Ada", email: dedupeKey },
  movedFrom: { workspace: "beta", queueId: 9 },
  ...extra,
});
const sourceRow = (dedupeKey: string): number => {
  const id = ledger.enqueueTarget({
    playName: "show-hn",
    payload: { name: "Ada", email: dedupeKey },
    dedupeKey,
    source: "manual",
  })!;
  ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id)!.revision! });
  return id;
};

describe("an import past the sender's commitBy", () => {
  it("writes no new row", async () => {
    const dedupeKey = key();
    const res = await importQueueRowRoute(post(request(dedupeKey, { commitBy: Date.now() - 1 })));
    expect(res.status).toBe(409);
    expect(ledger.getQueueRowByDedupe("show-hn", dedupeKey)).toBeFalsy();
  });

  it("leaves a row it would reopen exactly as it was", async () => {
    const dedupeKey = key();
    const id = sourceRow(dedupeKey);
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: "earlier" });
    const before = ledger.getQueueRow(id)!;
    const res = await importQueueRowRoute(post(request(dedupeKey, { commitBy: Date.now() - 1 })));
    expect(res.status).toBe(409);
    expect(ledger.getQueueRow(id)).toEqual(before);
  });

  it("commits before it", async () => {
    const dedupeKey = key();
    const res = await importQueueRowRoute(
      post(request(dedupeKey, { commitBy: Date.now() + 60_000 })),
    );
    expect(res.status).toBe(201);
    await importRederiveSettled();
    expect(ledger.getQueueRowByDedupe("show-hn", dedupeKey)?.status).toBe("pending");
  });
});

describe("a row moved back before the move that took it out reported", () => {
  /** The row as the destination sends it back: its provenance names this workspace's move. */
  const back = (dedupeKey: string, id: number, moveId: string) =>
    request(dedupeKey, {
      payload: {
        name: "Ada",
        email: dedupeKey,
        movedFrom: { workspace: currentWorkspaceName(), queueId: id, at: "x", moveId },
      },
    });

  it("stays open when that move's import is recorded late", async () => {
    const dedupeKey = key();
    const id = sourceRow(dedupeKey);
    ledger.reserveQueueMove({ moveId: "out", id, notes: "moved to beta #0a0b0c0d" });
    const res = await importQueueRowRoute(post(back(dedupeKey, id, "out")));
    expect(res.status).toBe(200);
    await importRederiveSettled();
    ledger.settleQueueMove({ moveId: "out", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", notes: "moved from beta" });
  });

  it("is still held by a move it did not come back from", async () => {
    const dedupeKey = key();
    const id = sourceRow(dedupeKey);
    const note = "moved to beta #1a2b3c4d";
    ledger.reserveQueueMove({ moveId: "out-again", id, notes: note });
    const res = await importQueueRowRoute(post(back(dedupeKey, id, "some-other-move")));
    expect(res.status).toBe(200);
    await importRederiveSettled();
    ledger.settleQueueMove({ moveId: "out-again", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: note });
  });

  it("is not ended by a request that did not come from this machine", async () => {
    const dedupeKey = key();
    const id = sourceRow(dedupeKey);
    const note = "moved to beta #2b3c4d5e";
    ledger.reserveQueueMove({ moveId: "out-remote", id, notes: note });
    const res = await importQueueRowRoute(
      new Request("https://gtm.example.ts.net/api/queue/import", {
        method: "POST",
        headers: { host: "gtm.example.ts.net", "tailscale-user-login": "member@example.com" },
        body: JSON.stringify(back(dedupeKey, id, "out-remote")),
      }),
    );
    expect(res.status).toBe(200);
    await importRederiveSettled();
    ledger.settleQueueMove({ moveId: "out-remote", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: note });
  });
});
