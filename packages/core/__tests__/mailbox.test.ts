import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../src/ledger.ts";
import { simpleParser } from "mailparser";
import { Database } from "bun:sqlite";
import { listBounces } from "../src/oneshot.ts";
import { MailboxStore } from "../src/mailbox-store.ts";
import type { EmailIdentity, OneShotConfig } from "../src/types.ts";

const mocks = vi.hoisted(() => ({
  identities: [
    { id: "smartlead:me@example.com", address: "me@example.com", provider: "smartlead" },
  ],
  configOverride: {} as Partial<OneShotConfig>,
  hasOverride: false,
  uidValidity: 1n,
  open: vi.fn(),
  failUser: "",
  mails: [] as { uid: number; source: Buffer; threadId?: string }[],
  smtp: { verify: vi.fn(), sendMail: vi.fn(), close: vi.fn() },
}));
let ledger: Ledger;
vi.mock("../src/config.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/config.ts")>("../src/config.ts");
  return {
    ...actual,
    loadConfig: () => ({ ...actual.loadConfig(), ...mocks.configOverride }),
  };
});
vi.mock("../src/ledger.ts", async (original) => ({
  ...(await original<typeof import("../src/ledger.ts")>()),
  getLedger: () => ledger,
}));
vi.mock("../src/mailbox-config.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/mailbox-config.ts")>(
    "../src/mailbox-config.ts",
  );
  return {
    ...actual,
    smartleadMailboxIdentities: () => mocks.identities,
    resetMailboxConnections: vi.fn(),
    hasMailboxConnectionOverride: () => mocks.hasOverride,
    mailboxConnection: async (id: string) => {
      const identity = mocks.identities.find((i) => i.id === id);
      if (!identity) throw new Error("This mailbox was removed.");
      return {
        address: identity.address,
        imap: {
          host: "imap.gmail.com",
          port: 993,
          secure: true,
          user: identity.address,
          pass: "secret",
        },
        smtp: {
          host: "smtp.gmail.com",
          port: 465,
          secure: true,
          user: identity.address,
          pass: "secret",
        },
      };
    },
  };
});
vi.mock("imapflow", () => ({
  ImapFlow: class {
    constructor(private options: { auth: { user: string } }) {}
    on() {}
    async connect() {
      if (this.options.auth.user === mocks.failUser) throw new Error("secret auth error");
    }
    close() {}
    async list() {
      return [{ path: "INBOX", flags: new Set(), specialUse: "\\Inbox" }];
    }
    async mailboxOpen(path: string, options: unknown) {
      mocks.open(path, options);
      return { uidValidity: mocks.uidValidity };
    }
    async search(query: { uid?: string }) {
      const min = query.uid ? Number(query.uid.split(":")[0]) : 0;
      return mocks.mails.filter((m) => m.uid >= min).map((m) => m.uid);
    }
    async fetchAll(uids: number[]) {
      return mocks.mails.filter((m) => uids.includes(m.uid));
    }
  },
}));
vi.mock("nodemailer", async (original) => {
  const actual = await original<typeof import("nodemailer")>();
  return {
    default: {
      createTransport: (options: { streamTransport?: boolean }) =>
        options.streamTransport ? actual.default.createTransport(options) : mocks.smtp,
    },
  };
});

const {
  parseMailboxMessage,
  mailboxReplyMessage,
  sendMailboxReply,
  syncSmartleadMailboxes,
  mailboxHealth,
  isMailboxCredentialsMissingFor,
  listMailboxInbox,
  listMailboxBounces,
  replySendKey,
} = await import("../src/mailbox.ts");
const {
  SendDeferredError,
  hasAnySendCapacity,
  poolSendCapacity,
  remainingToday,
  resolveSenderIdentity,
} = await import("../src/send-routing.ts");
const { outboundMessageId } = await import("../src/ledger-outbound.ts");
const identityId = "smartlead:me@example.com";
const source = (id: string, headers = "", from = "prospect@example.org") =>
  Buffer.from(
    `From: ${from}\r\nTo: me@example.com\r\nMessage-ID: <${id}@example.org>\r\nSubject: Hello\r\nDate: Wed, 9 Sep 2026 10:00:00 +0000\r\n${headers}\r\nThanks for reaching out.`,
  );
async function parsed(id: string, headers = "", from?: string) {
  return parseMailboxMessage(
    source(id, headers, from),
    { identityId, address: "me@example.com", fallbackId: id },
    ledger,
  );
}
async function put(id = "first", headers = "") {
  const m = await parsed(id, headers);
  ledger.mailboxes.put(m);
  return m;
}

beforeEach(() => {
  ledger = new Ledger(":memory:");
  mocks.identities = [{ id: identityId, address: "me@example.com", provider: "smartlead" }];
  mocks.configOverride = {};
  mocks.hasOverride = false;
  mocks.mails = [];
  mocks.uidValidity = 1n;
  mocks.failUser = "";
  vi.clearAllMocks();
  mocks.smtp.verify.mockResolvedValue(true);
  mocks.smtp.sendMail.mockResolvedValue({ accepted: ["prospect@example.org"] });
});
afterEach(() => {
  vi.restoreAllMocks();
  ledger.close();
});

describe("durable mailbox threads", () => {
  it.each(["delivered", "replied"] as const)(
    "retains %s outreach in the backfill watermark",
    (status) => {
      const id = ledger.upsertProspect({ email: "person@example.com", source: "test" });
      ledger.recordSequenceEvent({
        prospectId: id,
        playName: "test",
        stepIndex: 0,
        channel: "email",
        status,
      });
      expect(ledger.mailboxes.oldestOutreach()).not.toBeNull();
    },
  );

  it("allows retry after SMTP explicitly accepts no recipients", async () => {
    const inbound = await put();
    mocks.smtp.sendMail.mockResolvedValueOnce({ accepted: [] });
    await expect(sendMailboxReply(inbound.id, "answer", "rejected-all")).rejects.toThrow(
      /not sent/,
    );
    expect(ledger.outboundSends.get(replySendKey("rejected-all"))?.status).toBe("failed");
    await sendMailboxReply(inbound.id, "answer", "retry-rejected-all");
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(2);
    expect(ledger.outboundSends.get(replySendKey("retry-rejected-all"))?.status).toBe("submitted");
  });

  it("keeps identical messages and organization isolated across workspaces", async () => {
    const other = new Ledger(":memory:");
    try {
      const m = await put();
      other.mailboxes.put(m);
      ledger.mailboxes.changeState(m.threadKey, [m.id], { read: true, archived: true });
      expect(ledger.mailboxes.threadState(m.threadKey)).toMatchObject({
        unread: false,
        archivedAt: expect.any(String),
      });
      expect(other.mailboxes.threadState(m.threadKey)).toMatchObject({
        unread: true,
        archivedAt: null,
      });
    } finally {
      other.close();
    }
  });
  it("deduplicates folder copies and does not reopen archived threads on re-fetch", async () => {
    const m = await put();
    ledger.mailboxes.changeState(m.threadKey, [m.id], { archived: true });
    expect(ledger.mailboxes.put(m)).toBe(false);
    expect(ledger.mailboxes.threadState(m.threadKey).archivedAt).not.toBeNull();
    expect(ledger.mailboxes.all()).toHaveLength(1);
  });
  it("rejects stale archives, keeps unseen arrivals unread, and reopens on new mail", async () => {
    const first = await put();
    ledger.mailboxes.changeState(first.threadKey, [first.id], { archived: true, read: true });
    const next = {
      ...(await parsed("second", "In-Reply-To: <first@example.org>\r\n")),
      at: new Date(Date.now() + 1000).toISOString(),
    };
    ledger.mailboxes.put(next);
    expect(next.threadKey).toBe(first.threadKey);
    expect(() =>
      ledger.mailboxes.changeState(first.threadKey, [first.id], { archived: true }),
    ).toThrow(/changed/);
    ledger.mailboxes.changeState(first.threadKey, [first.id], { read: true });
    expect(ledger.mailboxes.threadState(first.threadKey)).toMatchObject({
      unread: true,
      archivedAt: null,
    });
  });
  it("matches referenced outreach when the reply uses another address", async () => {
    const prospectId = ledger.upsertProspect({ email: "prospect@example.org" });
    const outbound = { ...(await parsed("outbound")), direction: "outbound" as const, prospectId };
    ledger.mailboxes.put(outbound);
    const reply = await parsed(
      "reply",
      "References: <outbound@example.org>\r\n",
      "alternate@example.org",
    );
    expect(reply.prospectId).toBe(prospectId);
    expect(reply.threadKey).toBe(outbound.threadKey);
  });
  it("never merges same-subject threads or two sending identities", async () => {
    const first = await put();
    const second = await put("different");
    expect(first.threadKey).not.toBe(second.threadKey);
    const another = await parseMailboxMessage(
      source("first"),
      {
        identityId: "smartlead:other@example.com",
        address: "other@example.com",
        fallbackId: "first",
      },
      ledger,
    );
    expect(another.threadKey).not.toBe(first.threadKey);
    expect(another.id).not.toBe(first.id);
  });
  it("keeps a partial-reference thread together when older ancestors arrive later", async () => {
    const child = await put("child", "In-Reply-To: <parent@example.org>\r\n");
    const parent = await put("parent", "In-Reply-To: <root@example.org>\r\n");
    const root = await put("root");
    expect(parent.threadKey).toBe(child.threadKey);
    expect(root.threadKey).toBe(child.threadKey);
  });
  it("does not mark a read thread unread when loading older history", async () => {
    const recent = await put();
    ledger.mailboxes.changeState(recent.threadKey, [recent.id], { read: true });
    ledger.mailboxes.put({ ...recent, id: "older", at: "2026-09-01T00:00:00Z" });
    expect(ledger.mailboxes.threadState(recent.threadKey).unread).toBe(false);
  });
  it("keeps manually matched old messages available behind the global watermark", async () => {
    const m = await put();
    const prospectId = ledger.upsertProspect({ email: "different@example.org" });
    ledger.mailboxes.associate(m.threadKey, prospectId);
    expect(ledger.mailboxes.inbound(identityId, "2099-01-01T00:00:00Z")).toHaveLength(1);
  });
  it("classifies auto replies using headers and decodes HTML-only mail", async () => {
    const m = await parseMailboxMessage(
      Buffer.from(
        "From: bot@example.org\r\nTo: me@example.com\r\nAuto-Submitted: auto-replied\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Out of office</p>",
      ),
      { identityId, address: "me@example.com", fallbackId: "auto" },
      ledger,
    );
    expect(m.kind).toBe("auto");
    expect(m.body).toContain("Out of office");
    expect(() => mailboxReplyMessage(m, "me@example.com", "Hi")).toThrow(/Message-ID/);
  });
});

/** Pin when the workspace stored a row (`stored_at`), which the bounce window reads. */
function storedAt(id: string, iso: string): void {
  (ledger.mailboxes as unknown as { db: Database }).db
    .query("UPDATE mailbox_messages SET stored_at=? WHERE id=?")
    .run(iso, id);
}

describe("mailbox sync", () => {
  it("bounds no-argument listBounces to 30 days of stored mail and filters identities in SQL", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-27T12:00:00.000Z"));
    const since = "2026-09-27T12:00:00.000Z";
    const prospectId = ledger.upsertProspect({ email: "prospect@example.org" });
    ledger.recordSequenceEvent({
      prospectId,
      playName: "outreach",
      stepIndex: 0,
      channel: "email",
      status: "sent",
    });
    const message = {
      ...(await parsed("bounded-dsn")),
      at: since,
      bounces: [
        {
          recipient: "prospect@example.org",
          kind: "hard" as const,
          statusCode: "5.1.1",
          diagnostic: "No such user",
        },
      ],
    };
    ledger.mailboxes.put(message);
    ledger.mailboxes.put({ ...message, id: "old-dsn", at: "2026-09-27T11:59:59.999Z" });
    ledger.mailboxes.put({ ...message, id: "removed-dsn", identityId: "removed" });
    storedAt(message.id, since);
    storedAt("old-dsn", "2026-09-27T11:59:59.999Z");
    storedAt("removed-dsn", since);
    const query = vi.spyOn(Database.prototype, "query");
    const candidates = vi.spyOn(ledger.mailboxes, "bounceCandidates");

    const result = await listBounces();

    expect(result.bounces.map((b) => b.messageId)).toEqual([message.id]);
    expect(candidates).toHaveBeenCalledWith([identityId], since);
    expect(
      query.mock.calls.some(
        ([sql]) => /identity_id\s+IN\s*\(\?\)/i.test(sql) && /stored_at\s*>=\s*\?/.test(sql),
      ),
    ).toBe(true);
    expect(candidates.mock.results[0]?.value.map((m: { id: string }) => m.id)).toEqual([
      message.id,
    ]);
  });

  it("reads a notice a backfill stores today although its own date is older than the window", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-27T12:00:00.000Z"));
    const prospectId = ledger.upsertProspect({ email: "prospect@example.org" });
    ledger.recordSequenceEvent({
      prospectId,
      playName: "outreach",
      stepIndex: 0,
      channel: "email",
      status: "sent",
    });
    // Sent 45 days ago; imported by a backfill an hour ago. Windowing on the
    // message's own date skipped it on every poll, so the address kept getting mail.
    const backfilled = {
      ...(await parsed("backfilled-dsn")),
      at: "2026-09-12T08:00:00.000Z",
      bounces: [
        {
          recipient: "prospect@example.org",
          kind: "hard" as const,
          statusCode: "5.1.1",
          diagnostic: "No such user",
        },
      ],
    };
    ledger.mailboxes.put(backfilled);
    storedAt(backfilled.id, "2026-10-27T11:00:00.000Z");

    const result = await listBounces();

    expect(result.bounces.map((b) => b.messageId)).toEqual([backfilled.id]);
    expect(result.bounces[0]?.bouncedAt).toBe(backfilled.at);
  });

  it("re-stamps a stored row when its bounces are classified late", async () => {
    const message = { ...(await parsed("late-dsn")), bounces: undefined };
    ledger.mailboxes.put(message);
    const old = "2026-01-01T00:00:00.000Z";
    storedAt(message.id, old);
    const read = (): string =>
      (
        (ledger.mailboxes as unknown as { db: Database }).db
          .query("SELECT stored_at FROM mailbox_messages WHERE id=?")
          .get(message.id) as { stored_at: string }
      ).stored_at;

    ledger.mailboxes.put({
      ...message,
      bounces: [{ recipient: "p@example.org", kind: "hard", statusCode: null, diagnostic: null }],
    });

    expect(read() > old).toBe(true);
    expect(ledger.mailboxes.get(message.id)?.bounces?.[0]?.kind).toBe("hard");
  });

  it("migrates a pre-column mailbox: unclassified rows land inside the window, classified ones keep their date", () => {
    // A workspace from before `stored_at`: the table as it was, with one notice
    // the old poll already classified and one it had not reached yet.
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE mailbox_messages (
      id TEXT PRIMARY KEY, identity_id TEXT NOT NULL, thread_key TEXT NOT NULL,
      message_id TEXT, prospect_id INTEGER, direction TEXT NOT NULL,
      at TEXT NOT NULL, data TEXT NOT NULL, is_read INTEGER NOT NULL DEFAULT 0)`);
    const old = "2026-08-01T00:00:00.000Z";
    const insert = db.query(
      "INSERT INTO mailbox_messages(id,identity_id,thread_key,direction,at,data) VALUES(?,?,?,?,?,?)",
    );
    insert.run(
      "classified",
      "id1",
      "t1",
      "inbound",
      old,
      JSON.stringify({ id: "classified", bounces: [] }),
    );
    insert.run("unclassified", "id1", "t2", "inbound", old, JSON.stringify({ id: "unclassified" }));
    const before = new Date().toISOString();

    // Opening the store runs the migration on the legacy table.
    expect(() => new MailboxStore(db)).not.toThrow();

    const at = (id: string): string =>
      (
        db.query("SELECT stored_at FROM mailbox_messages WHERE id=?").get(id) as {
          stored_at: string;
        }
      ).stored_at;
    expect(at("classified")).toBe(old);
    // Old message date, but the migration stamps it now so the next poll classifies it.
    expect(at("unclassified") >= before).toBe(true);
  });

  it("re-stamps a row when reclassify attaches its bounces late", async () => {
    const message = { ...(await parsed("reclassified-dsn")), bounces: undefined };
    ledger.mailboxes.put(message);
    const old = "2026-01-01T00:00:00.000Z";
    storedAt(message.id, old);
    const stored = ledger.mailboxes.get(message.id)!;

    ledger.mailboxes.reclassify(stored, stored.kind, [
      { recipient: "p@example.org", kind: "hard", statusCode: null, diagnostic: null },
    ]);

    const now = (
      (ledger.mailboxes as unknown as { db: Database }).db
        .query("SELECT stored_at FROM mailbox_messages WHERE id=?")
        .get(message.id) as { stored_at: string }
    ).stored_at;
    expect(now > old).toBe(true);
  });

  it("serves the bounce window from its index, not a scan of all mail", () => {
    const plan = (
      (ledger.mailboxes as unknown as { db: Database }).db
        .query(`EXPLAIN QUERY PLAN SELECT data FROM mailbox_messages WHERE direction='inbound'
          AND identity_id IN (?) AND (? IS NULL OR stored_at >= ?)`)
        .all("id", "2026-09-27T12:00:00.000Z", "2026-09-27T12:00:00.000Z") as { detail: string }[]
    )
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toContain("mailbox_messages_bounce");
    expect(plan).not.toMatch(/SCAN mailbox_messages\b(?! USING)/);
  });

  it("preserves explicit windows, legacy parsing and multiple active identities", async () => {
    const secondId = "smartlead:o'hara@example.com";
    mocks.identities.push({ id: secondId, address: "o'hara@example.com", provider: "smartlead" });
    const prospectId = ledger.upsertProspect({ email: "prospect@example.org" });
    ledger.recordSequenceEvent({
      prospectId,
      playName: "outreach",
      stepIndex: 0,
      channel: "email",
      status: "sent",
    });
    const message = {
      ...(await parsed("legacy-dsn")),
      from: "mailer-daemon@example.com",
      body: "Delivery failed for prospect@example.org: 550 5.1.1 No such user",
      at: "2026-01-01T00:00:00.000Z",
      bounces: undefined,
    };
    ledger.mailboxes.put(message);
    for (const kind of ["soft", "block"] as const) {
      ledger.mailboxes.put({
        ...message,
        id: kind,
        identityId: secondId,
        bounces: [{ recipient: "prospect@example.org", kind, statusCode: null, diagnostic: null }],
      });
    }
    ledger.mailboxes.put({ ...message, id: "ordinary", bounces: [] });
    ledger.mailboxes.put({ ...message, id: "outbound", direction: "outbound" });
    const candidates = vi.spyOn(ledger.mailboxes, "bounceCandidates");
    const result = await listBounces({ since: message.at });
    expect(result.bounces.map((b) => b.kind).toSorted()).toEqual(["block", "hard", "soft"]);
    expect(candidates.mock.results[0]?.value).toHaveLength(3);
    expect(ledger.mailboxes.get(message.id)?.bounces?.[0]?.kind).toBe("hard");
    mocks.identities = [];
    candidates.mockClear();
    expect((await listBounces()).bounces).toEqual([]);
    expect(candidates).not.toHaveBeenCalled();
  });

  it("extracts structured delivery failures and exposes them to the bounce pipeline", async () => {
    const prospectId = ledger.upsertProspect({ email: "prospect@example.org" });
    ledger.recordSequenceEvent({
      prospectId,
      playName: "outreach",
      stepIndex: 0,
      channel: "email",
      status: "sent",
    });
    const raw = Buffer.from(
      "From: mailer-daemon@example.com\r\nTo: me@example.com\r\nMessage-ID: <dsn@example.com>\r\nSubject: Delivery Status Notification (Failure)\r\nMIME-Version: 1.0\r\nContent-Type: multipart/report; boundary=dsn; report-type=delivery-status\r\n\r\n--dsn\r\nContent-Type: text/plain\r\n\r\nAddress not found\r\n--dsn\r\nContent-Type: message/delivery-status\r\n\r\nReporting-MTA: dns; example.com\r\n\r\nFinal-Recipient: rfc822; prospect@example.org\r\nAction: failed\r\nStatus: 5.1.1\r\nDiagnostic-Code: smtp; 550 No such user\r\n\r\n--dsn--\r\n",
    );
    const m = await parseMailboxMessage(
      raw,
      { identityId, address: "me@example.com", fallbackId: "dsn" },
      ledger,
    );
    expect(m.kind).toBe("auto");
    expect(m.bounces?.[0]).toMatchObject({
      recipient: "prospect@example.org",
      kind: "hard",
      statusCode: "5.1.1",
    });
    ledger.mailboxes.put(m);
    expect(listMailboxBounces().bounces[0]).toMatchObject({
      recipient: "prospect@example.org",
      identityId,
      messageId: m.id,
    });
    ledger.mailboxes.put({
      ...m,
      id: "warmup-dsn",
      bounces: [
        {
          recipient: "warmup@example.net",
          kind: "hard",
          statusCode: "5.1.1",
          diagnostic: "No such user",
        },
      ],
    });
    expect(listMailboxBounces().bounces).toHaveLength(1);
  });
  it("reclassifies a previously imported explicit opt-out for cadence processing", async () => {
    const m = {
      ...(await parsed("unsubscribe")),
      body: "Don’t ever email me again.",
      kind: "human" as const,
    };
    ledger.mailboxes.put(m);
    await syncSmartleadMailboxes(true);
    expect(ledger.mailboxes.get(m.id)?.kind).toBe("unsubscribe");
  });
  it("pages imports, resumes checkpoints, and opens folders read-only", async () => {
    mocks.mails = Array.from({ length: 105 }, (_, i) => ({
      uid: i + 1,
      source: source(String(i + 1)),
    }));
    await syncSmartleadMailboxes(true);
    expect(ledger.mailboxes.all()).toHaveLength(105); // Includes newest tail while backfilling.
    expect(mailboxHealth()[0]?.backfillRemaining).toBe(true);
    await syncSmartleadMailboxes(true);
    expect(ledger.mailboxes.all()).toHaveLength(105);
    expect(mailboxHealth()[0]?.backfillRemaining).toBe(false);
    expect(mocks.open).toHaveBeenCalledWith("INBOX", { readOnly: true });
    mocks.uidValidity = 2n;
    await syncSmartleadMailboxes(true);
    expect(ledger.mailboxes.all()).toHaveLength(105);
  });
  it("reports partial failures without hiding other connected mailboxes", async () => {
    mocks.identities.push({
      id: "smartlead:bad@example.com",
      address: "bad@example.com",
      provider: "smartlead",
    });
    mocks.failUser = "bad@example.com";
    mocks.mails = [{ uid: 1, source: source("first") }];
    await syncSmartleadMailboxes(true);
    expect(mailboxHealth().map((h) => h.status)).toEqual(["connected", "error"]);
    expect(JSON.stringify(mailboxHealth())).not.toContain("secret");
    expect((await listMailboxInbox("smartlead:bad@example.com")).failed_sources).toEqual([
      "smartlead:bad@example.com",
    ]);
  });
  it("syncs only the listed mailbox, counts its messages without loading them, and waits a minute after the sync ends", async () => {
    // Ids no other test syncs: the throttle is module state.
    const a = {
      id: "smartlead:only-a@example.com",
      address: "only-a@example.com",
      provider: "smartlead",
    };
    const b = {
      id: "smartlead:only-b@example.com",
      address: "only-b@example.com",
      provider: "smartlead",
    };
    mocks.identities = [a, b];
    mocks.mails = [{ uid: 1, source: source("only-first") }];
    const all = vi.spyOn(ledger.mailboxes, "all");

    await listMailboxInbox(b.id);
    expect(mocks.open).toHaveBeenCalledTimes(1);
    expect(mailboxHealth().find((h) => h.identityId === b.id)?.messages).toBe(1);
    expect(mailboxHealth().find((h) => h.identityId === a.id)?.status).toBe("disconnected");
    expect(all).not.toHaveBeenCalled();

    await listMailboxInbox(b.id);
    expect(mocks.open).toHaveBeenCalledTimes(1);
    const finished = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(finished + 60_001);
    await listMailboxInbox(b.id);
    expect(mocks.open).toHaveBeenCalledTimes(2);
  });
  it("discovers newly registered identities without fixed workspace names", async () => {
    mocks.identities = [];
    await syncSmartleadMailboxes(true);
    expect(mocks.open).not.toHaveBeenCalled();
    mocks.identities = [
      { id: "smartlead:new@another.org", address: "new@another.org", provider: "smartlead" },
    ];
    await syncSmartleadMailboxes(true);
    expect(mailboxHealth()[0]?.address).toBe("new@another.org");
  });
  it("records credentials_missing with Smartlead prefill defaults and clears waiting cadences on connect", async () => {
    const { MailboxCredentialsMissingError } = await import("../src/mailbox-config.ts");
    const { CADENCE_MAILBOX_CREDENTIALS_MISSING } = await import("@oneshot-gtm/shared-types");
    const missingId = "smartlead:nullpass@example.com";
    mocks.identities = [{ id: missingId, address: "nullpass@example.com", provider: "smartlead" }];
    const origConn = (await import("../src/mailbox-config.ts")).mailboxConnection;
    const connSpy = vi
      .spyOn(await import("../src/mailbox-config.ts"), "mailboxConnection")
      .mockRejectedValueOnce(
        new MailboxCredentialsMissingError(
          "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
          {
            imap: {
              host: "imap.fastmail.com",
              port: 993,
              secure: true,
              user: "nullpass@example.com",
            },
            smtp: {
              host: "smtp.fastmail.com",
              port: 465,
              secure: true,
              user: "nullpass@example.com",
            },
          },
        ),
      );

    await syncSmartleadMailboxes(true);
    const [h] = mailboxHealth();
    expect(h?.status).toBe("credentials_missing");
    expect(h?.defaults).toEqual({
      imap: { host: "imap.fastmail.com", port: 993, secure: true, user: "nullpass@example.com" },
      smtp: { host: "smtp.fastmail.com", port: 465, secure: true, user: "nullpass@example.com" },
    });

    // A non-forced sync within the 60s window does not re-resolve credentials.
    await syncSmartleadMailboxes(false);
    expect(connSpy).toHaveBeenCalledTimes(1);

    // A cadence waiting on this mailbox clears once credentials resolve and sync connects.
    const pid = ledger.upsertProspect({ email: "lead@acme.example" });
    ledger.assignSender("lead@acme.example", missingId);
    ledger.enrollCadence({
      prospectId: pid,
      playName: "show-hn",
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });
    ledger.recordCadenceSendError({
      prospectId: pid,
      playName: "show-hn",
      error: CADENCE_MAILBOX_CREDENTIALS_MISSING,
    });
    expect(ledger.countCadencesWaitingForMailboxCredentials()).toBe(1);

    connSpy.mockImplementation(origConn);
    await syncSmartleadMailboxes(true);
    expect(mailboxHealth()[0]?.status).toBe("connected");
    expect(ledger.countCadencesWaitingForMailboxCredentials()).toBe(0);
    expect(ledger.getCadence(pid, "show-hn")?.last_send_error).toBeNull();
    connSpy.mockRestore();
  });
  it("keeps credentials_missing and blocks rotation/capacity while the next sync lookup is pending", async () => {
    const mailboxConfig = await import("../src/mailbox-config.ts");
    const { MailboxCredentialsMissingError } = mailboxConfig;
    const slMissing: EmailIdentity = {
      id: "smartlead:pending-missing@example.com",
      address: "pending-missing@example.com",
      provider: "smartlead",
      sendVia: "smtp",
      maxPerDay: 40,
      warmup: null,
    };
    const slApi: EmailIdentity = {
      id: "smartlead:pending-api@example.com",
      address: "pending-api@example.com",
      provider: "smartlead",
      sendVia: "provider",
      maxPerDay: 25,
      warmup: null,
    };
    const defaults = {
      imap: { host: "imap.fastmail.com", port: 993, secure: true, user: slMissing.address! },
      smtp: { host: "smtp.fastmail.com", port: 465, secure: true, user: slMissing.address! },
    };
    mocks.identities = [
      { id: slMissing.id, address: slMissing.address!, provider: "smartlead" },
      { id: slApi.id, address: slApi.address!, provider: "smartlead" },
    ];
    let resolveLookup!: (conn: Awaited<ReturnType<typeof mailboxConfig.mailboxConnection>>) => void;
    const pendingLookup = new Promise<Awaited<ReturnType<typeof mailboxConfig.mailboxConnection>>>(
      (resolve) => {
        resolveLookup = resolve;
      },
    );
    const connSpy = vi
      .spyOn(mailboxConfig, "mailboxConnection")
      .mockRejectedValueOnce(
        new MailboxCredentialsMissingError(
          "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
          defaults,
        ),
      )
      .mockReturnValueOnce(pendingLookup);

    await syncSmartleadMailboxes(true, [slMissing.id]);
    expect(mailboxHealth().find((h) => h.identityId === slMissing.id)).toMatchObject({
      status: "credentials_missing",
      defaults,
    });

    // Start the next sync and verify the identity stays blocked while lookup is still in flight.
    const nextSync = syncSmartleadMailboxes(true, [slMissing.id]);
    await Promise.resolve();

    expect(mailboxHealth().find((h) => h.identityId === slMissing.id)).toMatchObject({
      status: "credentials_missing",
      defaults,
    });
    expect(isMailboxCredentialsMissingFor(slMissing)).toBe(true);
    expect(isMailboxCredentialsMissingFor(slApi)).toBe(false);

    mocks.configOverride = { emailIdentities: [slMissing], emailProvider: "oneshot" };
    expect(hasAnySendCapacity()).toBe(false);
    expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 0 });
    expect(remainingToday(slMissing)).toBe(0);
    expect(() => resolveSenderIdentity("lead1@acme.example")).toThrow(SendDeferredError);

    mocks.configOverride = { emailIdentities: [slMissing, slApi], emailProvider: "oneshot" };
    expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 25 });
    expect(resolveSenderIdentity("lead2@acme.example").id).toBe(slApi.id);

    // Once valid direct credentials resolve, sync completes and rotation/capacity re-enable.
    resolveLookup({
      address: slMissing.address!,
      imap: { ...defaults.imap, pass: "app-pass" },
      smtp: { ...defaults.smtp, pass: "app-pass" },
    });
    await nextSync;

    expect(mailboxHealth().find((h) => h.identityId === slMissing.id)?.status).toBe("connected");
    expect(JSON.stringify(mailboxHealth())).not.toContain("app-pass");
    expect(isMailboxCredentialsMissingFor(slMissing)).toBe(false);
    mocks.configOverride = { emailIdentities: [slMissing], emailProvider: "oneshot" };
    expect(hasAnySendCapacity()).toBe(true);
    expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 40 });
    expect(resolveSenderIdentity("lead3@acme.example").id).toBe(slMissing.id);
    connSpy.mockRestore();
  });
  it("preserves credentials_missing across transient Smartlead lookup failures until valid credentials resolve", async () => {
    const mailboxConfig = await import("../src/mailbox-config.ts");
    const { MailboxCredentialsMissingError, MailboxLookupError } = mailboxConfig;
    const origConn = mailboxConfig.mailboxConnection;
    const slMissing: EmailIdentity = {
      id: "smartlead:transient-missing@example.com",
      address: "transient-missing@example.com",
      provider: "smartlead",
      sendVia: "smtp",
      maxPerDay: 40,
      warmup: null,
    };
    const slApi: EmailIdentity = {
      id: "smartlead:transient-api@example.com",
      address: "transient-api@example.com",
      provider: "smartlead",
      sendVia: "provider",
      maxPerDay: 25,
      warmup: null,
    };
    const defaults = {
      imap: { host: "imap.fastmail.com", port: 993, secure: true, user: slMissing.address! },
      smtp: { host: "smtp.fastmail.com", port: 465, secure: true, user: slMissing.address! },
    };
    mocks.identities = [
      { id: slMissing.id, address: slMissing.address!, provider: "smartlead" },
      { id: slApi.id, address: slApi.address!, provider: "smartlead" },
    ];
    const connSpy = vi
      .spyOn(mailboxConfig, "mailboxConnection")
      .mockRejectedValueOnce(
        new MailboxCredentialsMissingError(
          "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
          defaults,
        ),
      )
      .mockRejectedValueOnce(
        new MailboxLookupError("Could not reach Smartlead to resolve mailbox connections."),
      )
      .mockRejectedValueOnce(
        new MailboxLookupError(
          "Smartlead connection lookup failed (HTTP 503). Reconnect in Setup.",
        ),
      )
      .mockRejectedValueOnce(new MailboxLookupError("Smartlead returned an invalid mailbox list."));

    await syncSmartleadMailboxes(true, [slMissing.id]);
    expect(mailboxHealth().find((h) => h.identityId === slMissing.id)?.status).toBe(
      "credentials_missing",
    );

    // Network, HTTP, and invalid-JSON lookup failures must never clear credentials_missing.
    for (let i = 0; i < 3; i++) {
      await syncSmartleadMailboxes(true, [slMissing.id]);
      const health = mailboxHealth().find((h) => h.identityId === slMissing.id);
      expect(health).toMatchObject({
        status: "credentials_missing",
        error:
          "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
        defaults,
      });
      expect(isMailboxCredentialsMissingFor(slMissing)).toBe(true);
      expect(isMailboxCredentialsMissingFor(slApi)).toBe(false);
      mocks.configOverride = { emailIdentities: [slMissing], emailProvider: "oneshot" };
      expect(hasAnySendCapacity()).toBe(false);
      expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 0 });
      expect(remainingToday(slMissing)).toBe(0);
      expect(() => resolveSenderIdentity(`lead-${i}@acme.example`)).toThrow(SendDeferredError);
      mocks.configOverride = { emailIdentities: [slMissing, slApi], emailProvider: "oneshot" };
      expect(poolSendCapacity()).toEqual({ sentToday: i, capToday: 25 });
      expect(resolveSenderIdentity(`api-lead-${i}@acme.example`).id).toBe(slApi.id);
    }

    // A valid saved override immediately unblocks eligibility without waiting for Smartlead.
    mocks.hasOverride = true;
    mocks.configOverride = { emailIdentities: [slMissing], emailProvider: "oneshot" };
    expect(isMailboxCredentialsMissingFor(slMissing)).toBe(false);
    expect(hasAnySendCapacity()).toBe(true);
    expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 40 });
    mocks.hasOverride = false;
    expect(isMailboxCredentialsMissingFor(slMissing)).toBe(true);

    // Once valid direct credentials actually resolve, sync recovers and re-enables routing.
    connSpy.mockImplementation(origConn);
    await syncSmartleadMailboxes(true, [slMissing.id]);
    expect(mailboxHealth().find((h) => h.identityId === slMissing.id)?.status).toBe("connected");
    expect(JSON.stringify(mailboxHealth())).not.toContain("secret");
    expect(isMailboxCredentialsMissingFor(slMissing)).toBe(false);
    expect(hasAnySendCapacity()).toBe(true);
    expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 40 });
    expect(resolveSenderIdentity("recovered@acme.example").id).toBe(slMissing.id);
    connSpy.mockRestore();
  });

  it("queues a forced sync after an in-flight pre-save sync so health reflects saved credentials", async () => {
    const mailboxConfig = await import("../src/mailbox-config.ts");
    const { MailboxCredentialsMissingError } = mailboxConfig;
    const boxId = "smartlead:race-save@example.com";
    const defaults = {
      imap: { host: "imap.gmail.com", port: 993, secure: true, user: "race-save@example.com" },
      smtp: { host: "smtp.gmail.com", port: 465, secure: true, user: "race-save@example.com" },
    };
    mocks.identities = [{ id: boxId, address: "race-save@example.com", provider: "smartlead" }];

    let rejectPreSave!: (err: Error) => void;
    const preSaveLookup = new Promise<Awaited<ReturnType<typeof mailboxConfig.mailboxConnection>>>(
      (_resolve, reject) => {
        rejectPreSave = reject;
      },
    );
    let inFlight = 0;
    let maxConcurrent = 0;
    const connSpy = vi
      .spyOn(mailboxConfig, "mailboxConnection")
      .mockImplementationOnce(async () => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          return await preSaveLookup;
        } finally {
          inFlight--;
        }
      })
      .mockImplementationOnce(async () => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          return {
            address: "race-save@example.com",
            imap: { ...defaults.imap, pass: "saved-pass" },
            smtp: { ...defaults.smtp, pass: "saved-pass" },
          };
        } finally {
          inFlight--;
        }
      });

    try {
      const bgPoll = syncSmartleadMailboxes(false, [boxId]);
      await Promise.resolve();
      const postSaveForce = syncSmartleadMailboxes(true, [boxId]);
      // Second lookup must wait until the in-flight pre-save sync finishes.
      expect(connSpy).toHaveBeenCalledTimes(1);

      rejectPreSave(
        new MailboxCredentialsMissingError(
          "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
          defaults,
        ),
      );
      await Promise.all([bgPoll, postSaveForce]);

      expect(connSpy).toHaveBeenCalledTimes(2);
      expect(maxConcurrent).toBe(1);
      expect(mailboxHealth().find((h) => h.identityId === boxId)?.status).toBe("connected");
    } finally {
      connSpy.mockRestore();
    }
  });

  it("uses the live identity address (or skips if removed) when a queued forced refresh runs after an identity rebind", async () => {
    const mailboxConfig = await import("../src/mailbox-config.ts");
    const boxId = "smartlead:rebindable";
    const prospectId = ledger.upsertProspect({ email: "buyer@target.example" });
    mocks.identities = [{ id: boxId, address: "old@example.com", provider: "smartlead" }];
    mocks.mails = [
      {
        uid: 101,
        source: Buffer.from(
          "From: new@example.com\r\nTo: buyer@target.example\r\nMessage-ID: <rebound-out@example.com>\r\nSubject: Hi\r\nDate: Wed, 9 Sep 2026 10:00:00 +0000\r\n\r\nHello",
        ),
      },
    ];

    let rejectFirst!: (err: Error) => void;
    const firstLookup = new Promise<Awaited<ReturnType<typeof mailboxConfig.mailboxConnection>>>(
      (_resolve, reject) => {
        rejectFirst = reject;
      },
    );
    const connSpy = vi
      .spyOn(mailboxConfig, "mailboxConnection")
      .mockImplementationOnce(async () => firstLookup)
      .mockImplementationOnce(async (id: string) => {
        const live = mocks.identities.find((i) => i.id === id);
        if (!live) throw new Error("This mailbox was removed.");
        return {
          address: live.address,
          imap: { host: "imap.gmail.com", port: 993, secure: true, user: live.address, pass: "x" },
          smtp: { host: "smtp.gmail.com", port: 465, secure: true, user: live.address, pass: "x" },
        };
      });

    try {
      const first = syncSmartleadMailboxes(false, [boxId]);
      await Promise.resolve();
      const queued = syncSmartleadMailboxes(true, [boxId]);
      // Rebind the same identity ID to a new address before the queued refresh runs.
      mocks.identities = [{ id: boxId, address: "new@example.com", provider: "smartlead" }];
      rejectFirst(new Error("transient lookup error"));
      await Promise.all([first, queued]);

      const stored = ledger.mailboxes.byMessageId(boxId, "<rebound-out@example.com>");
      expect(stored).toMatchObject({
        direction: "outbound",
        prospectId,
      });
      expect(mailboxHealth().find((h) => h.identityId === boxId)).toMatchObject({
        address: "new@example.com",
        status: "connected",
      });
    } finally {
      connSpy.mockRestore();
    }

    // If the identity is removed while a forced refresh is queued, no successor sync runs,
    // and re-adding the identity later is not blocked by a permanently resolved queued entry.
    let rejectBeforeRemove!: (err: Error) => void;
    const removalLookup = new Promise<Awaited<ReturnType<typeof mailboxConfig.mailboxConnection>>>(
      (_resolve, reject) => {
        rejectBeforeRemove = reject;
      },
    );
    const removeSpy = vi
      .spyOn(mailboxConfig, "mailboxConnection")
      .mockImplementationOnce(async () => removalLookup)
      .mockImplementationOnce(async () => ({
        address: "readded@example.com",
        imap: {
          host: "imap.gmail.com",
          port: 993,
          secure: true,
          user: "readded@example.com",
          pass: "x",
        },
        smtp: {
          host: "smtp.gmail.com",
          port: 465,
          secure: true,
          user: "readded@example.com",
          pass: "x",
        },
      }));
    try {
      const active = syncSmartleadMailboxes(true, [boxId]);
      await Promise.resolve();
      const queuedAfterRemove = syncSmartleadMailboxes(true, [boxId]);
      mocks.identities = [];
      rejectBeforeRemove(new Error("transient lookup error"));
      await Promise.all([active, queuedAfterRemove]);
      expect(removeSpy).toHaveBeenCalledTimes(1);

      mocks.identities = [{ id: boxId, address: "readded@example.com", provider: "smartlead" }];
      await syncSmartleadMailboxes(false, [boxId]);
      expect(removeSpy).toHaveBeenCalledTimes(2);
      expect(mailboxHealth().find((h) => h.identityId === boxId)).toMatchObject({
        address: "readded@example.com",
        status: "connected",
      });
    } finally {
      removeSpy.mockRestore();
    }
  });

  it("discards a failed credentials_missing lookup when the identity address changed while in flight", async () => {
    const mailboxConfig = await import("../src/mailbox-config.ts");
    const { MailboxCredentialsMissingError } = mailboxConfig;
    const boxId = "smartlead:rebind-fail";
    mocks.identities = [{ id: boxId, address: "old@example.com", provider: "smartlead" }];

    let rejectLookup!: (err: Error) => void;
    const pendingLookup = new Promise<Awaited<ReturnType<typeof mailboxConfig.mailboxConnection>>>(
      (_resolve, reject) => {
        rejectLookup = reject;
      },
    );
    const connSpy = vi
      .spyOn(mailboxConfig, "mailboxConnection")
      .mockImplementationOnce(async () => pendingLookup);

    try {
      const inFlight = syncSmartleadMailboxes(true, [boxId]);
      await Promise.resolve();
      // Rebind to a new address before the old lookup rejects.
      mocks.identities = [{ id: boxId, address: "new@example.com", provider: "smartlead" }];
      rejectLookup(
        new MailboxCredentialsMissingError("Direct mailbox credentials are unavailable.", {
          imap: { host: "imap.gmail.com", port: 993, secure: true, user: "old@example.com" },
          smtp: { host: "smtp.gmail.com", port: 465, secure: true, user: "old@example.com" },
        }),
      );
      await inFlight;

      expect(
        isMailboxCredentialsMissingFor({
          id: boxId,
          provider: "smartlead",
          address: "new@example.com",
          sendVia: "smtp",
        }),
      ).toBe(false);
      expect(mailboxHealth().find((h) => h.identityId === boxId)?.status).not.toBe(
        "credentials_missing",
      );
    } finally {
      connSpy.mockRestore();
    }

    // When the address is unchanged, the failure is still recorded.
    const unchangedSpy = vi.spyOn(mailboxConfig, "mailboxConnection").mockRejectedValueOnce(
      new MailboxCredentialsMissingError("Direct mailbox credentials are unavailable.", {
        imap: { host: "imap.gmail.com", port: 993, secure: true, user: "new@example.com" },
        smtp: { host: "smtp.gmail.com", port: 465, secure: true, user: "new@example.com" },
      }),
    );
    try {
      await syncSmartleadMailboxes(true, [boxId]);
      expect(
        isMailboxCredentialsMissingFor({
          id: boxId,
          provider: "smartlead",
          address: "new@example.com",
          sendVia: "smtp",
        }),
      ).toBe(true);
    } finally {
      unchangedSpy.mockRestore();
    }
  });

  it("clears waiting cadences (pinned and unassigned intro-threaded) as soon as credentials resolve even if IMAP sync fails", async () => {
    const { CADENCE_MAILBOX_CREDENTIALS_MISSING } = await import("@oneshot-gtm/shared-types");
    const boxId = "smartlead:recover-imap-fail@example.com";
    mocks.identities = [
      { id: boxId, address: "recover-imap-fail@example.com", provider: "smartlead" },
    ];

    const pinnedId = ledger.upsertProspect({ email: "pinned-wait@acme.example" });
    ledger.assignSender("pinned-wait@acme.example", boxId);
    ledger.enrollCadence({
      prospectId: pinnedId,
      playName: "show-hn",
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });
    ledger.recordCadenceSendError({
      prospectId: pinnedId,
      playName: "show-hn",
      error: CADENCE_MAILBOX_CREDENTIALS_MISSING,
    });

    const unassignedId = ledger.upsertProspect({ email: "unassigned-wait@acme.example" });
    const introReceipt = ledger.recordReceipt({
      playName: "show-hn",
      callType: "email.send",
      senderIdentity: boxId,
    });
    ledger.recordSequenceEvent({
      prospectId: unassignedId,
      playName: "show-hn",
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: introReceipt,
    });
    ledger.enrollCadence({
      prospectId: unassignedId,
      playName: "show-hn",
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });
    ledger.recordCadenceSendError({
      prospectId: unassignedId,
      playName: "show-hn",
      error: CADENCE_MAILBOX_CREDENTIALS_MISSING,
    });

    expect(ledger.countCadencesWaitingForMailboxCredentials()).toBe(2);

    // Credentials resolve cleanly, then IMAP connect throws a transient error.
    mocks.failUser = "recover-imap-fail@example.com";
    try {
      await syncSmartleadMailboxes(true, [boxId]);
    } finally {
      mocks.failUser = "";
    }

    expect(mailboxHealth().find((h) => h.identityId === boxId)?.status).toBe("error");
    expect(ledger.countCadencesWaitingForMailboxCredentials()).toBe(0);
    expect(ledger.getCadence(pinnedId, "show-hn")?.last_send_error).toBeNull();
    expect(ledger.getCadence(unassignedId, "show-hn")?.last_send_error).toBeNull();
  });

  it("clears a waiting marker by the mailbox the wait is bound to: the pin, else the latest intro, else any", async () => {
    const { CADENCE_MAILBOX_CREDENTIALS_MISSING } = await import("@oneshot-gtm/shared-types");
    const first = "smartlead:first-intro@example.com";
    const latest = "smartlead:latest-intro@example.com";
    const waiting = (email: string, introSenders: string[]): number => {
      const prospectId = ledger.upsertProspect({ email });
      for (const senderIdentity of introSenders) {
        ledger.recordSequenceEvent({
          prospectId,
          playName: "show-hn",
          stepIndex: 0,
          channel: "email",
          status: "sent",
          receiptId: ledger.recordReceipt({
            playName: "show-hn",
            callType: "email.send",
            senderIdentity,
          }),
        });
      }
      ledger.enrollCadence({
        prospectId,
        playName: "show-hn",
        nextDueAt: new Date(Date.now() - 60_000).toISOString(),
      });
      ledger.recordCadenceSendError({
        prospectId,
        playName: "show-hn",
        error: CADENCE_MAILBOX_CREDENTIALS_MISSING,
      });
      return prospectId;
    };
    const marker = (prospectId: number) =>
      ledger.getCadence(prospectId, "show-hn")?.last_send_error ?? null;
    const latestStillMissing = {
      missingIdentityIds: new Set([latest]),
      allIdentitiesMissing: false,
    };

    // No pin and no intro on record: the wait was for any mailbox with credentials.
    const unbound = waiting("unbound-wait@acme.example", []);
    // Introduced twice: the thread a follow-up continues is the latest intro's.
    const reIntroduced = waiting("re-intro-wait@acme.example", [first, latest]);
    const before = ledger.countCadencesWaitingForMailboxCredentials(latestStillMissing);

    ledger.clearMailboxCredentialsWaiting(first);
    expect(marker(unbound)).toBeNull();
    expect(marker(reIntroduced)).toBe(CADENCE_MAILBOX_CREDENTIALS_MISSING);
    expect(ledger.countCadencesWaitingForMailboxCredentials(latestStillMissing)).toBe(before);
    expect(before).toBeGreaterThanOrEqual(1);

    ledger.clearMailboxCredentialsWaiting(latest);
    expect(marker(reIntroduced)).toBeNull();
  });
});

describe("threaded replies", () => {
  it("uses stored routing, real reply headers, and a stable send attempt", async () => {
    const inbound = await put();
    const message = await sendMailboxReply(inbound.id, "Here is my answer.", "send-request-one");
    const raw = mocks.smtp.sendMail.mock.calls[0]![0].raw as Buffer;
    const wire = await simpleParser(raw);
    expect(wire.inReplyTo).toBe(inbound.messageId);
    expect(wire.references).toContain(inbound.messageId);
    expect(wire.from?.value[0]?.address).toBe("me@example.com");
    expect(wire.subject).toBe("Re: Hello");
    expect(message.threadKey).toBe(inbound.threadKey);
    expect(
      (await sendMailboxReply(inbound.id, "Here is my answer.", "send-request-one")).messageId,
    ).toBe(message.messageId);
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
  });
  it("does not resend after a timeout, even if the client supplies a new request ID", async () => {
    const inbound = await put();
    mocks.smtp.sendMail.mockRejectedValue(new Error("connection lost after DATA"));
    await expect(sendMailboxReply(inbound.id, "answer", "send-unknown")).rejects.toThrow(/unknown/);
    expect(ledger.outboundSends.get(replySendKey("send-unknown"))?.status).toBe("uncertain");
    await expect(sendMailboxReply(inbound.id, "answer edited", "send-another")).rejects.toThrow(
      /reconciled/,
    );
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
  });
  it("reconciles an uncertain send when its Sent copy arrives", async () => {
    const inbound = await put();
    mocks.smtp.sendMail.mockRejectedValue(new Error("lost response"));
    await expect(sendMailboxReply(inbound.id, "answer", "send-reconcile")).rejects.toThrow();
    const key = replySendKey("send-reconcile");
    const row = ledger.outboundSends.get(key)!;
    expect(row).toMatchObject({ kind: "reply", inboundId: inbound.id, body: "answer" });
    // The Sent copy, as the mailbox sync would import it.
    ledger.mailboxes.put(
      mailboxReplyMessage(inbound, "me@example.com", "answer", { messageId: row.messageId! }),
    );
    await syncSmartleadMailboxes(true);
    expect(ledger.outboundSends.get(key)?.status).toBe("confirmed");
    const replay = await sendMailboxReply(inbound.id, "answer", "send-reconcile");
    expect(replay.messageId).toBe(row.messageId);
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
  });
  it("derives the Message-ID from the request key and stores the full reply at claim", async () => {
    const inbound = await put();
    const message = await sendMailboxReply(inbound.id, "Full answer.", "request-mid");
    const key = replySendKey("request-mid");
    expect(message.messageId).toBe(outboundMessageId(key, "me@example.com"));
    const wire = await simpleParser(mocks.smtp.sendMail.mock.calls[0]![0].raw as Buffer);
    expect(wire.messageId).toBe(message.messageId);
    expect(ledger.outboundSends.get(key)).toMatchObject({
      kind: "reply",
      status: "submitted",
      transport: "smtp",
      recipient: "prospect@example.org",
      subject: "Re: Hello",
      body: "Full answer.",
      inboundId: inbound.id,
      threadKey: inbound.threadKey,
      inReplyTo: inbound.messageId,
      references: [inbound.messageId],
      dateHeader: message.at,
      sentEvidence: true, // smtp.gmail.com files its own Sent copy
    });
  });
  it("refuses the same request id with another body, writing nothing", async () => {
    const inbound = await put();
    await sendMailboxReply(inbound.id, "first", "request-body");
    await expect(sendMailboxReply(inbound.id, "second", "request-body")).rejects.toThrow(
      /does not match/,
    );
    expect(ledger.outboundSends.get(replySendKey("request-body"))?.body).toBe("first");
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
  });
  it("a refused click (another reply still unconfirmed) writes no row", async () => {
    const inbound = await put();
    mocks.smtp.sendMail.mockRejectedValueOnce(new Error("connection lost after DATA"));
    await expect(sendMailboxReply(inbound.id, "answer", "request-a")).rejects.toThrow(/unknown/);
    await expect(sendMailboxReply(inbound.id, "answer", "request-b")).rejects.toThrow(
      /still being reconciled/,
    );
    expect(ledger.outboundSends.get(replySendKey("request-b"))).toBeNull();
  });
  it("a definite failure frees the inbound for a new request", async () => {
    const inbound = await put();
    mocks.smtp.verify.mockRejectedValueOnce(new Error("bad password"));
    await expect(sendMailboxReply(inbound.id, "answer", "request-fail")).rejects.toThrow(
      /not sent/,
    );
    await expect(sendMailboxReply(inbound.id, "answer", "request-fail")).rejects.toThrow(
      /Previous send failed/,
    );
    await sendMailboxReply(inbound.id, "answer", "request-next");
    expect(ledger.outboundSends.get(replySendKey("request-next"))?.status).toBe("submitted");
  });
  it("settles a reply whose process died mid-send, then refuses until it is reconciled", async () => {
    const inbound = await put();
    const key = replySendKey("request-dead");
    ledger.outboundSends.claimReply({
      key,
      identityId,
      transport: "smtp",
      recipient: "prospect@example.org",
      subject: "Re: Hello",
      body: "answer",
      messageId: outboundMessageId(key, "me@example.com"),
      sentEvidence: true,
      inboundId: inbound.id,
      threadKey: inbound.threadKey,
      inReplyTo: inbound.messageId!,
      references: [inbound.messageId!],
      dateHeader: "2026-09-30T10:00:00.000Z",
      now: new Date(Date.now() - 10 * 60_000),
    });
    await expect(sendMailboxReply(inbound.id, "answer", "request-live")).rejects.toThrow(
      /still being reconciled/,
    );
    expect(ledger.outboundSends.get(key)?.status).toBe("uncertain");
    expect(mocks.smtp.sendMail).not.toHaveBeenCalled();
  });
  it("keeps failed sends out of sent history and rejects removed identities", async () => {
    const inbound = await put();
    mocks.smtp.verify.mockRejectedValue(new Error("bad password"));
    await expect(sendMailboxReply(inbound.id, "answer", "failed-request")).rejects.toThrow(
      /not sent/,
    );
    expect(ledger.outboundSends.get(replySendKey("failed-request"))?.status).toBe("failed");
    expect(ledger.mailboxes.thread(inbound.threadKey)).toHaveLength(1);
    mocks.identities = [];
    await expect(sendMailboxReply(inbound.id, "answer", "removed-request")).rejects.toThrow(
      /removed/,
    );
  });
});
