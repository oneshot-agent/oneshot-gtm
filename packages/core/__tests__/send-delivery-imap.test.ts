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
  DELIVERY_FINAL_AFTER_MS,
  PermanentDeliveryError,
  TransientDeliveryError,
  UNCERTAIN_SETTLE_MS,
  imapMessageIdReader,
  imapSentReader,
  runDeliveryChecks,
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

    // Provider-API Smartlead identities settle missing-credential Sent checks as permanent (skipped).
    const apiIdentity: EmailIdentity = { ...identity, sendVia: "provider" };
    mocks.mailboxConnection.mockRejectedValueOnce(missingErr);
    await expect(
      imapSentReader({
        identity: apiIdentity,
        recipient: "a@example.org",
        afterIso: "2026-10-01T09:58:00.000Z",
        beforeIso: "2026-10-01T10:30:00.000Z",
      }),
    ).rejects.toBeInstanceOf(PermanentDeliveryError);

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

  it("refills past a full window of missing-credential SMTP rows so healthy mailboxes still settle", async () => {
    const t0 = Date.parse("2026-10-01T10:00:00.000Z");
    const blockedA: EmailIdentity = { ...identity };
    const blockedB: EmailIdentity = {
      id: "smartlead:blocked-b@mail.example",
      provider: "smartlead",
      address: "blocked-b@mail.example",
      maxPerDay: null,
      warmup: null,
      sendVia: "smtp",
    };
    const healthySmtp: EmailIdentity = {
      id: "smartlead:healthy@mail.example",
      provider: "smartlead",
      address: "healthy@mail.example",
      maxPerDay: null,
      warmup: null,
      sendVia: "smtp",
    };
    const ledger = new Ledger(":memory:");
    try {
      // Fill more than limit * 4 (limit = 2 -> window 8) with older missing-credential rows.
      for (let i = 0; i < 12; i++) {
        const sender = i < 10 ? blockedA : blockedB;
        const at = new Date(t0 + i * 1_000);
        const key = `send:blocked:${i}`;
        ledger.outboundSends.claim({
          key,
          identityId: sender.id,
          transport: "smtp",
          recipient: `p${i}@example.org`,
          subject: "Hello",
          body: "Body",
          messageId: `<blocked-${i}@mail.example>`,
          sentEvidence: true,
          now: at,
        });
        ledger.outboundSends.mark(key, "uncertain", { now: at });
      }
      // Newer uncertain + submitted rows on a healthy mailbox sit beyond the initial window.
      const healthyAt = new Date(t0 + 20_000);
      ledger.outboundSends.claim({
        key: "send:healthy:uncertain",
        identityId: healthySmtp.id,
        transport: "smtp",
        recipient: "uncertain@example.org",
        subject: "Follow up",
        body: "Body",
        messageId: "<healthy-uncertain@mail.example>",
        sentEvidence: true,
        now: healthyAt,
      });
      ledger.outboundSends.mark("send:healthy:uncertain", "uncertain", { now: healthyAt });
      ledger.outboundSends.claim({
        key: "send:healthy:submitted",
        identityId: healthySmtp.id,
        transport: "smtp",
        recipient: "confirmed@example.org",
        subject: "Hello",
        body: "Body",
        messageId: "<abc@mail.example>",
        sentEvidence: true,
        now: new Date(t0 + 21_000),
      });
      ledger.outboundSends.mark("send:healthy:submitted", "submitted", {
        now: new Date(t0 + 21_000),
      });

      mocks.mailboxConnection.mockImplementation(async (id: string) => {
        if (id === blockedA.id || id === blockedB.id) {
          throw new MailboxCredentialsMissingError(
            "Direct mailbox credentials are unavailable.",
            missingDefaults,
          );
        }
        return {
          address: healthySmtp.address!,
          imap: { host: "imap.example.com", port: 993, secure: true, user: "healthy", pass: "x" },
          smtp: { host: "smtp.example.com", port: 465, secure: true, user: "healthy", pass: "x" },
        };
      });
      mocks.search.mockImplementation(async (query: { header?: Record<string, string> }) =>
        query.header?.["message-id"] === "<abc@mail.example>" ? [7] : [],
      );

      const out = await runOutboundConfirmations({
        outbound: ledger.outboundSends,
        delivery: ledger.sendDelivery,
        nowMs: t0 + UNCERTAIN_SETTLE_MS + 60_000,
        limit: 2,
        readers: { smtp: imapMessageIdReader, gmail: vi.fn(async () => []) },
        identities: [blockedA, blockedB, healthySmtp],
      });

      // Each blocked mailbox was probed once (unchanged), yet both healthy rows still settled.
      expect(mocks.mailboxConnection.mock.calls.filter(([id]) => id === blockedA.id)).toHaveLength(
        1,
      );
      expect(mocks.mailboxConnection.mock.calls.filter(([id]) => id === blockedB.id)).toHaveLength(
        1,
      );
      expect(out.find((r) => r.key === "send:healthy:uncertain")?.after).toBe("failed");
      expect(out.find((r) => r.key === "send:healthy:submitted")?.after).toBe("confirmed");
      expect(ledger.outboundSends.get("send:healthy:uncertain")?.status).toBe("failed");
      expect(ledger.outboundSends.get("send:healthy:submitted")?.status).toBe("confirmed");
      expect(ledger.outboundSends.get("send:blocked:0")?.status).toBe("uncertain");
    } finally {
      ledger.close();
    }
  });

  it("keeps SMTP confirmations retryable when the identity later switches to provider mode without credentials", async () => {
    const t0 = Date.parse("2026-10-01T10:00:00.000Z");
    const providerModeIdentity: EmailIdentity = { ...identity, sendVia: "provider" };
    const ledger = new Ledger(":memory:");
    try {
      ledger.outboundSends.claim({
        key: "send:smtp-switched-provider",
        identityId: identity.id,
        transport: "smtp",
        recipient: "a@example.org",
        subject: "Hello",
        body: "Body",
        messageId: "<abc@mail.example>",
        sentEvidence: true,
        now: new Date(t0),
      });
      ledger.outboundSends.mark("send:smtp-switched-provider", "uncertain", { now: new Date(t0) });

      mocks.mailboxConnection.mockRejectedValueOnce(
        new MailboxCredentialsMissingError(
          "Direct mailbox credentials are unavailable.",
          missingDefaults,
        ),
      );
      const readers = { smtp: imapMessageIdReader, gmail: vi.fn(async () => []) };
      const whileMissing = await runOutboundConfirmations({
        outbound: ledger.outboundSends,
        delivery: ledger.sendDelivery,
        nowMs: t0 + UNCERTAIN_SETTLE_MS + 60_000,
        readers,
        identities: [providerModeIdentity],
      });
      expect(whileMissing[0]).toMatchObject({
        key: "send:smtp-switched-provider",
        before: "uncertain",
        after: "unchanged",
      });
      expect(ledger.outboundSends.get("send:smtp-switched-provider")?.status).toBe("uncertain");

      // Once credentials are restored, the next sweep still selects and confirms it.
      const recovered = await runOutboundConfirmations({
        outbound: ledger.outboundSends,
        delivery: ledger.sendDelivery,
        nowMs: t0 + UNCERTAIN_SETTLE_MS + 120_000,
        readers,
        identities: [providerModeIdentity],
      });
      expect(recovered[0]).toMatchObject({
        key: "send:smtp-switched-provider",
        before: "uncertain",
        after: "confirmed",
        observed: 1,
      });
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

  it("refunds the read budget for provider-mode credential skips so healthy mailboxes behind them are checked", async () => {
    const t0 = Date.parse("2026-10-01T10:00:00.000Z");
    const slApi: EmailIdentity = {
      id: "smartlead:api@mail.example",
      provider: "smartlead",
      address: "api@mail.example",
      maxPerDay: null,
      warmup: null,
      sendVia: "provider",
    };
    const gmailId: EmailIdentity = {
      id: "gmail:founder@mail.example",
      provider: "gmail",
      address: "founder@mail.example",
      maxPerDay: null,
      warmup: null,
    };
    const ledger = new Ledger(":memory:");
    try {
      const db = (ledger as unknown as { db: Database }).db;
      const insertReceipt = (
        provider: "smartlead" | "gmail",
        senderIdentity: string,
        recipient: string,
        atIso: string,
      ) => {
        const prospectId = ledger.upsertProspect({ email: recipient });
        const receiptId = ledger.recordReceipt({
          playName: "show-hn",
          callType: "email.send",
          senderIdentity,
          signedReceipt: { provider, to: recipient, subject: "Hello" },
        });
        const sqliteAt = atIso.slice(0, 19).replace("T", " ");
        db.prepare("UPDATE receipts SET created_at = ? WHERE id = ?").run(sqliteAt, receiptId);
        ledger.recordSequenceEvent({
          prospectId,
          playName: "show-hn",
          stepIndex: 0,
          channel: "email",
          status: "sent",
          receiptId,
          metadata: { subject: "Hello" },
        });
        return receiptId;
      };
      const sl1 = insertReceipt(
        "smartlead",
        slApi.id,
        "p1@example.org",
        "2026-10-01T10:00:00.000Z",
      );
      const sl2 = insertReceipt(
        "smartlead",
        slApi.id,
        "p2@example.org",
        "2026-10-01T10:01:00.000Z",
      );
      const gm1 = insertReceipt("gmail", gmailId.id, "p3@example.org", "2026-10-01T10:02:00.000Z");

      mocks.mailboxConnection.mockRejectedValue(
        new MailboxCredentialsMissingError(
          "Direct mailbox credentials are unavailable.",
          missingDefaults,
        ),
      );
      const gmailReader = vi.fn(async () => [
        { messageId: "<gm1@mail.example>", date: "2026-10-01T10:02:10.000Z", subject: "Hello" },
      ]);

      const first = await runDeliveryChecks({
        store: ledger.sendDelivery,
        nowMs: t0 + DELIVERY_FINAL_AFTER_MS + 5 * 60_000,
        limit: 2,
        readers: { smartlead: imapSentReader, gmail: gmailReader },
        identities: [slApi, gmailId],
      });
      expect(first.skipped).toBe(2);
      expect(first.ok).toBe(1);
      expect(first.results.map((r) => [r.candidate.receiptId, r.outcome])).toEqual([
        [sl1, "skipped"],
        [sl2, "skipped"],
        [gm1, "ok"],
      ]);
      expect(gmailReader).toHaveBeenCalledTimes(1);

      // Repeating with includeChecked: true still reaches the Gmail receipt past the skipped slots.
      const recheck = await runDeliveryChecks({
        store: ledger.sendDelivery,
        nowMs: t0 + DELIVERY_FINAL_AFTER_MS + 6 * 60_000,
        limit: 2,
        includeChecked: true,
        readers: { smartlead: imapSentReader, gmail: gmailReader },
        identities: [slApi, gmailId],
      });
      expect(recheck.skipped).toBe(2);
      expect(recheck.ok).toBe(1);
      expect(gmailReader).toHaveBeenCalledTimes(2);
    } finally {
      ledger.close();
    }
  });
});
