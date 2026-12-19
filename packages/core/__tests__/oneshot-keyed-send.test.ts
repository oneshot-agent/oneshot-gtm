import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { simpleParser } from "mailparser";
import { Ledger } from "../src/ledger.ts";
import type { EmailIdentity } from "../src/types.ts";

// Keyed sends through a Smartlead mailbox's own SMTP (`sendVia: "smtp"`), on a
// real ledger: the semantic key is claimed in outbound_sends before SMTP runs,
// the Message-ID is derived from the key, and the outcome decides whether the
// contact touch is kept and whether the next attempt may send.

const mocks = vi.hoisted(() => ({
  identities: [] as EmailIdentity[],
  creds: true,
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
vi.mock("../src/mailbox-config.ts", async (original) => ({
  ...(await original<typeof import("../src/mailbox-config.ts")>()),
  smartleadMailboxIdentities: () => mocks.identities,
  resetMailboxConnections: vi.fn(),
  mailboxConnection: async (id: string) => {
    const identity = mocks.identities.find((i) => i.id === id);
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

const { sendEmail, replyEmail, outboundSendKey, contentSendKey, UncertainSendError } =
  await import("../src/oneshot.ts");
const { outboundMessageId, STALE_PENDING_MS } = await import("../src/ledger-outbound.ts");
const { parseMailboxMessage } = await import("../src/mailbox.ts");
const { currentWorkspaceName } = await import("../src/shared-db.ts");
const { isSendDeferred } = await import("../src/send-routing.ts");
const { getSharedDb } = await import("../src/shared-db.ts");
const { withSendFence } = await import("../src/send-fence.ts");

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

  it("records the queue row whose claim the send runs under, never another ledger's", async () => {
    const ticket = { ledger: ledger.ledgerFile(), queueId: 77, marker: "claimed" };
    const send = (step: number) => () =>
      sendEmail({ to, subject: "hi", body: "hello", idempotencyKey: keyFor(step) }, ctx);
    await withSendFence(ticket, send(0), () => true);
    await withSendFence({ ...ticket, ledger: "/elsewhere/ledger.db" }, send(1), () => true);
    await send(2)();
    expect(ledger.outboundSends.get(keyFor(0))?.queueId).toBe(77);
    expect(ledger.outboundSends.get(keyFor(1))?.queueId).toBeNull();
    expect(ledger.outboundSends.get(keyFor(2))?.queueId).toBeNull();
  });

  it("a retry after a definite rejection records the row it runs under; an exact resend keeps the first", async () => {
    const ticket = (queueId: number) => ({
      ledger: ledger.ledgerFile(),
      queueId,
      marker: "m",
      revision: queueId + 100,
    });
    const send = (step: number, subject: string) => () =>
      sendEmail({ to, subject, body: "hello", idempotencyKey: keyFor(step) }, ctx);
    mocks.smtp.sendMail.mockRejectedValueOnce(
      Object.assign(new Error("550 rejected"), { responseCode: 550 }),
    );
    await expect(withSendFence(ticket(77), send(0, "first"), () => true)).rejects.toThrow(
      /rejected/,
    );
    expect(ledger.outboundSends.get(keyFor(0))).toMatchObject({
      status: "failed",
      queueId: 77,
      queueRevision: 177,
    });
    await withSendFence(ticket(78), send(0, "second"), () => true);
    expect(ledger.outboundSends.get(keyFor(0))).toMatchObject({
      status: "submitted",
      subject: "second",
      queueId: 78,
      queueRevision: 178,
    });

    mocks.smtp.sendMail.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(withSendFence(ticket(77), send(1, "first"), () => true)).rejects.toBeInstanceOf(
      UncertainSendError,
    );
    ledger.outboundSends.mark(keyFor(1), "failed", { error: "not in Sent" });
    await withSendFence(ticket(78), send(1, "second"), () => true);
    expect(ledger.outboundSends.get(keyFor(1))).toMatchObject({
      status: "submitted",
      subject: "first",
      queueId: 77,
      queueRevision: 177,
    });

    // A claim on another ledger's row names nothing in this one.
    await withSendFence({ ...ticket(77), ledger: "elsewhere" }, send(2, "third"), () => true);
    expect(ledger.outboundSends.get(keyFor(2))).toMatchObject({
      status: "submitted",
      queueId: null,
      queueRevision: null,
    });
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
    // The caller is told the first attempt's email is the one that went out.
    expect(first.resent).toBe(false);
    expect(again).toMatchObject({ resent: true, subject: "v1" });
  });

  it("refuses to replay an attempt the transport never accepted, for a sender that asks", async () => {
    const key = keyFor();
    mocks.smtp.sendMail.mockRejectedValueOnce(Object.assign(new Error("socket hang up")));
    const send = () =>
      sendEmail({ to, subject: "s", body: "b", idempotencyKey: key, acceptedOnly: true }, ctx);
    await expect(send()).rejects.toBeInstanceOf(UncertainSendError);
    // The sweep gave up without reading an outcome: terminal, and never accepted.
    ledger.outboundSends.mark(key, "not_found", { error: "outcome still unknown" });

    const err = await send().catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(UncertainSendError);
    expect((err as Error).message).toMatch(/could not be confirmed/);
    expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
    expect(ledger.outboundSends.get(key)).toMatchObject({
      status: "not_found",
      attempts: 1,
      receiptId: null,
    });
    expect(ledger.countReceipts()).toBe(0);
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

  describe("for a key the mailbox's SMTP claimed before the switch", () => {
    const first = { subject: "v1", body: "one" };
    const redraft = { subject: "v2 rewritten", body: "two" };
    let key = "";
    let apiKey: string | undefined;
    const send = (text: { subject: string; body: string }) =>
      sendEmail({ to, ...text, idempotencyKey: key, acceptedOnly: true }, ctx);
    const posted = () =>
      mocks.fetch.mock.calls.map(
        (call) => JSON.parse((call[1] as { body: string }).body) as Record<string, unknown>,
      );

    beforeEach(() => {
      apiKey = process.env["SMARTLEAD_API_KEY"];
      process.env["SMARTLEAD_API_KEY"] = "sl-test-key";
      key = keyFor();
      mocks.fetch.mockImplementation(
        async () =>
          new Response(JSON.stringify({ success: true, data: { message_id: "msg_1" } }), {
            status: 200,
          }),
      );
    });
    afterEach(() => {
      if (apiKey === undefined) delete process.env["SMARTLEAD_API_KEY"];
      else process.env["SMARTLEAD_API_KEY"] = apiKey;
    });
    const switchToProvider = () => {
      mocks.identities = [{ ...SMTP_ID, sendVia: "provider" }];
    };

    it("replays the accepted email instead of sending a second one", async () => {
      const sent = await send(first);
      switchToProvider();

      const again = await send(redraft);
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(mocks.smtp.sendMail).toHaveBeenCalledTimes(1);
      expect(again).toMatchObject({ resent: true, subject: "v1", receiptId: sent.receiptId });
      expect(ledger.outboundSends.get(key)).toMatchObject({ transport: "smtp", attempts: 1 });
    });

    it("refuses an attempt the sweep gave up on: nothing sent, nothing counted as sent", async () => {
      mocks.smtp.sendMail.mockRejectedValueOnce(new Error("socket hang up"));
      await expect(send(first)).rejects.toBeInstanceOf(UncertainSendError);
      // The mailbox could not be read: terminal, and never accepted.
      ledger.outboundSends.mark(key, "not_found", { error: "mailbox unreadable" });
      switchToProvider();

      await expect(send(redraft)).rejects.toThrow(/could not be confirmed/);
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(ledger.outboundSends.get(key)).toMatchObject({ status: "not_found", attempts: 1 });
      expect(ledger.countReceipts()).toBe(0);
    });

    it("holds an attempt whose outcome is still unknown", async () => {
      mocks.smtp.sendMail.mockRejectedValueOnce(new Error("socket hang up"));
      await expect(send(first)).rejects.toBeInstanceOf(UncertainSendError);
      switchToProvider();

      await expect(send(redraft)).rejects.toBeInstanceOf(UncertainSendError);
      expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it("resends a pending exact resend as stored, once, and settles the key", async () => {
      mocks.smtp.sendMail.mockRejectedValueOnce(new Error("socket hang up"));
      await expect(send(first)).rejects.toBeInstanceOf(UncertainSendError);
      // The sweep read Sent and found no copy: the next attempt resends the same email.
      ledger.outboundSends.mark(key, "failed", { error: "not in Sent" });
      switchToProvider();

      const out = await send(redraft);
      expect(out).toMatchObject({ resent: true, subject: "v1" });
      expect(posted()).toEqual([expect.objectContaining({ to, subject: "v1" })]);
      expect(String(posted()[0]!["body"])).toContain("one");
      expect(ledger.outboundSends.get(key)).toMatchObject({
        ...first,
        status: "confirmed",
        transport: "smartlead",
        attempts: 2,
        receiptId: out.receiptId,
      });

      expect(await send(redraft)).toMatchObject({ resent: true, receiptId: out.receiptId });
      expect(mocks.fetch).toHaveBeenCalledTimes(1);
    });
  });
});

const audit = (subject: string) => ({
  playName: "test-play",
  decisionContext: { source: "play.initial", subject },
});

describe("the receipt of an email that is not the caller's draft", () => {
  const first = { subject: "v1", body: "one" };
  const redraft = { subject: "v2 rewritten", body: "two" };
  const recorded = (receiptId: number) =>
    JSON.parse(ledger.getReceipt(receiptId)!.decision_context!) as Record<string, unknown>;

  it("names the stored subject an exact resend went out under", async () => {
    const key = keyFor();
    mocks.smtp.sendMail.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(
      sendEmail({ to, ...first, idempotencyKey: key }, audit(first.subject)),
    ).rejects.toBeInstanceOf(UncertainSendError);
    ledger.outboundSends.mark(key, "failed", { error: "not in Sent" });

    const out = await sendEmail({ to, ...redraft, idempotencyKey: key }, audit(redraft.subject));
    expect(out).toMatchObject({ resent: true, subject: "v1" });
    expect(JSON.parse(ledger.getReceipt(out.receiptId)!.signed_receipt!)).toMatchObject({
      subject: "v1",
    });
    expect(recorded(out.receiptId)).toMatchObject({ source: "play.initial", subject: "v1" });
  });

  it("names the accepted subject on a receipt synthesized for a replay", async () => {
    const key = keyFor();
    // Accepted, and the process stopped before its receipt.
    ledger.outboundSends.claim({
      key,
      identityId: SMTP_ID.id,
      transport: "smtp",
      recipient: to,
      ...first,
      messageId: outboundMessageId(key, SMTP_ID.address!),
      sentEvidence: true,
    });
    ledger.outboundSends.mark(key, "submitted");

    const out = await sendEmail({ to, ...redraft, idempotencyKey: key }, audit(redraft.subject));
    expect(mocks.smtp.sendMail).not.toHaveBeenCalled();
    expect(out).toMatchObject({ resent: true, subject: "v1" });
    expect(recorded(out.receiptId)).toMatchObject({ source: "play.initial", subject: "v1" });
  });

  it("keeps the caller's context on a first send of its own draft", async () => {
    const out = await sendEmail(
      { to, ...first, idempotencyKey: keyFor() },
      audit("the caller's label"),
    );
    expect(recorded(out.receiptId)).toMatchObject({ subject: "the caller's label" });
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
