import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { Ledger } from "../src/ledger.ts";
import { LEDGER_MIGRATIONS, recordLegacyWriteCount } from "../src/ledger-schema.ts";
import { ticketStillOwned } from "../src/send-fence.ts";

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

/** The row an import from beta's row `queueId` writes, as every build's handler writes it. */
const imported = (to: Ledger, queueId: number, dedupeKey: string) =>
  to.enqueueTarget({
    playName: "show-hn",
    payload: { email: dedupeKey, movedFrom: { workspace: "beta", queueId, at: "now" } },
    dedupeKey,
    source: "manual",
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

/** The move records of the row: state and destination. */
const records = (raw: Database, id: number) =>
  raw.query("SELECT state, destination FROM queue_moves WHERE queue_id = ?").all(id);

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

    it.each(["imported", "unresolved"])(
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
        // The older build read the row approved; a current server's move of it is recorded.
        const before = ledger.getQueueRow(id)!;
        withLegacy((raw) =>
          raw
            .query(
              "INSERT INTO queue_moves (move_id, queue_id, state, started_at, restore_json, reserved_note, destination) VALUES ('current', ?, 'pending', ?, NULL, ?, 'beta')",
            )
            .run(
              id,
              new Date(Date.now() - 2 * 3600_000).toISOString(),
              "looks good · moved to beta #9f8e7d6c",
            ),
        );
        if (outcome === "imported")
          ledger.settleQueueMove({ moveId: "current", id, imported: true });
        withLegacy((raw) =>
          raw
            .query(legacyReserve)
            .run({ ...decided("rejected", "mia@example.com"), $notes: NOTE, $id: id }),
        );
        // No further move of this build is reserved while that one holds the row.
        expect(
          ledger.reserveQueueMove({
            moveId: "later",
            destination: "gamma",
            destinationLedger: "L",
            id,
            notes: "moved to gamma #aa55bb77",
          }),
        ).toBeNull();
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

/** The merge-base build's approve: it names the revision and writes its audit, as a reviewed approval. */
const mergeBaseApprove = (raw: Database, id: number) =>
  raw
    .query(
      "UPDATE target_queue SET status = 'approved', decision = 'approve', approval_write = approval_write + 1, approved_revision = revision WHERE id = ?",
    )
    .run(id);

// A move of this build: only an unapproved row moves, it ends on the
// destination's word, and until then nothing approves the row.
describe("a move of this build", () => {
  const NOTE = "moved to beta #0a0b0c0d";
  const row = (notes: string | null = null): number => {
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Ada", email: "ada@example.com" },
      dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
      source: "find:show-hn",
    })!;
    if (notes) ledger.setQueueNotes({ id, notes });
    return id;
  };
  const approve = (id: number) =>
    ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id)!.revision! });
  const reserve = (id: number, moveId = "m", notes = NOTE) =>
    ledger.reserveQueueMove({ moveId, destination: "beta", destinationLedger: "L", id, notes });
  const refusal = (id: number) => ledger.moveRefusal(ledger.getQueueRow(id)!);
  const withRaw = <T>(use: (raw: Database) => T): T => {
    const raw = new Database(dbPath);
    try {
      return use(raw);
    } finally {
      raw.close();
    }
  };

  it("reserves a pending row, recording where it went", () => {
    const id = row("looks good");
    expect(reserve(id)).toMatchObject({ status: "pending", notes: "looks good" });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: NOTE });
    expect(withRaw((raw) => records(raw, id))).toEqual([{ state: "pending", destination: "beta" }]);
  });

  it("refuses an approved, sent or sending row, one a drain holds, and one already moving or moved", () => {
    const approved = row();
    approve(approved);
    expect(refusal(approved)).toBe("approved");
    expect(reserve(approved)).toBeNull();
    expect(ledger.getQueueRow(approved)!.status).toBe("approved");

    const sent = row();
    ledger.setQueueStatus({ id: sent, status: "sent" });
    expect(refusal(sent)).toBe("sent");

    // A row an older build or a stopped sender left marked.
    const sending = row();
    withRaw((raw) =>
      raw
        .query("UPDATE target_queue SET send_started_at = ? WHERE id = ?")
        .run(new Date().toISOString(), sending),
    );
    expect(refusal(sending)).toBe("sending");
    expect(reserve(sending)).toBeNull();

    const drained = row();
    withRaw((raw) =>
      raw
        .query("UPDATE target_queue SET drain_claimed_at = ? WHERE id = ?")
        .run(new Date().toISOString(), drained),
    );
    expect(refusal(drained)).toBe("draining");

    const moving = row();
    reserve(moving, "first");
    expect(refusal(moving)).toBe("moving");
    expect(reserve(moving, "second", "moved to gamma #1a2b3c4d")).toBeNull();

    ledger.settleQueueMove({ moveId: "first", id: moving, imported: true });
    expect(refusal(moving)).toBe("moved");
    expect(reserve(moving, "third", "moved to gamma #1a2b3c4d")).toBeNull();
  });

  it("restores the row as its reservation found it when the destination refused", () => {
    const id = row("looks good");
    const before = ledger.getQueueRow(id)!;
    reserve(id);
    expect(ledger.settleQueueMove({ moveId: "m", id, imported: false, restore: true })).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "pending",
      notes: "looks good",
      decision: before.decision,
    });
    // The refused record goes with the next reservation.
    reserve(id, "next");
    expect(withRaw((raw) => records(raw, id))).toEqual([{ state: "pending", destination: "beta" }]);
  });

  it("restores nothing a person rejected during the move", () => {
    const id = row();
    reserve(id);
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: "not a fit" });
    expect(ledger.settleQueueMove({ moveId: "m", id, imported: false, restore: true })).toBe(false);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: "not a fit" });
  });

  it("restores nothing a person rejected during the move without changing its note", () => {
    const id = row();
    reserve(id);
    // A reject click with no reason: status and note stay as the reservation wrote them.
    expect(
      ledger.rejectUnlessSending(
        { id, decidedBy: "human", member: "ada@example.com" },
        new Date().toISOString(),
      ),
    ).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: NOTE });
    expect(ledger.settleQueueMove({ moveId: "m", id, imported: false, restore: true })).toBe(false);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "rejected",
      notes: NOTE,
      decided_by_member: "ada@example.com",
    });
  });

  it("holds the source once imported, until a person reads the reservation and takes it back", () => {
    const id = row();
    reserve(id);
    ledger.settleQueueMove({ moveId: "m", id, imported: true });
    const held = ledger.getQueueRow(id)!;
    expect(held).toMatchObject({ status: "rejected", notes: NOTE });
    expect(approve(id)).toBe("changed");
    expect(reviewed(ledger, id)).toBe("approved");
    expect(refusal(id)).toBe("approved");
  });

  it("refuses any build's approval while the move has not reported, and takes it once it has", () => {
    const id = row();
    reserve(id);
    expect(reviewed(ledger, id)).toBe("moving");
    // That build's approval is left unwritten, and its approve-all would carry on.
    expect(withRaw((raw) => mergeBaseApprove(raw, id).changes)).toBe(0);
    expect(ledger.getQueueRow(id)!.status).toBe("rejected");
    // Reopened by some writer: approve-all leaves it out too.
    ledger.setQueueStatus({ id, status: "pending" });
    expect(ledger.approveAllPending()).toBe(0);
    expect(ledger.getQueueRow(id)!.status).toBe("pending");
    ledger.settleQueueMove({ moveId: "m", id, imported: false });
    expect(ledger.approveAllPending()).toBe(1);
  });

  it("refuses an approval while a send of the row is under way", () => {
    const id = row();
    approve(id);
    ledger.claimQueueSendingMarker({ id, startedAtIso: new Date().toISOString() });
    expect(approve(id)).toBe("sending");
  });

  it("an import recorded on a row another move's reservation rejected leaves that import's note", () => {
    const id = row();
    reserve(id);
    // An older build's overlapping reservation rewrote the note, and recorded its move.
    ledger.setQueueNotes({ id, notes: "moved to gamma #1a2b3c4d" });
    withRaw((raw) =>
      raw
        .query(
          "INSERT INTO queue_moves (move_id, queue_id, state, started_at, reserved_note) VALUES ('older', ?, 'pending', ?, ?)",
        )
        .run(id, new Date().toISOString(), "moved to gamma #1a2b3c4d"),
    );
    ledger.settleQueueMove({ moveId: "m", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: NOTE });
  });

  it("an import recorded on a row whose reason only reads like a move note keeps it", () => {
    const id = row();
    reserve(id);
    const reason = "moved to another company #123; not a fit";
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: reason });
    ledger.settleQueueMove({ moveId: "m", id, imported: true });
    expect(ledger.getQueueRow(id)!.notes).toBe(reason);
  });

  it("writes the move's own note when the caller gives none, so a refusal restores", () => {
    const id = row("looks good");
    ledger.reserveQueueMove({
      moveId: "0123456789abcdef",
      destination: "beta",
      destinationLedger: "L",
      id,
    });
    expect(ledger.getQueueRow(id)!.notes).toBe("moved to beta #01234567");
    expect(
      ledger.settleQueueMove({ moveId: "0123456789abcdef", id, imported: false, restore: true }),
    ).toBe(true);
    expect(ledger.getQueueRow(id)!.notes).toBe("looks good");
  });

  it("keeps a row approved under an unreported move before the upgrade out of every drain, and reopens it", () => {
    const id = row();
    approve(id);
    // What an older build's move of an approved row could leave behind before migration 52.
    withRaw((raw) =>
      raw
        .query(
          "INSERT INTO queue_moves (move_id, queue_id, state, started_at, reserved_note) VALUES ('older', ?, 'pending', ?, ?)",
        )
        .run(id, new Date().toISOString(), NOTE),
    );
    expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).not.toContain(id);
    withRaw((raw) => LEDGER_MIGRATIONS.find((m) => m.version === 52)!.up(raw));
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", reviewed_at: null });
  });

  it("an import recorded on a row a person rejected keeps their reason", () => {
    const id = row();
    reserve(id);
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: "not a fit" });
    ledger.settleQueueMove({ moveId: "m", id, imported: true });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: "not a fit" });
  });

  it("an import recorded while a send of the row is under way leaves the send's marker", () => {
    const id = row();
    reserve(id);
    withRaw((raw) =>
      raw
        .query("UPDATE target_queue SET send_started_at = ? WHERE id = ?")
        .run("2026-12-07T10:00:00.000Z", id),
    );
    ledger.settleQueueMove({ moveId: "m", id, imported: true });
    expect(ledger.getQueueRow(id)!.send_started_at).toBe("2026-12-07T10:00:00.000Z");
  });

  it("refuses an approval a page read before the import was recorded", () => {
    const id = row();
    reserve(id);
    const read = { id, revision: ledger.getQueueRow(id)!.revision!, reviewedReservation: NOTE };
    ledger.settleQueueMove({ moveId: "m", id, imported: true });
    expect(ledger.approveQueueRowAsReviewed(read)).toBe("changed");
    expect(reviewed(ledger, id)).toBe("approved");
  });

  it("names its ledger by a token of its own, kept across reopening", () => {
    const token = ledger.ledgerIdentity();
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    const again = new Ledger(dbPath);
    try {
      expect(again.ledgerIdentity()).toBe(token);
    } finally {
      again.close();
    }
  });

  it("writes no fit override for an approval an unreported move leaves unwritten", () => {
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: {
        name: "Ada",
        email: "ada@example.com",
        icpVerdict: "reject",
        icpVerdictReason: "role",
      },
      dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
      source: "find:show-hn",
    })!;
    reserve(id);
    ledger.setQueueStatus({ id, status: "pending" });
    const before = ledger.getQueueRow(id)!.payload_json;
    ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", payload_json: before });
  });

  it("refuses a person's rejection while a send holds the row, in the same write", () => {
    const id = row();
    approve(id);
    const at = new Date().toISOString();
    ledger.claimQueueSendingMarker({ id, startedAtIso: at });
    const since = new Date(Date.now() - 15 * 60_000).toISOString();
    expect(ledger.rejectUnlessSending({ id, decidedBy: "human" }, since)).toBe(false);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", send_started_at: at });
    expect(
      ledger.rejectUnlessSending({ id, decidedBy: "human" }, new Date().toISOString() + "z"),
    ).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", send_started_at: null });
  });

  it("names its file absolutely, whatever the working directory it was opened from", () => {
    const cwd = process.cwd();
    const dir = dirname(dbPath);
    process.chdir(dir);
    // The working directory as the process sees it (macOS reports /private/var for /var).
    const here = process.cwd();
    let relative: Ledger | null = null;
    try {
      relative = new Ledger(basename(dbPath));
      process.chdir(cwd);
      expect(relative.ledgerFile()).toBe(resolve(here, basename(dbPath)));
    } finally {
      process.chdir(cwd);
      relative?.close();
    }
  });

  it("answers a send's claim from the ledger file another process reads", () => {
    const id = row();
    approve(id);
    const at = new Date().toISOString();
    ledger.claimQueueSendingMarker({ id, startedAtIso: at });
    const ticket = { ledger: ledger.ledgerFile(), queueId: id, marker: at };
    expect(ticketStillOwned(ticket)).toBe(true);
    ledger.clearQueueSendingMarker(id, at);
    expect(ticketStillOwned(ticket)).toBe(false);
  });

  describe("the destination's word", () => {
    it("is imported once the import is recorded, with its row", () => {
      expect(ledger.recordQueueImport({ moveId: "a", queueId: 7 })).toBe(true);
      expect(ledger.queueImportOutcome("a")).toEqual({
        outcome: "imported",
        queueId: 7,
        session: ledger.ledgerSession(),
      });
      expect(ledger.importedQueueId("a")).toBe(7);
    });

    it("is refused when asked first, and the import then never lands", () => {
      // The refusal names the handle that gave it.
      expect(ledger.queueImportOutcome("b")).toEqual({
        outcome: "refused",
        queueId: null,
        session: ledger.ledgerSession(),
      });
      expect(ledger.recordQueueImport({ moveId: "b", queueId: 8 })).toBe(false);
      expect(ledger.queueImportOutcome("b").outcome).toBe("refused");
      expect(ledger.importedQueueId("b")).toBeNull();
    });

    it("is the same from another server on the ledger, whichever asks first", () => {
      const other = new Ledger(dbPath);
      try {
        expect(other.queueImportOutcome("c").outcome).toBe("refused");
        expect(ledger.recordQueueImport({ moveId: "c", queueId: 9 })).toBe(false);
      } finally {
        other.close();
      }
    });

    it("refused for a move that sent no id, bars every write of that row but a named move's, on any connection", async () => {
      const from = { workspace: "beta", queueId: 41 };
      const person = "fenced@example.com";
      const move = { ...from, playName: "show-hn", dedupeKey: person };
      ledger.restoredAt();
      await new Promise((done) => setTimeout(done, 5));
      const startedAt = new Date().toISOString();
      await new Promise((done) => setTimeout(done, 5));
      ledger.legacyImportEnded(move, false);
      // A row id the ledger would read differently from the import is never answered refused.
      const odd = { ...move, queueId: 1e21 };
      ledger.legacyImportEnded(odd, false);
      expect(ledger.legacyQueueImportOutcome({ ...odd, startedAt }).outcome).toBe("unknown");
      expect(ledger.legacyQueueImportOutcome({ ...move, startedAt }).outcome).toBe("refused");
      // An older build's server on this ledger: its handler writes the row and asks nothing.
      const older = new Ledger(dbPath);
      const raw = new Database(dbPath);
      try {
        expect(() => imported(older, 41, person)).toThrow(/already answered as not imported/);
        expect(older.getQueueRowByDedupe("show-hn", person)).toBeNull();
        // Another row of that source lands, and cannot then be rewritten as the refused one.
        const other = imported(older, 42, "other@example.com")!;
        expect(() =>
          older.updateQueuePayload({
            id: other,
            payload: { email: "other@example.com", movedFrom: { ...from, at: "later" } },
            clearDraft: true,
          }),
        ).toThrow(/already answered as not imported/);
        expect(JSON.parse(older.getQueueRow(other)!.payload_json).movedFrom.queueId).toBe(42);
        // The row moved again by a build that names its moves.
        const again = ledger.asNamedImport(from, () => imported(ledger, 41, person));
        expect(again).not.toBeNull();
        expect(raw.query("SELECT COUNT(*) AS n FROM queue_named_imports").get()).toEqual({ n: 0 });
        expect(() => imported(older, 41, "third@example.com")).toThrow(
          /already answered as not imported/,
        );
      } finally {
        raw.close();
        older.close();
      }
    });
  });
});
