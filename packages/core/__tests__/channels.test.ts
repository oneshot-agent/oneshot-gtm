import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import {
  channelAddresses,
  channelOf,
  firstTouchSender,
  isOutreachChannel,
  rowChannelFor,
  xHandleFrom,
} from "../src/channels.ts";
import { adoptLedgerBunRelease, Ledger } from "../src/ledger.ts";

describe("channel registry", () => {
  it("knows email, linkedin and x", () => {
    expect(isOutreachChannel("linkedin")).toBe(true);
    expect(isOutreachChannel("fax")).toBe(false);
  });

  it("reads anything unknown as email, the column default", () => {
    expect(channelOf("x")).toBe("x");
    expect(channelOf(null)).toBe("email");
    expect(channelOf("fax")).toBe("email");
  });

  it("finds the channels a payload has an address for", () => {
    expect(
      channelAddresses({
        email: "a@x.com",
        linkedinUrl: "https://www.linkedin.com/in/a",
        handle: "a",
      }),
    ).toEqual(["email", "linkedin", "x"]);
    expect(channelAddresses({ linkedinUrl: "https://www.linkedin.com/company/acme" })).toEqual([]);
    expect(channelAddresses({ twitterUrl: "https://x.com/home" })).toEqual([]);
  });

  it("says who sends each first touch today", () => {
    expect(firstTouchSender("email")).toBe("api");
    expect(firstTouchSender("x")).toBe("manual");
    expect(firstTouchSender("linkedin")).toBe("api");
  });
});

let dbPath: string;
beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-test-channels-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
});
afterEach(() => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

describe("queue channel column", () => {
  it("defaults to email and stores what the finder passes", () => {
    const ledger = new Ledger(dbPath);
    try {
      const email = ledger.enqueueTarget({
        playName: "show-hn",
        payload: {},
        dedupeKey: "a",
        source: "t",
      })!;
      const x = ledger.enqueueTarget({
        playName: "x-amplify-dm",
        payload: {},
        dedupeKey: "b",
        source: "t",
        channel: "x",
      })!;
      expect(ledger.getQueueRow(email)!.channel).toBe("email");
      expect(ledger.getQueueRow(x)!.channel).toBe("x");
    } finally {
      ledger.close();
    }
  });

  it("an influencer row is on email when it carries one, else on X, whatever the enqueuer passes", () => {
    const ledger = new Ledger(dbPath);
    try {
      const add = (dedupeKey: string, payload: unknown, channel?: "email" | "x") =>
        ledger.enqueueTarget({
          playName: "influencer",
          payload,
          dedupeKey,
          source: "t",
          ...(channel ? { channel } : {}),
        })!;
      const ids = [
        add("x:dana", { name: "Dana", handle: "dana" }),
        add("email:sam@a.example", { name: "Sam", email: "sam@a.example", handle: "sam" }, "x"),
        add("x:kim", { name: "Kim", email: "  ", handle: "kim" }, "email"),
      ];
      expect(ids.map((id) => ledger.getQueueRow(id)!.channel)).toEqual(["x", "email", "x"]);
      // Every other play keeps the channel it was queued on.
      expect(rowChannelFor("show-hn", { handle: "a" })).toBeNull();
    } finally {
      ledger.close();
    }
  });

  it("an unsent influencer row follows an address added or removed, and its old draft is dropped", () => {
    const ledger = new Ledger(dbPath);
    try {
      const draft = {
        subject: "s",
        body: "b",
        flags: [],
        sent: false,
        receiptIds: [],
        dryRun: true,
      };
      const id = ledger.enqueueTarget({
        playName: "influencer",
        payload: { name: "Dana", handle: "dana" },
        dedupeKey: "x:dana",
        source: "t",
      })!;
      ledger.setQueueDraft({ id, draft });
      ledger.updateQueuePayload({
        id,
        payload: { name: "Dana", handle: "dana", email: "dana@a.example" },
      });
      expect(ledger.getQueueRow(id)).toMatchObject({ channel: "email", last_draft_json: null });
      ledger.updateQueuePayload({ id, payload: { name: "Dana", handle: "dana" } });
      expect(ledger.getQueueRow(id)!.channel).toBe("x");

      // A row already sent keeps the channel it went out on.
      ledger.setQueueStatus({ id, status: "sent" });
      ledger.updateQueuePayload({ id, payload: { name: "Dana", email: "dana@a.example" } });
      expect(ledger.getQueueRow(id)!.channel).toBe("x");

      const other = ledger.enqueueTarget({
        playName: "x-amplify-dm",
        payload: { handle: "a" },
        dedupeKey: "b",
        source: "t",
        channel: "x",
      })!;
      ledger.setQueueDraft({ id: other, draft });
      ledger.updateQueuePayload({ id: other, payload: { handle: "a", email: "a@b.example" } });
      const kept = ledger.getQueueRow(other)!;
      expect(kept.channel).toBe("x");
      expect(kept.last_draft_json).not.toBeNull();
    } finally {
      ledger.close();
    }
  });

  it("an address edit under a live drain lease is refused whole, so payload and channel never disagree", () => {
    const ledger = new Ledger(dbPath);
    try {
      const onX = { name: "Dana", handle: "dana" };
      const withEmail = { ...onX, email: "dana@a.example" };
      const id = ledger.enqueueTarget({
        playName: "influencer",
        payload: onX,
        dedupeKey: "x:dana",
        source: "t",
      })!;
      ledger.setQueueStatus({ id, status: "approved" });
      ledger.setQueueDraft({
        id,
        draft: { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true },
      });
      expect(ledger.dequeueApproved({ playName: "influencer" }).map((r) => r.id)).toEqual([id]);

      expect(ledger.updateQueuePayload({ id, payload: withEmail })).toBe("busy");
      const held = ledger.getQueueRow(id)!;
      expect(held.channel).toBe("x");
      expect(JSON.parse(held.payload_json)).toEqual(onX);
      expect(held.last_draft_json).not.toBeNull();
      // A write that keeps the row on its channel still lands under the lease.
      expect(ledger.updateQueuePayload({ id, payload: { ...onX, dossier: "d" } })).toBe("written");
      expect(ledger.getQueueRow(id)!.channel).toBe("x");

      // Past the lease, the same edit moves both together.
      const raw = new Database(dbPath);
      raw
        .prepare(`UPDATE target_queue SET drain_claimed_at = ? WHERE id = ?`)
        .run(new Date(Date.now() - 16 * 60_000).toISOString(), id);
      raw.close();
      expect(ledger.updateQueuePayload({ id, payload: withEmail })).toBe("written");
      const moved = ledger.getQueueRow(id)!;
      expect(moved.channel).toBe("email");
      expect(JSON.parse(moved.payload_json)).toEqual(withEmail);
      expect(moved.last_draft_json).toBeNull();

      expect(moved.status).toBe("pending");
      expect(ledger.dequeueApproved({ playName: "influencer" })).toEqual([]);
      ledger.setQueueStatus({ id, status: "approved" });
      // Claimed again, losing the address is refused the same way.
      expect(ledger.dequeueApproved({ playName: "influencer" }).map((r) => r.id)).toEqual([id]);
      expect(ledger.updateQueuePayload({ id, payload: onX })).toBe("busy");
      expect(ledger.getQueueRow(id)).toMatchObject({
        channel: "email",
        payload_json: JSON.stringify(withEmail),
      });
    } finally {
      ledger.close();
    }
  });

  it("a payload write that also drops the draft does both, or neither when it is refused", () => {
    const ledger = new Ledger(dbPath);
    try {
      const onX = { name: "Dana", handle: "dana" };
      const id = ledger.enqueueTarget({
        playName: "influencer",
        payload: onX,
        dedupeKey: "x:dana",
        source: "t",
      })!;
      ledger.setQueueStatus({ id, status: "approved" });
      ledger.setQueueDraft({
        id,
        draft: { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true },
      });
      expect(ledger.dequeueApproved({ playName: "influencer" }).map((r) => r.id)).toEqual([id]);

      const moving = { ...onX, email: "dana@a.example" };
      expect(ledger.updateQueuePayload({ id, payload: moving, clearDraft: true })).toBe("busy");
      expect(ledger.getQueueRow(id)!.last_draft_json).not.toBeNull();
      expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toEqual(onX);

      const staying = { ...onX, dossier: "d" };
      expect(ledger.updateQueuePayload({ id, payload: staying, clearDraft: true })).toBe("written");
      expect(ledger.getQueueRow(id)).toMatchObject({ channel: "x", last_draft_json: null });
      expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toEqual(staying);
    } finally {
      ledger.close();
    }
  });

  it("migration backfills existing X DM rows as channel x", () => {
    new Ledger(dbPath).close();
    const db = new Database(dbPath);
    db.exec("DROP TRIGGER queue_move_held; DROP TRIGGER queue_move_held_direct");
    db.exec("DROP TRIGGER queue_move_restore; DROP TRIGGER queue_move_restore_direct");
    db.exec("DROP TRIGGER queue_pending_revision; DROP TRIGGER queue_pending_revision_direct");
    db.exec("DROP TRIGGER queue_legacy_write; DROP TRIGGER queue_legacy_write_direct");
    db.exec("DROP TRIGGER queue_approval_outlived");
    db.exec("DROP TRIGGER queue_call_claim; DROP TRIGGER queue_call_draft");
    db.exec("DROP TRIGGER queue_call_sent");
    db.exec("ALTER TABLE target_queue DROP COLUMN channel");
    db.exec("ALTER TABLE draft_versions DROP COLUMN channel");
    db.exec(
      `INSERT INTO target_queue(play_name, payload_json, dedupe_key, source) VALUES
       ('x-amplify-dm', '{}', 'dm', 't'), ('show-hn', '{}', 'hn', 't')`,
    );
    db.exec("PRAGMA user_version = 3");
    db.close();

    adoptLedgerBunRelease(dbPath);
    const ledger = new Ledger(dbPath);
    try {
      const rows = ledger.listQueue({ limit: 10 });
      const byKey = Object.fromEntries(rows.map((r) => [r.dedupe_key, r.channel]));
      expect(byKey).toEqual({ dm: "x", hn: "email" });
    } finally {
      ledger.close();
    }
  });
});

describe("xHandleFrom", () => {
  it("reads handles and profile URLs, and refuses what isn't a profile", () => {
    expect(xHandleFrom("@dana_lee")).toBe("dana_lee");
    expect(xHandleFrom("https://x.com/dana_lee")).toBe("dana_lee");
    expect(xHandleFrom("https://twitter.com/dana_lee/status/1")).toBe("dana_lee");
    expect(xHandleFrom("https://x.com/home")).toBeNull();
    expect(xHandleFrom("https://x.com/login")).toBeNull();
    expect(xHandleFrom("@notifications")).toBeNull();
    expect(xHandleFrom("https://example.com/dana")).toBeNull();
    expect(xHandleFrom("")).toBeNull();
  });
});
