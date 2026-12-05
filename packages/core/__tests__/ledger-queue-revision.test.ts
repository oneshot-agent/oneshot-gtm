import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Ledger } from "../src/ledger.ts";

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
    ledger.setQueueStatus({ id, status: "pending" });
    expect(revision(id)).toBe(at);
    // The reviewer's own approval rewrites the fit verdict it overrides.
    expect(ledger.approveQueueRowAsReviewed({ id, revision: at })).toBe("approved");
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({ icpVerdict: "pass" });
    expect(revision(id)).toBeGreaterThan(at);
  });
});

describe("an approval that names a revision", () => {
  it.each(["channel", "payload_json", "last_draft_json"])(
    "refuses an old approval after a legacy writer changes %s, including after reopening",
    (column) => {
      const id = enqueue();
      const read = revision(id);
      const page = ledger.queueRevision();
      const raw = new Database(dbPath);
      try {
        raw
          .query(`UPDATE target_queue SET ${column} = ? WHERE id = ?`)
          .run(column === "channel" ? "x" : JSON.stringify({ body: "replacement" }), id);
      } finally {
        raw.close();
      }
      ledger.close();
      ledger = new Ledger(dbPath);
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

  it("keeps rows approved before the guard approved, sendable and re-approvable", () => {
    const id = enqueue();
    ledger.close();
    const raw = new Database(dbPath);
    raw.exec(
      "DROP TRIGGER queue_approval_revision; DROP TRIGGER queue_approval_withdrawn; ALTER TABLE target_queue DROP COLUMN approved_revision; PRAGMA user_version = 40",
    );
    raw.query("UPDATE target_queue SET status = 'approved' WHERE id = ?").run(id);
    raw.close();
    ledger = new Ledger(dbPath);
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
    raw.exec(
      "DROP TRIGGER queue_approval_revision; DROP TRIGGER queue_approval_withdrawn; ALTER TABLE target_queue DROP COLUMN approved_revision; DROP TRIGGER queue_revision_insert; DROP TRIGGER queue_revision_update; DROP TABLE queue_revision; ALTER TABLE target_queue DROP COLUMN revision; PRAGMA user_version = 37",
    );
    raw.close();
    ledger = new Ledger(dbPath);
    expect(revision(id)).toBe(0);
    expect(ledger.queueRevision()).toBe(0);
    ledger.setQueueDraft({ id, draft });
    expect(revision(id)).toBe(1);
    expect(ledger.approveQueueRowAsReviewed({ id, revision: 0 })).toBe("changed");
    expect(ledger.approveQueueRowAsReviewed({ id, revision: 1 })).toBe("approved");
  });
});
