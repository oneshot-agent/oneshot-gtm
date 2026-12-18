import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";
import { Ledger } from "../src/ledger.ts";
import type { EmailIdentity } from "../src/types.ts";

// The IMAP Sent readers: read-only, and the keyed lookup searches by the
// Message-ID header rather than counting everything sent to the recipient.

const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  open: vi.fn(),
  mailboxConnection: vi.fn(),
  boxes: [] as Array<{ path: string; flags: Set<string>; specialUse?: string }>,
  fetched: [] as Array<{ uid: number; internalDate: Date; envelope: Record<string, unknown> }>,
}));
vi.mock("../src/mailbox-config.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/mailbox-config.ts")>(
    "../src/mailbox-config.ts",
  );
  return {
    ...actual,
    smartleadMailboxIdentities: () => [],
    resetMailboxConnections: vi.fn(),
    hasMailboxConnectionOverride: () => false,
    mailboxConnection: (id: string) => mocks.mailboxConnection(id),
  };
});
vi.mock("imapflow", () => ({
  ImapFlow: class {
    on() {}
    async connect() {}
    async logout() {}
    close() {}
    async list() {
      return mocks.boxes;
    }
    async mailboxOpen(path: string, opts: unknown) {
      mocks.open(path, opts);
    }
    async search(query: unknown, opts: unknown) {
      return mocks.search(query, opts);
    }
    async *fetch() {
      for (const m of mocks.fetched) yield m;
    }
  },
}));

const { MailboxCredentialsMissingError } = await import("../src/mailbox-config.ts");
const {
  CONFIRM_MIN_AGE_MS,
  PermanentDeliveryError,
  TransientDeliveryError,
  imapMessageIdReader,
  imapSentReader,
  runOutboundConfirmations,
} = await import("../src/send-delivery.ts");
const identity: EmailIdentity = {
  id: "smartlead:mira@mail.example",
  provider: "smartlead",
  address: "mira@mail.example",
  maxPerDay: null,
  warmup: null,
  sendVia: "smtp",
};
const missingDefaults = {
  imap: { host: "imap.example.com", port: 993, secure: true, user: "mira" },
  smtp: { host: "smtp.example.com", port: 465, secure: true, user: "mira" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mailboxConnection.mockResolvedValue({
    address: "mira@mail.example",
    imap: { host: "imap.example.com", port: 993, secure: true, user: "mira", pass: "x" },
    smtp: { host: "smtp.example.com", port: 465, secure: true, user: "mira", pass: "x" },
  });
  mocks.boxes = [{ path: "[Gmail]/Sent Mail", flags: new Set(), specialUse: "\\Sent" }];
  mocks.search.mockResolvedValue([7]);
  mocks.fetched = [
    {
      uid: 7,
      internalDate: new Date("2026-10-01T10:00:30.000Z"),
      envelope: { messageId: "<abc@mail.example>", subject: "Hello" },
    },
  ];
});

describe("imapMessageIdReader", () => {
  it("opens Sent read-only and searches by the Message-ID header", async () => {
    const copies = await imapMessageIdReader({
      identity,
      messageId: "<abc@mail.example>",
      afterIso: "2026-10-01T09:58:00.000Z",
    });
    expect(mocks.open).toHaveBeenCalledWith("[Gmail]/Sent Mail", { readOnly: true });
    expect(mocks.search.mock.calls[0]![0]).toMatchObject({
      header: { "message-id": "<abc@mail.example>" },
    });
    expect(copies).toEqual([
      { messageId: "<abc@mail.example>", date: "2026-10-01T10:00:30.000Z", subject: "Hello" },
    ]);
  });

  it("is permanent when the mailbox has no Sent folder", async () => {
    mocks.boxes = [{ path: "INBOX", flags: new Set(), specialUse: "\\Inbox" }];
    await expect(
      imapMessageIdReader({ identity, messageId: "<x@y>", afterIso: "2026-10-01T09:58:00.000Z" }),
    ).rejects.toBeInstanceOf(PermanentDeliveryError);
  });

  it("treats MailboxCredentialsMissingError as transient while keeping removed/unavailable identities permanent", async () => {
    const missingErr = new MailboxCredentialsMissingError(
      "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
      missingDefaults,
    );
    mocks.mailboxConnection.mockRejectedValueOnce(missingErr);
    await expect(
      imapMessageIdReader({
        identity,
        messageId: "<abc@mail.example>",
        afterIso: "2026-10-01T09:58:00.000Z",
      }),
    ).rejects.toBeInstanceOf(TransientDeliveryError);

    mocks.mailboxConnection.mockRejectedValueOnce(missingErr);
    await expect(
      imapSentReader({
        identity,
        recipient: "a@example.org",
        afterIso: "2026-10-01T09:58:00.000Z",
        beforeIso: "2026-10-01T10:30:00.000Z",
      }),
    ).rejects.toBeInstanceOf(TransientDeliveryError);

    for (const msg of [
      "This mailbox identity is no longer connected to this workspace.",
      "This mailbox is missing from this workspace's Smartlead account.",
      "Mailbox connection unavailable for removed account.",
    ]) {
      mocks.mailboxConnection.mockRejectedValueOnce(new Error(msg));
      await expect(
        imapMessageIdReader({
          identity,
          messageId: "<abc@mail.example>",
          afterIso: "2026-10-01T09:58:00.000Z",
        }),
      ).rejects.toBeInstanceOf(PermanentDeliveryError);
    }
  });

  it("leaves outbound confirmation unchanged while credentials are missing and confirms once credentials recover", async () => {
    const t0 = Date.parse("2026-10-01T10:00:00.000Z");
    const ledger = new Ledger(":memory:");
    try {
      const db = (ledger as unknown as { db: Database }).db;
      const receiptId = Number(
        db
          .query(
            `INSERT INTO receipts (play_name, call_type, cost_usd, signed_receipt, oneshot_request_id, created_at, sender_identity)
             VALUES ('test-play', 'email.send', 0, ?, 'r:missing-cred', ?, ?)`,
          )
          .run(
            JSON.stringify({
              provider: "smartlead",
              transport: "smtp",
              to: "a@example.org",
              subject: "Hello",
            }),
            new Date(t0).toISOString().replace("T", " ").slice(0, 19),
            identity.id,
          ).lastInsertRowid,
      );
      ledger.outboundSends.claim({
        key: "send:missing-cred",
        identityId: identity.id,
        transport: "smtp",
        recipient: "a@example.org",
        subject: "Hello",
        body: "Body",
        messageId: "<abc@mail.example>",
        sentEvidence: true,
        now: new Date(t0),
      });
      ledger.outboundSends.mark("send:missing-cred", "submitted", {
        receiptId,
        now: new Date(t0),
      });

      const readers = { smtp: imapMessageIdReader, gmail: vi.fn(async () => []) };
      mocks.mailboxConnection.mockRejectedValueOnce(
        new MailboxCredentialsMissingError(
          "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
          missingDefaults,
        ),
      );
      const whileMissing = await runOutboundConfirmations({
        outbound: ledger.outboundSends,
        delivery: ledger.sendDelivery,
        nowMs: t0 + CONFIRM_MIN_AGE_MS,
        readers,
        identities: [identity],
      });
      expect(whileMissing).toHaveLength(1);
      expect(whileMissing[0]).toMatchObject({
        key: "send:missing-cred",
        before: "submitted",
        after: "unchanged",
        observed: null,
      });
      expect(ledger.outboundSends.get("send:missing-cred")?.status).toBe("submitted");
      expect(
        db.query("SELECT status FROM send_delivery_checks WHERE receipt_id = ?").get(receiptId),
      ).toBeNull();

      // Once credentials are saved and resolve, the next sweep confirms the send.
      const recovered = await runOutboundConfirmations({
        outbound: ledger.outboundSends,
        delivery: ledger.sendDelivery,
        nowMs: t0 + CONFIRM_MIN_AGE_MS + 60_000,
        readers,
        identities: [identity],
      });
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({
        key: "send:missing-cred",
        before: "submitted",
        after: "confirmed",
        observed: 1,
      });
      expect(ledger.outboundSends.get("send:missing-cred")).toMatchObject({
        status: "confirmed",
        observed: 1,
      });
      expect(
        db.query("SELECT status FROM send_delivery_checks WHERE receipt_id = ?").get(receiptId),
      ).toEqual({ status: "ok" });
    } finally {
      ledger.close();
    }
  });
});

describe("imapSentReader", () => {
  it("still counts by recipient inside the window", async () => {
    const copies = await imapSentReader({
      identity,
      recipient: "a@example.org",
      afterIso: "2026-10-01T10:01:00.000Z",
      beforeIso: "2026-10-01T10:30:00.000Z",
    });
    expect(mocks.search.mock.calls[0]![0]).toMatchObject({ to: "a@example.org" });
    // The one copy is before the window.
    expect(copies).toEqual([]);
  });
});
