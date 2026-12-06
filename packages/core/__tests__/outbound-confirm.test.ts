import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";
import { Ledger } from "../src/ledger.ts";
import {
  CONFIRM_MIN_AGE_MS,
  ONESHOT_UNCERTAIN_RETRIES,
  PermanentDeliveryError,
  SUBMITTED_NOT_FOUND_MS,
  TransientDeliveryError,
  UNCERTAIN_SETTLE_MS,
  runDeliveryChecks,
  runOutboundConfirmations,
  type ConfirmReaders,
} from "../src/send-delivery.ts";
import type { SentCopy } from "../src/gmail.ts";
import type { EmailIdentity } from "../src/types.ts";

vi.mock("../src/events.ts", async (orig) => ({
  ...(await orig<typeof import("../src/events.ts")>()),
  logEvent: vi.fn(),
}));

// The confirm sweep for keyed sends: each submitted or uncertain send is
// looked up in Sent (by Message-ID over SMTP, by recipient + subject + window
// over Gmail) and settled per the timings, with a delivery-check row for the
// dashboard. The legacy copy count leaves keyed receipts alone.

const T0 = Date.parse("2026-10-01T10:00:00.000Z");
const smtpId: EmailIdentity = {
  id: "smartlead:mira@mail.example",
  provider: "smartlead",
  address: "mira@mail.example",
  maxPerDay: 30,
  warmup: null,
  sendVia: "smtp",
};
const gmailId: EmailIdentity = {
  id: "gmail:mira@other.example",
  provider: "gmail",
  address: "mira@other.example",
  maxPerDay: 30,
  warmup: null,
};

let ledger: Ledger;
const db = () => (ledger as unknown as { db: Database }).db;

function addReceipt(identity: EmailIdentity, to: string, subject: string): number {
  const r = db()
    .query(
      `INSERT INTO receipts (play_name, call_type, cost_usd, signed_receipt, oneshot_request_id, created_at, sender_identity)
       VALUES ('test-play', 'email.send', 0, ?, ?, ?, ?)`,
    )
    .run(
      JSON.stringify({
        provider: identity.provider,
        transport: identity.provider === "gmail" ? undefined : "smtp",
        to,
        subject,
      }),
      `r:${Math.random()}`,
      new Date(T0).toISOString().replace("T", " ").slice(0, 19),
      identity.id,
    );
  return Number(r.lastInsertRowid);
}

/** A keyed send attempted at T0 and left in `status`. */
function keyed(
  key: string,
  status: "submitted" | "uncertain",
  identity: EmailIdentity = smtpId,
  withReceipt = status === "submitted",
  sentEvidence = true,
): { key: string; receiptId: number | null; messageId: string } {
  const to = `${key}@example.org`;
  const messageId = `<${key}@mail.example>`;
  ledger.outboundSends.claim({
    key,
    identityId: identity.id,
    transport: identity.provider === "gmail" ? "gmail" : "smtp",
    recipient: to,
    subject: "Hello there",
    body: "Body",
    messageId: identity.provider === "gmail" ? null : messageId,
    sentEvidence,
    now: new Date(T0),
  });
  const receiptId = withReceipt ? addReceipt(identity, to, "Hello there") : null;
  ledger.outboundSends.mark(key, status, {
    ...(receiptId != null ? { receiptId } : {}),
    ...(identity.provider === "gmail" ? { messageId: `gm-${key}` } : {}),
    now: new Date(T0),
  });
  return { key, receiptId, messageId };
}

function readers(found: Record<string, SentCopy[]>, gmail: SentCopy[] = []): ConfirmReaders {
  return {
    smtp: vi.fn(async ({ messageId }) => found[messageId] ?? []),
    gmail: vi.fn(async () => gmail),
  };
}
const copy = (messageId: string, offsetSec = 30, subject = "Hello there"): SentCopy => ({
  messageId,
  date: new Date(T0 + offsetSec * 1000).toISOString(),
  subject,
});

function sweep(nowMs: number, r: ConfirmReaders) {
  return runOutboundConfirmations({
    outbound: ledger.outboundSends,
    delivery: ledger.sendDelivery,
    nowMs,
    readers: r,
    identities: [smtpId, gmailId],
  });
}

beforeEach(() => {
  ledger = new Ledger(":memory:");
});
afterEach(() => ledger.close());

describe("runOutboundConfirmations", () => {
  it("waits until a send is at least the minimum age", async () => {
    keyed("young", "submitted");
    const r = readers({});
    expect(await sweep(T0 + CONFIRM_MIN_AGE_MS - 1_000, r)).toEqual([]);
    expect(r.smtp).not.toHaveBeenCalled();
  });

  it("confirms a send found once by its Message-ID and records an ok check", async () => {
    const s = keyed("once", "submitted");
    const out = await sweep(
      T0 + CONFIRM_MIN_AGE_MS,
      readers({ [s.messageId]: [copy(s.messageId)] }),
    );
    expect(out[0]).toMatchObject({ before: "submitted", after: "confirmed", observed: 1 });
    expect(ledger.outboundSends.get(s.key)).toMatchObject({ status: "confirmed", observed: 1 });
    expect(ledger.sendDelivery.forReceipt(s.receiptId!)).toMatchObject({
      status: "ok",
      observed: 1,
      keyed: true,
    });
  });

  it("confirms but flags a Message-ID found more than once", async () => {
    const s = keyed("twice", "submitted");
    const found = { [s.messageId]: [copy(s.messageId, 20), copy(`${s.messageId}-copy`, 50)] };
    await sweep(T0 + CONFIRM_MIN_AGE_MS, readers(found));
    expect(ledger.outboundSends.get(s.key)?.status).toBe("confirmed");
    expect(ledger.sendDelivery.forReceipt(s.receiptId!)).toMatchObject({
      status: "duplicate",
      observed: 2,
    });
  });

  it("confirms an uncertain send that turns up in Sent: it went out, so it is never retried", async () => {
    const s = keyed("dropped", "uncertain");
    await sweep(T0 + CONFIRM_MIN_AGE_MS, readers({ [s.messageId]: [copy(s.messageId)] }));
    expect(ledger.outboundSends.get(s.key)?.status).toBe("confirmed");
    expect(
      ledger.outboundSends.claim({ ...claimOf(s.key), now: new Date(T0 + 20 * 60_000) }).verdict,
    ).toBe("already_sent");
  });

  it("settles an uncertain send missing after the settle window as failed (retryable)", async () => {
    const s = keyed("lost", "uncertain");
    await sweep(T0 + UNCERTAIN_SETTLE_MS - 1_000, readers({}));
    expect(ledger.outboundSends.get(s.key)?.status).toBe("uncertain");
    await sweep(T0 + UNCERTAIN_SETTLE_MS, readers({}));
    expect(ledger.outboundSends.get(s.key)?.status).toBe("failed");
    const retry = ledger.outboundSends.claim({
      ...claimOf(s.key),
      now: new Date(T0 + 11 * 60_000),
    });
    expect(retry).toMatchObject({ verdict: "send", retry: true });
    expect(retry.send.messageId).toBe(s.messageId);
  });

  it.each([
    [smtpId, "<retry@mail.example>", "a retry reuses the same Message-ID"],
    [gmailId, null, "a retry sends a new message with a new Message-ID on Gmail"],
    [gmailId, "gm-retry", "a retry sends a new message with a new Message-ID on Gmail"],
  ])(
    "reports the retry Message-ID behavior for %j with id %s (#906)",
    async (identity, messageId, reason) => {
      const key = "retry-reason";
      ledger.outboundSends.claim({
        ...claimOf2(key, identity),
        transport: identity.provider === "gmail" ? "gmail" : "smtp",
        sentEvidence: true,
        messageId,
        now: new Date(T0),
      });
      ledger.outboundSends.mark(key, "uncertain", { now: new Date(T0) });
      expect(ledger.outboundSends.get(key)?.messageId).toBe(messageId);

      const out = await sweep(T0 + UNCERTAIN_SETTLE_MS, readers({}));
      const error = `not found in Sent after the send was interrupted; ${reason}`;
      expect(out[0]).toMatchObject({ after: "failed", observed: 0, error });
      expect(ledger.outboundSends.get(key)).toMatchObject({
        status: "failed",
        observed: 0,
        error,
      });
    },
  );

  it("never resends an uncertain SMTP send whose server keeps no Sent copy", async () => {
    const s = keyed("nocopy", "uncertain", smtpId, false, false);
    await sweep(T0 + UNCERTAIN_SETTLE_MS, readers({}));
    const row = ledger.outboundSends.get(s.key)!;
    expect(row.status).toBe("not_found");
    expect(row.error).toMatch(/keeps no Sent copy/);
    expect(
      ledger.outboundSends.claim({ ...claimOf(s.key), now: new Date(T0 + 20 * 60_000) }).verdict,
    ).toBe("already_sent");
  });

  it("settles an unconfirmed reply on a server with no Sent copy to not_found, freeing its inbound", async () => {
    const reply = (key: string) => ({
      key,
      identityId: smtpId.id,
      transport: "smtp",
      recipient: "prospect@example.org",
      subject: "Re: Hello",
      body: "answer",
      messageId: `<${key}@mail.example>`,
      sentEvidence: false,
      inboundId: "inbound-1",
      threadKey: "thread-1",
      inReplyTo: "<in@example.org>",
      references: ["<in@example.org>"],
      dateHeader: new Date(T0).toISOString(),
      now: new Date(T0),
    });
    ledger.outboundSends.claimReply(reply("reply-a"));
    ledger.outboundSends.mark("reply-a", "uncertain", { now: new Date(T0) });
    expect(ledger.outboundSends.claimReply(reply("reply-b")).verdict).toBe("busy");
    await sweep(T0 + UNCERTAIN_SETTLE_MS - 1, readers({}));
    expect(ledger.outboundSends.get("reply-a")?.status).toBe("uncertain");
    await sweep(T0 + UNCERTAIN_SETTLE_MS, readers({}));
    expect(ledger.outboundSends.get("reply-a")).toMatchObject({
      status: "not_found",
      error: expect.stringMatching(/keeps no Sent copy/),
    });
    expect(ledger.outboundSends.claimReply(reply("reply-b")).verdict).toBe("claimed");
  });

  it("holds a legacy OneShot reply as unresolved without granting another attempt or freeing its capacity", async () => {
    const identity: EmailIdentity = {
      id: "oneshot:mira",
      provider: "oneshot",
      sendingDomain: "os.example",
      maxPerDay: null,
      warmup: null,
    };
    const input = {
      ...claimOf2("legacy-reply", identity),
      subject: "Re: Hello",
      now: new Date(T0),
    };
    ledger.outboundSends.claim(input);
    ledger.outboundSends.mark(input.key, "uncertain", { now: new Date(T0) });
    const r = readers({});
    await sweep(T0 + UNCERTAIN_SETTLE_MS, r);
    expect(ledger.outboundSends.get(input.key)).toMatchObject({
      status: "unresolved",
      attempts: 1,
    });
    expect(ledger.outboundSends.claim(input).verdict).toBe("uncertain");
    expect(ledger.countEmailSendsSince(identity.id, "2026-10-01 00:00:00")).toBe(1);
    expect(r.smtp).not.toHaveBeenCalled();
    expect(r.gmail).not.toHaveBeenCalled();
  });

  it("settles an uncertain OneShot send without reading, then gives up after the retries", async () => {
    const os: EmailIdentity = {
      id: "oneshot:mira@os.example",
      provider: "oneshot",
      sendingDomain: "os.example",
      maxPerDay: null,
      warmup: null,
    };
    ledger.outboundSends.claim({
      ...claimOf2("os1", os),
      now: new Date(T0),
    });
    ledger.outboundSends.mark("os1", "uncertain", { now: new Date(T0) });
    const r = readers({});
    await sweep(T0 + UNCERTAIN_SETTLE_MS - 1_000, r);
    expect(ledger.outboundSends.get("os1")?.status).toBe("uncertain");
    await sweep(T0 + UNCERTAIN_SETTLE_MS, r);
    expect(ledger.outboundSends.get("os1")?.status).toBe("failed");
    expect(r.smtp).not.toHaveBeenCalled();
    expect(r.gmail).not.toHaveBeenCalled();
    // Each retry that ends unknown again counts; the last one is left alone.
    for (let i = 1; i < ONESHOT_UNCERTAIN_RETRIES; i++) {
      if (ledger.outboundSends.get("os1")?.status === "uncertain") {
        ledger.outboundSends.mark("os1", "failed", { now: new Date(T0) });
      }
      ledger.outboundSends.claim({ ...claimOf2("os1", os), now: new Date(T0) });
      ledger.outboundSends.mark("os1", "uncertain", { now: new Date(T0) });
    }
    await sweep(T0 + UNCERTAIN_SETTLE_MS, r);
    expect(ledger.outboundSends.get("os1")).toMatchObject({
      status: "not_found",
      attempts: ONESHOT_UNCERTAIN_RETRIES,
    });
  });

  it("flags a submitted send missing after 30 minutes as not_found and never resends it", async () => {
    const s = keyed("silent", "submitted");
    await sweep(T0 + SUBMITTED_NOT_FOUND_MS - 1_000, readers({}));
    expect(ledger.outboundSends.get(s.key)?.status).toBe("submitted");
    await sweep(T0 + SUBMITTED_NOT_FOUND_MS, readers({}));
    expect(ledger.outboundSends.get(s.key)).toMatchObject({ status: "not_found", observed: 0 });
    expect(ledger.sendDelivery.forReceipt(s.receiptId!)).toMatchObject({
      status: "not_found",
      keyed: true,
    });
    expect(
      ledger.outboundSends.claim({ ...claimOf(s.key), now: new Date(T0 + 40 * 60_000) }).verdict,
    ).toBe("already_sent");
  });

  it("confirms a Gmail send by recipient + subject inside the window", async () => {
    const s = keyed("viagmail", "submitted", gmailId);
    const r = readers({}, [copy("<rewritten@gmail>", 5), copy("<other@gmail>", 6, "unrelated")]);
    await sweep(T0 + CONFIRM_MIN_AGE_MS, r);
    expect(r.gmail).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: "viagmail@example.org" }),
    );
    expect(ledger.outboundSends.get(s.key)).toMatchObject({ status: "confirmed", observed: 1 });
  });

  it("reconciles a Gmail send cut off at the deadline before any retry: in Sent → confirmed and replayed, missing after the window → failed and resent (#905)", async () => {
    // Both rows are left `uncertain` by the transport deadline (oneshot.ts
    // treats a `/messages/send` deadline as an unknown outcome). Gmail keeps
    // no deterministic Message-ID, so the lookup is by recipient + subject.
    const landed = keyed("gm-ack-lost", "uncertain", gmailId);
    const dead = keyed("gm-dead", "uncertain", gmailId);
    const r: ConfirmReaders = {
      smtp: vi.fn(async () => []),
      gmail: vi.fn(async ({ recipient }) =>
        recipient === "gm-ack-lost@example.org" ? [copy("<minted@gmail>", 20)] : [],
      ),
    };
    await sweep(T0 + CONFIRM_MIN_AGE_MS, r);
    expect(ledger.outboundSends.get(landed.key)).toMatchObject({
      status: "confirmed",
      observed: 1,
    });
    expect(ledger.outboundSends.get(dead.key)?.status).toBe("uncertain");
    // Google did accept the first request: the next attempt replays, never resends.
    expect(
      ledger.outboundSends.claim({ ...claimOf(landed.key), now: new Date(T0 + 4 * 60_000) })
        .verdict,
    ).toBe("already_sent");
    // Nothing in Sent yet: still refused, not retried, until the settle window.
    expect(
      ledger.outboundSends.claim({ ...claimOf(dead.key), now: new Date(T0 + 4 * 60_000) }).verdict,
    ).toBe("uncertain");
    await sweep(T0 + UNCERTAIN_SETTLE_MS, r);
    expect(ledger.outboundSends.get(dead.key)?.status).toBe("failed");
    const retry = ledger.outboundSends.claim({
      ...claimOf(dead.key),
      now: new Date(T0 + 11 * 60_000),
    });
    expect(retry).toMatchObject({ verdict: "send", retry: true });
    expect(retry.send).toMatchObject({ attempts: 2, exactResend: true, subject: "Hello there" });
  });

  it("confirms a Gmail reply only from a Sent copy answering the same message (#905)", async () => {
    const reply = (key: string) => {
      ledger.outboundSends.claim({
        key,
        identityId: gmailId.id,
        transport: "gmail",
        recipient: `${key}@example.org`,
        subject: "Re: Hello",
        body: "Thanks!",
        messageId: null,
        sentEvidence: true,
        inReplyTo: "<msg-a@mail.example>",
        references: ["<msg-a@mail.example>"],
        now: new Date(T0),
      });
      ledger.outboundSends.mark(key, "uncertain", { now: new Date(T0) });
    };
    const answering = (inReplyTo: string | undefined): SentCopy => ({
      ...copy("<minted@gmail>", 20, "Re: Hello"),
      ...(inReplyTo ? { inReplyTo } : {}),
    });
    const only = (key: string, c: SentCopy): ConfirmReaders => ({
      smtp: vi.fn(async () => []),
      gmail: vi.fn(async ({ recipient }) => (recipient === `${key}@example.org` ? [c] : [])),
    });

    // A reply to another message with the same subject is not this reply.
    reply("gm-reply-other");
    await sweep(T0 + CONFIRM_MIN_AGE_MS, only("gm-reply-other", answering("<msg-b@mail.example>")));
    expect(ledger.outboundSends.get("gm-reply-other")?.status).toBe("uncertain");

    // Same target, header spelled differently: confirmed.
    reply("gm-reply-same");
    await sweep(T0 + CONFIRM_MIN_AGE_MS, only("gm-reply-same", answering("MSG-A@mail.example")));
    expect(ledger.outboundSends.get("gm-reply-same")?.status).toBe("confirmed");

    // A copy without the header neither confirms the reply nor proves it unsent:
    // past the settle window it is flagged, never resent.
    reply("gm-reply-noheader");
    const noHeader = only("gm-reply-noheader", answering(undefined));
    await sweep(T0 + CONFIRM_MIN_AGE_MS, noHeader);
    expect(ledger.outboundSends.get("gm-reply-noheader")?.status).toBe("uncertain");
    await sweep(T0 + UNCERTAIN_SETTLE_MS, noHeader);
    expect(ledger.outboundSends.get("gm-reply-noheader")).toMatchObject({
      status: "not_found",
      error: expect.stringMatching(/no reply header/),
    });
  });

  it("sends Gmail cannot tell apart confirm only when Sent holds a copy for each; else flagged, never resent (#905)", async () => {
    const twin = (key: string) => {
      ledger.outboundSends.claim({
        key,
        identityId: gmailId.id,
        transport: "gmail",
        recipient: "twin@example.org",
        subject: "Hello there",
        body: key,
        messageId: null,
        sentEvidence: true,
        now: new Date(T0),
      });
      ledger.outboundSends.mark(key, "uncertain", { now: new Date(T0) });
    };
    const sentHolds = (...ids: string[]): ConfirmReaders => ({
      smtp: vi.fn(async () => []),
      gmail: vi.fn(async () => ids.map((id) => copy(id, 20))),
    });

    // One copy, two sends: which one went out is unknown.
    twin("gm-twin-a");
    twin("gm-twin-b");
    await sweep(T0 + CONFIRM_MIN_AGE_MS, sentHolds("<one@gmail>"));
    for (const k of ["gm-twin-a", "gm-twin-b"]) {
      expect(ledger.outboundSends.get(k)).toMatchObject({
        status: "not_found",
        error: expect.stringMatching(/also matches another send/),
      });
      expect(
        ledger.outboundSends.claim({ ...claimOf(k), now: new Date(T0 + 20 * 60_000) }).verdict,
      ).toBe("already_sent");
    }
  });

  it("two sends Gmail cannot tell apart are both confirmed by two copies (#905)", async () => {
    for (const key of ["gm-pair-a", "gm-pair-b"]) {
      ledger.outboundSends.claim({
        key,
        identityId: gmailId.id,
        transport: "gmail",
        recipient: "pair@example.org",
        subject: "Hello there",
        body: key,
        messageId: null,
        sentEvidence: true,
        now: new Date(T0),
      });
      ledger.outboundSends.mark(key, "uncertain", { now: new Date(T0) });
    }
    const r: ConfirmReaders = {
      smtp: vi.fn(async () => []),
      gmail: vi.fn(async () => [copy("<one@gmail>", 20), copy("<two@gmail>", 25)]),
    };
    await sweep(T0 + CONFIRM_MIN_AGE_MS, r);
    expect(ledger.outboundSends.get("gm-pair-a")).toMatchObject({
      status: "confirmed",
      observed: 1,
    });
    expect(ledger.outboundSends.get("gm-pair-b")).toMatchObject({
      status: "confirmed",
      observed: 1,
    });
  });

  it("leaves a send unchanged on a transient read error, one read per mailbox", async () => {
    const a = keyed("t1", "submitted");
    const b = keyed("t2", "submitted");
    const r: ConfirmReaders = {
      smtp: vi.fn(async () => {
        throw new TransientDeliveryError("IMAP timeout");
      }),
      gmail: vi.fn(async () => []),
    };
    const out = await sweep(T0 + SUBMITTED_NOT_FOUND_MS + 60_000, r);
    expect(r.smtp).toHaveBeenCalledTimes(1);
    expect(out).toHaveLength(1);
    expect(ledger.outboundSends.get(a.key)?.status).toBe("submitted");
    expect(ledger.outboundSends.get(b.key)?.status).toBe("submitted");
  });

  it("settles a send whose mailbox can never be read as not_found, shown as skipped", async () => {
    const s = keyed("gone", "submitted");
    const r: ConfirmReaders = {
      smtp: vi.fn(async () => {
        throw new PermanentDeliveryError("no Sent folder in this mailbox");
      }),
      gmail: vi.fn(async () => []),
    };
    await sweep(T0 + CONFIRM_MIN_AGE_MS, r);
    expect(ledger.outboundSends.get(s.key)?.status).toBe("not_found");
    expect(ledger.sendDelivery.forReceipt(s.receiptId!)?.status).toBe("skipped");
  });

  it("dry run reads but records nothing", async () => {
    const s = keyed("dry", "submitted");
    const out = await runOutboundConfirmations({
      outbound: ledger.outboundSends,
      delivery: ledger.sendDelivery,
      nowMs: T0 + CONFIRM_MIN_AGE_MS,
      readers: readers({ [s.messageId]: [copy(s.messageId)] }),
      identities: [smtpId],
      dryRun: true,
    });
    expect(out[0]?.after).toBe("confirmed");
    expect(ledger.outboundSends.get(s.key)?.status).toBe("submitted");
    expect(ledger.sendDelivery.forReceipt(s.receiptId!)).toBeNull();
  });
});

describe("legacy copy count", () => {
  it("skips keyed receipts but still audits unkeyed ones", async () => {
    const s = keyed("keyedone", "submitted");
    const unkeyed = addReceipt(
      { ...smtpId, id: "smartlead:other@mail.example", sendVia: undefined },
      "plain@example.org",
      "Hello there",
    );
    const candidates = ledger.sendDelivery.listCandidates({
      sinceIso: new Date(T0 - 60_000).toISOString(),
      untilIso: new Date(T0 + 60_000).toISOString(),
      limit: 10,
    });
    expect(candidates.map((c) => c.receiptId)).toEqual([unkeyed]);
    expect(candidates.map((c) => c.receiptId)).not.toContain(s.receiptId);
    // The full sweep agrees: only the unkeyed receipt is read.
    const smartlead = vi.fn(async () => []);
    await runDeliveryChecks({
      store: ledger.sendDelivery,
      nowMs: T0 + 40 * 60_000,
      sinceIso: new Date(T0 - 60_000).toISOString(),
      readers: { smartlead, gmail: vi.fn(async () => []) },
      identities: [{ ...smtpId, id: "smartlead:other@mail.example" }],
    });
    expect(smartlead).toHaveBeenCalledTimes(1);
    expect(ledger.sendDelivery.forReceipt(unkeyed)).toMatchObject({ keyed: false });
  });
});

function claimOf(key: string) {
  const row = ledger.outboundSends.get(key)!;
  return {
    key,
    identityId: row.identityId,
    transport: row.transport,
    recipient: row.recipient,
    subject: row.subject,
    body: row.body,
    messageId: "<fresh@mail.example>",
    sentEvidence: row.sentEvidence,
  };
}

function claimOf2(key: string, identity: EmailIdentity) {
  return {
    key,
    identityId: identity.id,
    transport: "oneshot",
    recipient: `${key}@example.org`,
    subject: "Hello there",
    body: "Body",
    messageId: null,
    sentEvidence: false,
  };
}
