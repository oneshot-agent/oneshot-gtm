import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// replyEmail dispatch: a reply goes out from the identity whose mailbox
// received the inbound email: Gmail path threads (threadId + In-Reply-To),
// records a cost-0 "email.reply" receipt, and never touches sender rotation.
// Config + ledger are mocked so no real ~/.oneshot-gtm is touched.

const recordReceipt = vi.fn().mockReturnValue(7);
let cfgOverride: Record<string, unknown> = {};
let tokenStoreOverride: Record<string, { refreshToken: string; address: string }> = {};

// Fake OneShot SDK so the OneShot reply/send path is exercised without a wallet
// or network. `email` captures the opts we pass (reply_to_email_id + idempotencyKey).
const emailMock = vi.hoisted(() =>
  vi.fn(async (_opts: Record<string, unknown>) => ({
    status: "sent",
    request_id: "os-req-1",
    cost: 0.04,
    email: { id: "os-mail-1", provider_message_id: "os-mail-1", status: "sent" },
  })),
);
vi.mock("@oneshot-agent/sdk", () => ({
  OneShot: class {
    address = "0x-test-wallet";
    email = emailMock;
  },
  ValidationError: class extends Error {},
}));

vi.mock("../src/config.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/config.ts")>("../src/config.ts");
  return {
    ...actual,
    loadConfig: () => ({
      ...actual.loadConfig(),
      founderName: "Jane Doe",
      emailIdentities: null,
      ...cfgOverride,
    }),
    loadGmailTokens: () => tokenStoreOverride,
  };
});

vi.mock("../src/ledger.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/ledger.ts")>("../src/ledger.ts");
  return {
    ...actual,
    getLedger: () => ({
      // No prior hard bounce: these tests exercise the normal send path.
      suppressionFor: () => null,
      contactSuppressionFor: () => null,
      recordReceipt,
      // A real keyed-send ledger, fresh per test (see beforeEach).
      outboundSends: scratch.outboundSends,
      // Rotation dependencies for the sendEmail() path: fresh prospect, no pins.
      getSenderAssignment: () => null,
      hasPriorEmailSend: () => false,
      assignSender: (_email: string, id: string) => id,
      countEmailSendsSince: () => 0,
      firstEmailSendAt: () => null,
      withSendCapacityLock: <T>(fn: () => T) => fn(),
      reserveSendSlot: () => 1,
      releaseSendReservation: () => {},
      liveSendReservations: () => ({ byGroup: new Map(), byIdentity: new Map() }),
    }),
  };
});

const { replyEmail, replySubject, sendEmail } = await import("../src/oneshot.ts");
const { _resetGmailCache } = await import("../src/gmail.ts");
const { listPaymentHolds, resolvePaymentHold } = await import("../src/payment-holds.ts");
const { Ledger } = await import("../src/ledger.ts");
let scratch: InstanceType<typeof Ledger>;

const GMAIL_KEYS = ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"] as const;
let envSnapshot: Record<string, string | undefined> = {};

beforeEach(() => {
  envSnapshot = {};
  for (const k of GMAIL_KEYS) {
    envSnapshot[k] = process.env[k];
    process.env[k] = "test";
  }
  _resetGmailCache();
  recordReceipt.mockClear();
  scratch = new Ledger(":memory:");
  cfgOverride = {
    emailIdentities: [
      { id: "gmail:jane@gmail.com", provider: "gmail", maxPerDay: 50, warmup: null },
    ],
  };
  tokenStoreOverride = {
    "gmail:jane@gmail.com": { refreshToken: "rt-jane", address: "jane@gmail.com" },
  };
});

afterEach(() => {
  for (const k of GMAIL_KEYS) {
    if (envSnapshot[k] === undefined) delete process.env[k];
    else process.env[k] = envSnapshot[k];
  }
  _resetGmailCache();
  vi.unstubAllGlobals();
});

function stubGmailFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string | URL) => {
    const u = String(url);
    if (new URL(u).hostname === "oauth2.googleapis.com") {
      return new Response(JSON.stringify({ access_token: "at", expires_in: 3600 }), {
        status: 200,
      });
    }
    if (u.endsWith("/profile")) {
      return new Response(JSON.stringify({ emailAddress: "jane@gmail.com" }), { status: 200 });
    }
    if (u.endsWith("/messages/send")) {
      return new Response(JSON.stringify({ id: "gm-9", threadId: "t-9" }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${u}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const sendCalls = (m: ReturnType<typeof vi.fn>) =>
  m.mock.calls.filter((c) => String(c[0]).endsWith("/messages/send"));
const mimeOf = (call: unknown[]) =>
  Buffer.from(
    (JSON.parse(String((call[1] as RequestInit).body)) as { raw: string }).raw,
    "base64url",
  ).toString("utf8");

describe("replySubject", () => {
  it('prepends "Re: " once, case-insensitively', () => {
    expect(replySubject("quick question")).toBe("Re: quick question");
    expect(replySubject("Re: quick question")).toBe("Re: quick question");
    expect(replySubject("RE: quick question")).toBe("RE: quick question");
    expect(replySubject("  beacon stack ")).toBe("Re: beacon stack");
  });
});

describe("replyEmail — gmail identity", () => {
  it("sends a threaded reply from the receiving account and records a cost-0 email.reply receipt", async () => {
    const fetchMock = stubGmailFetch();
    const out = await replyEmail(
      {
        identityId: "gmail:jane@gmail.com",
        to: "pat@acme.com",
        subject: "beacon stack",
        body: "Hey Pat,\n\nfair point.",
        threadId: "t-9",
        inReplyTo: "<pat-msg-1@mail.acme.com>",
      },
      { playName: "inbox-reply" },
    );

    expect(out.result.cost).toBe(0);
    expect(out.result.request_id).toBe("gm-9");
    expect(recordReceipt).toHaveBeenCalledWith(
      expect.objectContaining({
        playName: "inbox-reply",
        callType: "email.reply",
        costUsd: 0,
        senderIdentity: "gmail:jane@gmail.com",
        signedReceipt: expect.objectContaining({
          provider: "gmail",
          thread_id: "t-9",
          subject: "Re: beacon stack",
        }),
      }),
    );

    const sendCall = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/messages/send"));
    const payload = JSON.parse(String((sendCall![1] as RequestInit).body)) as {
      raw: string;
      threadId?: string;
    };
    // threadId is a Message-resource field: threads our copy in the sender's mailbox.
    expect(payload.threadId).toBe("t-9");
    const mime = Buffer.from(payload.raw, "base64url").toString("utf8");
    expect(mime).toContain("Subject: Re: beacon stack");
    expect(mime).toMatch(/^In-Reply-To: <pat-msg-1@mail\.acme\.com>$/m);
    expect(mime).toMatch(/^References: <pat-msg-1@mail\.acme\.com>$/m);
    expect(mime).toContain('From: "Jane Doe" <jane@gmail.com>');
  });

  it("sends without threading fields when the inbound carried none", async () => {
    const fetchMock = stubGmailFetch();
    await replyEmail(
      {
        identityId: "gmail:jane@gmail.com",
        to: "pat@acme.com",
        subject: "Re: ping",
        body: "b",
      },
      { playName: "inbox-reply" },
    );
    const sendCall = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/messages/send"));
    const payload = JSON.parse(String((sendCall![1] as RequestInit).body)) as {
      raw: string;
      threadId?: string;
    };
    expect(payload.threadId).toBeUndefined();
    const mime = Buffer.from(payload.raw, "base64url").toString("utf8");
    expect(mime).not.toMatch(/^In-Reply-To:/m);
  });

  it("the same text in answer to two different emails is two replies, not a replay (#905)", async () => {
    const fetchMock = stubGmailFetch();
    for (const inReplyTo of ["<pat-msg-1@mail.acme.com>", "<pat-msg-2@mail.acme.com>"]) {
      await replyEmail(
        {
          identityId: "gmail:jane@gmail.com",
          to: "pat@acme.com",
          subject: "beacon stack",
          body: "Thanks!",
          threadId: "t-9",
          inReplyTo,
        },
        { playName: "inbox-reply" },
      );
    }
    const calls = sendCalls(fetchMock);
    expect(calls).toHaveLength(2);
    expect(mimeOf(calls[1]!)).toMatch(/^In-Reply-To: <pat-msg-2@mail\.acme\.com>$/m);
  });

  it("a retry under the same send request ID goes to the recipient first claimed (#905)", async () => {
    const fetchMock = stubGmailFetch();
    const base = fetchMock.getMockImplementation() as (u: string | URL) => Promise<Response>;
    let failNext = true;
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (String(url).endsWith("/messages/send") && failNext) {
        failNext = false;
        return new Response(JSON.stringify({ error: { code: 500, message: "backend" } }), {
          status: 500,
        });
      }
      return base(url);
    });
    const reply = (to: string) =>
      replyEmail(
        {
          identityId: "gmail:jane@gmail.com",
          sendRequestId: "req-0123456789abcdef",
          to,
          subject: "beacon stack",
          body: "fair point.",
          inReplyTo: "<pat-msg-1@mail.acme.com>",
        },
        { playName: "inbox-reply" },
      );
    await expect(reply("pat@acme.com")).rejects.toThrow(/Gmail API failed \(500\)/);
    await reply("someone-else@other.com");
    const calls = sendCalls(fetchMock);
    expect(calls).toHaveLength(2);
    expect(mimeOf(calls[1]!)).toMatch(/^To: pat@acme\.com$/m);
    expect(recordReceipt).toHaveBeenLastCalledWith(
      expect.objectContaining({ signedReceipt: expect.objectContaining({ to: "pat@acme.com" }) }),
    );
  });

  it("a hung token refresh is a definite failure at the deadline: nothing sent, retryable (#905)", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = stubGmailFetch();
      const base = fetchMock.getMockImplementation() as (u: string | URL) => Promise<Response>;
      let tokenSignal: AbortSignal | undefined;
      fetchMock.mockImplementation(async (url: string | URL, init?: RequestInit) => {
        if (new URL(String(url)).hostname === "oauth2.googleapis.com") {
          tokenSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        return base(url);
      });
      const settled = replyEmail(
        {
          identityId: "gmail:jane@gmail.com",
          sendRequestId: "req-token-hangs-0001",
          to: "pat@acme.com",
          subject: "beacon stack",
          body: "b",
        },
        { playName: "inbox-reply" },
      ).catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(31_000);
      const err = (await settled) as Error;
      expect(err.message).toBe(
        "Gmail token refresh failed: Gmail token request deadline exceeded (30s)",
      );
      expect(tokenSignal?.aborted).toBe(true);
      expect(sendCalls(fetchMock)).toHaveLength(0);
      const { replySendKey } = await import("../src/mailbox.ts");
      expect(scratch.outboundSends.get(replySendKey("req-token-hangs-0001"))?.status).toBe(
        "failed",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("replyEmail — error paths", () => {
  it("throws on an unknown identity id", async () => {
    await expect(
      replyEmail(
        { identityId: "gmail:gone@x.com", to: "a@b.com", subject: "s", body: "b" },
        { playName: "inbox-reply" },
      ),
    ).rejects.toThrow(/unknown sender identity/);
  });

  it("throws (not env-token fallback) when the identity has no stored refresh token", async () => {
    tokenStoreOverride = {};
    await expect(
      replyEmail(
        { identityId: "gmail:jane@gmail.com", to: "a@b.com", subject: "s", body: "b" },
        { playName: "inbox-reply" },
      ),
    ).rejects.toThrow(/no Gmail refresh token/);
  });
});

describe("replyEmail — oneshot identity (SDK 0.19 threading + idempotency)", () => {
  beforeEach(() => {
    process.env["AGENT_PRIVATE_KEY"] = "0xtest";
    emailMock.mockClear();
    cfgOverride = {
      emailIdentities: [
        {
          id: "legacy-oneshot",
          provider: "oneshot",
          sendingDomain: "acme.email",
          maxPerDay: null,
          warmup: null,
        },
      ],
    };
  });
  afterEach(() => delete process.env["AGENT_PRIVATE_KEY"]);

  it("threads via reply_to_email_id, carries an idempotency key, and records a paid email.reply receipt", async () => {
    const out = await replyEmail(
      {
        identityId: "legacy-oneshot",
        sendRequestId: "reply-thread-test-0001",
        to: "pat@acme.com",
        subject: "beacon stack",
        body: "Hey Pat, fair point.",
        replyToEmailId: "inbox-abc",
      },
      { playName: "inbox-reply" },
    );

    expect(emailMock).toHaveBeenCalledTimes(1);
    const opts = emailMock.mock.calls[0]![0] as {
      reply_to_email_id?: string;
      idempotencyKey?: string;
      from_domain?: string;
    };
    expect(opts.reply_to_email_id).toBe("inbox-abc");
    expect(opts.idempotencyKey).toMatch(/^[0-9a-f]{40}$/);
    expect(opts.from_domain).toBe("acme.email");

    expect(out.result.request_id).toBe("os-req-1");
    expect(recordReceipt).toHaveBeenCalledWith(
      expect.objectContaining({
        callType: "email.reply",
        costUsd: 0.04,
        senderIdentity: "legacy-oneshot",
        // recordCallReceipt mirrors the same audit fields it sends to OneShot.
        memo: expect.any(String),
        decisionContext: expect.objectContaining({
          playName: "inbox-reply",
          callType: "email.reply",
        }),
      }),
    );
  });

  it("keys a reply by its persisted request ID across body edits", async () => {
    const base = {
      identityId: "legacy-oneshot",
      sendRequestId: "reply-stable-test-0001",
      to: "pat@acme.com",
      subject: "re: x",
      replyToEmailId: "inbox-abc",
    };
    await replyEmail({ ...base, body: "same body" }, { playName: "inbox-reply" });
    await replyEmail({ ...base, body: "DIFFERENT body" }, { playName: "inbox-reply" });
    await replyEmail(
      { ...base, sendRequestId: "reply-stable-test-0002", body: "same body" },
      { playName: "inbox-reply" },
    );
    const keys = emailMock.mock.calls.map(
      (c) => (c[0] as { idempotencyKey: string }).idempotencyKey,
    );
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("degrades to a fresh send (no reply_to_email_id) when the inbound id is absent", async () => {
    await replyEmail(
      {
        identityId: "legacy-oneshot",
        sendRequestId: "reply-fresh-test-0001",
        to: "pat@acme.com",
        subject: "ping",
        body: "b",
      },
      { playName: "inbox-reply" },
    );
    const opts = emailMock.mock.calls[0]![0] as { reply_to_email_id?: string; subject?: string };
    expect(opts.reply_to_email_id).toBeUndefined();
    expect(opts.subject).toBe("Re: ping");
  });

  it("requires a persisted ID before dispatching a OneShot reply", async () => {
    await expect(
      replyEmail(
        { identityId: "legacy-oneshot", to: "pat@acme.com", subject: "hello", body: "body" },
        { playName: "inbox-reply" },
      ),
    ).rejects.toThrow(/persisted send request ID/);
    expect(emailMock).not.toHaveBeenCalled();
    expect(recordReceipt).not.toHaveBeenCalled();
  });
  it("a revised reply cannot bypass the unresolved original operation", async () => {
    const input = {
      identityId: "legacy-oneshot",
      sendRequestId: "reply-held-test-0001",
      to: "pat@acme.com",
      subject: "hello",
      body: "first",
    };
    const before = new Set(listPaymentHolds().map((h) => h.key));
    emailMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(replyEmail(input, { playName: "inbox-reply" })).rejects.toMatchObject({
      name: "PaymentHeldError",
    });
    await expect(
      replyEmail({ ...input, body: "revised" }, { playName: "inbox-reply" }),
    ).rejects.toMatchObject({ name: "PaymentHeldError" });
    expect(emailMock).toHaveBeenCalledTimes(1);
    const hold = listPaymentHolds().find((h) => !before.has(h.key))!;
    resolvePaymentHold(hold.key, hold.claim_token, "Confirmed not executed and payment reconciled");
    await replyEmail({ ...input, body: "revised" }, { playName: "inbox-reply" });
    expect(emailMock.mock.calls[1]![0].idempotencyKey).toBe(
      emailMock.mock.calls[0]![0].idempotencyKey,
    );
  });

  it("sendEmail (the main cadence/queue path) also carries an idempotency key", async () => {
    await sendEmail(
      { to: "pat@acme.com", subject: "saw your launch", body: "Hey Pat, nice work." },
      { playName: "show-hn" },
    );
    const opts = emailMock.mock.calls[0]![0] as {
      idempotencyKey?: string;
      reply_to_email_id?: string;
    };
    expect(opts.idempotencyKey).toMatch(/^[0-9a-f]{40}$/);
    // A normal send is not a reply.
    expect(opts.reply_to_email_id).toBeUndefined();
  });

  it("after an unknown outcome, a re-drafted retry resends the first content under its SDK key", async () => {
    const { UncertainSendError } = await import("../src/oneshot.ts");
    const holdsBefore = new Set(listPaymentHolds().map((h) => h.key));
    const key = "gtm:test:email:show-hn:pat@acme.com:0";
    emailMock.mockRejectedValueOnce(new Error("Job timed out after 120s"));
    await expect(
      sendEmail(
        { to: "pat@acme.com", subject: "first", body: "first body", idempotencyKey: key },
        { playName: "show-hn" },
      ),
    ).rejects.toBeInstanceOf(UncertainSendError);
    expect(scratch.outboundSends.get(key)?.status).toBe("uncertain");
    // Explicit reconciliation permits replaying the stored content.
    resolvePaymentHold(
      listPaymentHolds().find((h) => !holdsBefore.has(h.key))!.key,
      listPaymentHolds().find((h) => !holdsBefore.has(h.key))!.claim_token,
      "Confirmed non-execution and payment reconciled",
    );
    scratch.outboundSends.mark(key, "failed");
    await sendEmail(
      { to: "pat@acme.com", subject: "rewritten", body: "new body", idempotencyKey: key },
      { playName: "show-hn" },
    );
    const [first, retry] = emailMock.mock.calls.map(
      (c) => c[0] as { subject: string; idempotencyKey: string },
    );
    expect(retry!.subject).toBe("first");
    expect(retry!.idempotencyKey).toBe(first!.idempotencyKey);
    expect(scratch.outboundSends.get(key)?.status).toBe("confirmed");
  });

  it("a retry goes to the recipient first claimed, under the first attempt's SDK key (#905)", async () => {
    const holdsBefore = new Set(listPaymentHolds().map((h) => h.key));
    const key = "gtm:test:email:show-hn:kim@acme.com:0";
    emailMock.mockRejectedValueOnce(new Error("Job timed out after 120s"));
    await expect(
      sendEmail(
        { to: "kim@acme.com", subject: "first", body: "first body", idempotencyKey: key },
        { playName: "show-hn" },
      ),
    ).rejects.toThrow();
    resolvePaymentHold(
      listPaymentHolds().find((h) => !holdsBefore.has(h.key))!.key,
      listPaymentHolds().find((h) => !holdsBefore.has(h.key))!.claim_token,
      "Confirmed non-execution and payment reconciled",
    );
    scratch.outboundSends.mark(key, "failed");
    await sendEmail(
      { to: "someone-else@other.com", subject: "first", body: "first body", idempotencyKey: key },
      { playName: "show-hn" },
    );
    const [first, retry] = emailMock.mock.calls.map(
      (c) => c[0] as { to: string; idempotencyKey: string },
    );
    expect(retry!.to).toBe("kim@acme.com");
    expect(retry!.idempotencyKey).toBe(first!.idempotencyKey);
  });

  it("an explicit platform rejection is definite: the retry may send the new draft", async () => {
    const key = "gtm:test:email:show-hn:sam@acme.com:0";
    emailMock.mockRejectedValueOnce(
      Object.assign(new Error("Request failed (422): invalid recipient"), {
        name: "ToolError",
        statusCode: 422,
      }),
    );
    await expect(
      sendEmail(
        { to: "sam@acme.com", subject: "first", body: "b", idempotencyKey: key },
        { playName: "show-hn" },
      ),
    ).rejects.toThrow(/422/);
    expect(scratch.outboundSends.get(key)?.status).toBe("failed");
    await sendEmail(
      { to: "sam@acme.com", subject: "fixed", body: "b2", idempotencyKey: key },
      { playName: "show-hn" },
    );
    expect((emailMock.mock.calls[1]![0] as { subject: string }).subject).toBe("fixed");
  });
});
