import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../src/ledger.ts";
import {
  claimContactTouch,
  CONTACT_TOUCH_WINDOW_MS,
  getSharedDb,
  recentTouchElsewhere,
  recordContactTouch,
  SharedDb,
} from "../src/shared-db.ts";

// ONESHOT_GTM_SHARED is pointed at a temp dir by vitest.setup.ts, so
// getSharedDb() here is isolated. Direct SharedDb instances use their own file.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oneshot-shared-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env["ONESHOT_GTM_WORKSPACE"];
});

describe("SharedDb caches", () => {
  it("round-trips enrichment + failure + linkedin with the ledger's contracts", () => {
    const db = new SharedDb(join(dir, "s.sqlite"));
    db.setCachedEnrichment("a@b.dev", '{"x":1}');
    expect(db.getCachedEnrichment("a@b.dev")).toMatchObject({
      result_json: '{"x":1}',
      status: null,
    });
    db.setCachedEnrichmentFailure("a@b.dev", "boom");
    expect(db.getCachedEnrichment("a@b.dev")?.status).toBe("failed");
    // A fresh success clears the negative marker.
    db.setCachedEnrichment("a@b.dev", '{"x":2}');
    expect(db.getCachedEnrichment("a@b.dev")?.status).toBeNull();
    db.setCachedLinkedIn("k", "https://linkedin.com/in/x");
    expect(db.getCachedLinkedIn("k")).toMatchObject({ status: "hit" });
    db.setCachedLinkedIn("k2", null);
    expect(db.getCachedLinkedIn("k2")).toMatchObject({ status: "miss", url: null });
    db.close();
  });

  it("claims a row once across handles: the second claimant gets false and the first row stands", () => {
    const a = new SharedDb(join(dir, "claim.sqlite"));
    const b = new SharedDb(join(dir, "claim.sqlite"));
    expect(a.claimCachedEnrichment("tried:k", '{"by":"a"}')).toBe(true);
    expect(b.claimCachedEnrichment("tried:k", '{"by":"b"}')).toBe(false);
    expect(b.getCachedEnrichment("tried:k")?.result_json).toBe('{"by":"a"}');
    a.close();
    b.close();
  });
});

describe("contact touches", () => {
  it("reports a touch by ANOTHER workspace inside the window, never its own", () => {
    const db = new SharedDb(join(dir, "s.sqlite"));
    db.recordTouch({ email: "Jane@Acme.dev", workspace: "beta", playName: "show-hn" });
    expect(db.recentTouchElsewhere("jane@acme.dev", "alpha")).toMatchObject({
      workspace: "beta",
      play_name: "show-hn",
    });
    // The same workspace's own touch is not "elsewhere".
    expect(db.recentTouchElsewhere("jane@acme.dev", "beta")).toBeNull();
    db.close();
  });

  it("ignores touches older than the window", () => {
    const db = new SharedDb(join(dir, "s.sqlite"));
    const old = new Date(Date.now() - CONTACT_TOUCH_WINDOW_MS - 60_000).toISOString();
    db.recordTouch({ email: "jane@acme.dev", workspace: "beta", playName: "show-hn", sentAt: old });
    expect(db.recentTouchElsewhere("jane@acme.dev", "alpha")).toBeNull();
    db.close();
  });

  it("returns the most recent foreign touch when several exist", () => {
    const db = new SharedDb(join(dir, "s.sqlite"));
    db.recordTouch({
      email: "jane@acme.dev",
      workspace: "beta",
      playName: "show-hn",
      sentAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    });
    db.recordTouch({
      email: "jane@acme.dev",
      workspace: "other",
      playName: "job-change",
      sentAt: new Date(Date.now() - 1 * 86_400_000).toISOString(),
    });
    expect(db.recentTouchElsewhere("jane@acme.dev", "alpha")?.workspace).toBe("other");
    expect(db.touchesFor("jane@acme.dev")).toHaveLength(2);
    db.close();
  });

  it("restores an accepted touch once without duplicating a confirmed reservation", () => {
    const earlier = new Date(Date.now() - 60_000).toISOString();
    recordContactTouch("restored@acme.dev", "show-hn", earlier);
    recordContactTouch("restored@acme.dev", "show-hn", earlier);
    expect(getSharedDb().touchesFor("restored@acme.dev")).toMatchObject([{ sent_at: earlier }]);
    const email = "confirmed@acme.dev";
    claimContactTouch({ email, playName: "show-hn", override: false }).finish(true);
    recordContactTouch(email, "show-hn", earlier);
    expect(getSharedDb().touchesFor(email)).toHaveLength(1);
  });

  it("module helpers attribute to the current workspace name", () => {
    process.env["ONESHOT_GTM_WORKSPACE"] = "alpha";
    recordContactTouch("x@y.dev", "show-hn");
    // Same workspace → not elsewhere.
    expect(recentTouchElsewhere("x@y.dev")).toBeNull();
    process.env["ONESHOT_GTM_WORKSPACE"] = "beta";
    expect(recentTouchElsewhere("x@y.dev")).toMatchObject({ workspace: "alpha" });
  });
});

describe("Ledger cache delegation + legacy import", () => {
  it("Ledger cache methods read/write the shared DB", () => {
    const ledger = new Ledger(join(dir, "ledger.sqlite"));
    ledger.setCachedEnrichment("p@q.dev", '{"via":"ledger"}');
    expect(getSharedDb().getCachedEnrichment("p@q.dev")?.result_json).toBe('{"via":"ledger"}');
    expect(ledger.getCachedEnrichment("p@q.dev")?.result_json).toBe('{"via":"ledger"}');
    ledger.close();
  });

  it("copies pre-existing rows from a legacy ledger cache table once, shared rows winning", () => {
    const path = join(dir, "legacy.sqlite");
    const ledger = new Ledger(path);
    // Simulate rows written by a pre-shared-DB version: go straight to the
    // ledger's own table, bypassing the delegating methods.
    (ledger as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db
      .prepare(
        "INSERT INTO enrichment_cache(email, result_json, fetched_at, status) VALUES(?, ?, ?, NULL)",
      )
      .run("legacy@old.dev", '{"legacy":true}', "2026-08-01T00:00:00.000Z");
    (ledger as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db
      .prepare(
        "INSERT INTO linkedin_lookup_cache(query_key, url, status, fetched_at) VALUES(?, ?, ?, ?)",
      )
      .run("k-legacy", "https://linkedin.com/in/legacy", "hit", "2026-08-01T00:00:00.000Z");
    // Shared already knows a newer answer for one of them. It must win.
    getSharedDb().setCachedEnrichment("legacy@old.dev", '{"legacy":false}');

    // First cache access triggers the import.
    expect(ledger.getCachedLinkedIn("k-legacy")?.url).toBe("https://linkedin.com/in/legacy");
    expect(ledger.getCachedEnrichment("legacy@old.dev")?.result_json).toBe('{"legacy":false}');
    ledger.close();
  });
});

describe("atomic reservations (review findings on #36)", () => {
  it("claimTouch: first claim reserves, a concurrent claim from elsewhere is held", () => {
    const db = new SharedDb(join(dir, "s.sqlite"));
    const a = db.claimTouch({ email: "x@y.dev", workspace: "beta", playName: "p1" });
    expect("reservationId" in a).toBe(true);
    // Reserved but not yet confirmed: the OTHER workspace must already see it.
    const b = db.claimTouch({ email: "x@y.dev", workspace: "alpha", playName: "p2" });
    expect("held" in b && b.held.workspace).toBe("beta");
    expect("held" in b && b.held.status).toBe("reserved");
    db.close();
  });

  it("release makes the address claimable again; confirm turns it into a sent touch", () => {
    const db = new SharedDb(join(dir, "s.sqlite"));
    const a = db.claimTouch({ email: "x@y.dev", workspace: "beta", playName: "p1" });
    db.releaseTouch((a as { reservationId: number }).reservationId);
    expect(db.recentTouchElsewhere("x@y.dev", "alpha")).toBeNull();
    const c = db.claimTouch({ email: "x@y.dev", workspace: "beta", playName: "p1" });
    db.confirmTouch((c as { reservationId: number }).reservationId);
    expect(db.recentTouchElsewhere("x@y.dev", "alpha")?.status).toBe("sent");
    // release is a no-op on a confirmed row
    db.releaseTouch((c as { reservationId: number }).reservationId);
    expect(db.recentTouchElsewhere("x@y.dev", "alpha")?.status).toBe("sent");
    db.close();
  });

  it("an orphaned reservation expires after RESERVATION_TTL_MS", () => {
    const db = new SharedDb(join(dir, "s.sqlite"));
    const stale = new Date(Date.now() - 11 * 60_000).toISOString();
    (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db
      .prepare(
        "INSERT INTO contact_touches(email, workspace, play_name, sent_at, status) VALUES(?, ?, ?, ?, 'reserved')",
      )
      .run("x@y.dev", "beta", "p1", stale);
    expect(db.recentTouchElsewhere("x@y.dev", "alpha")).toBeNull();
    expect(
      "reservationId" in db.claimTouch({ email: "x@y.dev", workspace: "alpha", playName: "p2" }),
    ).toBe(true);
    db.close();
  });

  it("ensureImported survives two handles racing on the same ledger", () => {
    const path = join(dir, "shared.sqlite");
    const ledger = new Ledger(join(dir, "ledger.sqlite"));
    const ledgerDb = (ledger as unknown as { db: import("bun:sqlite").Database }).db;
    const one = new SharedDb(path);
    const two = new SharedDb(path);
    expect(() => {
      one.ensureImported(ledgerDb, "/same/ledger.sqlite");
      two.ensureImported(ledgerDb, "/same/ledger.sqlite");
    }).not.toThrow();
    one.close();
    two.close();
    ledger.close();
  });
});

describe("second-round review findings (#36)", () => {
  it("a failed legacy copy leaves NO marker, so the next attempt imports", () => {
    const path = join(dir, "shared.sqlite");
    const shared = new SharedDb(path);
    // A "ledger" without the cache tables: the copy's SELECT throws mid-transaction.
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const broken = new Database(join(dir, "broken.sqlite"));
    expect(() => shared.ensureImported(broken, "/ledger/x.sqlite")).toThrow();
    broken.close();
    // Now a real ledger with a legacy row under the SAME path key must still import.
    const ledger = new Ledger(join(dir, "real.sqlite"));
    (ledger as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db
      .prepare(
        "INSERT INTO enrichment_cache(email, result_json, fetched_at, status) VALUES(?, ?, ?, NULL)",
      )
      .run("late@old.dev", '{"late":true}', "2026-08-01T00:00:00.000Z");
    const realDb = (ledger as unknown as { db: import("bun:sqlite").Database }).db;
    shared.ensureImported(realDb, "/ledger/x.sqlite");
    expect(shared.getCachedEnrichment("late@old.dev")?.result_json).toBe('{"late":true}');
    ledger.close();
    shared.close();
  });

  it("claimContactTouch reports the held row observed inside the claim, never re-queried", () => {
    process.env["ONESHOT_GTM_WORKSPACE"] = "alpha";
    getSharedDb().recordTouch({ email: "c@y.dev", workspace: "beta", playName: "p" });
    const claim = claimContactTouch({ email: "c@y.dev", playName: "q", override: false });
    expect(claim.held).toMatchObject({ workspace: "beta", play_name: "p" });
    // …and it reserved nothing of its own.
    expect(
      getSharedDb()
        .touchesFor("c@y.dev")
        .filter((t) => t.workspace === "alpha"),
    ).toEqual([]);
  });
});

describe("schema upgrade of a pre-reservation shared file", () => {
  it("adds the status column once and opens cleanly from two handles", () => {
    const path = join(dir, "old.sqlite");
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const raw = new Database(path);
    raw.exec(`CREATE TABLE contact_touches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, workspace TEXT NOT NULL,
      play_name TEXT NOT NULL, sent_at TEXT NOT NULL)`);
    // Relative timestamp: recentTouchElsewhere applies the 7-day contact
    // window, so a hardcoded date rots. This test went red the day the
    // fixture's date aged past the window (green 2026-08-26, red 08-27).
    const recentIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    raw.exec(
      `INSERT INTO contact_touches(email, workspace, play_name, sent_at) VALUES('a@b.dev','beta','p','${recentIso}')`,
    );
    raw.close();
    const one = new SharedDb(path);
    const two = new SharedDb(path);
    // Legacy rows read as confirmed sends.
    expect(one.touchesFor("a@b.dev")[0]).toMatchObject({ status: "sent" });
    expect(two.recentTouchElsewhere("a@b.dev", "alpha")?.workspace).toBe("beta");
    one.close();
    two.close();
  });
});

it("stores the bridge recovery key at claim time, before any provider callback", () => {
  const path = join(dir, "payment.sqlite");
  const db = new SharedDb(path);
  const other = new SharedDb(path);
  try {
    expect(
      db.claimPayment("claim", "wallet", "bridgeCall", "original", undefined, {
        idempotencyKey: "bridge-start",
      }),
    ).toBe(true);
    expect(
      other.claimPayment("claim", "wallet", "bridgeCall", "duplicate", undefined, {
        idempotencyKey: "second",
      }),
    ).toBe(false);
    expect(other.paymentHolds()).toMatchObject([
      { claim_token: "original", idempotency_key: "bridge-start" },
    ]);
  } finally {
    db.close();
    other.close();
  }
});

describe("OneShot caller IDs", () => {
  const member = "leo@example.com";
  const phone = "+15125550100";

  it("requires a fresh verification per wallet, even with an old verified phone", () => {
    const path = join(dir, "phones.sqlite");
    const legacy = new Database(path);
    legacy.exec("CREATE TABLE member_phones (member TEXT PRIMARY KEY, phone TEXT, status TEXT)");
    legacy.run("INSERT INTO member_phones VALUES (?, ?, 'verified')", [member, phone]);
    legacy.close();
    const db = new SharedDb(path);
    try {
      db.addMember({ email: member, role: "member" });
      expect(() => db.forCallingWallet(" ")).toThrow(/wallet/);
      const a = db.forCallingWallet("0xAbc");
      const b = db.forCallingWallet("0xDef");
      expect(a.memberPhone(member)).toBeNull();
      const verified = a.setMemberPhone({ member, phone, status: "verified", callerId: "id-a" });
      expect(verified.caller_id).toBe("id-a");
      expect(db.forCallingWallet("0xabc").memberPhone(member)).toEqual(verified);
      expect(b.memberPhone(member)).toBeNull();
      expect(b.memberPhoneHolders(phone)).toEqual([]);
      const pending = b.setMemberPhone({
        member,
        phone,
        status: "verifying",
        validationCode: "123456",
      });
      expect(
        b.setMemberPhone({ member, phone, status: "verified" }, verified.write_token!),
      ).toBeNull();
      expect(b.deleteMemberPhone(member, verified)).toBe(false);
      expect(a.memberPhone(member)).toEqual(verified);
      expect(b.deleteMemberPhone(member, pending)).toBe(true);
      expect(a.memberPhone(member)).toEqual(verified);
      expect(a.reserveMemberPhone(member, "+15125550101").kind).toBe("reserved");
      expect(a.memberPhone(member)?.caller_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it("reads a successful write before another connection can replace the result", () => {
    const db = new SharedDb(join(dir, "written.sqlite"));
    try {
      const phones = db.forCallingWallet("first");
      const raw = (db as unknown as { db: Database }).db;
      const read = phones.memberPhone.bind(phones);
      const readLocked = vi.spyOn(phones, "memberPhone").mockImplementation((key) => {
        expect(raw.inTransaction).toBe(true);
        return read(key);
      });
      const row = phones.setMemberPhone({ member: "", phone, status: "verifying" });
      expect(row.write_token).toBeTruthy();
      expect(phones.setMemberPhone({ member: "", phone, status: "verified" }, "wrong")).toBeNull();
      expect(readLocked).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it("preserves a retried caller ID and rejects stale writes and reservations across handles", () => {
    const path = join(dir, "retry.sqlite");
    const a = new SharedDb(path);
    const b = new SharedDb(path);
    try {
      const one = a.forCallingWallet("first");
      const two = b.forCallingWallet("first");
      const prior = one.setMemberPhone({
        member: "",
        phone,
        status: "verifying",
        callerId: "id-1",
        validationCode: "123456",
      });
      const first = one.reserveMemberPhone("", phone, "", prior);
      if (first.kind !== "reserved") throw new Error("expected a reservation");
      expect(two.memberPhone("")).toMatchObject({
        write_token: first.token,
        caller_id: "id-1",
        validation_code: null,
      });
      const replacement = "+15125550101";
      expect(two.reserveMemberPhone("", replacement, "", prior).kind).toBe("changed");
      expect(two.reserveMemberPhone("", replacement, "", null).kind).toBe("changed");
      const second = two.reserveMemberPhone("", replacement);
      if (second.kind !== "reserved") throw new Error("expected a replacement");
      expect(first.token).not.toBe(second.token);
      expect(one.setMemberPhone({ member: "", phone, status: "verified" }, first.token)).toBeNull();
      expect(one.memberPhone("")).toMatchObject({
        phone: replacement,
        caller_id: null,
        write_token: second.token,
      });
    } finally {
      a.close();
      b.close();
    }
  });

  it("checks active membership under the reservation lock and permits the local owner", () => {
    const path = join(dir, "inactive.sqlite");
    const db = new SharedDb(path);
    const other = new SharedDb(path);
    try {
      const phones = db.forCallingWallet("first");
      const raw = (db as unknown as { db: Database }).db;
      const active = db.activeMember.bind(db);
      vi.spyOn(db, "activeMember").mockImplementation((email) => {
        expect(raw.inTransaction).toBe(true);
        return active(email);
      });
      expect(phones.reserveMemberPhone(member, phone).kind).toBe("inactive");
      other.addMember({ email: member, role: "member" });
      const beforeRemoval = phones.memberPhone(member);
      expect(other.removeMember(member)).toBe(true);
      expect(phones.reserveMemberPhone(member, phone, "", beforeRemoval).kind).toBe("inactive");
      expect(phones.memberPhone(member)).toBeNull();
      expect(phones.reserveMemberPhone("", phone).kind).toBe("reserved");
    } finally {
      db.close();
      other.close();
    }
  });

  it("reserves each wallet's number for one member and revokes removed members across wallets", () => {
    const db = new SharedDb(join(dir, "members.sqlite"));
    try {
      db.addMember({ email: member, role: "member" });
      const a = db.forCallingWallet("first");
      const b = db.forCallingWallet("second");
      a.setMemberPhone({ member, phone, status: "verified" });
      expect(a.reserveMemberPhone("", phone).kind).toBe("held");
      expect(b.reserveMemberPhone(member, phone).kind).toBe("reserved");
      expect(b.memberPhoneHolders(phone)).toEqual([member]);
      const claim = b.memberPhone(member)!;
      expect(
        b.setMemberPhone(
          { member, phone, status: "verifying", validationCode: "123456" },
          claim.write_token!,
        ),
      ).toMatchObject({ validation_code: "123456" });
      expect(db.removeMember(member)).toBe(true);
      for (const phones of [a, b]) {
        expect(phones.memberPhone(member)).toMatchObject({
          status: "failed",
          validation_code: null,
        });
        expect(phones.reserveMemberPhone("", phone).kind).toBe("reserved");
      }
    } finally {
      db.close();
    }
  });
});
