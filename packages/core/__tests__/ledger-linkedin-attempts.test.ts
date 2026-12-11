import { Database as SqliteDatabase, type Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../src/ledger.ts";
import {
  admitLinkedInDispatch,
  isFailedLinkedInSend,
  LinkedInSendAttemptStore,
  linkedInSendBaseKey,
  linkedInSendKeyAt,
} from "../src/ledger-linkedin-attempts.ts";
import { LEDGER_MIGRATIONS, runLedgerMigrations } from "../src/ledger-schema.ts";

// OneShot never sends twice under one idempotency key, so a LinkedIn send
// whose job failed goes again under a new one. Only a proven failure moves
// the key: a send that may have gone out keeps it.

let ledger: Ledger;
beforeEach(() => {
  ledger = new Ledger(":memory:");
});
afterEach(() => ledger.close());

const BASE = "gtm:acme:cadence:7:luma-events:1";
const failed = (code: string) =>
  Object.assign(new Error(`Job failed: ${code}`), { name: "JobError", code, jobError: code });

describe("keys", () => {
  it("are the base key until a failure, then <base>:r<n>", () => {
    expect(linkedInSendKeyAt(BASE, 0)).toBe(BASE);
    expect(linkedInSendKeyAt(BASE, 2)).toBe(`${BASE}:r2`);
    expect(linkedInSendBaseKey(`${BASE}:r2`)).toBe(BASE);
    expect(linkedInSendBaseKey(BASE)).toBe(BASE);
    expect(linkedInSendBaseKey("gtm:acme:queue:7:invite")).toBe("gtm:acme:queue:7:invite");
  });
});

describe("what counts as a failed send", () => {
  it("a failed job, never send_unverified, a 429, a pending job or a transport error", () => {
    expect(isFailedLinkedInSend(failed("internal_error"))).toBe(true);
    expect(isFailedLinkedInSend(failed("rate_limited"))).toBe(true);
    expect(isFailedLinkedInSend(failed("send_unverified"))).toBe(false);
    // An older answer with no code: its job text says so.
    expect(isFailedLinkedInSend({ name: "JobError", jobError: "linkedin: send_unverified" })).toBe(
      false,
    );
    // The code decides: a sentence never overrides it.
    expect(
      isFailedLinkedInSend(
        Object.assign(failed("rate_limited"), { jobError: "Not send_unverified: rate limited." }),
      ),
    ).toBe(true);
    expect(isFailedLinkedInSend({ name: "ToolError", statusCode: 429 })).toBe(false);
    expect(isFailedLinkedInSend({ name: "JobTimeoutError" })).toBe(false);
    expect(isFailedLinkedInSend({ name: "LinkedInSendPendingError" })).toBe(false);
    expect(isFailedLinkedInSend(new Error("LinkedIn workspace worker stopped"))).toBe(false);
    expect(isFailedLinkedInSend(null)).toBe(false);
  });
});

describe("LinkedInSendAttemptStore", () => {
  it("moves the key on once per failed job, recording its code", () => {
    const attempts = ledger.linkedInSendAttempts;
    expect(attempts.key(BASE)).toBe(BASE);
    expect(attempts.noteFailed(BASE, failed("rate_limited"))).toBe(true);
    expect(attempts.key(BASE)).toBe(`${BASE}:r1`);
    expect(attempts.noteFailed(`${BASE}:r1`, failed("not_connected"))).toBe(true);
    expect(attempts.key(BASE)).toBe(`${BASE}:r2`);
    expect(attempts.attempt(BASE)).toBe(2);
  });

  it("never moves on an outcome that may have gone out", () => {
    const attempts = ledger.linkedInSendAttempts;
    expect(attempts.noteFailed(BASE, failed("send_unverified"))).toBe(false);
    expect(attempts.noteFailed(BASE, { name: "ToolError", statusCode: 429 })).toBe(false);
    expect(attempts.noteFailed(BASE, new Error("network"))).toBe(false);
    expect(attempts.key(BASE)).toBe(BASE);
  });

  it("a failure read twice under the same key (the click, then the sweep) counts once", () => {
    const attempts = ledger.linkedInSendAttempts;
    attempts.noteFailed(BASE, failed("internal_error"));
    expect(attempts.noteFailed(BASE, failed("internal_error"))).toBe(false);
    expect(attempts.markFailed(BASE, "not_sent")).toBe(false);
    expect(attempts.key(BASE)).toBe(`${BASE}:r1`);
  });

  it("keeps each send's attempts apart", () => {
    const attempts = ledger.linkedInSendAttempts;
    attempts.noteFailed(BASE, failed("internal_error"));
    expect(attempts.key("gtm:acme:cadence:7:luma-events:2")).toBe(
      "gtm:acme:cadence:7:luma-events:2",
    );
  });

  it("a stale failure cannot clear the text reserved by a newer retry", () => {
    const attempts = ledger.linkedInSendAttempts;
    const other = new LinkedInSendAttemptStore((ledger as unknown as { db: Database }).db);
    const sender = { workspace: "alpha", accountId: "account" };
    attempts.noteDispatch(BASE, sender, TO, "first text");
    const read = attempts.attempt.bind(attempts);
    const spy = vi.spyOn(attempts, "attempt").mockImplementationOnce((base) => {
      const attempt = read(base);
      expect(other.markFailed(BASE, "content_rejected")).toBe(true);
      expect(other.noteDispatch(other.key(BASE), sender, TO, "retry text")).not.toBeNull();
      return attempt;
    });
    try {
      expect(attempts.markFailed(BASE, "stale_failure")).toBe(false);
      expect(attempts.key(BASE)).toBe(`${BASE}:r1`);
      expect(attempts.dispatch(`${BASE}:r1`)?.text).toBe("retry text");
    } finally {
      spy.mockRestore();
    }
  });
});

const TO = { kind: "message", profile: "https://www.linkedin.com/in/dana" } as const;

describe("dispatch sender", () => {
  const OLD = { workspace: "workspace-a", accountId: "acct-old" };
  const NEW = { workspace: "workspace-b", accountId: "acct-new" };

  it("is the connection a send under the current key went to, kept across the same key", () => {
    const attempts = ledger.linkedInSendAttempts;
    expect(attempts.dispatchSender(BASE)).toBeNull();
    attempts.noteDispatch(BASE, OLD, TO);
    expect(attempts.dispatchSender(BASE)).toEqual(OLD);
    // Recording a dispatch never moves the key.
    expect(attempts.key(BASE)).toBe(BASE);
  });

  it("is released once a proven failure moves the key, and recorded again for the new key", () => {
    const attempts = ledger.linkedInSendAttempts;
    attempts.noteDispatch(BASE, OLD, TO);
    attempts.noteFailed(BASE, failed("internal_error"));
    expect(attempts.dispatchSender(`${BASE}:r1`)).toBeNull();
    attempts.noteDispatch(`${BASE}:r1`, NEW, TO);
    expect(attempts.dispatchSender(`${BASE}:r1`)).toEqual(NEW);
    expect(attempts.key(BASE)).toBe(`${BASE}:r1`);
  });
});

describe("a send refused before it was submitted", () => {
  it("releases its connection, and only for the key it was recorded under", () => {
    const attempts = ledger.linkedInSendAttempts;
    const token = attempts.noteDispatch(
      BASE,
      { workspace: "workspace-a", accountId: "acct-old" },
      TO,
    );
    expect(attempts.releaseDispatch(`${BASE}:r1`, token)).toBe(false);
    expect(attempts.dispatchSender(BASE)).toEqual({
      workspace: "workspace-a",
      accountId: "acct-old",
    });
    expect(attempts.releaseDispatch(BASE, token)).toBe(true);
    expect(attempts.dispatchSender(BASE)).toBeNull();
    expect(attempts.key(BASE)).toBe(BASE);
  });
});

describe("what a dispatch sent", () => {
  const OLD = { workspace: "workspace-a", accountId: "acct-old" };
  const rawDb = () => (ledger as unknown as { db: Database }).db;

  it("is recorded with its connection: a first message and its profile, or a reply and its conversation", () => {
    const attempts = ledger.linkedInSendAttempts;
    const token = attempts.noteDispatch(BASE, OLD, { kind: "reply", conversationId: "chat-1" });
    expect(attempts.dispatch(BASE)).toEqual({
      sender: OLD,
      operation: { kind: "reply", conversationId: "chat-1" },
      token,
    });
    attempts.releaseDispatch(BASE, token);
    expect(attempts.dispatch(BASE)).toBeNull();
    attempts.noteDispatch(BASE, OLD, TO);
    expect(attempts.dispatch(BASE)?.operation).toEqual(TO);
    // A failed job moves the key: the new key has no dispatch yet.
    attempts.noteFailed(BASE, failed("internal_error"));
    expect(attempts.dispatch(`${BASE}:r1`)).toBeNull();
  });

  it("is unknown for a dispatch an older ledger recorded, or one missing its target", () => {
    const attempts = ledger.linkedInSendAttempts;
    attempts.noteDispatch(BASE, OLD, { kind: "reply", conversationId: "chat-1" });
    rawDb().exec("UPDATE linkedin_send_attempts SET sender_conversation_id = NULL");
    expect(attempts.dispatch(BASE)).toMatchObject({ sender: OLD, operation: null });
    // A first message whose profile was not recorded is not one to repeat.
    rawDb().exec("UPDATE linkedin_send_attempts SET sender_kind = 'message'");
    expect(attempts.dispatch(BASE)).toMatchObject({ sender: OLD, operation: null });
    rawDb().exec("UPDATE linkedin_send_attempts SET sender_kind = 'post', sender_profile = 'p'");
    expect(attempts.dispatch(BASE)).toMatchObject({ sender: OLD, operation: null });
    rawDb().exec(
      "UPDATE linkedin_send_attempts SET sender_kind = NULL, sender_token = NULL, sender_write = NULL",
    );
    expect(attempts.dispatch(BASE)).toEqual({ sender: OLD, operation: null, token: null });
    expect(attempts.dispatchSender(BASE)).toEqual(OLD);
  });
});

// A reservation moves to another connection only while no send under it was
// admitted: admission and release are one write each on the same row, so a
// send that may reach OneShot and a release of its key cannot both happen.
describe("a reservation's admission", () => {
  const OLD = { workspace: "workspace-a", accountId: "acct-old" };
  const NEW = { workspace: "workspace-b", accountId: "acct-new" };
  const rawDb = () => (ledger as unknown as { db: Database }).db;

  it("once recorded, keeps the key with its connection for good", () => {
    const attempts = ledger.linkedInSendAttempts;
    const token = attempts.noteDispatch(BASE, OLD, TO)!;
    expect(attempts.admitDispatch(BASE, token)).toBe(true);
    // A retry under the same reservation is admitted again.
    expect(attempts.admitDispatch(BASE, token)).toBe(true);
    expect(attempts.releaseDispatch(BASE, token)).toBe(false);
    expect(attempts.noteDispatch(BASE, NEW, TO)).toBeNull();
    expect(attempts.dispatch(BASE)).toEqual({ sender: OLD, operation: TO, token });
  });

  it("is refused once the reservation was released or taken by another try", () => {
    const attempts = ledger.linkedInSendAttempts;
    const first = attempts.noteDispatch(BASE, OLD, TO)!;
    // A second try cannot replace a live reservation of the same key.
    expect(attempts.noteDispatch(BASE, NEW, TO)).toBeNull();
    expect(attempts.releaseDispatch(BASE, "another-token")).toBe(false);
    expect(attempts.releaseDispatch(BASE, first)).toBe(true);
    expect(attempts.admitDispatch(BASE, first)).toBe(false);
    const second = attempts.noteDispatch(BASE, NEW, TO)!;
    expect(second).not.toBe(first);
    // The first try wakes up after the key moved: it is not admitted, and
    // its own release leaves the other connection's reservation alone.
    expect(attempts.admitDispatch(BASE, first)).toBe(false);
    expect(attempts.releaseDispatch(BASE, first)).toBe(false);
    expect(attempts.admitDispatch(BASE, second)).toBe(true);
    expect(attempts.dispatchSender(BASE)).toEqual(NEW);
  });

  it("is never assumed for an older ledger's dispatch, which has no token to release", () => {
    const attempts = ledger.linkedInSendAttempts;
    attempts.noteDispatch(BASE, OLD, TO);
    rawDb().exec("UPDATE linkedin_send_attempts SET sender_token = NULL, sender_write = NULL");
    expect(attempts.releaseDispatch(BASE, attempts.dispatch(BASE)!.token)).toBe(false);
    expect(attempts.dispatchSender(BASE)).toEqual(OLD);
  });

  it("is not given to a key the send has moved on from", () => {
    const attempts = ledger.linkedInSendAttempts;
    attempts.noteDispatch(BASE, OLD, TO);
    attempts.noteFailed(BASE, failed("internal_error"));
    const current = attempts.noteDispatch(`${BASE}:r1`, NEW, TO)!;
    // A try that read the key before the failure cannot reserve it back.
    expect(attempts.noteDispatch(BASE, OLD, TO)).toBeNull();
    expect(attempts.dispatch(`${BASE}:r1`)).toMatchObject({ sender: NEW, token: current });
  });

  it("is written through the ledger file by the process that submits the send", () => {
    const file = join(mkdtempSync(join(tmpdir(), "dispatch-")), "ledger.db");
    const onDisk = new Ledger(file);
    try {
      const attempts = onDisk.linkedInSendAttempts;
      const token = attempts.noteDispatch(BASE, OLD, TO)!;
      const ticket = { ledger: onDisk.ledgerFile(), key: BASE, token };
      expect(admitLinkedInDispatch({ ...ticket, token: "another-token" })).toBe(false);
      expect(attempts.releaseDispatch(BASE, token)).toBe(true);
      expect(admitLinkedInDispatch(ticket)).toBe(false);
      const next = attempts.noteDispatch(BASE, NEW, TO)!;
      expect(admitLinkedInDispatch({ ...ticket, token: next })).toBe(true);
      expect(attempts.releaseDispatch(BASE, next)).toBe(false);
    } finally {
      onDisk.close();
    }
  });
});

describe("a build from before reservations, sharing the ledger", () => {
  const OLD = { workspace: "workspace-a", accountId: "acct-old" };
  const NEW = { workspace: "workspace-b", accountId: "acct-new" };
  type Sender = typeof OLD;
  const REFUSED = "LinkedIn message requires the current oneshot-gtm build";
  // That build's statements, as it runs them.
  const reserve = (db: Database, key: string, sender: Sender) =>
    db
      .prepare(
        `INSERT INTO linkedin_send_attempts(base_key, attempt, sender_key, sender_workspace,
           sender_account_id, updated_at)
         VALUES(?, 0, ?, ?, ?, datetime('now'))
         ON CONFLICT(base_key) DO UPDATE SET sender_key = excluded.sender_key,
           sender_workspace = excluded.sender_workspace,
           sender_account_id = excluded.sender_account_id, updated_at = excluded.updated_at`,
      )
      .run(linkedInSendBaseKey(key), key, sender.workspace, sender.accountId);
  const dispatchSender = (db: Database, key: string): Sender | null => {
    const row = db
      .query<Record<string, string | null>, [string]>(
        "SELECT sender_key, sender_workspace, sender_account_id FROM linkedin_send_attempts WHERE base_key = ?",
      )
      .get(linkedInSendBaseKey(key));
    return row?.sender_key === key && row.sender_workspace && row.sender_account_id
      ? { workspace: row.sender_workspace, accountId: row.sender_account_id }
      : null;
  };
  const rawDb = () => (ledger as unknown as { db: Database }).db;

  it("cannot write its connection over a reservation made since it read the key as free", () => {
    const attempts = ledger.linkedInSendAttempts;
    expect(dispatchSender(rawDb(), BASE)).toBeNull();
    const token = attempts.noteDispatch(BASE, OLD, TO)!;
    expect(() => reserve(rawDb(), BASE, NEW)).toThrow(REFUSED);
    expect(attempts.dispatch(BASE)).toEqual({ sender: OLD, operation: TO, token });
    expect(attempts.admitDispatch(BASE, token)).toBe(true);
  });

  it("reserves no key, so none of its sends leaves unadmitted", () => {
    const attempts = ledger.linkedInSendAttempts;
    expect(() => reserve(rawDb(), BASE, NEW)).toThrow(REFUSED);
    expect(attempts.dispatch(BASE)).toBeNull();
    // A reservation is not a dispatch it would send under without admitting.
    attempts.noteDispatch(BASE, OLD, TO);
    expect(dispatchSender(rawDb(), BASE)).toBeNull();
    // The key moving on does not let it in either.
    attempts.admitDispatch(BASE, attempts.dispatch(BASE)!.token!);
    attempts.noteFailed(BASE, failed("internal_error"));
    expect(() => reserve(rawDb(), `${BASE}:r1`, NEW)).toThrow(REFUSED);
    expect(attempts.dispatch(`${BASE}:r1`)).toBeNull();
  });

  it("keeps the dispatch it recorded before the upgrade, which is still never released", () => {
    const db = new SqliteDatabase(":memory:");
    try {
      const fence = LEDGER_MIGRATIONS.find((m) => m.name === "linkedin-send-dispatch-fence")!;
      runLedgerMigrations(
        db,
        LEDGER_MIGRATIONS.filter((m) => m.version < fence.version),
      );
      reserve(db, BASE, OLD);
      expect(dispatchSender(db, BASE)).toEqual(OLD);
      runLedgerMigrations(db);
      const attempts = new LinkedInSendAttemptStore(db);
      expect(attempts.dispatch(BASE)).toEqual({ sender: OLD, operation: null, token: null });
      expect(attempts.noteDispatch(BASE, NEW, TO)).toBeNull();
      expect(dispatchSender(db, BASE)).toBeNull();
      expect(() => reserve(db, BASE, NEW)).toThrow(REFUSED);
    } finally {
      db.close();
    }
  });
});

it("migrates dispatches without inventing old text and keeps new submitted text immutable per key", () => {
  const db = new SqliteDatabase(":memory:");
  try {
    const migration = LEDGER_MIGRATIONS.find((m) => m.name === "linkedin-send-dispatch-text")!;
    runLedgerMigrations(
      db,
      LEDGER_MIGRATIONS.filter((m) => m.version < migration.version),
    );
    db.prepare(`INSERT INTO linkedin_send_attempts
      (base_key, attempt, sender_reserved_key, sender_workspace, sender_account_id,
       sender_kind, sender_profile, updated_at) VALUES (?, 0, ?, 'alpha', 'account', 'message', 'peer', datetime('now'))`).run(
      BASE,
      BASE,
    );
    runLedgerMigrations(db);
    runLedgerMigrations(db);
    const attempts = new LinkedInSendAttemptStore(db);
    expect(attempts.dispatch(BASE)?.text).toBeUndefined();
    expect(
      attempts.noteDispatch(
        BASE,
        { workspace: "alpha", accountId: "account" },
        { kind: "message", profile: "peer" },
        "new draft",
      ),
    ).toBeNull();
    expect(attempts.dispatch(BASE)?.text).toBeUndefined();
    attempts.markFailed(BASE, "content_rejected");
    const key = attempts.key(BASE);
    const sender = { workspace: "alpha", accountId: "account" };
    const operation = { kind: "reply", conversationId: "chat" } as const;
    const token = attempts.noteDispatch(key, sender, operation, "Submitted: café 👋")!;
    expect(attempts.noteDispatch(key, sender, operation, "regenerated")).toBeNull();
    expect(attempts.dispatch(key)).toEqual({
      sender,
      operation,
      token,
      text: "Submitted: café 👋",
    });
    expect(attempts.releaseDispatch(key, token)).toBe(true);
    const next = attempts.noteDispatch(key, sender, operation, "replacement text");
    expect(attempts.dispatch(key)).toMatchObject({ token: next, text: "replacement text" });
  } finally {
    db.close();
  }
});

it("does not assign unkeyed v60 text to its current reservation on upgrade", () => {
  const db = new SqliteDatabase(":memory:");
  try {
    runLedgerMigrations(
      db,
      LEDGER_MIGRATIONS.filter((m) => m.version <= 60),
    );
    db.prepare(`INSERT INTO linkedin_send_attempts
      (base_key, attempt, sender_reserved_key, sender_workspace, sender_account_id,
       sender_kind, sender_profile, sender_text)
      VALUES (?, 1, ?, 'alpha', 'account', 'message', 'peer', 'possibly stale text')`).run(
      BASE,
      `${BASE}:r1`,
    );
    runLedgerMigrations(db);
    runLedgerMigrations(db);
    expect(new LinkedInSendAttemptStore(db).dispatch(`${BASE}:r1`)).toEqual({
      sender: { workspace: "alpha", accountId: "account" },
      operation: { kind: "message", profile: "peer" },
      token: null,
    });
  } finally {
    db.close();
  }
});

// A build from before the dispatch text reserves, admits and releases with
// statements that leave `sender_text` alone, so the text under a key would
// no longer be what was sent under it. The ledger refuses those writes.
describe("a build from before the dispatch text, sharing the ledger", () => {
  const SENDER = { workspace: "alpha", accountId: "account" };
  const REFUSED = "LinkedIn message requires the current oneshot-gtm build: upgrade to send it";
  const rawDb = () => (ledger as unknown as { db: Database }).db;
  const rowIn = (db: Database = rawDb()) =>
    db
      .query<Record<string, unknown>, [string]>(
        "SELECT * FROM linkedin_send_attempts WHERE base_key = ?",
      )
      .get(BASE);
  // That build's statements, as it runs them.
  const reserve = (db: Database, key: string, token: string) =>
    db
      .prepare(
        `INSERT INTO linkedin_send_attempts(base_key, attempt, sender_reserved_key, sender_workspace,
           sender_account_id, sender_kind, sender_conversation_id, sender_profile, sender_token,
           updated_at)
         VALUES(?, 0, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(base_key) DO UPDATE SET sender_reserved_key = excluded.sender_reserved_key,
           sender_workspace = excluded.sender_workspace,
           sender_account_id = excluded.sender_account_id, sender_kind = excluded.sender_kind,
           sender_conversation_id = excluded.sender_conversation_id,
           sender_profile = excluded.sender_profile, sender_token = excluded.sender_token,
           sender_admitted_at = NULL, updated_at = excluded.updated_at
         WHERE linkedin_send_attempts.sender_reserved_key IS NOT excluded.sender_reserved_key
           AND excluded.sender_reserved_key = linkedin_send_attempts.base_key ||
             CASE WHEN linkedin_send_attempts.attempt > 0
               THEN ':r' || linkedin_send_attempts.attempt ELSE '' END`,
      )
      .run(
        linkedInSendBaseKey(key),
        key,
        SENDER.workspace,
        SENDER.accountId,
        TO.kind,
        null,
        TO.profile,
        token,
      );
  const admit = (db: Database, key: string, token: string) =>
    db
      .prepare(
        `UPDATE linkedin_send_attempts
         SET sender_admitted_at = COALESCE(sender_admitted_at, datetime('now'))
         WHERE base_key = ? AND sender_reserved_key = ? AND sender_token = ?`,
      )
      .run(linkedInSendBaseKey(key), key, token);
  const release = (db: Database, key: string, token: string) =>
    db
      .prepare(
        `UPDATE linkedin_send_attempts SET sender_reserved_key = NULL, sender_workspace = NULL,
           sender_account_id = NULL, sender_kind = NULL, sender_conversation_id = NULL,
           sender_profile = NULL, sender_token = NULL, updated_at = datetime('now')
         WHERE base_key = ? AND sender_reserved_key = ? AND sender_token = ?
           AND sender_admitted_at IS NULL`,
      )
      .run(linkedInSendBaseKey(key), key, token);

  it("cannot admit a reservation the current build made, so it sends nothing under that key", () => {
    const attempts = ledger.linkedInSendAttempts;
    const token = attempts.noteDispatch(BASE, SENDER, TO, "T")!;
    const before = rowIn();
    expect(() => admit(rawDb(), BASE, token)).toThrow(REFUSED);
    expect(rowIn()).toEqual(before);
    expect(before).toMatchObject({ sender_admitted_at: null, sender_write: 1 });
    expect(attempts.dispatch(BASE)).toEqual({ sender: SENDER, operation: TO, token, text: "T" });
  });

  it("cannot release a reservation the current build made and reserve its key again", () => {
    const attempts = ledger.linkedInSendAttempts;
    const token = attempts.noteDispatch(BASE, SENDER, TO, "T")!;
    const before = rowIn();
    expect(() => release(rawDb(), BASE, token)).toThrow(REFUSED);
    expect(() => reserve(rawDb(), BASE, crypto.randomUUID())).toThrow(REFUSED);
    expect(rowIn()).toEqual(before);
    expect(attempts.dispatch(BASE)).toEqual({ sender: SENDER, operation: TO, token, text: "T" });
  });

  it.each(["fresh", "v62"])(
    "cannot re-admit an already admitted reservation on a %s ledger",
    (schema) => {
      const db = new SqliteDatabase(":memory:");
      try {
        runLedgerMigrations(
          db,
          schema === "v62" ? LEDGER_MIGRATIONS.filter((m) => m.version <= 62) : LEDGER_MIGRATIONS,
        );
        const attempts = new LinkedInSendAttemptStore(db);
        const token = attempts.noteDispatch(BASE, SENDER, TO, "T")!;
        expect(attempts.admitDispatch(BASE, token)).toBe(true);
        const before = rowIn(db);
        expect(before?.["sender_admitted_at"]).toEqual(expect.any(String));
        runLedgerMigrations(db);
        runLedgerMigrations(db);

        expect(() => admit(db, BASE, token)).toThrow(REFUSED);
        expect(rowIn(db)).toEqual(before);
        expect(attempts.dispatch(BASE)).toEqual({
          sender: SENDER,
          operation: TO,
          token,
          text: "T",
        });
        expect(attempts.admitDispatch(BASE, token)).toBe(true);
        expect(rowIn(db)).toMatchObject({ sender_write: 3 });
        expect(attempts.dispatch(BASE)?.text).toBe("T");
      } finally {
        db.close();
      }
    },
  );

  it("cannot reserve a key nothing holds", () => {
    expect(() => reserve(rawDb(), BASE, crypto.randomUUID())).toThrow(REFUSED);
    expect(rowIn()).toBeNull();
    expect(ledger.linkedInSendAttempts.dispatch(BASE)).toBeNull();
  });

  it.each(["current", "pre-v60"])(
    "does not give a pre-v60 retry text after a %s failure write",
    (writer) => {
      const attempts = ledger.linkedInSendAttempts;
      const token = attempts.noteDispatch(BASE, SENDER, TO, "failed attempt text")!;
      expect(attempts.admitDispatch(BASE, token)).toBe(true);
      if (writer === "current") {
        expect(attempts.noteFailed(BASE, failed("content_rejected"))).toBe(true);
      } else {
        rawDb()
          .prepare(
            `INSERT INTO linkedin_send_attempts(base_key, attempt, last_code, updated_at)
             VALUES(?, ?, ?, datetime('now'))
             ON CONFLICT(base_key) DO UPDATE SET attempt = excluded.attempt,
               last_code = excluded.last_code, updated_at = excluded.updated_at`,
          )
          .run(BASE, attempts.attempt(BASE) + 1, "content_rejected");
      }
      const key = attempts.key(BASE);
      expect(key).toBe(`${BASE}:r1`);

      const retryToken = crypto.randomUUID();
      expect(() => reserve(rawDb(), key, retryToken)).toThrow(REFUSED);
      expect(attempts.admitDispatch(key, retryToken)).toBe(false);
      expect(ledger.linkedInPending.get(key)).toBeNull();
      expect(attempts.dispatch(key)).toBeNull();
      // The retry the current build then makes carries its own text only.
      const next = attempts.noteDispatch(key, SENDER, TO, "retry text")!;
      expect(attempts.dispatch(key)).toEqual({
        sender: SENDER,
        operation: TO,
        token: next,
        text: "retry text",
      });
    },
  );

  it("leaves the current build reserving, admitting, releasing and reserving again", () => {
    const attempts = ledger.linkedInSendAttempts;
    const first = attempts.noteDispatch(BASE, SENDER, TO, "T")!;
    expect(attempts.releaseDispatch(BASE, first)).toBe(true);
    expect(attempts.dispatch(BASE)).toBeNull();
    const second = attempts.noteDispatch(BASE, SENDER, TO, "T2")!;
    expect(attempts.admitDispatch(BASE, second)).toBe(true);
    expect(attempts.admitDispatch(BASE, second)).toBe(true);
    expect(attempts.releaseDispatch(BASE, second)).toBe(false);
    expect(attempts.dispatch(BASE)).toEqual({
      sender: SENDER,
      operation: TO,
      token: second,
      text: "T2",
    });
    expect(rowIn()).toMatchObject({ sender_write: 5 });
  });

  it("keeps reservations made before the upgrade readable, and the current build's to finish", () => {
    const db = new SqliteDatabase(":memory:");
    try {
      const fence = LEDGER_MIGRATIONS.find(
        (m) => m.name === "linkedin-send-dispatch-writer-fence",
      )!;
      runLedgerMigrations(
        db,
        LEDGER_MIGRATIONS.filter((m) => m.version < fence.version),
      );
      const OTHER = "gtm:acme:cadence:8:luma-events:1";
      const seed = db.prepare(
        `INSERT INTO linkedin_send_attempts(base_key, attempt, sender_reserved_key, sender_workspace,
           sender_account_id, sender_kind, sender_profile, sender_token, sender_text, sender_text_key,
           updated_at)
         VALUES(?, 0, ?, 'alpha', 'account', 'message', ?, ?, 'T', ?, datetime('now'))`,
      );
      seed.run(BASE, BASE, TO.profile, "token-1", BASE);
      seed.run(OTHER, OTHER, TO.profile, "token-2", OTHER);
      runLedgerMigrations(db);
      // Running the migration again leaves one copy of each trigger.
      for (const migration of LEDGER_MIGRATIONS.filter((m) => m.version >= fence.version))
        migration.up(db);
      expect(
        db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'linkedin_dispatch_writer_%' ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: "linkedin_dispatch_writer_insert" },
        { name: "linkedin_dispatch_writer_update" },
      ]);
      const attempts = new LinkedInSendAttemptStore(db);
      const kept = { sender: SENDER, operation: TO, token: "token-1", text: "T" };
      expect(attempts.dispatch(BASE)).toEqual(kept);
      expect(rowIn(db)).toMatchObject({ sender_write: null });
      expect(() => admit(db, BASE, "token-1")).toThrow(REFUSED);
      expect(() => release(db, BASE, "token-1")).toThrow(REFUSED);
      expect(attempts.dispatch(BASE)).toEqual(kept);
      expect(attempts.admitDispatch(BASE, "token-1")).toBe(true);
      expect(rowIn(db)).toMatchObject({ sender_write: 1 });
      expect(attempts.dispatch(BASE)).toEqual(kept);
      expect(attempts.releaseDispatch(OTHER, "token-2")).toBe(true);
      const next = attempts.noteDispatch(OTHER, SENDER, TO, "T2")!;
      expect(attempts.dispatch(OTHER)).toMatchObject({ token: next, text: "T2" });
    } finally {
      db.close();
    }
  });
});
