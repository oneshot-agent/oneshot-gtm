import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adoptLedgerBunRelease, Ledger } from "../src/ledger.ts";
import { STALE_PENDING_MS } from "../src/ledger-outbound.ts";

let ledger: Ledger;
beforeEach(() => {
  ledger = new Ledger(":memory:");
});
afterEach(() => ledger.close());

const t0 = new Date("2026-10-01T10:00:00.000Z");
const at = (ms: number) => new Date(t0.getTime() + ms);
const input = (over: Partial<Parameters<Ledger["outboundSends"]["claim"]>[0]> = {}) => ({
  key: "gtm:test:email:play:a@example.org:0",
  identityId: "smartlead:me@example.com",
  transport: "smtp",
  recipient: "a@example.org",
  subject: "Hello",
  body: "Hi there",
  messageId: "<abc@example.com>",
  sentEvidence: true,
  now: t0,
  ...over,
});

const rawDb = (l: Ledger) => (l as unknown as { db: import("bun:sqlite").Database }).db;

describe("migrations v10 + v11", () => {
  it("creates outbound_sends with its status, receipt and in-flight reply indexes", () => {
    const names = rawDb(ledger)
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE tbl_name = 'outbound_sends' ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(names).toEqual([
      "idx_outbound_sends_receipt",
      "idx_outbound_sends_status",
      "outbound_queue_revision_outlived",
      "outbound_reply_inflight",
      "outbound_sends",
      "outbound_unresolved_accepted",
      "outbound_unresolved_hold",
      "sqlite_autoindex_outbound_sends_1",
    ]);
  });
});

const legacyMessage = (id: string, inboundId: string) => ({
  id: `mailbox:smartlead:me@example.com:${id}`,
  identityId: "smartlead:me@example.com",
  threadKey: `thread-${inboundId}`,
  messageId: `<${id}@example.com>`,
  references: [`<${inboundId}@example.org>`],
  from: "me@example.com",
  to: ["prospect@example.org"],
  subject: "Re: Hello",
  body: `body ${id}`,
  at: "2026-09-29T10:00:00.000Z",
  direction: "outbound",
});

describe("migration v11: mailbox_attempts → outbound_sends", () => {
  const prevWs = process.env["ONESHOT_GTM_WORKSPACE"];
  beforeEach(() => {
    process.env["ONESHOT_GTM_WORKSPACE"] = "test";
  });
  afterEach(() => {
    if (prevWs === undefined) delete process.env["ONESHOT_GTM_WORKSPACE"];
    else process.env["ONESHOT_GTM_WORKSPACE"] = prevWs;
  });

  function seedLegacy(db: import("bun:sqlite").Database): void {
    db.exec(`CREATE TABLE IF NOT EXISTS mailbox_attempts (
      id TEXT PRIMARY KEY, inbound_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL)`);
    const rows: [string, string, string][] = [
      ["req-sending", "in-1", "sending"],
      ["req-uncertain", "in-2", "uncertain"],
      ["req-sent", "in-3", "sent"],
      ["req-failed", "in-4", "failed"],
    ];
    for (const [id, inbound, status] of rows) {
      db.query("INSERT INTO mailbox_attempts VALUES (?, ?, ?, ?)").run(
        id,
        inbound,
        status,
        JSON.stringify({
          id,
          inboundId: inbound,
          status,
          error: status === "failed" ? "SMTP rejected the reply." : null,
          message: legacyMessage(id, inbound),
        }),
      );
    }
  }

  it("copies every attempt with the status map, overwriting #765's mirror row", async () => {
    const { migrateRepliesOntoOutboundSends } = await import("../src/ledger-schema.ts");
    const db = rawDb(ledger);
    seedLegacy(db);
    // The outcome-only mirror #765 wrote for the sent reply: no body, a receipt.
    ledger.outboundSends.claim({
      key: "gtm:test:reply:req-sent",
      identityId: "smartlead:me@example.com",
      transport: "smtp",
      recipient: "prospect@example.org",
      subject: "Re: Hello",
      body: "",
      messageId: "<req-sent@example.com>",
      sentEvidence: false,
    });
    ledger.outboundSends.mark("gtm:test:reply:req-sent", "submitted", { receiptId: 42 });
    migrateRepliesOntoOutboundSends(db);
    const get = (id: string) => ledger.outboundSends.get(`gtm:test:reply:${id}`)!;
    expect(get("req-sending").status).toBe("uncertain");
    expect(get("req-uncertain").status).toBe("uncertain");
    expect(get("req-sent").status).toBe("confirmed");
    expect(get("req-failed")).toMatchObject({
      status: "failed",
      error: "SMTP rejected the reply.",
    });
    expect(get("req-sent")).toMatchObject({
      kind: "reply",
      body: "body req-sent",
      messageId: "<req-sent@example.com>",
      inboundId: "in-3",
      threadKey: "thread-in-3",
      inReplyTo: "<in-3@example.org>",
      references: ["<in-3@example.org>"],
      dateHeader: "2026-09-29T10:00:00.000Z",
      receiptId: 42,
      sentEvidence: false,
    });
    const before = db.query("SELECT * FROM outbound_sends ORDER BY key").all();
    migrateRepliesOntoOutboundSends(db);
    expect(db.query("SELECT * FROM outbound_sends ORDER BY key").all()).toEqual(before);
    expect(before).toHaveLength(4);
  });

  it("a reopened pre-v11 ledger runs the copy once and lands on the latest version", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { LEDGER_SCHEMA_VERSION } = await import("../src/ledger-schema.ts");
    const dir = mkdtempSync(join(tmpdir(), "ledger-v11-"));
    try {
      const path = join(dir, "ledger.db");
      const first = new Ledger(path);
      const db = rawDb(first);
      db.exec("DROP INDEX outbound_reply_inflight");
      seedLegacy(db);
      db.exec("PRAGMA user_version = 10");
      first.close();
      adoptLedgerBunRelease(path);
      const reopened = new Ledger(path);
      try {
        const version = rawDb(reopened).query("PRAGMA user_version").get() as {
          user_version: number;
        };
        expect(version.user_version).toBe(LEDGER_SCHEMA_VERSION);
        const count = rawDb(reopened)
          .query("SELECT count(*) AS n FROM outbound_sends WHERE kind = 'reply'")
          .get() as { n: number };
        expect(count.n).toBe(4);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("an unresolved legacy OneShot reply", () => {
  const key = "gtm:test:email:alpha:prospect:7:1";
  const identityId = "oneshot:me@example.com";
  /** An older build's retry of a reply whose outcome was unknown, past the stale window. */
  function heldInFlight(): void {
    const sends = ledger.outboundSends;
    sends.claim(
      input({ key, identityId, transport: "oneshot", subject: "Re: alpha", messageId: null }),
    );
    sends.mark(key, "uncertain", { now: t0 });
    rawDb(ledger)
      .query("UPDATE outbound_sends SET status = 'pending', last_attempt_at = ? WHERE key = ?")
      .run(t0.toISOString(), key);
    expect(sends.settleStalePending(key, at(STALE_PENDING_MS + 1))?.status).toBe("unresolved");
  }
  const receipt = (requestId: string, status = "sent") =>
    ledger.recordReceipt({
      playName: "alpha",
      callType: "email.send",
      senderIdentity: identityId,
      oneshotRequestId: requestId,
      signedReceipt: { status, request_id: requestId, email: { id: "em-1", status } },
    });
  /** That build's confirmation once the transport accepted the send. */
  const confirm = (messageId: string, receiptId: number) =>
    rawDb(ledger)
      .query(
        `UPDATE outbound_sends SET status = 'confirmed', message_id = COALESCE(?, message_id),
           receipt_id = COALESCE(?, receipt_id), error = NULL WHERE key = ?`,
      )
      .run(messageId, receiptId, key);

  it("takes the in-flight sender's confirmation with its accepted receipt and releases the hold", () => {
    heldInFlight();
    const receiptId = receipt("req-accepted");
    confirm("req-accepted", receiptId);
    expect(ledger.outboundSends.get(key)).toMatchObject({ status: "confirmed", receiptId });
  });

  it.each([
    ["another request's id", () => confirm("req-other", receipt("req-accepted"))],
    ["a failed send's receipt", () => confirm("req-failed", receipt("req-failed", "failed"))],
  ])("still refuses a confirmation carrying %s", (_what, write) => {
    heldInFlight();
    expect(write).toThrow(/unresolved.*evidence/);
    expect(ledger.outboundSends.get(key)?.status).toBe("unresolved");
  });
});

describe("OutboundSendStore.claimReply", () => {
  const reply = (key: string, over: Record<string, unknown> = {}) => ({
    key,
    identityId: "smartlead:me@example.com",
    transport: "smtp",
    recipient: "a@example.org",
    subject: "Re: Hello",
    body: "answer",
    messageId: `<${key}@example.com>`,
    sentEvidence: false,
    inboundId: "inbound-1",
    threadKey: "thread-1",
    inReplyTo: "<in@example.org>",
    references: ["<in@example.org>"],
    dateHeader: t0.toISOString(),
    now: t0,
    ...over,
  });

  it("allows one reply in flight per inbound message, and another after a failure", () => {
    const store = ledger.outboundSends;
    expect(store.claimReply(reply("r1")).verdict).toBe("claimed");
    expect(store.claimReply(reply("r1")).verdict).toBe("exists");
    expect(store.claimReply(reply("r2")).verdict).toBe("busy");
    expect(store.get("r2")).toBeNull();
    store.mark("r1", "uncertain");
    expect(store.claimReply(reply("r2")).verdict).toBe("busy");
    store.mark("r1", "failed");
    expect(store.claimReply(reply("r2")).verdict).toBe("claimed");
    // Another inbound message is never blocked.
    expect(store.claimReply(reply("r3", { inboundId: "inbound-2" })).verdict).toBe("claimed");
  });

  it("the database index refuses a second in-flight reply even past the store", () => {
    ledger.outboundSends.claimReply(reply("r1"));
    expect(() =>
      rawDb(ledger)
        .query(
          `INSERT INTO outbound_sends (key, identity_id, transport, recipient, subject, status,
             first_attempt_at, last_attempt_at, kind, inbound_id)
           VALUES ('r9', 'x', 'smtp', 'a@example.org', 's', 'uncertain', 't', 't', 'reply', 'inbound-1')`,
        )
        .run(),
    ).toThrow(/UNIQUE/);
  });

  it("lists a mailbox's unconfirmed replies, skipping fresh pending ones", () => {
    const store = ledger.outboundSends;
    store.claimReply(reply("fresh"));
    store.claimReply(reply("old", { inboundId: "inbound-2", now: at(-STALE_PENDING_MS - 1) }));
    store.claimReply(reply("sent", { inboundId: "inbound-3" }));
    store.mark("sent", "submitted");
    expect(
      store
        .unconfirmedReplies("smartlead:me@example.com", t0)
        .map((s) => s.key)
        .toSorted(),
    ).toEqual(["old", "sent"]);
  });
});

describe("OutboundSendStore.claim", () => {
  it("lets the first caller send and stops a concurrent second one", () => {
    const store = ledger.outboundSends;
    expect(store.claim(input())).toMatchObject({ verdict: "send", retry: false });
    expect(store.claim(input({ now: at(1_000) })).verdict).toBe("in_flight");
  });

  it("turns a pending claim older than the stale window into uncertain", () => {
    const store = ledger.outboundSends;
    store.claim(input());
    const late = store.claim(input({ now: at(STALE_PENDING_MS + 1) }));
    expect(late.verdict).toBe("uncertain");
    expect(store.get(input().key)?.status).toBe("uncertain");
    expect(store.claim(input({ now: at(STALE_PENDING_MS + 2) })).verdict).toBe("uncertain");
  });

  it.each(["submitted", "confirmed", "not_found"] as const)("never resends a %s key", (status) => {
    const store = ledger.outboundSends;
    store.claim(input());
    store.mark(input().key, status, { now: t0 });
    expect(store.claim(input({ now: at(60_000) })).verdict).toBe("already_sent");
  });

  it("retries a failed key under the Message-ID of the first attempt", () => {
    const store = ledger.outboundSends;
    store.claim(input());
    store.mark(input().key, "failed", { error: "550", now: t0 });
    const retry = store.claim(input({ messageId: "<other@example.com>", now: at(60_000) }));
    expect(retry).toMatchObject({ verdict: "send", retry: true });
    expect(retry.send).toMatchObject({
      status: "pending",
      attempts: 2,
      messageId: "<abc@example.com>",
      error: null,
    });
  });

  it("after an unknown outcome a retry keeps the first attempt's content", () => {
    const store = ledger.outboundSends;
    store.claim(input({ queueId: 7, queueRevision: 3 }));
    store.mark(input().key, "uncertain", { now: t0 });
    store.mark(input().key, "failed", { now: at(10 * 60_000) });
    const retry = store.claim(
      input({
        subject: "Rewritten",
        body: "new",
        queueId: 8,
        queueRevision: 9,
        now: at(11 * 60_000),
      }),
    );
    expect(retry.send).toMatchObject({
      subject: "Hello",
      body: "Hi there",
      exactResend: true,
      queueId: 7,
      queueRevision: 3,
    });
  });

  it("after a definite failure a retry records its own queue row with its content", () => {
    const store = ledger.outboundSends;
    store.claim(input({ queueId: 7, queueRevision: 3 }));
    expect(store.get(input().key)).toMatchObject({ queueId: 7, queueRevision: 3 });
    store.mark(input().key, "failed", { error: "550", now: t0 });
    const retry = store.claim(
      input({ subject: "Rewritten", body: "new", queueId: 8, queueRevision: 9, now: at(60_000) }),
    );
    expect(retry.send).toMatchObject({
      subject: "Rewritten",
      body: "new",
      exactResend: false,
      queueId: 8,
      queueRevision: 9,
    });
    store.mark(input().key, "failed", { error: "550", now: at(2 * 60_000) });
    // A retry that read no stored draft leaves no revision behind for its content.
    const redraft = store.claim(input({ queueId: 8, now: at(3 * 60_000) }));
    expect(redraft.send).toMatchObject({ subject: "Hello", queueId: 8, queueRevision: null });
    store.mark(input().key, "failed", { error: "550", now: at(4 * 60_000) });
    // A retry outside any row's claim is no row's send, whatever revision it names.
    const outside = store.claim(input({ queueRevision: 9, now: at(5 * 60_000) }));
    expect(outside.send).toMatchObject({ queueId: null, queueRevision: null });
  });

  it("drops the revision when a build that cannot see it replaces the content or the row", () => {
    const store = ledger.outboundSends;
    const db = rawDb(ledger);
    const { key } = input();
    const revision = () => store.get(key)!.queueRevision;
    const claimed = () => {
      db.query("DELETE FROM outbound_sends WHERE key = ?").run(key);
      store.claim(input({ queueId: 7, queueRevision: 3 }));
    };

    claimed();
    // An older build's retry after a definite failure: the claim's own statement, without the column.
    db.query(
      "UPDATE outbound_sends SET status = 'pending', attempts = attempts + 1, subject = ?, body = ? WHERE key = ?",
    ).run("Rewritten", "new", key);
    expect(store.get(key)).toMatchObject({ subject: "Rewritten", queueId: 7 });
    expect(revision()).toBeNull();

    claimed();
    db.query("UPDATE outbound_sends SET queue_id = 8 WHERE key = ?").run(key);
    expect(revision()).toBeNull();

    claimed();
    // The same content again, and a status write, change nothing the revision describes.
    db.query("UPDATE outbound_sends SET subject = subject, body = body WHERE key = ?").run(key);
    store.mark(key, "submitted", { now: t0 });
    expect(revision()).toBe(3);
  });

  it("a retry under another row keeps the revision it read when both rows are at the same one", () => {
    const store = ledger.outboundSends;
    // Two rows saved before rows counted revisions are both at 0.
    store.claim(input({ queueId: 7, queueRevision: 0 }));
    store.mark(input().key, "failed", { error: "550", now: t0 });
    const retry = store.claim(input({ queueId: 8, queueRevision: 0, now: at(60_000) }));
    expect(retry.send).toMatchObject({ attempts: 2, queueId: 8, queueRevision: 0 });
    expect(store.get(input().key)).toMatchObject({ queueId: 8, queueRevision: 0 });
  });

  it("an older build's retry with the same text leaves no revision; its exact resend keeps the first", () => {
    const store = ledger.outboundSends;
    const db = rawDb(ledger);
    const { key, subject, body } = input();
    // The retry statement of a build without the column: no queue row, no revision.
    const olderRetry = () =>
      db
        .query(
          `UPDATE outbound_sends
              SET status = 'pending', attempts = attempts + 1, last_attempt_at = ?,
                  identity_id = ?, transport = ?, error = NULL, sent_evidence = ?,
                  subject = CASE WHEN exact_resend = 1 THEN subject ELSE ? END,
                  body = CASE WHEN exact_resend = 1 THEN body ELSE ? END,
                  in_reply_to = CASE WHEN exact_resend = 1 THEN in_reply_to ELSE ? END,
                  references_json = CASE WHEN exact_resend = 1 THEN references_json ELSE ? END,
                  thread_key = CASE WHEN exact_resend = 1 THEN thread_key ELSE ? END,
                  message_id = COALESCE(message_id, ?)
            WHERE key = ?`,
        )
        .run(
          at(60_000).toISOString(),
          "id-1",
          "smtp",
          1,
          subject,
          body,
          null,
          null,
          null,
          null,
          key,
        );

    store.claim(input({ queueId: 7, queueRevision: 3 }));
    store.mark(key, "failed", { error: "550", now: t0 });
    olderRetry();
    store.mark(key, "submitted", { now: at(61_000) });
    expect(store.get(key)).toMatchObject({ subject, body, attempts: 2, queueId: 7 });
    expect(store.get(key)!.queueRevision).toBeNull();

    db.query("DELETE FROM outbound_sends WHERE key = ?").run(key);
    store.claim(input({ queueId: 7, queueRevision: 3 }));
    store.mark(key, "uncertain", { now: t0 });
    store.mark(key, "failed", { now: at(10 * 60_000) });
    olderRetry();
    expect(store.get(key)).toMatchObject({ attempts: 2, exactResend: true, queueRevision: 3 });
  });

  it("a provider thread id is kept after an unknown outcome and takes the new value after a definite failure (#905)", () => {
    const store = ledger.outboundSends;
    store.claim(input({ threadKey: "t-1" }));
    store.mark(input().key, "uncertain", { now: t0 });
    store.mark(input().key, "failed", { now: at(10 * 60_000) });
    expect(store.claim(input({ threadKey: "t-2", now: at(11 * 60_000) })).send.threadKey).toBe(
      "t-1",
    );

    const other = "gtm:test:email:play:b@example.org:0";
    store.claim(input({ key: other, threadKey: "t-1" }));
    store.mark(other, "failed", { now: t0 });
    expect(
      store.claim(input({ key: other, threadKey: "t-2", now: at(60_000) })).send.threadKey,
    ).toBe("t-2");
  });

  it("the daily cap counts a keyed send that may have gone out without a receipt (#905)", () => {
    const store = ledger.outboundSends;
    const since = "2026-10-01 00:00:00";
    const id = input().identityId;
    const row = (key: string, status: "uncertain" | "confirmed" | "failed" | null) => {
      store.claim(input({ key, now: at(60_000) }));
      if (status) store.mark(key, status, { now: at(60_000) });
    };
    row("k-uncertain", "uncertain");
    row("k-confirmed", "confirmed");
    row("k-failed", "failed");
    row("k-pending", null);
    expect(ledger.countEmailSendsSince(id, since)).toBe(2);
    // A row from before the window does not count.
    expect(ledger.countEmailSendsSince(id, "2026-10-02 00:00:00")).toBe(0);
  });

  it("after a definite failure a retry takes the new draft", () => {
    const store = ledger.outboundSends;
    store.claim(input());
    store.mark(input().key, "failed", { now: t0 });
    const retry = store.claim(input({ subject: "Rewritten", body: "new", now: at(60_000) }));
    expect(retry.send).toMatchObject({ subject: "Rewritten", body: "new", exactResend: false });
  });

  it("a definite failure leaves no row the sweep can settle failed and resend (#905)", () => {
    // The Gmail path: no deterministic Message-ID and sentEvidence true. A
    // failure the server answered is marked `failed` right away, so it never
    // ages into `uncertain` for the confirm sweep to settle.
    const store = ledger.outboundSends;
    const gmail = input({ transport: "gmail", messageId: null, identityId: "gmail:me@gmail.com" });
    store.claim(gmail);
    store.mark(gmail.key, "failed", {
      error: "Gmail API failed (500): backendError [/messages/send]",
    });
    expect(store.get(gmail.key)).toMatchObject({ status: "failed", messageId: null });
    const anHour = 60 * 60_000;
    expect(store.listUnconfirmed({ minAgeMs: 0, limit: 10, now: at(anHour) })).toEqual([]);
    const retry = store.claim({ ...gmail, now: at(anHour) });
    expect(retry).toMatchObject({ verdict: "send", retry: true });
    expect(retry.send).toMatchObject({ status: "pending", attempts: 2, exactResend: false });
  });

  it("stamps submitted / confirmed / checked times by status", () => {
    const store = ledger.outboundSends;
    store.claim(input());
    store.mark(input().key, "submitted", { receiptId: 9, now: at(1_000) });
    expect(store.get(input().key)).toMatchObject({
      submittedAt: at(1_000).toISOString(),
      confirmedAt: null,
      checkedAt: null,
      receiptId: 9,
    });
    store.mark(input().key, "confirmed", { observed: 1, now: at(5 * 60_000) });
    expect(store.get(input().key)).toMatchObject({
      confirmedAt: at(5 * 60_000).toISOString(),
      checkedAt: at(5 * 60_000).toISOString(),
      observed: 1,
      receiptId: 9,
    });
    expect(store.forReceipt(9)?.key).toBe(input().key);
  });

  it("lists submitted and uncertain rows past the minimum age, oldest first", () => {
    const store = ledger.outboundSends;
    for (const [i, status] of (
      ["submitted", "uncertain", "confirmed", "failed"] as const
    ).entries()) {
      const key = `k${i}`;
      store.claim(input({ key, now: at(i * 1_000) }));
      store.mark(key, status, { now: at(i * 1_000) });
    }
    store.claim(input({ key: "young", now: at(9 * 60_000) }));
    store.mark("young", "submitted");
    const due = store.listUnconfirmed({ minAgeMs: 3 * 60_000, limit: 10, now: at(10 * 60_000) });
    expect(due.map((r) => r.key)).toEqual(["k0", "k1"]);
  });
});
