import { beforeAll, describe, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import { getLedger, type QueueRow } from "@oneshot-gtm/core";

// POST /api/queue/import and /api/queue/import/outcome on a real ledger: the
// destination records each move it imports with the row, and its answer to
// the source's question of how a move ended is final either way.

vi.mock("@oneshot-gtm/find", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/find")>("@oneshot-gtm/find")),
  rederiveQueueRow: async () => ({ ok: false, reason: "test" }),
  ensureQueueRowOffer: async (row: QueueRow) => row,
}));

const {
  importMovedQueueRowRoute,
  importQueueRowRoute,
  importRederiveSettled,
  queueImportOutcomeRoute,
} = await import("../src/api/queue.ts");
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
/** A source asking about a move an older build made of its row `queueId`, which sent no move id. */
const askedLegacy = async (queueId: number, dedupeKey: string, startedAt: string) =>
  (await (
    await queueImportOutcomeRoute(
      post("import/outcome", {
        legacy: { workspace: "beta", queueId, playName: "show-hn", dedupeKey },
        startedAt,
      }),
    )
  ).json()) as { outcome: string; queueId: number | null };
/** That build's import of the row: no move id. */
const importedLegacy = (queueId: number, dedupeKey: string) =>
  importQueueRowRoute(
    post("import", { ...request(dedupeKey, ""), movedFrom: { workspace: "beta", queueId } }),
  );
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
/** A move begun now: after this ledger was first opened, so one it answers for. */
const begunNow = () => new Date().toISOString();
/**
 * A source asking about its move, with when it began and the server session it
 * sent the move to; each is null for a build that does not say.
 */
const asked = async (
  moveId: string,
  startedAt: string | null = begunNow(),
  session: string | null = ledger.ledgerSession(),
) =>
  (await (
    await queueImportOutcomeRoute(
      post("import/outcome", {
        moveId,
        ...(startedAt ? { startedAt } : {}),
        ...(session ? { session } : {}),
      }),
    )
  ).json()) as {
    outcome: string;
    queueId: number | null;
  };
// Every move below begins after the ledger was opened.
beforeAll(() => new Promise((done) => setTimeout(done, 5)));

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
      session: ledger.ledgerSession(),
    });
  });

  it("answers refused when asked first, and then never imports that move", async () => {
    const dedupeKey = key();
    expect(await asked("late")).toMatchObject({ outcome: "refused", queueId: null });
    const res = await imported(dedupeKey, "late");
    expect(res.status).toBe(409);
    expect(ledger.getQueueRowByDedupe("show-hn", dedupeKey)).toBeFalsy();
  });

  it.each(["outcome", "outcome with legacy", "import", "import/v2"])(
    "rejects reserved legacy ids at %s ingress without fencing an unnamed import",
    async (ingress) => {
      const dedupeKey = key();
      const queueId = 40 + serial;
      const startedAt = begunNow();
      const moveId = `legacy:beta:${queueId}`;
      let res: Response;
      if (ingress.startsWith("outcome")) {
        res = await queueImportOutcomeRoute(
          post("import/outcome", {
            moveId,
            session: ledger.ledgerSession(),
            startedAt,
            ...(ingress === "outcome with legacy"
              ? { legacy: { workspace: "beta", queueId, playName: "show-hn", dedupeKey } }
              : {}),
          }),
        );
      } else {
        const blockedKey = key();
        const id = ledger.enqueueTarget({ ...request(blockedKey, moveId) })!;
        ledger.setQueueStatus({ id, status: "sent" });
        const before = ledger.getQueueRow(id);
        const route = ingress === "import" ? importQueueRowRoute : importMovedQueueRowRoute;
        res = await route(
          post(ingress, {
            ...request(blockedKey, moveId),
            movedFrom: { workspace: "beta", queueId, moveId },
            toLedger: ledger.ledgerIdentity(),
          }),
        );
        expect(ledger.getQueueRow(id)).toEqual(before);
      }
      const refused = ledger.legacyImportRefused({ workspace: "beta", queueId });
      const before = await askedLegacy(queueId, dedupeKey, startedAt);
      const late = await importedLegacy(queueId, dedupeKey);
      await importRederiveSettled();
      expect({ status: res.status, refused, before: before.outcome, late: late.status }).toEqual({
        status: 400,
        refused: false,
        before: "unknown",
        late: 201,
      });
      expect(await askedLegacy(queueId, dedupeKey, startedAt)).toMatchObject({
        outcome: "imported",
        queueId: ledger.getQueueRowByDedupe("show-hn", dedupeKey)!.id,
      });
    },
  );

  it("answers unknown, and records nothing, for a move begun before it was first opened or at no stated time", async () => {
    const dedupeKey = key();
    expect(await asked("begun-earlier", minutesAgo(60))).toMatchObject({ outcome: "unknown" });
    expect(await asked("begun-earlier", null)).toMatchObject({ outcome: "unknown" });
    expect((await imported(dedupeKey, "begun-earlier")).status).toBe(201);
    expect(await asked("begun-earlier", null)).toMatchObject({ outcome: "imported" });
  });

  it("answers unknown, and records nothing, to a source that sent the move to another server session or names none", async () => {
    const dedupeKey = key();
    expect(await asked("other-session", begunNow(), "an-earlier-session")).toMatchObject({
      outcome: "unknown",
      queueId: null,
    });
    expect(await asked("other-session", begunNow(), null)).toMatchObject({ outcome: "unknown" });
    // Nothing was recorded, so the import still lands, and any source is then told so.
    expect((await imported(dedupeKey, "other-session")).status).toBe(201);
    expect(await asked("other-session", begunNow(), "an-earlier-session")).toMatchObject({
      outcome: "imported",
    });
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

  it("answers a delivery it refused with the row another delivery of that move landed", async () => {
    const dedupeKey = key();
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: dedupeKey },
      dedupeKey,
      source: "manual",
    })!;
    ledger.setQueueStatus({ id, status: "approved" });
    ledger.claimQueueSendingMarker({ id, startedAtIso: new Date().toISOString() });
    // Another server on this ledger lands the move once this delivery's write has rolled back.
    const write = ledger.inTransaction.bind(ledger);
    const spy = vi.spyOn(ledger, "inTransaction").mockImplementation((fn) => {
      try {
        return write(fn);
      } catch (err) {
        ledger.recordQueueImport({ moveId: "raced", queueId: id });
        throw err;
      }
    });
    try {
      const res = await imported(dedupeKey, "raced");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ queueId: id, reused: true });
    } finally {
      spy.mockRestore();
    }
    expect((await asked("raced")).outcome).toBe("imported");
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

  it("refuses an import sent to another ledger under this workspace's name", async () => {
    const dedupeKey = key();
    const res = await importQueueRowRoute(
      post("import", { ...request(dedupeKey, "other-ledger"), toLedger: "not-this-one" }),
    );
    expect(res.status).toBe(409);
    expect(ledger.getQueueRowByDedupe("show-hn", dedupeKey)).toBeFalsy();
    const ok = await importQueueRowRoute(
      post("import", { ...request(dedupeKey, "this-ledger"), toLedger: ledger.ledgerIdentity() }),
    );
    expect(ok.status).toBe(201);
    await importRederiveSettled();
  });

  it("refuses a return while a move to another workspace still holds the person", async () => {
    const dedupeKey = key();
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: dedupeKey },
      dedupeKey,
      source: "manual",
    })!;
    ledger.reserveQueueMove({
      moveId: "to-gamma-held",
      destination: "gamma",
      destinationLedger: "G",
      id,
      notes: "moved to gamma #3c4d5e6f",
    });
    ledger.settleQueueMove({ moveId: "to-gamma-held", id, imported: true });
    const before = ledger.getQueueRow(id);
    const res = await imported(dedupeKey, "from-beta-held");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/gamma, which still holds/);
    expect(ledger.getQueueRow(id)).toEqual(before);
  });

  it("releases a move recorded before moves named their destination, by its own note", async () => {
    const dedupeKey = key();
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: dedupeKey },
      dedupeKey,
      source: "manual",
    })!;
    ledger.setQueueStatus({
      id,
      status: "rejected",
      decidedBy: "human",
      notes: "moved to beta #4d5e6f7a",
    });
    const raw = new Database(ledger.ledgerFile());
    try {
      raw
        .query(
          "INSERT INTO queue_moves (move_id, queue_id, state, started_at, reserved_note) VALUES (?, ?, 'imported', ?, ?)",
        )
        .run(`legacy-${id}`, id, new Date().toISOString(), "moved to beta #4d5e6f7a");
    } finally {
      raw.close();
    }
    expect(ledger.moveRefusal(ledger.getQueueRow(id)!)).toBe("moved");
    expect((await imported(dedupeKey, "legacy-home")).status).toBe(200);
    expect(ledger.moveRefusal(ledger.getQueueRow(id)!)).toBeNull();
  });

  it("answers for an older build's move by the person: imported while it holds them", async () => {
    const dedupeKey = key();
    const res = await importedLegacy(31, dedupeKey);
    expect(res.status).toBe(201);
    await importRederiveSettled();
    const { queueId } = (await res.json()) as { queueId: number };
    expect(await askedLegacy(31, dedupeKey, minutesAgo(1))).toEqual({
      outcome: "imported",
      queueId,
      ledger: ledger.ledgerIdentity(),
      session: ledger.ledgerSession(),
    });
  });

  it("answers unknown after a failed legacy import and confirms a later delivery only when it lands", async () => {
    const dedupeKey = key();
    const startedAt = begunNow();
    await new Promise((done) => setTimeout(done, 5));
    // The import arrives and its write fails: that build's source hears a server error.
    vi.spyOn(ledger, "enqueueTarget").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await expect(importedLegacy(32, dedupeKey)).rejects.toThrow("database is locked");
    expect(await askedLegacy(32, dedupeKey, startedAt)).toMatchObject({
      outcome: "unknown",
      queueId: null,
    });
    expect(ledger.legacyImportRefused({ workspace: "beta", queueId: 32 })).toBe(false);
    const late = await importedLegacy(32, dedupeKey);
    expect(late.status).toBe(201);
    await importRederiveSettled();
    const { queueId } = (await late.json()) as { queueId: number };
    expect(await askedLegacy(32, dedupeKey, startedAt)).toMatchObject({
      outcome: "imported",
      queueId,
    });
    // Another row of that source is not held back by it.
    expect((await importedLegacy(33, key())).status).toBe(201);
    await importRederiveSettled();
  });

  it("answers unknown for an older build's move whose import it never took, so one another server still holds can land", async () => {
    const dedupeKey = key();
    // The ledger held rows before the move began, and has kept its import count since.
    expect(await askedLegacy(34, dedupeKey, begunNow())).toMatchObject({ outcome: "unknown" });
    expect(ledger.legacyImportRefused({ workspace: "beta", queueId: 34 })).toBe(false);
    // An older build's server sharing this ledger writes the row it was handed: it asks nothing first.
    const queueId = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: dedupeKey, movedFrom: { workspace: "beta", queueId: 34 } },
      dedupeKey,
      source: "manual",
      notes: "moved from beta",
    });
    expect(queueId).not.toBeNull();
    expect(await askedLegacy(34, dedupeKey, begunNow())).toMatchObject({
      outcome: "imported",
      queueId,
    });
  });

  it("answers unknown for an older build's move begun after the import it failed to land", async () => {
    const dedupeKey = key();
    vi.spyOn(ledger, "enqueueTarget").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await expect(importedLegacy(35, dedupeKey)).rejects.toThrow("database is locked");
    await new Promise((done) => setTimeout(done, 5));
    // A later move of that row: the import this server failed was an earlier move's.
    expect(await askedLegacy(35, dedupeKey, begunNow())).toMatchObject({ outcome: "unknown" });
    expect(ledger.legacyImportRefused({ workspace: "beta", queueId: 35 })).toBe(false);
  });

  it("takes a reported move only with its id and the ledger it is meant for", async () => {
    const dedupeKey = key();
    const bare = await importMovedQueueRowRoute(
      post("import/v2", {
        ...request(dedupeKey, "x"),
        movedFrom: { workspace: "beta", queueId: 9 },
      }),
    );
    expect(bare.status).toBe(400);
    const noLedger = await importMovedQueueRowRoute(
      post("import/v2", request(dedupeKey, "v2-move")),
    );
    expect(noLedger.status).toBe(400);
    expect(ledger.getQueueRowByDedupe("show-hn", dedupeKey)).toBeFalsy();
    const ok = await importMovedQueueRowRoute(
      post("import/v2", { ...request(dedupeKey, "v2-move"), toLedger: ledger.ledgerIdentity() }),
    );
    expect(ok.status).toBe(201);
    await importRederiveSettled();
    expect((await asked("v2-move")).outcome).toBe("imported");
  });
});
