import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simpleParser } from "mailparser";
import { Ledger } from "../src/ledger.ts";
import type { EmailIdentity } from "../src/types.ts";

// Keyed sends through a Smartlead mailbox's own SMTP (`sendVia: "smtp"`), on a
// real ledger: the semantic key is claimed in outbound_sends before SMTP runs,
// the Message-ID is derived from the key, and the outcome decides whether the
// contact touch is kept and whether the next attempt may send.

const mocks = vi.hoisted(() => ({
  identities: [] as EmailIdentity[],
  creds: true as boolean | "missing",
  missingIds: new Set<string>(),
  connectionGate: null as null | (() => Promise<"ok" | "missing" | "lookup_error">),
  smtp: { verify: vi.fn(), sendMail: vi.fn(), close: vi.fn() },
  fetch: vi.fn(),
}));
let ledger: Ledger;

vi.mock("../src/config.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/config.ts")>("../src/config.ts");
  return {
    ...actual,
    loadConfig: () => ({
      ...actual.loadConfig(),
      founderName: "Jane Doe",
      emailIdentities: mocks.identities,
    }),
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
    hasMailboxConnectionOverride: () => false,
    mailboxConnection: async (id: string) => {
      const identity = mocks.identities.find((i) => i.id === id);
      const gated = mocks.connectionGate ? await mocks.connectionGate() : "ok";
      if (gated === "lookup_error") {
        throw new actual.MailboxLookupError("Smartlead connection lookup failed (HTTP 503).");
      }
      if (
        identity?.address &&
        (gated === "missing" || mocks.creds === "missing" || mocks.missingIds.has(id))
      ) {
        throw new actual.MailboxCredentialsMissingError(
          "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
          {
            imap: { host: "imap.gmail.com", port: 993, secure: true, user: identity.address },
            smtp: { host: "smtp.gmail.com", port: 587, secure: false, user: identity.address },
          },
        );
      }
      if (!identity?.address || !mocks.creds) {
        throw new Error(
          "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
        );
      }
      const box = { user: identity.address, pass: "secret", secure: true, port: 465 };
      // smtp.gmail.com: the server files its own Sent copy, so no IMAP append runs.
      return {
        address: identity.address,
        imap: { ...box, host: "imap.gmail.com", port: 993 },
        smtp: { ...box, host: "smtp.gmail.com" },
      };
    },
  };
});
vi.mock("nodemailer", async (original) => {
  const actual = await original<typeof import("nodemailer")>();
  return {
    default: {
      createTransport: (options: { streamTransport?: boolean }) =>
        options.streamTransport ? actual.default.createTransport(options) : mocks.smtp,
    },
  };
});

const { sendEmail, replyEmail, outboundSendKey, contentSendKey, UncertainSendError } =
  await import("../src/oneshot.ts");
const { outboundMessageId, STALE_PENDING_MS } = await import("../src/ledger-outbound.ts");
const { parseMailboxMessage } = await import("../src/mailbox.ts");
const { currentWorkspaceName } = await import("../src/shared-db.ts");
const { isSendDeferred, isCredentialsMissingDeferred } = await import("../src/send-routing.ts");
const { getSharedDb } = await import("../src/shared-db.ts");

const SMTP_ID: EmailIdentity = {
  id: "smartlead:jane@mail.example.com",
  provider: "smartlead",
  address: "jane@mail.example.com",
  maxPerDay: 50,
  warmup: null,
  sendVia: "smtp",
};

const ctx = { playName: "test-play" };
let to = "";
let n = 0;

beforeEach(() => {
  ledger = new Ledger(":memory:");
  mocks.identities = [SMTP_ID];
  mocks.creds = true;
  mocks.connectionGate = null;
  vi.clearAllMocks();
  mocks.smtp.verify.mockResolvedValue(true);
  mocks.smtp.sendMail.mockResolvedValue({ accepted: ["x"] });
  mocks.fetch.mockReset();
  vi.stubGlobal("fetch", mocks.fetch);
  // A fresh recipient per test: contact touches live in the shared DB.
  to = `prospect-${Date.now()}-${n++}@example.org`;
});
afterEach(() => {
  ledger.close();
  vi.unstubAllGlobals();
});

function keyFor(step: number | string = 0) {
  return outboundSendKey({ play: "test-play", who: to, step });
}

async function sentMessageId(call = 0): Promise<string | undefined> {
  const raw = (mocks.smtp.sendMail.mock.calls[call]![0] as { raw: Buffer }).raw;
  return (await simpleParser(raw)).messageId;
}

describe("semantic keys", () => {
  it("are stable across a re-draft, unlike the content fallback", () => {
    const a = { to, subject: "first draft", body: "one" };
    const b = { to, subject: "rewritten", body: "two" };
    expect(outboundSendKey({ play: "p", who: to, step: 0 })).toBe(
      outboundSendKey({ play: "p", who: to.toUpperCase(), step: 0 }),
    );
    expect(outboundSendKey({ play: "p", who: to, step: 0 })).not.toBe(
      outboundSendKey({ play: "p", who: to, step: 1 }),
    );
    expect(contentSendKey(SMTP_ID.id, a)).not.toBe(contentSendKey(SMTP_ID.id, b));
  });

  it("derive a deterministic Message-ID at the sender's domain", () => {
    const id = outboundMessageId("k", "jane@mail.example.com");
    expect(id).toMatch(/^<[0-9a-f]{32}@mail\.example\.com>$/);
    expect(outboundMessageId("k", "jane@mail.example.com")).toBe(id);
    expect(outboundMessageId("other", "jane@mail.example.com")).not.toBe(id);
  });

  it("an unknown outcome defers instead of failing the caller", () => {
    expect(isSendDeferred(new UncertainSendError("x"))).toBe(true);
  });
});

describe("sendVia smtp", () => {
  it("sends through the mailbox's SMTP under the key's Message-ID, never the Smartlead API", async () => {
    const key = keyFor();
    const out = await sendEmail({ to, subject: "hi", body: "hello", idempotencyKey: key }, ctx);
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).not.toHaveBeenCalled();
    const expected = outboundMessageId(key, SMTP_ID.address!);
    expect(await sentMessageId()).toBe(expected);
    expect(out.result.request_id).toBe(expected);
    const row = ledger.outboundSends.get(key)!;
    expect(row).toMatchObject({
      status: "submitted",
      transport: "smtp",
      messageId: expected,
      receiptId: out.receiptId,
      attempts: 1,
      // smtp.gmail.com files its own Sent copy.
      sentEvidence: true,
    });
    expect(getSharedDb().touchesFor(to)[0]?.status).toBe("sent");
  });

  it("replays a re-drafted email under the same key instead of sending it again", async () => {
    const key = keyFor();
    const first = await sendEmail({ to, subject: "v1", body: "one", idempotencyKey: key }, ctx);
    const again = await sendEmail(
      { to, subject: "v2 rewritten", body: "two", idempotencyKey: key },
      ctx,
    );
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
    expect(again.receiptId).toBe(first.receiptId);
    expect(again.result.request_id).toBe(first.result.request_id);
  });

  it("keeps the touch and blocks the next attempt when the outcome is unknown", async () => {
    const key = keyFor();
    // Dropped after DATA: no SMTP response code.
    mocks.smtp.sendMail.mockRejectedValueOnce(Object.assign(new Error("socket hang up")));
    const err = await sendEmail({ to, subject: "s", body: "b", idempotencyKey: key }, ctx).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UncertainSendError);
    expect(ledger.outboundSends.get(key)?.status).toBe("uncertain");
    expect(getSharedDb().touchesFor(to)[0]?.status).toBe("sent");

    await expect(
      sendEmail({ to, subject: "s", body: "b", idempotencyKey: key }, ctx),
    ).rejects.toBeInstanceOf(UncertainSendError);
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
  });

  it("releases the touch on a definite rejection and retries under the same Message-ID", async () => {
    const key = keyFor();
    mocks.smtp.sendMail.mockRejectedValueOnce(
      Object.assign(new Error("550 mailbox unavailable"), { responseCode: 550 }),
    );
    await expect(
      sendEmail({ to, subject: "s", body: "b", idempotencyKey: key }, ctx),
    ).rejects.toThrow(/rejected/);
    expect(ledger.outboundSends.get(key)?.status).toBe("failed");
    expect(
      getSharedDb()
        .touchesFor(to)
        .filter((t) => t.status === "sent"),
    ).toHaveLength(0);

    await sendEmail({ to, subject: "s", body: "b", idempotencyKey: key }, ctx);
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(2);
    expect(await sentMessageId(0)).toBe(await sentMessageId(1));
    expect(ledger.outboundSends.get(key)).toMatchObject({ status: "submitted", attempts: 2 });
  });

  it("treats a connect or auth failure as definite: nothing was submitted", async () => {
    const key = keyFor();
    mocks.smtp.verify.mockRejectedValueOnce(new Error("Invalid login"));
    await expect(
      sendEmail({ to, subject: "s", body: "b", idempotencyKey: key }, ctx),
    ).rejects.toThrow();
    expect(mocks.smtp.sendMail).not.toHaveBeenCalled();
    expect(ledger.outboundSends.get(key)?.status).toBe("failed");
  });

  it("fails closed without mailbox credentials: no fallback to the Smartlead API", async () => {
    mocks.creds = false;
    const key = keyFor();
    await expect(
      sendEmail({ to, subject: "s", body: "b", idempotencyKey: key }, ctx),
    ).rejects.toThrow(/credentials are unavailable/);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.smtp.sendMail).not.toHaveBeenCalled();
    // Nothing was attempted, so nothing was claimed, and the touch is released.
    expect(ledger.outboundSends.get(key)).toBeNull();
    expect(
      getSharedDb()
        .touchesFor(to)
        .filter((t) => t.status === "sent"),
    ).toHaveLength(0);
  });

  it("falls back to a content key when the caller passes none", async () => {
    await sendEmail({ to, subject: "s", body: "b" }, ctx);
    const key = contentSendKey(SMTP_ID.id, { to, subject: "s", body: "b" });
    expect(ledger.outboundSends.get(key)?.status).toBe("submitted");
  });
});

describe("sendVia smtp: a follow-up into the first email's thread", () => {
  const INTRO_ID = "<intro-0001@mail.example.com>";

  async function sentMime(call = 0) {
    const raw = (mocks.smtp.sendMail.mock.calls[call]![0] as { raw: Buffer }).raw;
    return simpleParser(raw);
  }

  it("sets In-Reply-To and References to the first email's Message-ID and records them", async () => {
    const key = keyFor(1);
    const out = await sendEmail(
      {
        to,
        subject: "Re: alpha pipeline",
        body: "one more thing",
        idempotencyKey: key,
        thread: { identityId: SMTP_ID.id, inReplyTo: INTRO_ID, references: [INTRO_ID] },
      },
      ctx,
    );
    const mime = await sentMime();
    expect(mime.inReplyTo).toBe(INTRO_ID);
    expect(mime.references).toBe(INTRO_ID);
    expect(mime.subject).toBe("Re: alpha pipeline");
    // Its own Message-ID is still the key's.
    expect(mime.messageId).toBe(outboundMessageId(key, SMTP_ID.address!));
    expect(out.subject).toBe("Re: alpha pipeline");
    expect(ledger.outboundSends.get(key)).toMatchObject({
      status: "submitted",
      inReplyTo: INTRO_ID,
      references: [INTRO_ID],
      kind: "initial",
    });
  });

  it("a retry after a definite failure goes into the same thread", async () => {
    const key = keyFor(1);
    const thread = { identityId: SMTP_ID.id, inReplyTo: INTRO_ID };
    mocks.smtp.sendMail.mockRejectedValueOnce(
      Object.assign(new Error("451 try later"), { responseCode: 451 }),
    );
    await expect(
      sendEmail({ to, subject: "Re: alpha", body: "b", idempotencyKey: key, thread }, ctx),
    ).rejects.toThrow(/rejected/);
    await sendEmail({ to, subject: "Re: alpha", body: "b", idempotencyKey: key, thread }, ctx);
    expect((await sentMime(1)).inReplyTo).toBe(INTRO_ID);
    expect(ledger.outboundSends.get(key)).toMatchObject({ status: "submitted", attempts: 2 });
  });

  it('from a different sender: no thread headers and no "Re: " on the subject', async () => {
    const key = keyFor(1);
    const out = await sendEmail(
      {
        to,
        subject: "Re: alpha pipeline",
        body: "one more thing",
        idempotencyKey: key,
        thread: { identityId: "smartlead:beta@mail.example.com", inReplyTo: INTRO_ID },
      },
      ctx,
    );
    const mime = await sentMime();
    expect(mime.inReplyTo).toBeUndefined();
    expect(mime.references).toBeUndefined();
    expect(mime.subject).toBe("alpha pipeline");
    expect(out.subject).toBe("alpha pipeline");
    expect(ledger.outboundSends.get(key)).toMatchObject({
      subject: "alpha pipeline",
      inReplyTo: null,
      references: [],
    });
  });

  it("an SMTP thread without a Message-ID sends a new email", async () => {
    const key = keyFor(1);
    await sendEmail(
      {
        to,
        subject: "Re: alpha",
        body: "b",
        idempotencyKey: key,
        thread: { identityId: SMTP_ID.id, oneshotEmailId: "em_1" },
      },
      ctx,
    );
    const mime = await sentMime();
    expect(mime.inReplyTo).toBeUndefined();
    expect(mime.subject).toBe("alpha");
  });
});

describe("a follow-up that only goes out in the first email's thread (requireThread)", () => {
  const INTRO_ID = "<intro-0001@mail.example.com>";
  const followUp = (thread: { identityId: string; inReplyTo: string }, key: string) => ({
    to,
    subject: "Re: alpha pipeline",
    body: "one more thing",
    idempotencyKey: key,
    thread,
    requireThread: true,
  });
  /** Nothing went out, was claimed, or counts as a touch. */
  function expectNothingSent(key: string): void {
    expect(mocks.smtp.sendMail).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(ledger.outboundSends.get(key)).toBeNull();
    expect(
      getSharedDb()
        .touchesFor(to)
        .filter((t) => t.status === "sent"),
    ).toHaveLength(0);
  }

  it("direct SMTP from the sender that sent it: threads as before", async () => {
    const key = keyFor(1);
    const out = await sendEmail(
      followUp({ identityId: SMTP_ID.id, inReplyTo: INTRO_ID }, key),
      ctx,
    );
    const raw = (mocks.smtp.sendMail.mock.calls[0]![0] as { raw: Buffer }).raw;
    expect((await simpleParser(raw)).inReplyTo).toBe(INTRO_ID);
    expect(out.subject).toBe("Re: alpha pipeline");
    expect(ledger.outboundSends.get(key)).toMatchObject({
      status: "submitted",
      inReplyTo: INTRO_ID,
    });
  });

  it.each([null, "<other-intro@mail.example.com>"])(
    "refuses exact resend headers %s that conflict with the required thread",
    async (inReplyTo) => {
      const key = keyFor(1);
      mocks.smtp.sendMail.mockRejectedValueOnce(new Error("socket hang up"));
      await expect(
        sendEmail(
          {
            to,
            subject: "alpha pipeline",
            body: "b",
            idempotencyKey: key,
            ...(inReplyTo ? { thread: { identityId: SMTP_ID.id, inReplyTo } } : {}),
          },
          ctx,
        ),
      ).rejects.toBeInstanceOf(UncertainSendError);
      ledger.outboundSends.mark(key, "failed");
      await expect(
        sendEmail(followUp({ identityId: SMTP_ID.id, inReplyTo: INTRO_ID }, key), ctx),
      ).rejects.toMatchObject({ name: "ThreadUnavailableError" });
      expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
      expect(ledger.outboundSends.get(key)).toMatchObject({
        status: "failed",
        exactResend: true,
        inReplyTo,
      });
    },
  );

  it.each(["submitted", "confirmed", "not_found"] as const)(
    "reconciles %s without a current sender, credentials or thread",
    async (status) => {
      const key = keyFor(1);
      const first = await sendEmail(
        followUp({ identityId: SMTP_ID.id, inReplyTo: INTRO_ID }, key),
        ctx,
      );
      ledger.outboundSends.mark(key, status);
      mocks.identities = [];
      mocks.creds = false;
      const replay = await sendEmail(
        { to, subject: "changed", body: "changed", idempotencyKey: key, requireThread: true },
        ctx,
      );
      expect(replay).toMatchObject({ receiptId: first.receiptId, subject: "Re: alpha pipeline" });
      expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
      expect(ledger.outboundSends.get(key)).toMatchObject({ status, attempts: 1 });
    },
  );

  it("recovers an accepted delivery's missing receipt and cross-workspace touch", async () => {
    const key = keyFor(1);
    ledger.outboundSends.claim({
      key,
      identityId: SMTP_ID.id,
      transport: "smtp",
      recipient: to,
      subject: "Re: alpha pipeline",
      body: "accepted body",
      messageId: "<accepted@mail.example>",
      sentEvidence: true,
      inReplyTo: INTRO_ID,
    });
    ledger.outboundSends.mark(key, "submitted");
    mocks.identities = [];
    mocks.creds = false;
    expect(getSharedDb().touchesFor(to)).toEqual([]);
    const replay = await sendEmail(
      { to, subject: "changed", body: "changed", idempotencyKey: key, requireThread: true },
      ctx,
    );
    expect(replay.subject).toBe("Re: alpha pipeline");
    expect(ledger.outboundSends.get(key)).toMatchObject({
      status: "submitted",
      receiptId: replay.receiptId,
      attempts: 1,
    });
    expect(getSharedDb().touchesFor(to)).toEqual([
      expect.objectContaining({ status: "sent", play_name: ctx.playName }),
    ]);
    expect(mocks.smtp.sendMail).not.toHaveBeenCalled();
  });

  it("an attempt the sweep gave up on is not replayed as sent: no receipt, no touch, no resend", async () => {
    const key = keyFor(1);
    mocks.smtp.sendMail.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(
      sendEmail(followUp({ identityId: SMTP_ID.id, inReplyTo: INTRO_ID }, key), ctx),
    ).rejects.toBeInstanceOf(UncertainSendError);
    ledger.outboundSends.mark(key, "not_found", { error: "outcome still unknown; not resent" });
    const receipts = ledger.listReceipts({ limit: 100 }).length;
    // The interrupted attempt keeps its own touch; the refusals add none.
    const touches = getSharedDb().touchesFor(to);
    for (const input of [
      followUp({ identityId: SMTP_ID.id, inReplyTo: INTRO_ID }, key),
      { to, subject: "changed", body: "changed", idempotencyKey: key, requireThread: true },
    ]) {
      await expect(sendEmail(input, ctx)).rejects.toBeInstanceOf(UncertainSendError);
    }
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
    expect(ledger.listReceipts({ limit: 100 })).toHaveLength(receipts);
    expect(getSharedDb().touchesFor(to)).toEqual(touches);
    expect(ledger.outboundSends.get(key)).toMatchObject({
      status: "not_found",
      receiptId: null,
      attempts: 1,
    });
  });

  it("keeps an unknown send unknown when its sender and thread disappear", async () => {
    const key = keyFor(1);
    mocks.smtp.sendMail.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(
      sendEmail(followUp({ identityId: SMTP_ID.id, inReplyTo: INTRO_ID }, key), ctx),
    ).rejects.toBeInstanceOf(UncertainSendError);
    mocks.identities = [];
    await expect(
      sendEmail({ to, subject: "s", body: "b", idempotencyKey: key, requireThread: true }, ctx),
    ).rejects.toBeInstanceOf(UncertainSendError);
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
    expect(ledger.outboundSends.get(key)?.status).toBe("uncertain");
  });

  it("a claim left pending by a dead process becomes uncertain, so the confirm sweep reaches it", async () => {
    const claimedAt = (key: string, ageMs: number) =>
      ledger.outboundSends.claim({
        key,
        identityId: SMTP_ID.id,
        transport: "smtp",
        recipient: to,
        subject: "Re: alpha pipeline",
        body: "one more thing",
        messageId: "<interrupted@mail.example>",
        sentEvidence: true,
        inReplyTo: INTRO_ID,
        now: new Date(Date.now() - ageMs),
      });
    const thread = { identityId: SMTP_ID.id, inReplyTo: INTRO_ID };
    const [stale, fresh] = [keyFor(1), keyFor(2)];
    claimedAt(stale, STALE_PENDING_MS + 1000);
    claimedAt(fresh, 1000);
    for (const key of [stale, fresh]) {
      await expect(sendEmail(followUp(thread, key), ctx)).rejects.toBeInstanceOf(
        UncertainSendError,
      );
    }
    expect(mocks.smtp.sendMail).not.toHaveBeenCalled();
    expect(ledger.outboundSends.get(stale)).toMatchObject({
      status: "uncertain",
      exactResend: true,
    });
    expect(
      ledger.outboundSends.listUnconfirmed({ minAgeMs: 0, limit: 10 }).map((r) => r.key),
    ).toEqual([stale]);
    // A live process may still be sending the fresh one.
    expect(ledger.outboundSends.get(fresh)?.status).toBe("pending");
    // The sweep finds the interrupted one in Sent: the retry records it, and sends nothing.
    ledger.outboundSends.mark(stale, "confirmed", { observed: 1 });
    const replay = await sendEmail(followUp(thread, stale), ctx);
    expect(replay.subject).toBe("Re: alpha pipeline");
    expect(mocks.smtp.sendMail).not.toHaveBeenCalled();
    expect(ledger.outboundSends.get(stale)).toMatchObject({ status: "confirmed", attempts: 1 });
  });

  it("the mailbox now sends through the Smartlead API: refused, nothing sent", async () => {
    mocks.identities = [{ ...SMTP_ID, sendVia: "provider" }];
    const key = keyFor(1);
    await expect(
      sendEmail(followUp({ identityId: SMTP_ID.id, inReplyTo: INTRO_ID }, key), ctx),
    ).rejects.toMatchObject({ name: "ThreadUnavailableError", gap: "transport" });
    expectNothingSent(key);
  });

  it("another sender is routed: refused, nothing sent", async () => {
    const key = keyFor(1);
    await expect(
      sendEmail(
        followUp({ identityId: "smartlead:beta@mail.example.com", inReplyTo: INTRO_ID }, key),
        ctx,
      ),
    ).rejects.toMatchObject({ name: "ThreadUnavailableError", gap: "sender-changed" });
    expectNothingSent(key);
  });

  it("the recipient's sender is no longer configured: refused as a thread hold, sent once it is restored", async () => {
    const key = keyFor(1);
    const thread = { identityId: SMTP_ID.id, inReplyTo: INTRO_ID };
    ledger.assignSender(to, SMTP_ID.id);
    mocks.identities = [{ ...SMTP_ID, id: "smartlead:beta@mail.example.com" }];
    await expect(sendEmail(followUp(thread, key), ctx)).rejects.toMatchObject({
      name: "ThreadUnavailableError",
      gap: "sender-changed",
    });
    expectNothingSent(key);

    mocks.identities = [SMTP_ID];
    await sendEmail(followUp(thread, key), ctx);
    const raw = (mocks.smtp.sendMail.mock.calls[0]![0] as { raw: Buffer }).raw;
    expect((await simpleParser(raw)).inReplyTo).toBe(INTRO_ID);
    expect(ledger.outboundSends.get(key)).toMatchObject({ status: "submitted", attempts: 1 });
  });

  it("no thread at all: refused, nothing sent", async () => {
    const key = keyFor(1);
    await expect(
      sendEmail({ to, subject: "s", body: "b", idempotencyKey: key, requireThread: true }, ctx),
    ).rejects.toMatchObject({ name: "ThreadUnavailableError" });
    expectNothingSent(key);
  });

  it("the refusal frees the send for when the thread is back", async () => {
    const key = keyFor(1);
    const thread = { identityId: SMTP_ID.id, inReplyTo: INTRO_ID };
    mocks.identities = [{ ...SMTP_ID, sendVia: "provider" }];
    await expect(sendEmail(followUp(thread, key), ctx)).rejects.toMatchObject({
      name: "ThreadUnavailableError",
    });
    mocks.identities = [SMTP_ID];
    await sendEmail(followUp(thread, key), ctx);
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
    expect(ledger.outboundSends.get(key)).toMatchObject({ status: "submitted", attempts: 1 });
  });
});

describe("sendVia provider (the default)", () => {
  it("still sends through the Smartlead API, unkeyed", async () => {
    const prior = process.env["SMARTLEAD_API_KEY"];
    process.env["SMARTLEAD_API_KEY"] = "sl-test-key";
    try {
      mocks.identities = [{ ...SMTP_ID, sendVia: undefined }];
      mocks.fetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { message_id: "msg_1" } }), {
          status: 200,
        }),
      );
      const key = keyFor();
      await sendEmail({ to, subject: "s", body: "b", idempotencyKey: key }, ctx);
      expect(mocks.fetch).toHaveBeenCalledTimes(1);
      expect(mocks.smtp.sendMail).not.toHaveBeenCalled();
      expect(ledger.outboundSends.get(key)).toBeNull();
    } finally {
      if (prior === undefined) delete process.env["SMARTLEAD_API_KEY"];
      else process.env["SMARTLEAD_API_KEY"] = prior;
    }
  });
});

describe("mailbox replies", () => {
  async function inbound(id: string) {
    const raw = Buffer.from(
      `From: ${to}\r\nTo: ${SMTP_ID.address}\r\nMessage-ID: <${id}@example.org>\r\nSubject: Question\r\nDate: Wed, 30 Sep 2026 10:00:00 +0000\r\n\r\nHow does it work?`,
    );
    const m = await parseMailboxMessage(
      raw,
      { identityId: SMTP_ID.id, address: SMTP_ID.address!, fallbackId: id },
      ledger,
    );
    ledger.mailboxes.put(m);
    return m;
  }
  const replyKey = (requestId: string) => `gtm:${currentWorkspaceName()}:reply:${requestId}`;

  it("records the reply in outbound_sends under its send request id", async () => {
    const m = await inbound("q1");
    const out = await replyEmail(
      {
        identityId: SMTP_ID.id,
        inboundEmailId: m.id,
        sendRequestId: "req-1",
        to,
        subject: "Question",
        body: "Like this.",
      },
      ctx,
    );
    const row = ledger.outboundSends.get(replyKey("req-1"))!;
    expect(row).toMatchObject({ status: "submitted", transport: "smtp", receiptId: out.receiptId });
    expect(row.messageId).toBe(await sentMessageId());
  });

  it("an unknown reply outcome is uncertain, with the Message-ID it went out under", async () => {
    const m = await inbound("q2");
    mocks.smtp.sendMail.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(
      replyEmail(
        {
          identityId: SMTP_ID.id,
          inboundEmailId: m.id,
          sendRequestId: "req-2",
          to,
          subject: "Question",
          body: "Like this.",
        },
        ctx,
      ),
    ).rejects.toThrow(/unknown/);
    const row = ledger.outboundSends.get(replyKey("req-2"))!;
    expect(row.status).toBe("uncertain");
    expect(row.messageId).toBe(await sentMessageId());
  });
});

describe("first-send MailboxCredentialsMissingError deferral", () => {
  it("records credentials_missing health, rolls back the fresh sender assignment, and lets a healthy mailbox send on retry", async () => {
    const SMTP_GOOD: EmailIdentity = {
      id: "smartlead:good@backup.example.com",
      provider: "smartlead",
      address: "good@backup.example.com",
      maxPerDay: 20,
      warmup: null,
      sendVia: "smtp",
    };
    // SMTP_ID has higher remaining capacity (50 > 20) so the first pick selects it before sync.
    mocks.identities = [SMTP_ID, SMTP_GOOD];
    mocks.missingIds.add(SMTP_ID.id);
    const key = keyFor();
    try {
      let caught: unknown;
      try {
        await sendEmail({ to, subject: "hi", body: "hello", idempotencyKey: key }, ctx);
      } catch (err) {
        caught = err;
      }
      expect(isSendDeferred(caught)).toBe(true);
      expect(isCredentialsMissingDeferred(caught)).toBe(true);
      expect(ledger.outboundSends.get(key)).toBeNull();
      expect(ledger.liveSendReservations().byGroup.size).toBe(0);
      expect(ledger.getSenderAssignment(to)).toBeNull();
      expect(ledger.mailboxes.state(`health:${SMTP_ID.id}`)).toMatchObject({
        identityId: SMTP_ID.id,
        status: "credentials_missing",
      });

      // Now that SMTP_ID is marked credentials_missing and the prospect was never pinned to it,
      // the next send routes to the healthy mailbox and succeeds.
      await sendEmail({ to, subject: "hi", body: "hello", idempotencyKey: key }, ctx);
      expect(ledger.getSenderAssignment(to)).toBe(SMTP_GOOD.id);
      expect(ledger.outboundSends.get(key)).toMatchObject({
        identityId: SMTP_GOOD.id,
        status: "submitted",
      });
    } finally {
      mocks.missingIds.clear();
    }
  });

  // Two first sends to one never-contacted prospect, each held at its credential
  // lookup: the await between sender selection and the outbound_sends claim.
  function heldFirstSends() {
    const gates: Array<(verdict: "ok" | "missing" | "lookup_error") => void> = [];
    mocks.connectionGate = () => new Promise((resolve) => gates.push(resolve));
    const start = (step: string, extra?: { requireThread?: boolean }) =>
      sendEmail(
        { to, subject: "hi", body: "hello", idempotencyKey: keyFor(step), ...extra },
        ctx,
      ).then(
        () => null,
        (err: unknown) => err,
      );
    return { gates, start };
  }

  it("keeps the pin a concurrent first send resolved through when the send that created it defers", async () => {
    const { gates, start } = heldFirstSends();
    const creator = start("a");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    const reuser = start("b");
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(ledger.getSenderAssignment(to)).toBe(SMTP_ID.id);

    // The creator finds no credentials; they are saved before the reuser's lookup returns.
    gates[0]!("missing");
    expect(isCredentialsMissingDeferred(await creator)).toBe(true);
    expect(ledger.outboundSends.get(keyFor("b"))).toBeNull();
    expect(ledger.getSenderAssignment(to)).toBe(SMTP_ID.id);

    gates[1]!("ok");
    expect(await reuser).toBeNull();
    expect(ledger.outboundSends.get(keyFor("b"))).toMatchObject({
      identityId: SMTP_ID.id,
      status: "submitted",
    });
    expect(ledger.getSenderAssignment(to)).toBe(SMTP_ID.id);
  });

  it("rolls the pin back once the last of two concurrent first sends has deferred", async () => {
    const { gates, start } = heldFirstSends();
    const creator = start("a");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    const reuser = start("b");
    await vi.waitFor(() => expect(gates).toHaveLength(2));

    gates[0]!("missing");
    expect(isCredentialsMissingDeferred(await creator)).toBe(true);
    expect(ledger.getSenderAssignment(to)).toBe(SMTP_ID.id);
    gates[1]!("missing");
    expect(isCredentialsMissingDeferred(await reuser)).toBe(true);
    expect(ledger.getSenderAssignment(to)).toBeNull();
  });

  it("does not settle an unsettled pin when a concurrent send fails pre-attempt with MailboxLookupError or ThreadUnavailableError", async () => {
    const { gates, start } = heldFirstSends();
    const creator = start("creator");
    await vi.waitFor(() => expect(gates).toHaveLength(1));

    // Concurrent send fails pre-attempt at threadForSender (ThreadUnavailableError) before any lookup.
    const threadedErr = await start("threaded", { requireThread: true });
    expect((threadedErr as Error)?.name).toBe("ThreadUnavailableError");
    expect(ledger.getSenderAssignment(to)).toBe(SMTP_ID.id);

    // Another concurrent send reaches mailboxConnection and fails with MailboxLookupError.
    const { MailboxLookupError } = await import("../src/mailbox-config.ts");
    const lookupReuser = start("lookup");
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]!("lookup_error");
    expect(await lookupReuser).toBeInstanceOf(MailboxLookupError);
    expect(ledger.getSenderAssignment(to)).toBe(SMTP_ID.id);

    // Creator now defers on credentials_missing: neither pre-attempt error settled the pin, so it rolls back.
    gates[0]!("missing");
    expect(isCredentialsMissingDeferred(await creator)).toBe(true);
    expect(ledger.getSenderAssignment(to)).toBeNull();
  });

  it("settles an unsettled pin once a concurrent send actually attempts provider delivery even if SMTP rejects", async () => {
    const { gates, start } = heldFirstSends();
    const creator = start("creator-attempt");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    const reuser = start("reuser-attempt");
    await vi.waitFor(() => expect(gates).toHaveLength(2));

    mocks.smtp.sendMail.mockRejectedValueOnce(
      Object.assign(new Error("550 rejected"), { responseCode: 550 }),
    );
    gates[1]!("ok");
    expect(await reuser).toBeInstanceOf(Error);
    expect(ledger.getSenderAssignment(to)).toBe(SMTP_ID.id);

    // Provider delivery was attempted, so the pin is now settled and survives the creator's deferral.
    gates[0]!("missing");
    expect(isCredentialsMissingDeferred(await creator)).toBe(true);
    expect(ledger.getSenderAssignment(to)).toBe(SMTP_ID.id);
  });

  it("counts first-send holds in the ledger file, so another process's reuse blocks the rollback", () => {
    const file = join(mkdtempSync(join(tmpdir(), "pin-holds-")), "ledger.db");
    const one = new Ledger(file);
    const two = new Ledger(file);
    try {
      expect(one.assignSender(to, SMTP_ID.id, { firstSendHold: true })).toBe(SMTP_ID.id);
      expect(two.joinSenderAssignment(to)).toEqual({ identityId: SMTP_ID.id, held: true });
      expect(one.clearSenderAssignment(to, SMTP_ID.id)).toBe(false);
      expect(two.getSenderAssignment(to)).toBe(SMTP_ID.id);
      // The picker's raced re-read joins and releases inside its capacity lock.
      expect(one.withSendCapacityLock(() => one.joinSenderAssignment(to))).toMatchObject({
        held: true,
      });
      expect(one.withSendCapacityLock(() => one.clearSenderAssignment(to, SMTP_ID.id))).toBe(false);
      expect(two.clearSenderAssignment(to, SMTP_ID.id)).toBe(true);
      expect(one.getSenderAssignment(to)).toBeNull();

      // A settled pin is never rolled back, and reusing it takes no hold.
      one.assignSender(to, SMTP_ID.id, { firstSendHold: true });
      two.settleSenderAssignment(to);
      expect(one.joinSenderAssignment(to)).toEqual({ identityId: SMTP_ID.id, held: false });
      expect(one.clearSenderAssignment(to, SMTP_ID.id)).toBe(false);
      expect(two.getSenderAssignment(to)).toBe(SMTP_ID.id);

      // Releasing the last hold while an outbound_sends row exists settles first_send_holds to NULL
      // instead of leaving 0 behind, so a later stray clear cannot delete the pin.
      const guarded = "guarded@target.example";
      one.assignSender(guarded, SMTP_ID.id, { firstSendHold: true });
      one.outboundSends.claim({
        key: "guarded-send",
        identityId: SMTP_ID.id,
        transport: "smtp",
        recipient: guarded,
        subject: "hi",
        body: "hello",
        messageId: "<guarded@example.com>",
        sentEvidence: true,
      });
      expect(one.clearSenderAssignment(guarded, SMTP_ID.id)).toBe(false);
      one.outboundSends.mark("guarded-send", "failed", { error: "definite reject" });
      expect(one.clearSenderAssignment(guarded, SMTP_ID.id)).toBe(false);
      expect(one.getSenderAssignment(guarded)).toBe(SMTP_ID.id);
    } finally {
      one.close();
      two.close();
    }
  });

  it("preserves an existing sender assignment when a previously pinned prospect defers on missing credentials", async () => {
    ledger.assignSender(to, SMTP_ID.id);
    mocks.creds = "missing";
    const key = keyFor();
    let caught: unknown;
    try {
      await sendEmail({ to, subject: "hi", body: "hello", idempotencyKey: key }, ctx);
    } catch (err) {
      caught = err;
    }
    expect(isCredentialsMissingDeferred(caught)).toBe(true);
    expect(ledger.getSenderAssignment(to)).toBe(SMTP_ID.id);
  });

  it("preserves the credentials_missing SendDeferredError when clearSenderAssignment throws during cleanup", async () => {
    mocks.creds = "missing";
    const key = keyFor();
    const clearSpy = vi.spyOn(ledger, "clearSenderAssignment").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY");
    });
    try {
      let caught: unknown;
      try {
        await sendEmail({ to, subject: "hi", body: "hello", idempotencyKey: key }, ctx);
      } catch (err) {
        caught = err;
      }
      expect(isCredentialsMissingDeferred(caught)).toBe(true);
    } finally {
      clearSpy.mockRestore();
    }
  });
});
