import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { adoptLedgerBunRelease, Ledger } from "../src/ledger.ts";
import {
  countsTriggerWrites,
  LEDGER_MIGRATIONS,
  LedgerBunReleaseError,
  recordLegacyWriteCount,
} from "../src/ledger-schema.ts";

// A queue row's revision is what an approval is bound to. It moves on every
// write to what a reviewer reads of the row (channel, payload, draft), never
// repeats, and is compared under the write lock when the approval lands.

let ledger: Ledger;
let dbPath: string;
let n = 0;

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-queue-revision-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(dbPath);
});
afterEach(() => {
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
});

const enqueue = (payload: Record<string, unknown> = {}, playName = "show-hn"): number =>
  ledger.enqueueTarget({
    playName,
    payload: { name: "Ada", email: `ada${++n}@x.example`, ...payload },
    dedupeKey: `k-${n}`,
    source: "test",
  })!;
const revision = (id: number): number => ledger.getQueueRow(id)!.revision!;

const APPROVAL_COLUMNS = ["approved_revision", "approval_write"];
const queueColumns = (raw?: Database): string[] => {
  const db = raw ?? new Database(dbPath);
  try {
    return (db.query("PRAGMA table_info(target_queue)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
  } finally {
    if (!raw) db.close();
  }
};
/**
 * Take a ledger back to before approvals stored a revision: the triggers and
 * columns the later migrations add are gone, so reopening it has to create
 * them, not find them left over from the current schema.
 */
const beforeApprovalGuards = (raw: Database): void => {
  raw.exec(
    "DROP TRIGGER queue_move_unreported_approval; DROP TRIGGER queue_move_held; DROP TRIGGER queue_move_held_direct; DROP TRIGGER queue_move_restore; DROP TRIGGER queue_move_restore_direct; DROP TRIGGER queue_pending_revision; DROP TRIGGER queue_pending_revision_direct; DROP TRIGGER queue_approval_revision; DROP TRIGGER queue_approval_withdrawn; DROP TRIGGER queue_approval_outlived; DROP TRIGGER queue_legacy_write; DROP TRIGGER queue_legacy_write_direct; ALTER TABLE target_queue DROP COLUMN approved_revision; ALTER TABLE target_queue DROP COLUMN approval_write",
  );
  for (const column of APPROVAL_COLUMNS) expect(queueColumns(raw)).not.toContain(column);
};
const draft = { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true };

describe("a queue row's revision", () => {
  it("moves on every write to the channel, payload or draft, and never repeats", () => {
    const id = enqueue({ linkedinUrl: "https://www.linkedin.com/in/ada" });
    const other = enqueue();
    const row = () => ledger.getQueueRow(id)!;
    const writes: Array<[string, () => unknown]> = [
      ["draft saved", () => ledger.setQueueDraft({ id, draft })],
      [
        "draft saved against its inputs",
        () =>
          ledger.setQueueDraftIfCurrent({
            id,
            previousDraft: row().last_draft_json,
            previousPayload: row().payload_json,
            draft: { ...draft, body: "b2" },
          }),
      ],
      ["draft dropped", () => ledger.clearQueueDraft(id)],
      ["channel switched", () => ledger.setQueueChannel(id, "linkedin")],
      ["payload rewritten", () => ledger.updateQueuePayload({ id, payload: { name: "Ada B" } })],
      ["payload patched", () => ledger.patchLiveQueuePayload({ id, patch: { title: "CTO" } })],
    ];
    const seen = [revision(id)];
    expect(seen[0]).toBeGreaterThan(0);
    for (const [name, write] of writes) {
      write();
      expect(revision(id), name).toBeGreaterThan(seen.at(-1)!);
      seen.push(revision(id));
    }
    ledger.setQueueStatus({ id, status: "approved" });
    ledger.setQueuePhoneLookup(id, {
      phone: "+15550100",
      lookup: { status: "done", at: new Date().toISOString() },
    });
    expect(revision(id), "phone stored").toBeGreaterThan(seen.at(-1)!);
    // Another row's writes take revisions of their own: none is handed out twice.
    ledger.setQueueDraft({ id: other, draft });
    expect(revision(other)).toBeGreaterThan(revision(id));
    expect(ledger.queueRevision()).toBe(revision(other));
  });

  it("stays put on a write that changes nothing a reviewer reads", () => {
    const id = enqueue({ icpVerdict: "reject", icpVerdictReason: "role does not fit" });
    const at = revision(id);
    ledger.clearQueueDraft(id);
    ledger.setQueueNotes({ id, notes: "call first" });
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human" });
    expect(revision(id)).toBe(at);
    ledger.setQueueStatus({ id, status: "pending" });
    const pending = revision(id);
    expect(pending).toBeGreaterThan(at);
    // The reviewer's own approval rewrites the fit verdict it overrides.
    expect(ledger.approveQueueRowAsReviewed({ id, revision: pending })).toBe("approved");
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({ icpVerdict: "pass" });
    expect(revision(id)).toBeGreaterThan(pending);
  });
});

describe("an approval that names a revision", () => {
  it.each(["channel", "payload_json", "last_draft_json"])(
    "refuses an old approval after a legacy writer changes %s, including after reopening",
    (column) => {
      const id = enqueue();
      const read = revision(id);
      const page = ledger.queueRevision();
      const value = column === "channel" ? "x" : JSON.stringify({ body: "replacement" });
      const raw = new Database(dbPath);
      try {
        const stored = raw
          .query(`UPDATE target_queue SET ${column} = ? WHERE id = ?`)
          .run(value, id);
        // The one change an older build reads as "saved".
        expect(stored.changes).toBe(1);
      } finally {
        raw.close();
      }
      ledger.close();
      ledger = new Ledger(dbPath);
      expect((ledger.getQueueRow(id) as unknown as Record<string, unknown>)[column]).toBe(value);
      expect(ledger.approveQueueRowAsReviewed({ id, revision: read })).toBe("changed");
      expect(ledger.approveAllPending({ maxRevision: page })).toBe(0);
      expect(revision(id)).toBeGreaterThan(read);
      expect(ledger.approveQueueRowAsReviewed({ id, revision: revision(id) })).toBe("approved");
    },
  );

  it("leaves rows inserted by a legacy writer after the page read pending", () => {
    const page = ledger.queueRevision();
    const raw = new Database(dbPath);
    try {
      raw
        .query(`INSERT INTO target_queue(play_name, payload_json, dedupe_key, source)
        VALUES ('show-hn', '{}', 'legacy', 'test')`)
        .run();
    } finally {
      raw.close();
    }
    expect(ledger.approveAllPending({ maxRevision: page })).toBe(0);
    expect(ledger.queueRevision()).toBeGreaterThan(page);
  });

  // The approval statements a build from before revisions runs against this file.
  const legacyApprovals: Array<[string, string]> = [
    [
      "single",
      `UPDATE target_queue SET status = 'approved', reviewed_at = 'now', decision = 'approve',
         decided_at = 'now', decided_by = 'human', send_started_at = NULL
       WHERE id = ? AND status != 'sent' AND sent_at IS NULL`,
    ],
    [
      "bulk",
      `UPDATE target_queue SET status = 'approved', reviewed_at = 'now', decision = 'approve',
         decided_at = 'now', decided_by = 'human_bulk'
       WHERE status = 'pending' AND sent_at IS NULL AND id = ?`,
    ],
  ];
  const asLegacyWriter = (write: (raw: Database) => void): void => {
    const raw = new Database(dbPath);
    try {
      write(raw);
    } finally {
      raw.close();
    }
  };

  it.each(legacyApprovals)(
    "refuses an older server's %s approval, which names no revision",
    (_kind, sql) => {
      const id = enqueue();
      ledger.setQueueDraft({ id, draft });
      // The reviewer's page read here; the draft is replaced before the old server writes.
      ledger.setQueueDraft({ id, draft: { ...draft, body: "replacement" } });
      asLegacyWriter((raw) =>
        expect(() => raw.query(sql).run(id)).toThrow(/reviewed row revision/),
      );
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", decision: null });
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
      expect(ledger.approveQueueRowAsReviewed({ id, revision: revision(id) })).toBe("approved");
      expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([id]);
    },
  );

  it("refuses a legacy re-approval without overwriting the existing decision", () => {
    const id = enqueue();
    const read = revision(id);
    expect(ledger.approveQueueRowAsReviewed({ id, revision: read, member: "a@x.example" })).toBe(
      "approved",
    );
    const before = ledger.getQueueRow(id)!;
    asLegacyWriter((raw) =>
      expect(() => raw.query(legacyApprovals[0]![1]).run(id)).toThrow(/reviewed row revision/),
    );
    expect(ledger.getQueueRow(id)).toEqual(before);
    expect(ledger.approveQueueRowAsReviewed({ id, revision: read, member: "b@x.example" })).toBe(
      "approved",
    );
    expect(ledger.getQueueRow(id)).toMatchObject({
      revision: read,
      decided_by: "human",
      decided_by_member: "b@x.example",
    });
  });

  it.each(legacyApprovals)(
    "an approval since withdrawn is no evidence for an older server's %s approval",
    (_kind, sql) => {
      const id = enqueue();
      expect(ledger.approveQueueRowAsReviewed({ id, revision: revision(id) })).toBe("approved");
      asLegacyWriter((raw) => {
        raw.query("UPDATE target_queue SET status = 'pending' WHERE id = ?").run(id);
        expect(() => raw.query(sql).run(id)).toThrow(/reviewed row revision/);
      });
      expect(ledger.getQueueRow(id)!.status).toBe("pending");
    },
  );

  it("numbers an older build's edit past every revision in use, and never hands one out twice", () => {
    const [a, b] = [enqueue(), enqueue()];
    const edit = (id: number): number => {
      asLegacyWriter((raw) =>
        raw
          .query("UPDATE target_queue SET last_draft_json = ? WHERE id = ?")
          .run(JSON.stringify({ body: `edit ${++n}` }), id),
      );
      return revision(id);
    };
    const first = edit(a);
    expect(edit(a)).toBeGreaterThan(first);
    // A page read now has seen the edit, and anything later is past it.
    const page = ledger.queueRevision();
    expect(page).toBe(revision(a));
    expect(edit(b)).toBeGreaterThan(page);
    ledger.setQueueDraft({ id: a, draft });
    expect(revision(a)).toBeGreaterThan(revision(b));
    // The newest row's number outlives the row.
    const top = edit(b);
    expect(ledger.removePendingQueueTarget(b)).toBe(true);
    expect(ledger.queueRevision()).toBe(top);
    expect(edit(a)).toBeGreaterThan(top);
    asLegacyWriter((raw) =>
      raw
        .query(`INSERT INTO target_queue(play_name, payload_json, dedupe_key, source)
        VALUES ('show-hn', '{}', 'legacy', 'test')`)
        .run(),
    );
    const found = ledger.getQueueRowByDedupe("show-hn", "legacy")!;
    expect(found.revision).toBeGreaterThan(revision(a));
    expect(enqueue()).toBeGreaterThan(found.id);
    expect(ledger.queueRevision()).toBeGreaterThan(found.revision!);
  });

  it("keeps rows approved before the guard approved, sendable and re-approvable", () => {
    const id = enqueue();
    ledger.close();
    const raw = new Database(dbPath);
    beforeApprovalGuards(raw);
    raw.exec("PRAGMA user_version = 40");
    raw.query("UPDATE target_queue SET status = 'approved' WHERE id = ?").run(id);
    raw.close();
    adoptLedgerBunRelease(dbPath);
    ledger = new Ledger(dbPath);
    expect(queueColumns()).toEqual(expect.arrayContaining(APPROVAL_COLUMNS));
    expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([id]);
    ledger.setQueueStatus({ id, status: "pending" });
    expect(ledger.approveAllPending({ maxRevision: ledger.queueRevision() })).toBe(1);
  });

  it("lands only while the row still carries it", () => {
    const id = enqueue();
    const read = revision(id);
    ledger.setQueueDraft({ id, draft });
    expect(ledger.approveQueueRowAsReviewed({ id, revision: read, member: "a@x.example" })).toBe(
      "changed",
    );
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", decision: null });
    expect(
      ledger.approveQueueRowAsReviewed({
        id,
        revision: revision(id),
        member: "a@x.example",
        decisionReason: "fit",
      }),
    ).toBe("approved");
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "approved",
      decided_by: "human",
      decided_by_member: "a@x.example",
      decision_reason: "fit",
    });
    expect(ledger.approveQueueRowAsReviewed({ id: id + 100, revision: 0 })).toBe("changed");
  });

  it("approve-all takes the rows unchanged since the page was read, and no others", () => {
    const [kept, changed] = [enqueue(), enqueue()];
    const page = ledger.queueRevision();
    ledger.patchLiveQueuePayload({ id: changed, patch: { title: "CTO" } });
    const found = enqueue();
    expect(ledger.approveAllPending({ maxRevision: page })).toBe(1);
    expect(ledger.getQueueRow(kept)!.status).toBe("approved");
    expect(ledger.getQueueRow(changed)!.status).toBe("pending");
    expect(ledger.getQueueRow(found)!.status).toBe("pending");
    expect(ledger.approveAllPending({ maxRevision: ledger.queueRevision(), ids: [changed] })).toBe(
      1,
    );
    expect(ledger.getQueueRow(found)!.status).toBe("pending");
  });

  it("a ledger from before revisions keeps its rows approvable, and counts from their first change", () => {
    const id = enqueue();
    ledger.close();
    const raw = new Database(dbPath);
    beforeApprovalGuards(raw);
    raw.exec(
      "DROP TRIGGER queue_move_imported; DROP TRIGGER queue_revision_insert; DROP TRIGGER queue_revision_delete; DROP INDEX idx_queue_revision; DROP TABLE queue_revision; ALTER TABLE target_queue DROP COLUMN revision; PRAGMA user_version = 37",
    );
    raw.close();
    adoptLedgerBunRelease(dbPath);
    ledger = new Ledger(dbPath);
    expect(queueColumns()).toEqual(expect.arrayContaining(APPROVAL_COLUMNS));
    expect(revision(id)).toBe(0);
    expect(ledger.queueRevision()).toBe(0);
    ledger.setQueueDraft({ id, draft });
    expect(revision(id)).toBe(1);
    expect(ledger.approveQueueRowAsReviewed({ id, revision: 0 })).toBe("changed");
    expect(ledger.approveQueueRowAsReviewed({ id, revision: 1 })).toBe("approved");
  });
});

// What a build from before revisions runs against this file. Its drain reads
// status alone, so an approval has to leave the row with the content it covered.
describe("an approved row an older build rewrites", () => {
  const LEASE_CUTOFF = "9999";
  const legacyDrain = `SELECT * FROM target_queue
     WHERE play_name = ? AND status = 'approved' AND sent_at IS NULL
       AND (drain_claimed_at IS NULL OR drain_claimed_at < ?)
     ORDER BY found_at ASC, id ASC
     LIMIT ?`;
  const legacySent = `UPDATE target_queue SET status = ?, sent_at = ?, reviewed_at = COALESCE(reviewed_at, ?), decision = COALESCE(decision, 'approve'), decided_at = COALESCE(decided_at, ?), decided_by = COALESCE(decided_by, ?), decided_by_member = CASE WHEN decision IS NULL THEN COALESCE(decided_by_member, ?) ELSE decided_by_member END, sent_by_member = CASE WHEN sent_at IS NULL THEN ? ELSE sent_by_member END, send_started_at = NULL  WHERE id = ?`;
  const legacyDraft = `UPDATE target_queue SET last_draft_json = ?, last_drafted_at = ? WHERE id = ?`;
  const legacyLookup = (set: string): string => `UPDATE target_queue
        SET payload_json = ${set}
      WHERE id = ?
        AND status IN ('approved', 'sent')
        AND send_started_at IS NULL
        AND (status = 'sent' OR drain_claimed_at IS NULL OR drain_claimed_at < ?)
        AND json_valid(payload_json)`;
  const replacement = JSON.stringify({ ...draft, body: "replacement" });
  type LegacyWrite = [string, (raw: Database, id: number) => { changes: number }];
  const legacyEdits: LegacyWrite[] = [
    ["draft", (raw, id) => raw.query(legacyDraft).run(replacement, "now", id)],
    [
      "draft, saved against its inputs",
      (raw, id) => {
        const row = ledger.getQueueRow(id)!;
        return raw
          .query(`UPDATE target_queue SET last_draft_json = ?, last_drafted_at = ?
      WHERE id = ? AND last_draft_json IS ? AND payload_json = ? AND channel = COALESCE(?, channel)
      AND status != 'sent' AND sent_at IS NULL AND send_started_at IS NULL`)
          .run(replacement, "now", id, row.last_draft_json, row.payload_json, null);
      },
    ],
    [
      "payload",
      (raw, id) =>
        raw
          .query(`UPDATE target_queue SET payload_json = ? WHERE id = ?`)
          .run(JSON.stringify({ name: "Ada", email: "someone-else@x.example" }), id),
    ],
    [
      "payload, patched",
      (raw, id) =>
        raw
          .query(`UPDATE target_queue
              SET payload_json = json_patch(payload_json, ?)
            WHERE id = ?
              AND status IN ('pending', 'approved')
              AND sent_at IS NULL
              AND send_started_at IS NULL
              AND (drain_claimed_at IS NULL OR drain_claimed_at < ?)
              AND json_valid(payload_json)`)
          .run(JSON.stringify({ email: "someone-else@x.example" }), id, LEASE_CUTOFF),
    ],
    [
      "phone number",
      (raw, id) =>
        raw
          .query(legacyLookup(`json_set(payload_json, '$.phoneLookup', json(?), '$.phone', ?)`))
          .run(JSON.stringify({ status: "done", at: "now" }), "+15550100", id, LEASE_CUTOFF),
    ],
  ];
  const legacyChannel: LegacyWrite = [
    "channel",
    (raw, id) =>
      raw
        .query(`UPDATE target_queue SET channel = ?, last_draft_json = NULL, last_drafted_at = NULL
             WHERE id = ? AND status != 'sent' AND sent_at IS NULL AND send_started_at IS NULL
               AND (drain_claimed_at IS NULL OR drain_claimed_at < ?)`)
        .run("linkedin", id, LEASE_CUTOFF),
  ];
  const withLegacy = <T>(use: (raw: Database) => T): T => {
    const raw = new Database(dbPath);
    try {
      return use(raw);
    } finally {
      raw.close();
    }
  };
  const legacyDrained = (): number[] =>
    withLegacy((raw) =>
      (raw.query(legacyDrain).all("show-hn", LEASE_CUTOFF, 50) as Array<{ id: number }>).map(
        (r) => r.id,
      ),
    );
  const approved = (): { id: number; read: number } => {
    const id = enqueue();
    ledger.setQueueDraft({ id, draft });
    const read = revision(id);
    expect(ledger.approveQueueRowAsReviewed({ id, revision: read, member: "a@x.example" })).toBe(
      "approved",
    );
    expect(legacyDrained()).toEqual([id]);
    return { id, read };
  };

  // An older build takes `changes === 1` for "saved", and a statement's count
  // includes its triggers' writes: each edit is stored and reports one change.
  it.each([...legacyEdits, legacyChannel])(
    "stores an older build's %s edit as the one change it reads as saved",
    (what, write) => {
      const pending = enqueue();
      ledger.setQueueDraft({ id: pending, draft });
      const { id } = approved();
      const page = ledger.queueRevision();
      const content = (row: number): unknown[] => {
        const r = ledger.getQueueRow(row)!;
        return [r.channel, r.payload_json, r.last_draft_json];
      };
      for (const row of [id, pending]) {
        const before = ledger.getQueueRow(row)!;
        const changes = withLegacy((raw) => write(raw, row).changes);
        // The old phone statement matches approved and sent rows only.
        if (row === pending && what === "phone number") {
          expect(changes).toBe(0);
          expect(ledger.getQueueRow(row)).toEqual(before);
          continue;
        }
        expect(changes).toBe(1);
        expect(content(row)).not.toEqual([
          before.channel,
          before.payload_json,
          before.last_draft_json,
        ]);
        expect(revision(row)).toBeGreaterThan(page);
        expect(ledger.getQueueRow(row)).toMatchObject({
          status: "pending",
          found_at: before.found_at,
        });
      }
      // A page read before the edits approves only a row they left alone.
      const untouched = what === "phone number" ? 1 : 0;
      expect(ledger.approveAllPending({ maxRevision: page })).toBe(untouched);
      expect(ledger.approveAllPending({ maxRevision: ledger.queueRevision() })).toBe(2 - untouched);
    },
  );

  // Bun through 1.4.3 reports a statement's changes with its triggers' writes,
  // later releases the statement's own. SQLite keeps both counts, so each
  // trigger shape is held to the count it serves on whichever runtime runs this.
  it.each([
    ["with its triggers' writes", true],
    ["without them", false],
  ])("reports one change for each edit to a runtime that counts %s", (_how, counted) => {
    const legacyPending = `UPDATE target_queue SET status = 'pending', notes = NULL WHERE id = ? AND status = 'rejected'`;
    const restore: LegacyWrite = ["restore", (raw, id) => raw.query(legacyPending).run(id)];
    for (const [what, write] of [...legacyEdits, legacyChannel, restore]) {
      const { id } = approved();
      if (what === "restore") ledger.setQueueStatus({ id, status: "rejected" });
      const page = ledger.queueRevision();
      const reported = withLegacy((raw) => {
        recordLegacyWriteCount(raw, counted);
        const total = (): number =>
          (raw.query("SELECT total_changes() AS n").get() as { n: number }).n;
        const before = total();
        write(raw, id);
        const own = (raw.query("SELECT changes() AS n").get() as { n: number }).n;
        return counted ? total() - before : own;
      });
      expect([what, reported]).toEqual([what, 1]);
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", approved_revision: null });
      expect(revision(id)).toBeGreaterThan(page);
      expect(legacyDrained()).not.toContain(id);
    }
  });

  it("keeps the trigger shape it recorded when a runtime that counts the other way opens it", () => {
    const stored = (): unknown =>
      withLegacy((raw) => raw.query("SELECT direct_count, seq FROM queue_revision").get());
    const row = (id: number): unknown =>
      withLegacy((raw) =>
        raw.query("SELECT revision, status FROM target_queue WHERE id = ?").get(id),
      );
    const { id, read } = approved();
    const own = { direct_count: countsTriggerWrites() ? 0 : 1, seq: ledger.queueRevision() };
    expect(stored()).toEqual(own);
    ledger.close();
    // As a ledger another Bun release set up: this runtime's opener leaves it as it is.
    withLegacy((raw) => recordLegacyWriteCount(raw, !countsTriggerWrites()));
    const other = { ...own, direct_count: 1 - own.direct_count };
    expect(() => new Ledger(dbPath)).toThrow(LedgerBunReleaseError);
    expect(stored()).toEqual(other);
    expect(row(id)).toEqual({ revision: read, status: "approved" });
    // Only the explicit transition, run with nothing else open, moves it.
    expect(withLegacy((raw) => recordLegacyWriteCount(raw))).toEqual({
      from: !countsTriggerWrites(),
      to: countsTriggerWrites(),
    });
    ledger = new Ledger(dbPath);
    expect(stored()).toEqual(own);
  });

  it("stores both legacy phone lookup writes with the success count its worker requires", () => {
    const { id, read } = approved();
    const before = ledger.getQueueRow(id)!;
    withLegacy((raw) => {
      expect(
        raw
          .query(legacyLookup(`json_set(payload_json, '$.phoneLookup', json(?))`))
          .run(JSON.stringify({ status: "running", at: "now" }), id, LEASE_CUTOFF).changes,
      ).toBe(1);
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", revision: read });
      expect(
        raw
          .query(legacyLookup(`json_set(payload_json, '$.phoneLookup', json(?), '$.phone', ?)`))
          .run(JSON.stringify({ status: "done", at: "now" }), "+15550100", id, LEASE_CUTOFF)
          .changes,
      ).toBe(1);
    });
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({
      phone: "+15550100",
      phoneLookup: { status: "done" },
    });
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "pending",
      approved_revision: null,
      reviewed_at: before.reviewed_at,
      decided_by_member: before.decided_by_member,
    });
    expect(revision(id)).toBeGreaterThan(read);
    expect(legacyDrained()).toEqual([]);
  });

  it("lets an older build's send in flight put its refusal on the row", () => {
    const { id, read } = approved();
    const held = JSON.stringify({ ...draft, flags: ["refused"] });
    withLegacy((raw) => {
      raw
        .query(
          `UPDATE target_queue SET send_started_at = ?
         WHERE id = ? AND status = 'approved' AND sent_at IS NULL AND send_started_at IS NULL`,
        )
        .run("now", id);
      raw.query(legacyDraft).run(held, "now", id);
      raw
        .query(
          `UPDATE target_queue SET status = ?, reviewed_at = NULL, send_started_at = NULL  WHERE id = ? AND status != 'sent' AND sent_at IS NULL`,
        )
        .run("pending", id);
    });
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "pending",
      last_draft_json: held,
      send_started_at: null,
    });
    expect(ledger.approveQueueRowAsReviewed({ id, revision: read })).toBe("changed");
  });

  it.each([...legacyEdits, legacyChannel])(
    "returns it to pending when the %s changes, for an old drain and this one",
    (_what, write) => {
      const { id, read } = approved();
      withLegacy((raw) => write(raw, id));
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", approved_revision: null });
      expect(revision(id)).toBeGreaterThan(read);
      expect(legacyDrained()).toEqual([]);
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
      // Neither the old approval nor an old server's new one brings it back.
      expect(ledger.approveQueueRowAsReviewed({ id, revision: read })).toBe("changed");
      withLegacy((raw) =>
        expect(() =>
          raw.query("UPDATE target_queue SET status = 'approved' WHERE id = ?").run(id),
        ).toThrow(/reviewed row revision/),
      );
      expect(ledger.approveQueueRowAsReviewed({ id, revision: revision(id) })).toBe("approved");
      expect(legacyDrained()).toEqual([id]);
    },
  );

  it("does the same for a row approved before approvals stored a revision", () => {
    const id = enqueue();
    ledger.close();
    withLegacy((raw) => {
      beforeApprovalGuards(raw);
      raw.exec("PRAGMA user_version = 40");
      raw.query("UPDATE target_queue SET status = 'approved' WHERE id = ?").run(id);
    });
    adoptLedgerBunRelease(dbPath);
    ledger = new Ledger(dbPath);
    expect(queueColumns()).toEqual(expect.arrayContaining(APPROVAL_COLUMNS));
    expect(legacyDrained()).toEqual([id]);
    withLegacy((raw) => expect(raw.query(legacyDraft).run(replacement, "now", id).changes).toBe(1));
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "pending",
      last_draft_json: replacement,
    });
    expect(legacyDrained()).toEqual([]);
  });

  it("keeps an old drain's send on record: approver, review time, sent row", () => {
    const { id } = approved();
    const before = ledger.getQueueRow(id)!;
    withLegacy((raw) => {
      raw.query("UPDATE target_queue SET drain_claimed_at = ? WHERE id IN (?)").run("now", id);
      raw.query(legacyDraft).run(JSON.stringify({ ...draft, sent: true }), "now", id);
      raw
        .query(legacySent)
        .run("sent", "2026-12-05T10:00:00.000Z", "x", "x", "machine", null, null, id);
    });
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "sent",
      sent_at: "2026-12-05T10:00:00.000Z",
      reviewed_at: before.reviewed_at,
      decision: "approve",
      decided_at: before.decided_at,
      decided_by: "human",
      decided_by_member: "a@x.example",
      approved_revision: null,
    });
    const email = JSON.parse(before.payload_json).email as string;
    expect(ledger.latestSentQueueRow("show-hn", email)?.id).toBe(id);
    // A sent row is history: an older build's later writes leave it sent, and
    // each reports the one change its `changes === 1` check reads as written.
    const at = revision(id);
    withLegacy((raw) => {
      expect(raw.query(legacyDraft).run(replacement, "now", id).changes).toBe(1);
      expect(
        raw
          .query(legacyLookup(`json_set(payload_json, '$.phoneLookup', json(?), '$.phone', ?)`))
          .run(JSON.stringify({ status: "done", at: "now" }), "+15550100", id, LEASE_CUTOFF)
          .changes,
      ).toBe(1);
    });
    expect(revision(id)).toBe(at);
    expect(ledger.getQueueRow(id)!.status).toBe("sent");
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({ phone: "+15550100" });
  });

  // What that build runs after a provider accepted an intro it sent outside
  // the queue: the details as sent, the sent draft and the sent status, on the
  // unsent row it finds for the same person.
  it.each(["approved", "pending"])(
    "keeps an old build's intro, sent outside the queue, on the %s row it finds",
    (status) => {
      const id = status === "approved" ? approved().id : enqueue();
      const before = ledger.getQueueRow(id)!;
      const email = JSON.parse(before.payload_json).email as string;
      const receiptId = ledger.recordReceipt({
        playName: "show-hn",
        callType: "email.send",
        signedReceipt: { provider: "test" },
      });
      const asSent = JSON.stringify({ ...JSON.parse(before.payload_json), offer: { offer: "o" } });
      const sent = JSON.stringify({ ...draft, sent: true, dryRun: false, receiptIds: [receiptId] });
      withLegacy((raw) => {
        expect(() =>
          raw
            .query(
              `INSERT INTO target_queue(play_name, payload_json, dedupe_key, source) VALUES (?, ?, ?, 'manual')`,
            )
            .run("show-hn", asSent, before.dedupe_key),
        ).toThrow(/UNIQUE constraint failed/);
        const payload = raw.query(`UPDATE target_queue SET payload_json = ? WHERE id = ?`);
        expect(payload.run(asSent, id).changes).toBe(1);
        expect(raw.query(legacyDraft).run(sent, "now", id).changes).toBe(1);
        expect(
          raw
            .query(legacySent)
            .run("sent", "2026-12-05T10:00:00.000Z", "x", "x", "machine", null, null, id).changes,
        ).toBe(1);
      });
      expect(ledger.getQueueRow(id)).toMatchObject({
        status: "sent",
        sent_at: "2026-12-05T10:00:00.000Z",
        payload_json: asSent,
        last_draft_json: sent,
        approved_revision: null,
      });
      expect(ledger.latestSentQueueRow("show-hn", email)?.id).toBe(id);
      expect(ledger.latestSentQueuePayload("show-hn", email)).toMatchObject({
        offer: { offer: "o" },
      });
      // Sent once: no drain, old or current, picks the row up again.
      expect(legacyDrained()).toEqual([]);
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
    },
  );

  it("keeps an old server's hand-sent row on record with the draft it was read with", () => {
    const { id, read } = approved();
    const before = ledger.getQueueRow(id)!;
    withLegacy((raw) => {
      raw.query(`UPDATE target_queue SET prospect_id = ? WHERE id = ?`).run(null, id);
      const sent = raw
        .query(legacySent)
        .run(
          "sent",
          "2026-12-05T10:00:00.000Z",
          "x",
          "x",
          "human",
          "b@x.example",
          "b@x.example",
          id,
        );
      expect(sent.changes).toBeGreaterThan(0);
    });
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "sent",
      revision: read,
      last_draft_json: before.last_draft_json,
      reviewed_at: before.reviewed_at,
      decided_by_member: "a@x.example",
      sent_by_member: "b@x.example",
    });
  });

  it("replaces the triggers of a ledger an earlier build of this branch migrated", () => {
    const { id } = approved();
    ledger.close();
    const step = (raw: Database, version: number): void =>
      LEDGER_MIGRATIONS.find((m) => m.version === version)!.up(raw);
    const marker = legacyLookup(`json_set(payload_json, '$.phoneLookup', json(?))`);
    const mark = (): number =>
      withLegacy(
        (raw) =>
          raw.query(marker).run(JSON.stringify({ status: "running", at: ++n }), id, "9999").changes,
      );
    withLegacy((raw) => {
      raw.exec(
        "DROP TRIGGER queue_legacy_write; DROP TRIGGER queue_legacy_write_direct; DROP TRIGGER queue_revision_insert; DROP TRIGGER queue_revision_delete",
      );
      step(raw, 39);
    });
    // The counting trigger: three changes for one stored write, where triggers' writes count.
    expect(mark()).toBe(countsTriggerWrites() ? 3 : 1);
    withLegacy((raw) => {
      step(raw, 42);
      raw.exec("PRAGMA user_version = 42");
    });
    // The refusal that followed it, which also stopped an older build's send record.
    withLegacy((raw) =>
      expect(() => raw.query(legacyDraft).run(replacement, "now", id)).toThrow(
        /requires the current oneshot-gtm build/,
      ),
    );
    adoptLedgerBunRelease(dbPath);
    ledger = new Ledger(dbPath);
    expect(mark()).toBe(1);
    withLegacy((raw) => expect(raw.query(legacyDraft).run(replacement, "now", id).changes).toBe(1));
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "pending",
      last_draft_json: replacement,
    });
  });

  it("leaves it approved through an old phone lookup's own marker", () => {
    const { id } = approved();
    withLegacy((raw) => {
      const marked = raw
        .query(legacyLookup(`json_set(payload_json, '$.phoneLookup', json(?))`))
        .run(JSON.stringify({ status: "running", at: "now" }), id, LEASE_CUTOFF);
      expect(marked.changes).toBe(1);
      expect(JSON.parse(ledger.getQueueRow(id)!.payload_json).phoneLookup.status).toBe("running");
      expect(
        raw.query(legacyLookup(`json_remove(payload_json, '$.phoneLookup')`)).run(id, LEASE_CUTOFF)
          .changes,
      ).toBe(1);
    });
    expect(ledger.getQueueRow(id)!.status).toBe("approved");
    expect(legacyDrained()).toEqual([id]);
  });
});

describe("an approved row this build writes", () => {
  it("stays approved through a phone lookup, research and its drain's draft", () => {
    const id = enqueue();
    ledger.setQueueStatus({ id, status: "approved" });
    const writes: Array<[string, () => unknown]> = [
      [
        "lookup started",
        () => ledger.setQueuePhoneLookup(id, { lookup: { status: "running", at: "now" } }),
      ],
      [
        "number found",
        () =>
          ledger.setQueuePhoneLookup(id, {
            phone: "+15550100",
            lookup: { status: "done", at: "now" },
          }),
      ],
      ["research", () => ledger.patchLiveQueuePayload({ id, patch: { title: "CTO" } })],
      ["drain draft", () => ledger.setQueueDraft({ id, draft })],
    ];
    for (const [name, write] of writes) {
      const at = revision(id);
      write();
      expect(revision(id), name).toBeGreaterThan(at);
      expect(ledger.getQueueRow(id)!.status, name).toBe("approved");
    }
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({
      phone: "+15550100",
      title: "CTO",
    });
    expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([id]);
  });

  it("stays approved when a person approves it again over a new fit rejection", () => {
    const id = enqueue();
    ledger.setQueueStatus({ id, status: "approved" });
    ledger.patchLiveQueuePayload({
      id,
      patch: { icpVerdict: "reject", icpVerdictReason: "role does not fit" },
    });
    const at = revision(id);
    expect(ledger.approveQueueRowAsReviewed({ id, revision: at })).toBe("approved");
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({ icpVerdict: "pass" });
    expect(revision(id)).toBeGreaterThan(at);
    // The approval covers the override it wrote, not only the revision submitted.
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "approved",
      approved_revision: revision(id),
    });
  });
});
