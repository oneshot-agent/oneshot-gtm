import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Ledger } from "../src/ledger.ts";
import { recordLegacyWriteCount } from "../src/ledger-schema.ts";
import { holdQueueSendingMarker } from "../src/ledger-queue.ts";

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

/** The decision columns an older build's reject or approve statement binds. */
const decided = (status: string, member: string | null) => ({
  $status: status,
  $now: "2026-12-06T10:00:00.000Z",
  $decision: status === "approved" ? "approve" : "reject",
  $decidedBy: "human",
  $member: member,
  $decisionReason: status === "approved" ? null : "other",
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

/** The restore a failed move runs for the row its reservation found. */
const restoreOf = (found: ReturnType<Ledger["getQueueRow"]>, reservedNotes: string) => ({
  id: found!.id,
  reservedNotes,
  status: found!.status,
  notes: found!.notes,
  revision: found!.revision!,
});

/** The move records of the row: state, and whether a snapshot and a reconciliation are kept. */
const records = (raw: Database, id: number) =>
  raw
    .query(
      "SELECT state, restore_json IS NOT NULL AS snapshot, reconciled_at IS NOT NULL AS reconciled FROM queue_moves WHERE queue_id = ?",
    )
    .all(id);
const DAY_AGO = () => new Date(Date.now() - 86_400_000).toISOString();

/** The approval a page showing the row as it is now would send. */
const reviewed = (from: Ledger, id: number) => {
  const row = from.getQueueRow(id)!;
  return from.approveQueueRowAsReviewed({
    id,
    revision: row.revision!,
    reviewedReservation: row.notes,
  });
};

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

  // Two servers sharing the ledger each know only their own moves.
  describe("moves recorded by another server on the same ledger", () => {
    const approvedRow = (): number => {
      const id = ledger.enqueueTarget({
        playName: "show-hn",
        payload: { name: "Ada", email: "ada@example.com" },
        dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
        source: "find:show-hn",
      })!;
      ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id)!.revision! });
      expect(ledger.getQueueRow(id)!.status).toBe("approved");
      return id;
    };

    it("a failed move restores nothing while another server's move is in flight or imported it", () => {
      const id = approvedRow();
      const other = new Ledger(dbPath);
      try {
        const found = ledger.reserveQueueMove({
          moveId: "here",
          id,
          notes: "moved to beta #0a0b0c0d",
        })!;
        expect(found.status).toBe("approved");
        other.reserveQueueMove({ moveId: "there", id, notes: "moved to alpha #1a2b3c4d" });
        // Restoring the snapshot this move found would approve the row again.
        const here = restoreOf(found, "moved to alpha #1a2b3c4d");
        expect(ledger.settleQueueMove({ moveId: "here", id, imported: false, restore: here })).toBe(
          false,
        );
        other.settleQueueMove({ moveId: "there", id, imported: true });
        expect(ledger.settleQueueMove({ moveId: "here", id, imported: false, restore: here })).toBe(
          false,
        );
        expect(ledger.getQueueRow(id)!.status).toBe("rejected");
      } finally {
        other.close();
      }
    });

    it("a failed move restores once every other server's move failed, and a later move is not held by settled ones", () => {
      const id = approvedRow();
      const other = new Ledger(dbPath);
      try {
        const found = ledger.reserveQueueMove({
          moveId: "here",
          id,
          notes: "moved to beta #0a0b0c0d",
        })!;
        other.reserveQueueMove({ moveId: "there", id, notes: "moved to alpha #1a2b3c4d" });
        other.settleQueueMove({ moveId: "there", id, imported: false });
        const here = restoreOf(found, "moved to alpha #1a2b3c4d");
        expect(ledger.settleQueueMove({ moveId: "here", id, imported: false, restore: here })).toBe(
          true,
        );
        expect(ledger.getQueueRow(id)!.status).toBe("approved");

        other.reserveQueueMove({ moveId: "imported", id, notes: "moved to alpha #2b3c4d5e" });
        other.settleQueueMove({ moveId: "imported", id, imported: true });
        const row = ledger.getQueueRow(id)!;
        expect(ledger.approveQueueRowAsReviewed({ id, revision: row.revision! })).toBe("changed");
        // The founder reads the reservation and approves the source again.
        expect(
          ledger.approveQueueRowAsReviewed({
            id,
            revision: row.revision!,
            reviewedReservation: row.notes,
          }),
        ).toBe("approved");
        const again = ledger.reserveQueueMove({
          moveId: "later",
          id,
          notes: "moved to beta #3c4d5e6f",
        })!;
        expect(again.status).toBe("approved");
        expect(
          ledger.settleQueueMove({
            moveId: "later",
            id,
            imported: false,
            restore: restoreOf(again, "moved to beta #3c4d5e6f"),
          }),
        ).toBe(true);
        expect(ledger.getQueueRow(id)!.status).toBe("approved");
      } finally {
        other.close();
      }
    });

    it("restores the approval the first reservation found when the earlier move fails before the later one", () => {
      const id = approvedRow();
      const other = new Ledger(dbPath);
      try {
        const found = ledger.reserveQueueMove({
          moveId: "here",
          id,
          notes: "moved to beta #0a0b0c0d",
        })!;
        const later = other.reserveQueueMove({
          moveId: "there",
          id,
          notes: "moved to alpha #1a2b3c4d",
        })!;
        expect(later.status).toBe("rejected");
        const here = restoreOf(found, "moved to beta #0a0b0c0d");
        expect(ledger.settleQueueMove({ moveId: "here", id, imported: false, restore: here })).toBe(
          false,
        );
        expect(
          other.settleQueueMove({
            moveId: "there",
            id,
            imported: false,
            restore: restoreOf(later, "moved to alpha #1a2b3c4d"),
          }),
        ).toBe(true);
        expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", notes: null });
      } finally {
        other.close();
      }
    });

    it("retains a successful import across another reservation while the first move is pending", () => {
      const id = approvedRow();
      const first = ledger.reserveQueueMove({
        moveId: "first",
        id,
        notes: "moved to beta #12345678",
      })!;
      ledger.reserveQueueMove({ moveId: "second", id, notes: "moved to alpha #23456789" });
      ledger.settleQueueMove({ moveId: "second", id, imported: true });
      const latest = "moved to gamma #34567890";
      ledger.reserveQueueMove({ moveId: "third", id, notes: latest });
      ledger.settleQueueMove({ moveId: "third", id, imported: false });
      expect(
        ledger.settleQueueMove({
          moveId: "first",
          id,
          imported: false,
          restore: restoreOf(first, latest),
        }),
      ).toBe(false);
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
    });

    it("an old unresolved move keeps its hold across later reservations and a restarted server", () => {
      const id = approvedRow();
      const other = new Ledger(dbPath);
      try {
        const found = ledger.reserveQueueMove({
          moveId: "here",
          id,
          notes: "moved to beta #0a0b0c0d",
        })!;
        other.reserveQueueMove({ moveId: "stopped", id, notes: "moved to beta #0a0b0c0d" });
        const here = restoreOf(found, "moved to beta #0a0b0c0d");
        expect(ledger.settleQueueMove({ moveId: "here", id, imported: false, restore: here })).toBe(
          false,
        );
        const raw = new Database(dbPath);
        try {
          raw
            .query("UPDATE queue_moves SET started_at = ? WHERE move_id = 'stopped'")
            .run(new Date(Date.now() - 2 * 3600_000).toISOString());
        } finally {
          raw.close();
        }
        expect(ledger.settleQueueMove({ moveId: "here", id, imported: false, restore: here })).toBe(
          false,
        );
        expect(ledger.getQueueRow(id)!.status).toBe("rejected");
        const note = "moved to gamma #11223344";
        ledger.reserveQueueMove({ moveId: "later", id, notes: note });
        const restarted = new Ledger(dbPath);
        try {
          expect(
            restarted.settleQueueMove({
              moveId: "later",
              id,
              imported: false,
              restore: restoreOf(found, note),
            }),
          ).toBe(false);
          expect(restarted.getQueueRow(id)!.status).toBe("rejected");
          expect(restarted.dequeueApproved({ playName: "show-hn" })).toEqual([]);
        } finally {
          restarted.close();
        }
      } finally {
        other.close();
      }
    });
  });

  describe("a reviewed approval of a row a move holds", () => {
    const approvedRow = (): number => {
      const id = ledger.enqueueTarget({
        playName: "show-hn",
        payload: { name: "Ada", email: "ada@example.com" },
        dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
        source: "find:show-hn",
      })!;
      ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id)!.revision! });
      return id;
    };

    it("is refused while any server's move is pending, and an import that lands keeps the source held", () => {
      const id = approvedRow();
      const other = new Ledger(dbPath);
      try {
        ledger.reserveQueueMove({ moveId: "here", id, notes: "moved to beta #0a0b0c0d" });
        other.reserveQueueMove({ moveId: "there", id, notes: "moved to alpha #1a2b3c4d" });
        expect(reviewed(ledger, id)).toBe("moving");
        expect(reviewed(other, id)).toBe("moving");
        expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);

        // One destination imports the row; the other move is still in flight.
        ledger.settleQueueMove({ moveId: "here", id, imported: true });
        expect(reviewed(other, id)).toBe("moving");
        expect(ledger.getQueueRow(id)!.status).toBe("rejected");
        expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);

        // Every move reported: taking the row back is the reviewer's explicit choice.
        other.settleQueueMove({ moveId: "there", id, imported: false });
        const held = ledger.getQueueRow(id)!;
        expect(ledger.approveQueueRowAsReviewed({ id, revision: held.revision! })).toBe("changed");
        expect(reviewed(ledger, id)).toBe("approved");
        expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([id]);
      } finally {
        other.close();
      }
    });

    it("refuses an approval from a page read before the move, while it is pending and once it imported", () => {
      const id = approvedRow();
      const seen = ledger.getQueueRow(id)!.revision!;
      ledger.reserveQueueMove({ moveId: "here", id, notes: "moved to beta #0a0b0c0d" });
      expect(ledger.getQueueRow(id)!.revision).toBe(seen);
      expect(ledger.approveQueueRowAsReviewed({ id, revision: seen })).toBe("moving");
      ledger.settleQueueMove({ moveId: "here", id, imported: true });
      expect(ledger.approveQueueRowAsReviewed({ id, revision: seen })).toBe("changed");
      expect(ledger.getQueueRow(id)!.status).toBe("rejected");
    });

    it("is refused until a refused move restores the row, which needs no new approval", () => {
      const id = approvedRow();
      const found = ledger.reserveQueueMove({
        moveId: "here",
        id,
        notes: "moved to beta #0a0b0c0d",
      })!;
      expect(reviewed(ledger, id)).toBe("moving");
      expect(
        ledger.settleQueueMove({
          moveId: "here",
          id,
          imported: false,
          restore: restoreOf(found, "moved to beta #0a0b0c0d"),
        }),
      ).toBe(true);
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", notes: null });
      expect(reviewed(ledger, id)).toBe("approved");
    });

    it("leaves a row reopened during a pending move out of an approve-all, until the move is reconciled", () => {
      const id = approvedRow();
      ledger.reserveQueueMove({ moveId: "here", id, notes: "moved to beta #0a0b0c0d" });
      ledger.setQueueStatus({ id, status: "pending" });
      expect(ledger.approveAllPending()).toBe(0);
      expect(reviewed(ledger, id)).toBe("moving");
      // The move never reports: the row is not rejected, and still has a way out.
      const read = ledger.getQueueRow(id)!.notes;
      expect(
        ledger.reconcileQueueMoves({ id, reviewedReservation: read, ownMovesEnded: true }),
      ).toBe(1);
      expect(ledger.approveAllPending()).toBe(1);
    });

    it("keeps a newer move held when a late import restores the older display note", () => {
      const id = approvedRow();
      const first = "moved to beta #0a0b0c0d";
      const second = "moved to gamma #1a2b3c4d";
      ledger.reserveQueueMove({ moveId: "first", id, notes: first });
      ledger.reserveQueueMove({ moveId: "second", id, notes: second });
      ledger.settleQueueMove({ moveId: "first", id, imported: true });
      const stale = { id, reviewedReservation: first, ownMovesEnded: true };
      expect(ledger.getQueueRow(id)?.notes).toBe(first);
      const pending = { pendingMoves: [{ id: "second", note: second }] };
      expect(ledger.reconcileQueueMoves(stale)).toEqual(pending);
      expect(ledger.reconcileQueueMoves({ ...stale, reviewedMoveIds: ["first"] })).toEqual(pending);
      expect(reviewed(ledger, id)).toBe("moving");
      expect(ledger.reconcileQueueMoves({ ...stale, reviewedMoveIds: ["second"] })).toBe(1);
    });

    it("takes a person's reconciliation of a move that never reported, and holds the row again if its import lands after all", () => {
      const id = approvedRow();
      const note = "moved to beta #0a0b0c0d";
      ledger.reserveQueueMove({ moveId: "lost", id, notes: note });
      expect(reviewed(ledger, id)).toBe("moving");
      // A note other than the one on the row is a reservation the person did not read.
      expect(
        ledger.reconcileQueueMoves({
          id,
          reviewedReservation: "moved to beta #99999999",
          ownMovesEnded: true,
        }),
      ).toBe("changed");
      // Without the caller's word that its own hand-overs ended, its move may still report.
      expect(ledger.reconcileQueueMoves({ id, reviewedReservation: note })).toBe("moving");
      expect(reviewed(ledger, id)).toBe("moving");
      expect(
        ledger.reconcileQueueMoves({ id, reviewedReservation: note, ownMovesEnded: true }),
      ).toBe(1);
      // Reconciling approves nothing by itself.
      expect(ledger.getQueueRow(id)!.status).toBe("rejected");
      expect(
        ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id)!.revision! }),
      ).toBe("changed");
      expect(reviewed(ledger, id)).toBe("approved");

      // The move was alive after all and its destination took the person.
      ledger.settleQueueMove({ moveId: "lost", id, imported: true });
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: note });
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
      expect(reviewed(ledger, id)).toBe("approved");
    });

    it("keeps a reconciled move recorded across later moves, so its late import still holds the source", () => {
      const id = approvedRow();
      const lost = "moved to beta #0a0b0c0d";
      ledger.reserveQueueMove({ moveId: "lost", id, notes: lost });
      expect(
        ledger.reconcileQueueMoves({ id, reviewedReservation: lost, ownMovesEnded: true }),
      ).toBe(1);
      expect(reviewed(ledger, id)).toBe("approved");

      // A second move is refused and hands back the approval it found.
      const next = "moved to alpha #1a2b3c4d";
      const found = ledger.reserveQueueMove({ moveId: "next", id, notes: next })!;
      expect(
        ledger.settleQueueMove({
          moveId: "next",
          id,
          imported: false,
          restore: restoreOf(found, next),
        }),
      ).toBe(true);
      expect(ledger.getQueueRow(id)!.status).toBe("approved");
      // An older build's reservation clears every failed move of the row.
      const raw = new Database(dbPath);
      raw
        .query(`DELETE FROM queue_moves WHERE queue_id = ?1 AND state = 'failed' AND NOT EXISTS (
          SELECT 1 FROM queue_moves WHERE queue_id = ?1 AND state = 'pending')`)
        .run(id);
      raw.close();

      // The first move was alive after all and its destination took the person.
      ledger.settleQueueMove({ moveId: "lost", id, imported: true });
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: lost });
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
    });

    it("a refused move of a row still under a reconciled reservation restores no approval", () => {
      const id = approvedRow();
      const lost = "moved to beta #0a0b0c0d";
      ledger.reserveQueueMove({ moveId: "lost", id, notes: lost });
      ledger.reconcileQueueMoves({ id, reviewedReservation: lost, ownMovesEnded: true });

      const next = "moved to alpha #1a2b3c4d";
      const found = ledger.reserveQueueMove({ moveId: "next", id, notes: next })!;
      ledger.settleQueueMove({
        moveId: "next",
        id,
        imported: false,
        restore: restoreOf(found, next),
      });
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: lost });
    });

    it("an import that lands never takes back a row already sent", () => {
      const id = approvedRow();
      const note = "moved to beta #0a0b0c0d";
      ledger.reserveQueueMove({ moveId: "lost", id, notes: note });
      ledger.reconcileQueueMoves({ id, reviewedReservation: note, ownMovesEnded: true });
      expect(reviewed(ledger, id)).toBe("approved");
      ledger.setQueueStatus({ id, status: "sent" });
      ledger.settleQueueMove({ moveId: "lost", id, imported: true });
      expect(ledger.getQueueRow(id)!.status).toBe("sent");
    });

    it("an import that lands takes an expired source row back under the move's note", () => {
      const id = approvedRow();
      const note = "moved to beta #0a0b0c0d";
      ledger.reserveQueueMove({ moveId: "lost", id, notes: note });
      ledger.reconcileQueueMoves({ id, reviewedReservation: note, ownMovesEnded: true });
      // Reopened for review, then expired before the import reported.
      ledger.setQueueStatus({ id, status: "pending", notes: "reopened" });
      expect(ledger.expirePendingOlderThan(-1)).toBe(1);
      expect(ledger.getQueueRow(id)!.status).toBe("expired");

      ledger.settleQueueMove({ moveId: "lost", id, imported: true });
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: note });
      // Approving it again takes the note read, as for any imported move.
      expect(
        ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id)!.revision! }),
      ).toBe("changed");
    });

    it.each(["approved", "still rejected"] as const)(
      "a late import refuses the approval a page read before it, on a source %s",
      (source) => {
        const id = approvedRow();
        const note = "moved to beta #0a0b0c0d";
        ledger.reserveQueueMove({ moveId: "lost", id, notes: note });
        ledger.reconcileQueueMoves({ id, reviewedReservation: note, ownMovesEnded: true });
        const read = { id, revision: ledger.getQueueRow(id)!.revision!, reviewedReservation: note };
        if (source === "approved") expect(ledger.approveQueueRowAsReviewed(read)).toBe("approved");

        ledger.settleQueueMove({ moveId: "lost", id, imported: true });
        // The same request again, delayed or repeated past the import.
        expect(ledger.approveQueueRowAsReviewed(read)).toBe("changed");
        expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: note });
        expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
        // A page that reads the row now can still take it back.
        expect(reviewed(ledger, id)).toBe("approved");
      },
    );

    it.each(["imports", "refuses"] as const)(
      "refuses to reconcile a move whose server still runs, however old, and its destination then %s",
      async (outcome) => {
        const id = approvedRow();
        const note = "moved to beta #0a0b0c0d";
        const found = ledger.reserveQueueMove({ moveId: "held", id, notes: note })!;
        const peer = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"]);
        const raw = new Database(dbPath);
        try {
          raw
            .query("UPDATE queue_moves SET owner = ?, started_at = ? WHERE move_id = 'held'")
            .run(`${peer.pid}:peer`, DAY_AGO());
          const reconcile = () =>
            ledger.reconcileQueueMoves({
              id,
              reviewedReservation: note,
              ownMovesEnded: true,
              olderBuildStopped: true,
            });
          expect(reconcile()).toBe("moving");
          expect(records(raw, id)).toEqual([{ state: "pending", snapshot: 1, reconciled: 0 }]);
          // No review, however fresh, makes the source sendable under the live move.
          expect(reviewed(ledger, id)).toBe("moving");
          expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);

          const restore = restoreOf(found, note);
          expect(
            ledger.settleQueueMove({
              moveId: "held",
              id,
              imported: outcome === "imports",
              restore,
            }),
          ).toBe(outcome === "refuses");
          expect(ledger.getQueueRow(id)).toMatchObject(
            outcome === "imports"
              ? { status: "rejected", notes: note }
              : { status: "approved", notes: null },
          );
        } finally {
          raw.close();
          peer.kill("SIGKILL");
          await peer.exited;
        }
      },
    );

    it("reconciles a move once the server that reserved it has stopped, at any age", async () => {
      const id = approvedRow();
      const note = "moved to beta #0a0b0c0d";
      ledger.reserveQueueMove({ moveId: "abandoned", id, notes: note });
      const peer = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"]);
      const raw = new Database(dbPath);
      try {
        raw
          .query("UPDATE queue_moves SET owner = ? WHERE move_id = 'abandoned'")
          .run(`${peer.pid}:peer`);
        expect(ledger.reconcileQueueMoves({ id, reviewedReservation: note })).toBe("moving");
        peer.kill("SIGKILL");
        await peer.exited;
        expect(ledger.reconcileQueueMoves({ id, reviewedReservation: note })).toBe(1);
        // The record stays as a mover of any build reads it, with nothing left to restore.
        expect(records(raw, id)).toEqual([{ state: "pending", snapshot: 0, reconciled: 1 }]);
        expect(reviewed(ledger, id)).toBe("approved");
      } finally {
        raw.close();
        peer.kill("SIGKILL");
      }
    });

    it("does not take a later process that holds the mover's pid for the mover", async () => {
      const id = approvedRow();
      const note = "moved to beta #0a0b0c0d";
      ledger.reserveQueueMove({ moveId: "abandoned", id, notes: note });
      const later = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"]);
      const raw = new Database(dbPath);
      try {
        const owned = raw.query("UPDATE queue_moves SET owner = ? WHERE move_id = 'abandoned'");
        // The pid alone, as a platform that cannot read start times records it, is a live owner.
        owned.run(`${later.pid}:peer:`);
        expect(ledger.reconcileQueueMoves({ id, reviewedReservation: note })).toBe("moving");
        owned.run(`${later.pid}:peer:started before this pid was taken again`);
        expect(ledger.reconcileQueueMoves({ id, reviewedReservation: note })).toBe(1);
      } finally {
        raw.close();
        later.kill("SIGKILL");
        await later.exited;
      }
    });

    describe("a move the merge-base build reserved, which names no owner", () => {
      const NOTE = "moved to beta #0a0b0c0d";
      let raw: Database;
      beforeEach(() => {
        raw = new Database(dbPath);
      });
      afterEach(() => raw.close());

      /** That build's reservation: the row rejected under the note, and its record. */
      const legacyMove = (id: number): void => {
        const found = ledger.getQueueRow(id)!;
        ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: NOTE });
        raw
          .query(
            "INSERT INTO queue_moves (move_id, queue_id, state, started_at, restore_json, reserved_note) VALUES ('legacy', ?, 'pending', ?, ?, ?)",
          )
          .run(
            id,
            DAY_AGO(),
            JSON.stringify({
              status: found.status,
              notes: found.notes,
              revision: found.revision,
            }),
            NOTE,
          );
      };
      /** That build's settlement, statement for statement. Returns whether it restored the row. */
      const legacySettle = (id: number, imported: boolean): boolean => {
        const settled = raw
          .query(
            "UPDATE queue_moves SET state = ? WHERE move_id = ? AND queue_id = ? AND state = 'pending'",
          )
          .run(imported ? "imported" : "failed", "legacy", id);
        expect(settled.changes).toBeGreaterThan(0);
        if (imported) return false;
        const held = raw
          .query(
            "SELECT 1 FROM queue_moves WHERE queue_id = ? AND state IN ('imported', 'pending') LIMIT 1",
          )
          .get(id);
        if (held) return false;
        const last = raw
          .query(
            "SELECT restore_json, reserved_note FROM queue_moves WHERE queue_id = ? ORDER BY rowid DESC LIMIT 1",
          )
          .get(id) as { restore_json: string | null; reserved_note: string | null };
        if (!last?.restore_json || !last.reserved_note) return false;
        return ledger.restoreQueueMoveIf({
          ...JSON.parse(last.restore_json),
          id,
          reservedNotes: last.reserved_note,
        });
      };

      it.each(["imports", "refuses"] as const)(
        "is not reconciled on its age, and its server records that the destination %s",
        (outcome) => {
          const id = approvedRow();
          legacyMove(id);
          expect(
            ledger.reconcileQueueMoves({ id, reviewedReservation: NOTE, ownMovesEnded: true }),
          ).toBe("unowned");
          expect(records(raw, id)).toEqual([{ state: "pending", snapshot: 1, reconciled: 0 }]);
          expect(reviewed(ledger, id)).toBe("moving");

          expect(legacySettle(id, outcome === "imports")).toBe(outcome === "refuses");
          expect(ledger.getQueueRow(id)).toMatchObject(
            outcome === "imports"
              ? { status: "rejected", notes: NOTE }
              : { status: "approved", notes: null },
          );
          expect(ledger.dequeueApproved({ playName: "show-hn" })).toHaveLength(
            outcome === "imports" ? 0 : 1,
          );
        },
      );

      it("reconciled on a person's word that its servers stopped, still records a late import and takes back the approval made meanwhile", () => {
        const id = approvedRow();
        legacyMove(id);
        expect(
          ledger.reconcileQueueMoves({ id, reviewedReservation: NOTE, olderBuildStopped: true }),
        ).toBe(1);
        expect(records(raw, id)).toEqual([{ state: "pending", snapshot: 0, reconciled: 1 }]);
        const read = { id, revision: ledger.getQueueRow(id)!.revision!, reviewedReservation: NOTE };
        expect(ledger.approveQueueRowAsReviewed(read)).toBe("approved");

        // Its server was running after all, and holds the destination's acknowledgement.
        legacySettle(id, true);
        expect(records(raw, id)).toEqual([{ state: "imported", snapshot: 0, reconciled: 1 }]);
        const held = ledger.getQueueRow(id)!;
        expect(held).toMatchObject({ status: "rejected", notes: NOTE, decision: "reject" });
        expect(held.revision).toBeGreaterThan(read.revision);
        expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
        expect(ledger.approveQueueRowAsReviewed(read)).toBe("changed");
      });

      it("reconciled on that word, restores no approval on its server's late refusal", () => {
        const id = approvedRow();
        legacyMove(id);
        ledger.reconcileQueueMoves({ id, reviewedReservation: NOTE, olderBuildStopped: true });
        expect(ledger.getQueueRow(id)!.status).toBe("rejected");
        // What the reservation found was dropped with the person's word: approving is theirs.
        expect(legacySettle(id, false)).toBe(false);
        expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: NOTE });
        expect(reviewed(ledger, id)).toBe("approved");
      });

      it("hands a later move of that build no approval from before the person's word", () => {
        const id = approvedRow();
        legacyMove(id);
        ledger.reconcileQueueMoves({ id, reviewedReservation: NOTE, olderBuildStopped: true });
        // That build's next reservation inherits the newest record's snapshot while the note matches.
        const later = raw
          .query(
            "SELECT restore_json, reserved_note FROM queue_moves WHERE queue_id = ? ORDER BY rowid DESC LIMIT 1",
          )
          .get(id) as { restore_json: string | null; reserved_note: string };
        expect(later.reserved_note).toBe(ledger.getQueueRow(id)!.notes);
        expect(later.restore_json).toBeNull();
      });
    });
  });

  // The merge-base build's own statements: its reservation, the restore its
  // failed move runs, and its approve. None names a revision or an approval write.
  describe("an older build's failed move of an approved row", () => {
    const NOTE = "looks good · moved to alpha #1a2b3c4d";
    const legacyReserve = `UPDATE target_queue SET status = $status, reviewed_at = $now, decision = $decision, decided_at = $now, decided_by = $decidedBy, decided_by_member = $member, send_started_at = NULL, decision_reason = $decisionReason, notes = $notes WHERE id = $id`;
    const legacyRestore = `UPDATE target_queue SET status = $status, notes = $notes, decided_by_member = $member, send_started_at = NULL, reviewed_at = $reviewedAt, decision = $decision, decided_at = $decidedAt, decided_by = $decidedBy, decision_reason = $decisionReason WHERE id = $id AND status = 'rejected' AND notes = $reserved AND status != 'sent' AND sent_at IS NULL`;
    const legacyApprove = `UPDATE target_queue SET status = $status, reviewed_at = $now, decision = $decision, decided_at = $now, decided_by = $decidedBy, decided_by_member = $member, send_started_at = NULL, decision_reason = $decisionReason WHERE id = $id AND status != 'sent' AND sent_at IS NULL`;
    const withLegacy = <T>(use: (raw: Database) => T): T => {
      const raw = new Database(dbPath);
      try {
        return use(raw);
      } finally {
        raw.close();
      }
    };
    /** An approved row an older build has reserved, as it was before the reservation. */
    const reservedByLegacy = (fit: Record<string, unknown> = {}) => {
      const id = ledger.enqueueTarget({
        playName: "show-hn",
        payload: { name: "Ada", email: "ada@example.com", ...fit },
        dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
        source: "find:show-hn",
      })!;
      const revision = ledger.getQueueRow(id)!.revision!;
      expect(ledger.approveQueueRowAsReviewed({ id, revision, member: "owner@example.com" })).toBe(
        "approved",
      );
      ledger.setQueueNotes({ id, notes: "looks good" });
      const before = ledger.getQueueRow(id)!;
      withLegacy((raw) =>
        raw
          .query(legacyReserve)
          .run({ ...decided("rejected", "mia@example.com"), $notes: NOTE, $id: id }),
      );
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: NOTE });
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
      return before;
    };
    const restore = (raw: Database, before: ReturnType<typeof reservedByLegacy>, reserved = NOTE) =>
      raw.query(legacyRestore).run({
        $status: "approved",
        $notes: before.notes,
        $member: before.decided_by_member ?? null,
        $reviewedAt: before.reviewed_at ?? null,
        $decision: before.decision ?? null,
        $decidedAt: before.decided_at ?? null,
        $decidedBy: before.decided_by ?? null,
        $decisionReason: before.decision_reason ?? null,
        $id: before.id,
        $reserved: reserved,
      });
    const expectRestored = (before: ReturnType<typeof reservedByLegacy>) => {
      expect(ledger.getQueueRow(before.id)).toMatchObject({
        status: "approved",
        revision: before.revision,
        approved_revision: before.revision,
        reviewed_at: before.reviewed_at,
      });
      expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([before.id]);
    };

    it.each([
      ["with its triggers' writes", true],
      ["without them", false],
    ])("restores the approval it reserved as one change, counted %s", (_how, counted) => {
      const before = reservedByLegacy();
      const reported = withLegacy((raw) => {
        recordLegacyWriteCount(raw, counted);
        const total = (): number =>
          (raw.query("SELECT total_changes() AS n").get() as { n: number }).n;
        const start = total();
        restore(raw, before);
        const own = (raw.query("SELECT changes() AS n").get() as { n: number }).n;
        return counted ? total() - start : own;
      });
      expect(reported).toBe(1);
      const row = ledger.getQueueRow(before.id)!;
      expect(row).toMatchObject({
        status: "approved",
        notes: "looks good",
        revision: before.revision,
        approved_revision: before.revision,
        reviewed_at: before.reviewed_at,
        decision: "approve",
        decided_by_member: "owner@example.com",
      });
      expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([before.id]);
    });

    it("restores an approval that overrode the person gate", () => {
      const before = reservedByLegacy({ icpVerdict: "reject", icpVerdictReason: "role" });
      expect(JSON.parse(before.payload_json)).toMatchObject({ icpVerdict: "pass" });
      expect(withLegacy((raw) => restore(raw, before).changes)).toBe(1);
      expectRestored(before);
    });

    it("restores the approval after a second overlapping move fails too", () => {
      const before = reservedByLegacy();
      const second = "looks good · moved to beta #5e6f7a8b";
      withLegacy((raw) => {
        raw
          .query(legacyReserve)
          .run({ ...decided("rejected", "mia@example.com"), $notes: second, $id: before.id });
        expect(restore(raw, before, second).changes).toBe(1);
      });
      expectRestored(before);
    });

    it.each(["imported", "unresolved after two hours"])(
      "keeps the row out of pending batches when a current build's move is %s",
      (outcome) => {
        const id = ledger.enqueueTarget({
          playName: "show-hn",
          payload: { name: "Ada", email: "ada@example.com" },
          dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
          source: "find:show-hn",
        })!;
        ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id)!.revision! });
        ledger.setQueueNotes({ id, notes: "looks good" });
        // The older build read the row approved; a current server moves it first.
        const before = ledger.getQueueRow(id)!;
        const other = new Ledger(dbPath);
        try {
          other.reserveQueueMove({
            moveId: "current",
            id,
            notes: "looks good · moved to beta #9f8e7d6c",
          });
          if (outcome === "imported")
            other.settleQueueMove({ moveId: "current", id, imported: true });
          else
            withLegacy((raw) =>
              raw
                .query("UPDATE queue_moves SET started_at = ? WHERE move_id = 'current'")
                .run(new Date(Date.now() - 2 * 3600_000).toISOString()),
            );
        } finally {
          other.close();
        }
        withLegacy((raw) =>
          raw
            .query(legacyReserve)
            .run({ ...decided("rejected", "mia@example.com"), $notes: NOTE, $id: id }),
        );
        const laterNote = "moved to gamma #aa55bb77";
        const reserved = ledger.reserveQueueMove({ moveId: "later", id, notes: laterNote })!;
        expect(
          ledger.settleQueueMove({
            moveId: "later",
            id,
            imported: false,
            restore: {
              id,
              reservedNotes: laterNote,
              status: reserved.status,
              notes: reserved.notes,
              revision: reserved.revision,
            },
          }),
        ).toBe(false);
        // Even if an older writer puts its reservation note back, its subsequent restore stays held.
        withLegacy((raw) =>
          raw
            .query(legacyReserve)
            .run({ ...decided("rejected", "mia@example.com"), $notes: NOTE, $id: id }),
        );
        expect(withLegacy((raw) => restore(raw, before).changes)).toBe(1);
        expect(ledger.getQueueRow(before.id)).toMatchObject({
          status: "rejected",
          notes: NOTE,
        });
        expect(ledger.approveAllPending({ maxRevision: ledger.getQueueRow(id)!.revision! })).toBe(
          0,
        );
        expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
      },
    );

    it("returns a reserved row a person rejected meanwhile to pending", () => {
      const before = reservedByLegacy();
      ledger.setQueueStatus({ id: before.id, status: "rejected", decidedBy: "human" });
      expect(withLegacy((raw) => restore(raw, before).changes)).toBe(1);
      expect(ledger.getQueueRow(before.id)).toMatchObject({
        status: "pending",
        approved_revision: null,
      });
    });

    it.each([
      [
        "an older build rewrote",
        (id: number) =>
          withLegacy((raw) =>
            raw
              .query(
                `UPDATE target_queue SET last_draft_json = ?, last_drafted_at = ? WHERE id = ?`,
              )
              .run(JSON.stringify({ subject: "s", body: "replacement" }), "now", id),
          ),
      ],
      [
        "this build rewrote",
        (id: number) =>
          ledger.updateQueuePayload({ id, payload: { name: "Ada", email: "other@example.com" } }),
      ],
      [
        "approved before approvals stored a revision",
        (id: number) =>
          withLegacy((raw) =>
            raw.query(`UPDATE target_queue SET approved_revision = NULL WHERE id = ?`).run(id),
          ),
      ],
    ])("returns a row %s to pending, never approved", (_what, change) => {
      const before = reservedByLegacy();
      change(before.id);
      const page = ledger.queueRevision();
      expect(withLegacy((raw) => restore(raw, before).changes)).toBe(1);
      const row = ledger.getQueueRow(before.id)!;
      expect(row).toMatchObject({
        status: "pending",
        notes: "looks good",
        reviewed_at: null,
        approved_revision: null,
      });
      expect(row.revision).toBeGreaterThan(page);
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
    });

    it("refuses that build's approve with a note of a rejected row that has none", () => {
      const id = ledger.enqueueTarget({
        playName: "show-hn",
        payload: { name: "Ada", email: "ada@example.com" },
        dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
        source: "find:show-hn",
      })!;
      ledger.setQueueStatus({ id, status: "approved" });
      ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human" });
      expect(ledger.getQueueRow(id)).toMatchObject({ notes: null, approved_revision: null });
      withLegacy((raw) =>
        expect(() =>
          raw
            .query(legacyApprove.replace(" WHERE", ", notes = $notes WHERE"))
            .run({ ...decided("approved", null), $notes: "second look", $id: id }),
        ).toThrow(/approval requires the reviewed row revision/),
      );
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: null });
    });

    it("still refuses that build's approve of the reserved row", () => {
      const before = reservedByLegacy();
      withLegacy((raw) =>
        expect(() =>
          raw.query(legacyApprove).run({ ...decided("approved", null), $id: before.id }),
        ).toThrow(/approval requires the reviewed row revision/),
      );
      expect(ledger.getQueueRow(before.id)).toMatchObject({ status: "rejected", notes: NOTE });
    });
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

// PR #1117 review: the hold, the note an import leaves, a move back, the
// reservation a restore undoes, and a row a send or a drain holds.
/** The merge-base build's approve: it names the revision and writes its audit, as a reviewed approval. */
const mergeBaseApprove = (raw: Database, id: number) =>
  raw
    .query(
      "UPDATE target_queue SET status = 'approved', decision = 'approve', approval_write = approval_write + 1, approved_revision = revision WHERE id = ?",
    )
    .run(id);

describe("a move's outcome on the source row", () => {
  const approvedRow = (): number => {
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: "ada@example.com" },
      dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
      source: "find:show-hn",
    })!;
    ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id)!.revision! });
    return id;
  };
  it("refuses any build's approval while a move is unreported, and takes it once the move reports", () => {
    const id = approvedRow();
    const note = "moved to beta #0a0b0c0d";
    ledger.reserveQueueMove({ moveId: "m", id, notes: note });
    const raw = new Database(dbPath);
    try {
      expect(() => mergeBaseApprove(raw, id)).toThrow(/waits for the row's workspace move/);
      expect(ledger.getQueueRow(id)!.status).toBe("rejected");
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
      ledger.settleQueueMove({ moveId: "m", id, imported: false });
      mergeBaseApprove(raw, id);
      expect(ledger.getQueueRow(id)!.status).toBe("approved");
    } finally {
      raw.close();
    }
  });

  it("an import recorded on a row another move already reserved leaves that import's note", () => {
    const id = approvedRow();
    const first = "moved to beta #0a0b0c0d";
    const second = "moved to alpha #1a2b3c4d";
    ledger.reserveQueueMove({ moveId: "first", id, notes: first });
    const later = ledger.reserveQueueMove({ moveId: "second", id, notes: second })!;
    ledger.settleQueueMove({ moveId: "first", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: first });
    ledger.settleQueueMove({
      moveId: "second",
      id,
      imported: false,
      restore: restoreOf(later, second),
    });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: first });
  });

  it("an import recorded on a row a person rejected keeps their reason", () => {
    const id = approvedRow();
    ledger.reserveQueueMove({ moveId: "m", id, notes: "moved to beta #0a0b0c0d" });
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: "not a fit" });
    ledger.settleQueueMove({ moveId: "m", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: "not a fit" });
  });

  it("a row moved back before its move reported stays open when the import is recorded late", () => {
    const id = approvedRow();
    ledger.reserveQueueMove({ moveId: "out", id, notes: "moved to beta #0a0b0c0d" });
    // The destination hands the row back; the import route reopens it here.
    expect(ledger.markQueueMoveReturned({ id, moveId: "out" })).toBe(true);
    ledger.setQueueStatus({ id, status: "pending", notes: "moved from beta" });
    ledger.settleQueueMove({ moveId: "out", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", notes: "moved from beta" });
    expect(reviewed(ledger, id)).toBe("approved");
  });

  it("a move back that names no pending move of the row marks nothing, and the late import still holds the row", () => {
    const id = approvedRow();
    const note = "moved to beta #0a0b0c0d";
    ledger.reserveQueueMove({ moveId: "out", id, notes: note });
    expect(ledger.markQueueMoveReturned({ id, moveId: "another" })).toBe(false);
    ledger.setQueueStatus({ id, status: "pending", notes: "moved from beta" });
    ledger.settleQueueMove({ moveId: "out", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: note });
  });

  it("a refused move restores from the reservation the row still carries, not the newest record", () => {
    const id = approvedRow();
    const first = "moved to beta #0a0b0c0d";
    const second = "moved to alpha #1a2b3c4d";
    const found = ledger.reserveQueueMove({ moveId: "first", id, notes: first })!;
    expect(found.status).toBe("approved");
    ledger.reserveQueueMove({ moveId: "second", id, notes: second });
    const raw = new Database(dbPath);
    try {
      // A second record that did not inherit the first's snapshot: it found the first's reservation.
      raw
        .query("UPDATE queue_moves SET restore_json = ? WHERE move_id = 'second'")
        .run(JSON.stringify({ status: "rejected", notes: first, revision: found.revision }));
    } finally {
      raw.close();
    }
    expect(
      ledger.settleQueueMove({ moveId: "second", id, imported: false, restore: {} as never }),
    ).toBe(false);
    expect(ledger.getQueueRow(id)!.status).toBe("rejected");
    ledger.restoreQueueMoveIf({ id, reservedNotes: second, status: "rejected", notes: first });
    expect(ledger.getQueueRow(id)!.notes).toBe(first);
    expect(
      ledger.settleQueueMove({ moveId: "first", id, imported: false, restore: {} as never }),
    ).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", notes: null });
  });

  it("a returned move's late import holds neither a later move's restore nor the row's approval", () => {
    const id = approvedRow();
    ledger.reserveQueueMove({ moveId: "out", id, notes: "moved to beta #0a0b0c0d" });
    ledger.markQueueMoveReturned({ id, moveId: "out" });
    ledger.setQueueStatus({ id, status: "pending", notes: "moved from beta" });
    ledger.settleQueueMove({ moveId: "out", id, imported: true });
    expect(reviewed(ledger, id)).toBe("approved");
    const next = "moved to alpha #1a2b3c4d";
    const found = ledger.reserveQueueMove({ moveId: "next", id, notes: next })!;
    expect(
      ledger.settleQueueMove({
        moveId: "next",
        id,
        imported: false,
        restore: restoreOf(found, next),
      }),
    ).toBe(true);
    expect(ledger.getQueueRow(id)!.status).toBe("approved");
  });

  it("refuses to reconcile a move while its destination may still commit", () => {
    const id = approvedRow();
    const note = "moved to beta #0a0b0c0d";
    ledger.reserveQueueMove({ moveId: "m", id, notes: note });
    ledger.recordQueueMoveCommitBy({ moveId: "m", commitBy: Date.now() + 60_000 });
    const reconcile = () =>
      ledger.reconcileQueueMoves({ id, reviewedReservation: note, ownMovesEnded: true });
    expect(reconcile()).toBe("importing");
    ledger.recordQueueMoveCommitBy({ moveId: "m", commitBy: Date.now() - 1 });
    expect(reconcile()).toBe(1);
  });

  it("a pending write bound to a sending marker leaves a row another sender claimed", () => {
    const id = approvedRow();
    const mine = "2026-12-07T10:00:00.000Z";
    const theirs = new Date().toISOString();
    expect(ledger.claimQueueSendingMarker({ id, startedAtIso: theirs })).toBe(true);
    ledger.setQueueStatus({ id, status: "pending", decidedBy: "machine", sendingMarker: mine });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", send_started_at: theirs });
    ledger.setQueueStatus({ id, status: "pending", decidedBy: "machine", sendingMarker: theirs });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", send_started_at: null });
  });

  it("reserves a row whose sending marker a stopped sender left behind", () => {
    const id = approvedRow();
    const stale = new Date(Date.now() - 16 * 60_000).toISOString();
    expect(ledger.claimQueueSendingMarker({ id, startedAtIso: stale })).toBe(true);
    expect(
      ledger.reserveQueueMove({ moveId: "m", id, notes: "moved to beta #0a0b0c0d" }),
    ).not.toBeNull();
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", send_started_at: null });
  });

  it.each(["sending", "drained"] as const)(
    "reserves no row a send or a live drain lease holds (%s)",
    (holder) => {
      const id = approvedRow();
      if (holder === "sending") {
        expect(ledger.claimQueueSendingMarker({ id, startedAtIso: new Date().toISOString() })).toBe(
          true,
        );
      } else {
        expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([id]);
      }
      expect(
        ledger.reserveQueueMove({ moveId: "m", id, notes: "moved to beta #0a0b0c0d" }),
      ).toBeNull();
      expect(ledger.getQueueRow(id)!.status).toBe("approved");
      const raw = new Database(dbPath);
      try {
        expect(records(raw, id)).toEqual([]);
      } finally {
        raw.close();
      }
    },
  );

  it("a rejection mid-send keeps the sender's marker, so the row still cannot be moved", () => {
    const id = approvedRow();
    const sending = new Date().toISOString();
    ledger.claimQueueSendingMarker({ id, startedAtIso: sending });
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: "not now" });
    expect(ledger.getQueueRow(id)!.send_started_at).toBe(sending);
    expect(
      ledger.reserveQueueMove({ moveId: "m", id, notes: "moved to beta #0a0b0c0d" }),
    ).toBeNull();
    // A stopped sender's marker goes with the rejection.
    const stale = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Bo" },
      dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
      source: "find:show-hn",
    })!;
    ledger.approveQueueRowAsReviewed({ id: stale, revision: ledger.getQueueRow(stale)!.revision! });
    ledger.claimQueueSendingMarker({
      id: stale,
      startedAtIso: new Date(Date.now() - 16 * 60_000).toISOString(),
    });
    ledger.setQueueStatus({ id: stale, status: "rejected", decidedBy: "human" });
    expect(ledger.getQueueRow(stale)!.send_started_at).toBeNull();
  });

  it("an import recorded while the row is being sent leaves the sender's marker", () => {
    const id = approvedRow();
    const note = "moved to beta #0a0b0c0d";
    ledger.reserveQueueMove({ moveId: "lost", id, notes: note });
    ledger.reconcileQueueMoves({ id, reviewedReservation: note, ownMovesEnded: true });
    reviewed(ledger, id);
    const sending = new Date().toISOString();
    ledger.claimQueueSendingMarker({ id, startedAtIso: sending });
    ledger.settleQueueMove({ moveId: "lost", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", send_started_at: sending });
  });

  it("a live sender's refreshed marker survives a sweep that clears a stopped one's", () => {
    const live = approvedRow();
    const stopped = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Bo" },
      dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
      source: "find:show-hn",
    })!;
    ledger.approveQueueRowAsReviewed({
      id: stopped,
      revision: ledger.getQueueRow(stopped)!.revision!,
    });
    const old = new Date(Date.now() - 5 * 60_000).toISOString();
    ledger.claimQueueSendingMarker({ id: live, startedAtIso: old });
    ledger.claimQueueSendingMarker({ id: stopped, startedAtIso: old });
    const now = new Date().toISOString();
    expect(ledger.refreshQueueSendingMarker({ id: live, from: old, to: now })).toBe(true);
    expect(ledger.refreshQueueSendingMarker({ id: live, from: old, to: now })).toBe(false);
    const swept = ledger.sweepStaleQueueSends({ now: new Date(), maxAgeMs: 2 * 60_000 });
    expect(swept.map((s) => s.id)).toEqual([stopped]);
    expect(ledger.getQueueRow(live)!.send_started_at).toBe(now);
  });

  it("holds a marker fresh until the sender stops or anything else clears it", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const id = approvedRow();
    const claimedAt = new Date(Date.now() - 60_000).toISOString();
    ledger.claimQueueSendingMarker({ id, startedAtIso: claimedAt });
    const hold = holdQueueSendingMarker(ledger, id, claimedAt, 1000);
    vi.advanceTimersByTime(1000);
    expect(hold.marker).not.toBe(claimedAt);
    expect(ledger.getQueueRow(id)!.send_started_at).toBe(hold.marker);
    ledger.clearQueueSendingMarker(id);
    vi.advanceTimersByTime(3000);
    expect(ledger.getQueueRow(id)!.send_started_at).toBeNull();
    hold.stop();
  });

  it("a drain's claim of a row a move reserved fails, so the drain skips it", () => {
    const id = approvedRow();
    ledger.reserveQueueMove({ moveId: "m", id, notes: "moved to beta #0a0b0c0d" });
    expect(ledger.claimQueueSendingMarker({ id, startedAtIso: new Date().toISOString() })).toBe(
      false,
    );
  });
});
