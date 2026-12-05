import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Ledger } from "../src/ledger.ts";

// Issue #983: a failed cross-workspace move puts the source row back through
// one compare-and-set UPDATE keyed on the note its reservation wrote. A row a
// later move (or the founder) rewrote meanwhile is left alone.

let ledger: Ledger;
let dbPath: string;

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-move-restore-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(dbPath);
});
afterEach(() => {
  vi.useRealTimers();
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

function reserved(notes: string | null, status: "pending" | "approved" = "pending"): number {
  const id = ledger.enqueueTarget({
    playName: "show-hn",
    payload: { name: "Ada", email: "ada@example.com" },
    dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
    source: "find:show-hn",
  })!;
  if (status === "approved") ledger.setQueueStatus({ id, status: "approved" });
  if (notes) ledger.setQueueNotes({ id, notes });
  ledger.setQueueStatus({
    id,
    status: "rejected",
    decidedBy: "human",
    decisionReason: "other",
    notes: `${notes ? `${notes} · ` : ""}moved to alpha #1a2b3c4d`,
  });
  return id;
}

describe("Ledger.restoreQueueMoveIf", () => {
  it("puts status and notes back while the row still carries the reservation note", () => {
    const id = reserved("looks good", "approved");
    const ok = ledger.restoreQueueMoveIf({
      id,
      reservedNotes: "looks good · moved to alpha #1a2b3c4d",
      status: "approved",
      notes: "looks good",
      revision: ledger.getQueueRow(id)!.revision,
    });
    expect(ok).toBe(true);
    const row = ledger.getQueueRow(id)!;
    expect(row).toMatchObject({ status: "approved", notes: "looks good", decision: "approve" });
    expect(row.approved_revision).toBe(row.revision);
    expect(row.decided_by).toBe("human");
    expect(row.send_started_at).toBeNull();
  });

  // The reservation withdrew an approval of the row as it was captured. What
  // replaced its content while it was reserved was never reviewed.
  it.each([
    [
      "an older build",
      (id: number) => {
        const raw = new Database(dbPath);
        try {
          const stored = raw
            .query(`UPDATE target_queue SET last_draft_json = ?, last_drafted_at = ? WHERE id = ?`)
            .run(JSON.stringify({ subject: "s", body: "replacement" }), "now", id);
          expect(stored.changes).toBe(1);
        } finally {
          raw.close();
        }
      },
    ],
    [
      "this build",
      (id: number) =>
        ledger.updateQueuePayload({ id, payload: { name: "Ada", email: "other@example.com" } }),
    ],
  ])("returns an approved row %s rewrote while reserved to pending", (_who, rewrite) => {
    const id = reserved("looks good", "approved");
    const captured = ledger.getQueueRow(id)!.revision!;
    rewrite(id);
    expect(ledger.getQueueRow(id)!.revision).toBeGreaterThan(captured);
    expect(
      ledger.restoreQueueMoveIf({
        id,
        reservedNotes: "looks good · moved to alpha #1a2b3c4d",
        status: "approved",
        notes: "looks good",
        revision: captured,
      }),
    ).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "pending",
      notes: "looks good",
      reviewed_at: null,
      approved_revision: null,
    });
    expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
  });

  it.each(["pending", "approved"] as const)(
    "excludes a restored %s row from a pending batch read during its move",
    (status) => {
      const id = reserved(null, status);
      const captured = ledger.getQueueRow(id)!.revision!;
      if (status === "approved") {
        ledger.updateQueuePayload({ id, payload: { name: "Ada", email: "other@example.com" } });
      }
      const page = ledger.queueRevision();
      expect(
        ledger.restoreQueueMoveIf({
          id,
          reservedNotes: "moved to alpha #1a2b3c4d",
          status,
          notes: null,
          revision: captured,
        }),
      ).toBe(true);
      expect(ledger.getQueueRow(id)!.status).toBe("pending");
      expect(ledger.approveAllPending({ maxRevision: page })).toBe(0);
      expect(ledger.getQueueRow(id)!.revision).toBeGreaterThan(page);
      expect(ledger.approveAllPending({ maxRevision: ledger.queueRevision() })).toBe(1);
    },
  );

  it("excludes a row an older build restores to pending after the page read", () => {
    const id = reserved(null);
    const page = ledger.queueRevision();
    const raw = new Database(dbPath);
    try {
      const restored = raw
        .query(
          `UPDATE target_queue SET status = $status, notes = $notes, decided_by_member = $member, send_started_at = NULL, reviewed_at = $reviewedAt, decision = $decision, decided_at = $decidedAt, decided_by = $decidedBy, decision_reason = $decisionReason WHERE id = $id AND status = 'rejected' AND notes = $reserved AND status != 'sent' AND sent_at IS NULL`,
        )
        .run({
          $status: "pending",
          $notes: null,
          $member: null,
          $reviewedAt: null,
          $decision: null,
          $decidedAt: null,
          $decidedBy: null,
          $decisionReason: null,
          $id: id,
          $reserved: "moved to alpha #1a2b3c4d",
        });
      expect(restored.changes).toBe(1);
    } finally {
      raw.close();
    }
    expect(ledger.approveAllPending({ maxRevision: page })).toBe(0);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", notes: null });
    expect(ledger.getQueueRow(id)!.revision).toBeGreaterThan(page);
  });

  it("returns an approved row captured without a revision to pending", () => {
    const id = reserved(null, "approved");
    expect(
      ledger.restoreQueueMoveIf({
        id,
        reservedNotes: "moved to alpha #1a2b3c4d",
        status: "approved",
        notes: null,
      }),
    ).toBe(true);
    expect(ledger.getQueueRow(id)!.status).toBe("pending");
  });

  it("restores a pending row with no note to pending and a null note", () => {
    const id = reserved(null);
    expect(
      ledger.restoreQueueMoveIf({
        id,
        reservedNotes: "moved to alpha #1a2b3c4d",
        status: "pending",
        notes: null,
      }),
    ).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "pending",
      notes: null,
      reviewed_at: null,
      decision: null,
      decided_at: null,
      decided_by: null,
      decided_by_member: null,
      decision_reason: null,
    });
  });

  it("restores an expired row's decision and member, not the reservation's rejection", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-18T10:00:00Z"));
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: "ada@example.com" },
      dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
      source: "find:show-hn",
    })!;
    ledger.setQueueStatus({
      id,
      status: "approved",
      decidedBy: "human",
      member: "owner@example.com",
      decisionReason: "fit",
    });
    ledger.setQueueStatus({ id, status: "expired" });
    const before = ledger.getQueueRow(id)!;
    expect(before.reviewed_at).toBe("2026-11-18T10:00:00.000Z");
    vi.setSystemTime(new Date("2026-11-18T11:00:00Z"));
    ledger.setQueueStatus({
      id,
      status: "rejected",
      decidedBy: "human",
      member: "mia@example.com",
      decisionReason: "other",
      notes: "moved to alpha #1a2b3c4d",
    });
    expect(
      ledger.restoreQueueMoveIf({
        id,
        reservedNotes: "moved to alpha #1a2b3c4d",
        status: "expired",
        notes: null,
        member: before.decided_by_member,
        previousDecision: {
          reviewed_at: before.reviewed_at,
          decision: before.decision,
          decided_at: before.decided_at,
          decided_by: before.decided_by,
          decision_reason: before.decision_reason,
        },
      }),
    ).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "expired",
      notes: null,
      reviewed_at: before.reviewed_at,
      decision: "approve",
      decided_at: before.decided_at,
      decided_by: "human",
      decided_by_member: "owner@example.com",
      decision_reason: "fit",
    });
  });

  it("leaves a row a later move re-reserved alone and says so", () => {
    const id = reserved(null);
    // A later move replaced the token.
    ledger.setQueueStatus({
      id,
      status: "rejected",
      decidedBy: "human",
      decisionReason: "other",
      notes: "moved to beta #9f8e7d6c",
    });
    expect(
      ledger.restoreQueueMoveIf({
        id,
        reservedNotes: "moved to alpha #1a2b3c4d",
        status: "pending",
        notes: null,
      }),
    ).toBe(false);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "rejected",
      notes: "moved to beta #9f8e7d6c",
    });
  });

  it("leaves a reservation the founder approved meanwhile alone, note and all", () => {
    const id = reserved(null);
    // The approve route passes no notes, so the move's marker stays on the row.
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
    expect(
      ledger.restoreQueueMoveIf({
        id,
        reservedNotes: "moved to alpha #1a2b3c4d",
        status: "pending",
        notes: null,
      }),
    ).toBe(false);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "approved",
      notes: "moved to alpha #1a2b3c4d",
      decision: "approve",
    });
  });

  it("never labels a row that was approved and sent meanwhile rejected again", () => {
    const id = reserved("off-topic", "approved");
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
    ledger.setQueueStatus({ id, status: "sent" });
    expect(
      ledger.restoreQueueMoveIf({
        id,
        reservedNotes: "off-topic · moved to alpha #1a2b3c4d",
        status: "rejected",
        notes: "off-topic",
      }),
    ).toBe(false);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "sent",
      notes: "off-topic · moved to alpha #1a2b3c4d",
    });
  });

  it("never puts a row that was sent meanwhile back to pending", () => {
    const id = reserved(null);
    ledger.setQueueStatus({ id, status: "sent" });
    expect(
      ledger.restoreQueueMoveIf({
        id,
        reservedNotes: "moved to alpha #1a2b3c4d",
        status: "pending",
        notes: null,
      }),
    ).toBe(false);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "sent",
      notes: "moved to alpha #1a2b3c4d",
    });
  });
});
