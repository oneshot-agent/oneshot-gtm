import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";

// A cadence follow-up sent into the first email's thread (`SendEmailInput.thread`),
// on the Gmail and OneShot transports. SMTP is covered in oneshot-keyed-send.
// Config + ledger are mocked so no real ~/.oneshot-gtm is touched; the keyed
// send runs on a real scratch ledger.

const recordReceipt = vi.fn().mockReturnValue(11);
let cfgOverride: Record<string, unknown> = {};
let tokenStoreOverride: Record<string, { refreshToken: string; address: string }> = {};

const emailMock = vi.hoisted(() =>
  vi.fn(async (_opts: Record<string, unknown>) => ({
    status: "sent",
    request_id: "os-req-2",
    cost: 0.04,
    email: { id: "os-mail-2", provider_message_id: "os-mail-2", status: "sent" },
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
      inTransaction: <T>(fn: () => T) => scratch.inTransaction(fn),
      getReceipt: (id: number) => scratch.getReceipt(id),
      suppressionFor: () => null,
      contactSuppressionFor: () => null,
      recordReceipt,
      outboundSends: scratch.outboundSends,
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

const {
  sendEmail,
  gmailSentMessageIdFor,
  withoutReplyPrefix,
  resolveLegacyOneShotSend,
  outboundSendKey,
} = await import("../src/oneshot.ts");
const { listPaymentHolds, resolvePaymentHold } = await import("../src/payment-holds.ts");
const { SendClaimLostError, withSendFence } = await import("../src/send-fence.ts");
const { _resetGmailCache } = await import("../src/gmail.ts");
const { Ledger } = await import("../src/ledger.ts");
let scratch: InstanceType<typeof Ledger>;

const GMAIL = "gmail:alpha@gmail.com";
const ONESHOT = "oneshot-alpha";
const INTRO_ID = "<CAintro123@mail.gmail.com>";
const GMAIL_KEYS = ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"] as const;
let envSnapshot: Record<string, string | undefined> = {};
let n = 0;

beforeEach(() => {
  envSnapshot = {};
  for (const k of GMAIL_KEYS) {
    envSnapshot[k] = process.env[k];
    process.env[k] = "test";
  }
  _resetGmailCache();
  recordReceipt.mockClear();
  emailMock.mockClear();
  scratch = new Ledger(":memory:");
  tokenStoreOverride = { [GMAIL]: { refreshToken: "rt-alpha", address: "alpha@gmail.com" } };
});

afterEach(() => {
  for (const k of GMAIL_KEYS) {
    if (envSnapshot[k] === undefined) delete process.env[k];
    else process.env[k] = envSnapshot[k];
  }
  _resetGmailCache();
  vi.unstubAllGlobals();
  delete process.env["AGENT_PRIVATE_KEY"];
});

function recipient(): string {
  return `beta-${Date.now()}-${n++}@example.org`;
}

function stubGmailFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string | URL) => {
    const u = String(url);
    if (new URL(u).host === "oauth2.googleapis.com") {
      return new Response(JSON.stringify({ access_token: "at", expires_in: 3600 }), {
        status: 200,
      });
    }
    if (u.endsWith("/profile")) {
      return new Response(JSON.stringify({ emailAddress: "alpha@gmail.com" }), { status: 200 });
    }
    if (u.endsWith("/messages/send")) {
      return new Response(JSON.stringify({ id: "gm-2", threadId: "th-intro" }), { status: 200 });
    }
    if (u.includes("/messages/gm-intro?")) {
      return new Response(
        JSON.stringify({
          id: "gm-intro",
          threadId: "th-intro",
          internalDate: "0",
          payload: { headers: [{ name: "Message-ID", value: INTRO_ID }] },
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected fetch: ${u}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function gmailSend(fetchMock: ReturnType<typeof vi.fn>): { raw: string; threadId?: string } {
  const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/messages/send"));
  const body = JSON.parse(String((call![1] as RequestInit).body)) as {
    raw: string;
    threadId?: string;
  };
  return { ...body, raw: Buffer.from(body.raw, "base64url").toString("utf8") };
}

describe("withoutReplyPrefix", () => {
  it("drops one leading Re: in any case", () => {
    expect(withoutReplyPrefix("Re: alpha")).toBe("alpha");
    expect(withoutReplyPrefix("RE:alpha")).toBe("alpha");
    expect(withoutReplyPrefix("alpha re: beta")).toBe("alpha re: beta");
  });
});

describe("gmail: a follow-up into the first email's thread", () => {
  beforeEach(() => {
    cfgOverride = {
      emailIdentities: [{ id: GMAIL, provider: "gmail", maxPerDay: 50, warmup: null }],
    };
  });

  it("attaches the thread id and sets In-Reply-To/References", async () => {
    const fetchMock = stubGmailFetch();
    const to = recipient();
    const key = `gtm:test:email:alpha:${to}:1`;
    const out = await sendEmail(
      {
        to,
        subject: "Re: alpha pipeline",
        body: "one more thing",
        idempotencyKey: key,
        thread: {
          identityId: GMAIL,
          inReplyTo: INTRO_ID,
          references: [INTRO_ID],
          gmailThreadId: "th-intro",
        },
      },
      { playName: "alpha" },
    );
    const sent = gmailSend(fetchMock);
    expect(sent.threadId).toBe("th-intro");
    expect(sent.raw).toContain(`In-Reply-To: ${INTRO_ID}`);
    expect(sent.raw).toContain(`References: ${INTRO_ID}`);
    expect(sent.raw).toContain("Subject: Re: alpha pipeline");
    expect(out.subject).toBe("Re: alpha pipeline");
    expect(scratch.outboundSends.get(key)).toMatchObject({
      transport: "gmail",
      inReplyTo: INTRO_ID,
      references: [INTRO_ID],
    });
  });

  it("an interrupted reply from before thread ids were stored is resent into the same Gmail thread", async () => {
    const fetchMock = stubGmailFetch();
    const to = recipient();
    const key = `gtm:test:email:alpha:${to}:1`;
    scratch.outboundSends.claim({
      key,
      identityId: GMAIL,
      transport: "gmail",
      recipient: to,
      subject: "Re: alpha pipeline",
      body: "one more thing",
      messageId: null,
      sentEvidence: true,
      inReplyTo: INTRO_ID,
      references: [INTRO_ID],
    });
    scratch.outboundSends.mark(key, "uncertain");
    scratch.outboundSends.mark(key, "failed");
    await sendEmail(
      {
        to,
        subject: "Re: alpha pipeline",
        body: "one more thing",
        idempotencyKey: key,
        thread: {
          identityId: GMAIL,
          inReplyTo: INTRO_ID,
          references: [INTRO_ID],
          gmailThreadId: "th-intro",
        },
      },
      { playName: "alpha" },
    );
    const sent = gmailSend(fetchMock);
    expect(sent.threadId).toBe("th-intro");
    expect(sent.raw).toContain(`In-Reply-To: ${INTRO_ID}`);
  });

  it("such a reply takes no thread id from an attempt that answers another email", async () => {
    const fetchMock = stubGmailFetch();
    const to = recipient();
    const key = `gtm:test:email:alpha:${to}:1`;
    scratch.outboundSends.claim({
      key,
      identityId: GMAIL,
      transport: "gmail",
      recipient: to,
      subject: "Re: alpha pipeline",
      body: "one more thing",
      messageId: null,
      sentEvidence: true,
      inReplyTo: INTRO_ID,
      references: [INTRO_ID],
    });
    scratch.outboundSends.mark(key, "uncertain");
    scratch.outboundSends.mark(key, "failed");
    const other = "<CAother456@mail.gmail.com>";
    await sendEmail(
      {
        to,
        subject: "Re: beta pipeline",
        body: "redrafted",
        idempotencyKey: key,
        thread: {
          identityId: GMAIL,
          inReplyTo: other,
          references: [other],
          gmailThreadId: "th-other",
        },
      },
      { playName: "alpha" },
    );
    const sent = gmailSend(fetchMock);
    expect(sent.threadId).toBeUndefined();
    expect(sent.raw).toContain(`In-Reply-To: ${INTRO_ID}`);
    expect(sent.raw).toContain(`References: ${INTRO_ID}`);
    expect(sent.raw).toContain("Subject: Re: alpha pipeline");
    expect(sent.raw).not.toContain("redrafted");
  });

  it("from another sender: no thread id, no headers, no Re:", async () => {
    const fetchMock = stubGmailFetch();
    const to = recipient();
    await sendEmail(
      {
        to,
        subject: "Re: alpha pipeline",
        body: "b",
        idempotencyKey: `gtm:test:email:alpha:${to}:1`,
        thread: { identityId: "gmail:beta@gmail.com", inReplyTo: INTRO_ID, gmailThreadId: "t" },
      },
      { playName: "alpha" },
    );
    const sent = gmailSend(fetchMock);
    expect(sent.threadId).toBeUndefined();
    expect(sent.raw).not.toContain("In-Reply-To");
    expect(sent.raw).not.toContain("References");
    expect(sent.raw).toContain("Subject: alpha pipeline");
  });

  it("reads the RFC Message-ID Gmail assigned to a sent email", async () => {
    stubGmailFetch();
    expect(await gmailSentMessageIdFor(GMAIL, "gm-intro")).toBe(INTRO_ID);
    // Not a Gmail identity in the pool: nothing to look up.
    expect(await gmailSentMessageIdFor("gmail:nobody@gmail.com", "gm-intro")).toBeNull();
  });
});

describe("oneshot: a follow-up into the first email's thread", () => {
  beforeEach(() => {
    process.env["AGENT_PRIVATE_KEY"] = "0xtest";
    cfgOverride = {
      emailIdentities: [
        {
          id: ONESHOT,
          provider: "oneshot",
          sendingDomain: "alpha.example.com",
          maxPerDay: null,
          warmup: null,
        },
      ],
    };
  });

  it.each(["confirmation_required", "setup_required", "setup_pending"])(
    "%s creates no receipt and permits sending after setup",
    async (status) => {
      const to = recipient();
      const key = `setup:${to}`;
      emailMock.mockResolvedValueOnce({
        status,
        request_id: "",
        cost: 0,
        email: { id: "", provider_message_id: "", status },
      });
      await expect(
        sendEmail(
          { to, subject: "hello", body: "body", idempotencyKey: key },
          { playName: "alpha" },
        ),
      ).rejects.toMatchObject({ name: "EmailSetupRequiredError" });
      expect(recordReceipt).not.toHaveBeenCalled();
      expect(scratch.outboundSends.get(key)?.status).toBe("failed");
      await sendEmail(
        { to, subject: "hello", body: "body", idempotencyKey: key },
        { playName: "alpha" },
      );
      expect(recordReceipt).toHaveBeenCalledTimes(1);
      expect(scratch.outboundSends.get(key)?.status).toBe("confirmed");
      expect(emailMock.mock.calls[0]![0]).not.toHaveProperty("from_mailbox");
    },
  );

  it("keeps an accepted job timeout uncertain and never dispatches it twice", async () => {
    const to = recipient();
    const key = `timeout:${to}`;
    emailMock.mockRejectedValueOnce(
      Object.assign(new Error("polling timed out"), { name: "JobTimeoutError", jobId: "job_sent" }),
    );
    const input = { to, subject: "hello", body: "body", idempotencyKey: key };
    await expect(sendEmail(input, { playName: "alpha" })).rejects.toMatchObject({
      name: "UncertainSendError",
    });
    expect(recordReceipt).not.toHaveBeenCalled();
    expect(scratch.outboundSends.get(key)?.status).toBe("uncertain");
    await expect(sendEmail(input, { playName: "alpha" })).rejects.toThrow();
    expect(emailMock).toHaveBeenCalledTimes(1);
  });

  it.each(["failed", "error"])("explicit %s results remain definite failures", async (status) => {
    const to = recipient();
    const key = `failure:${to}`;
    emailMock.mockResolvedValueOnce({
      status,
      request_id: "",
      cost: 0,
      email: { id: "", provider_message_id: "", status },
    });
    await expect(
      sendEmail({ to, subject: "hello", body: "body", idempotencyKey: key }, { playName: "alpha" }),
    ).rejects.toMatchObject({ name: "EmailSendFailedError" });
    expect(recordReceipt).not.toHaveBeenCalled();
    expect(scratch.outboundSends.get(key)?.status).toBe("failed");
    await sendEmail(
      { to, subject: "hello", body: "corrected", idempotencyKey: key },
      { playName: "alpha" },
    );
    expect(scratch.outboundSends.get(key)?.status).toBe("confirmed");
  });
  it("sends nothing when the claim is lost while the SDK initializes", async () => {
    const to = recipient();
    const key = `claim:${to}`;
    // Held at the routing check, taken over by the time the SDK is ready.
    let asked = 0;
    const err = await withSendFence(
      { ledger: "unused", queueId: 1, marker: "m" },
      () =>
        sendEmail(
          { to, subject: "hello", body: "body", idempotencyKey: key },
          { playName: "alpha" },
        ),
      () => asked++ === 0,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SendClaimLostError);
    expect(asked).toBe(2);
    expect(emailMock).not.toHaveBeenCalled();
    expect(scratch.outboundSends.get(key) ?? null).toBeNull();
  });

  const thread = { identityId: ONESHOT, oneshotEmailId: "em-intro" };

  it("passes reply_to_email_id with the Re: subject", async () => {
    const to = recipient();
    const out = await sendEmail(
      { to, subject: "Re: alpha", body: "b", idempotencyKey: `k:${to}`, thread },
      { playName: "alpha" },
    );
    expect(emailMock).toHaveBeenCalledTimes(1);
    const opts = emailMock.mock.calls[0]![0] as { reply_to_email_id?: string; subject: string };
    expect(opts.reply_to_email_id).toBe("em-intro");
    expect(opts.subject).toBe("Re: alpha");
    expect(out.subject).toBe("Re: alpha");
  });

  it("reply_target_not_found: retries once as a new email under the same key", async () => {
    const to = recipient();
    const key = `k:${to}`;
    emailMock.mockRejectedValueOnce(
      Object.assign(new Error("Email quote failed"), {
        statusCode: 404,
        responseBody: JSON.stringify({ error: "reply_target_not_found" }),
      }),
    );
    const out = await sendEmail(
      { to, subject: "Re: alpha", body: "b", idempotencyKey: key, thread },
      { playName: "alpha" },
    );
    expect(emailMock).toHaveBeenCalledTimes(2);
    const [first, retry] = emailMock.mock.calls.map(
      (c) => c[0] as { reply_to_email_id?: string; subject: string; idempotencyKey: string },
    );
    expect(first!.reply_to_email_id).toBe("em-intro");
    expect(retry!.reply_to_email_id).toBeUndefined();
    expect(retry!.subject).toBe("alpha");
    expect(retry!.idempotencyKey).not.toBe(first!.idempotencyKey);
    expect(out.subject).toBe("alpha");
    // One email, one receipt, one row.
    expect(recordReceipt).toHaveBeenCalledTimes(1);
    expect(scratch.outboundSends.get(key)).toMatchObject({
      status: "confirmed",
      subject: "alpha",
      attempts: 2,
    });
  });

  it.each([true, false])(
    "requireThread=%s controls threading independently of the subject",
    async (requireThread) => {
      const to = recipient();
      await sendEmail(
        {
          to,
          subject: "Scheduling thread",
          body: "b",
          idempotencyKey: `k:${to}`,
          thread,
          requireThread,
        },
        { playName: "alpha" },
      );
      expect(emailMock.mock.calls[0]![0]).toMatchObject({ subject: "Scheduling thread" });
      expect(emailMock.mock.calls[0]![0]["reply_to_email_id"]).toBe(
        requireThread ? "em-intro" : undefined,
      );
    },
  );

  it("retries and replays a required-thread send with a non-Re subject in the same thread", async () => {
    const to = recipient();
    const key = `k:${to}`;
    const input = {
      to,
      subject: "Scheduling thread",
      body: "b",
      idempotencyKey: key,
      thread,
      requireThread: true,
    };
    emailMock.mockRejectedValueOnce(
      Object.assign(new Error("Email send failed"), {
        statusCode: 404,
        responseBody: JSON.stringify({ error: "reply_target_not_found" }),
      }),
    );
    await expect(sendEmail(input, { playName: "alpha" })).rejects.toMatchObject({
      name: "ThreadUnavailableError",
    });
    const sent = await sendEmail(input, { playName: "alpha" });
    const replay = await sendEmail(input, { playName: "alpha" });
    expect(replay.receiptId).toBe(sent.receiptId);
    expect(replay.subject).toBe("Scheduling thread");
    expect(emailMock).toHaveBeenCalledTimes(2);
    for (const [opts] of emailMock.mock.calls) {
      expect(opts).toMatchObject({
        subject: "Scheduling thread",
        reply_to_email_id: "em-intro",
      });
    }
    expect(recordReceipt).toHaveBeenCalledTimes(1);
    expect(scratch.outboundSends.get(key)).toMatchObject({
      status: "confirmed",
      threadKey: "em-intro",
      attempts: 2,
    });
  });

  it.each([false, true])(
    "required-thread retry escapes cached refusal and preserves its key after uncertainty=%s",
    async (uncertain) => {
      const to = recipient();
      const key = `k:${to}`;
      const holdsBefore = new Set(listPaymentHolds().map((h) => h.key));
      const success = emailMock.getMockImplementation()!;
      let refusedKey: unknown;
      let timeout = uncertain;
      const input = {
        to,
        subject: "Re: alpha",
        body: "b",
        idempotencyKey: key,
        thread,
        requireThread: true,
      };
      await emailMock.withImplementation(
        async (opts) => {
          refusedKey ??= opts["idempotencyKey"];
          if (opts["idempotencyKey"] === refusedKey)
            throw Object.assign(new Error("Email send failed"), {
              statusCode: 404,
              responseBody: JSON.stringify({ error: "reply_target_not_found" }),
            });
          if (timeout) {
            timeout = false;
            throw new Error("Job timed out after 120s");
          }
          return success(opts);
        },
        async () => {
          await expect(sendEmail(input, { playName: "alpha" })).rejects.toMatchObject({
            name: "ThreadUnavailableError",
            gap: "reply-target",
          });
          expect(recordReceipt).not.toHaveBeenCalled();
          expect(scratch.outboundSends.get(key)).toMatchObject({
            status: "failed",
            providerKeyGeneration: 1,
          });
          if (uncertain) {
            await expect(sendEmail(input, { playName: "alpha" })).rejects.toThrow(
              /may have gone out/,
            );
            await expect(sendEmail(input, { playName: "alpha" })).rejects.toThrow(
              /unknown outcome/,
            );
            expect(emailMock).toHaveBeenCalledTimes(2);
            const hold = listPaymentHolds().find((h) => !holdsBefore.has(h.key))!;
            resolvePaymentHold(
              hold.key,
              hold.claim_token,
              "Confirmed non-execution and reconciled payment",
            );
            scratch.outboundSends.mark(key, "failed");
          }
          const out = await sendEmail(input, { playName: "alpha" });
          expect(out.subject).toBe("Re: alpha");
          expect(emailMock.mock.calls[1]![0]["idempotencyKey"]).not.toBe(refusedKey);
          for (const [opts] of emailMock.mock.calls)
            expect(opts).toMatchObject({ reply_to_email_id: "em-intro" });
          if (uncertain)
            expect(emailMock.mock.calls[2]![0]["idempotencyKey"]).toBe(
              emailMock.mock.calls[1]![0]["idempotencyKey"],
            );
          expect(scratch.outboundSends.get(key)).toMatchObject({
            status: "confirmed",
            providerKeyGeneration: 1,
          });
        },
      );
    },
  );

  it("any other failure is not retried without the thread", async () => {
    const to = recipient();
    const key = `k:${to}`;
    emailMock.mockRejectedValueOnce(new Error("Job timed out after 120s"));
    await expect(
      sendEmail(
        { to, subject: "Re: alpha", body: "b", idempotencyKey: key, thread },
        { playName: "alpha" },
      ),
    ).rejects.toThrow(/may have gone out/);
    expect(emailMock).toHaveBeenCalledTimes(1);
    expect(scratch.outboundSends.get(key)?.status).toBe("uncertain");
  });

  it("an exact resend of the fallback requires reconciliation and preserves content", async () => {
    const holdsBefore = new Set(listPaymentHolds().map((h) => h.key));
    const to = recipient();
    const key = `k:${to}`;
    emailMock.mockRejectedValueOnce(
      Object.assign(new Error("Email quote failed"), { statusCode: 404, responseBody: "" }),
    );
    emailMock.mockRejectedValueOnce(new Error("Job timed out after 120s"));
    await expect(
      sendEmail(
        { to, subject: "Re: alpha", body: "b", idempotencyKey: key, thread },
        { playName: "alpha" },
      ),
    ).rejects.toThrow(/may have gone out/);
    // A sweep alone cannot authorize another paid submission.
    scratch.outboundSends.mark(key, "failed");
    await expect(
      sendEmail(
        { to, subject: "Re: alpha", body: "b", idempotencyKey: key, thread },
        { playName: "alpha" },
      ),
    ).rejects.toThrow(/may have gone out/);
    expect(emailMock).toHaveBeenCalledTimes(2);
    const hold = listPaymentHolds().find((h) => !holdsBefore.has(h.key))!;
    resolvePaymentHold(
      hold.key,
      hold.claim_token,
      "Confirmed non-execution and reconciled payment",
    );
    scratch.outboundSends.mark(key, "failed");
    await sendEmail(
      { to, subject: "Re: alpha", body: "b", idempotencyKey: key, thread },
      { playName: "alpha" },
    );
    const calls = emailMock.mock.calls.map(
      (c) => c[0] as { reply_to_email_id?: string; subject: string; idempotencyKey: string },
    );
    expect(calls).toHaveLength(3);
    expect(calls[2]!.reply_to_email_id).toBeUndefined();
    expect(calls[2]!.subject).toBe("alpha");
    expect(calls[2]!.idempotencyKey).toBe(calls[1]!.idempotencyKey);
  });

  /** A reply whose outcome was unknown, as a row written before reply targets were stored. */
  function interruptedLegacyReply(to: string, key = `legacy:${to}`): string {
    scratch.outboundSends.claim({
      key,
      identityId: ONESHOT,
      transport: "oneshot",
      recipient: to,
      subject: "Re: alpha",
      body: "b",
      messageId: null,
      sentEvidence: false,
    });
    scratch.outboundSends.mark(key, "uncertain");
    scratch.outboundSends.mark(key, "failed");
    return key;
  }

  it.each([
    ["the target today's attempt carries", { thread }],
    ["another target today", { thread: { identityId: ONESHOT, oneshotEmailId: "em-other" } }],
    ["a required thread", { thread, requireThread: true }],
  ])(
    "a row from before reply targets were stored is held under %s: no target is proof of the first one",
    async (_name, attempt) => {
      const to = recipient();
      const key = interruptedLegacyReply(to);
      const before = scratch.outboundSends.get(key)!;
      const input = { to, subject: "Re: alpha", body: "b", idempotencyKey: key, ...attempt };
      for (let i = 0; i < 2; i++) {
        await expect(sendEmail(input, { playName: "alpha" })).rejects.toMatchObject({
          name: "UncertainSendError",
        });
      }
      expect(emailMock).not.toHaveBeenCalled();
      expect(recordReceipt).not.toHaveBeenCalled();
      const { subject, body, threadKey, inReplyTo, references, providerKeyGeneration } = before;
      expect(scratch.outboundSends.get(key)).toMatchObject({
        status: "unresolved",
        exactResend: true,
        subject,
        body,
        threadKey,
        inReplyTo,
        references,
        providerKeyGeneration,
      });
      expect(subject).toBe("Re: alpha");
      expect(threadKey).toBeNull();
    },
  );

  it("such a row with no reply target today is held, not sent as a new email", async () => {
    const to = recipient();
    const key = interruptedLegacyReply(to);
    await expect(
      sendEmail(
        { to, subject: "Re: alpha", body: "b", idempotencyKey: key },
        { playName: "alpha" },
      ),
    ).rejects.toMatchObject({ name: "UncertainSendError" });
    expect(emailMock).not.toHaveBeenCalled();
    expect(scratch.outboundSends.get(key)).toMatchObject({
      status: "unresolved",
      exactResend: true,
    });
  });

  it("disposes a legacy unknown outcome only with its matching accepted receipt, then replays without dispatch", async () => {
    const to = recipient();
    const key = interruptedLegacyReply(
      to,
      outboundSendKey({ play: "alpha", who: "prospect:7", step: 1 }),
    );
    const input = { to, subject: "Re: alpha", body: "b", idempotencyKey: key };
    await expect(sendEmail(input, { playName: "alpha" })).rejects.toMatchObject({
      name: "UncertainSendError",
    });
    let requestNumber = 0;
    const receipt = (subject: string, status = "sent") =>
      scratch.recordReceipt({
        playName: "alpha",
        callType: "email.send",
        senderIdentity: ONESHOT,
        oneshotRequestId: `accepted-request-${++requestNumber}`,
        signedReceipt: {
          status,
          request_id: `accepted-request-${requestNumber}`,
          email: { id: "accepted-email", status },
        },
        decisionContext: {
          source: "cadence",
          prospectId: 7,
          prospectEmail: to,
          stepIndex: 1,
          subject,
        },
      });
    for (const id of [receipt("different subject"), receipt("Re: alpha", "failed")]) {
      expect(() => resolveLegacyOneShotSend(key, id)).toThrow(/matching accepted/);
      expect(scratch.outboundSends.get(key)?.status).toBe("unresolved");
    }
    const receiptId = receipt("Re: alpha");
    resolveLegacyOneShotSend(key, receiptId);
    expect(scratch.outboundSends.get(key)).toMatchObject({
      status: "confirmed",
      receiptId,
      threadKey: null,
    });
    expect(await sendEmail(input, { playName: "alpha" })).toMatchObject({ receiptId });
    expect(emailMock).not.toHaveBeenCalled();
    expect(recordReceipt).not.toHaveBeenCalled();
  });

  it("keeps unresolved sends uncertain to old workers and refuses their retry or acknowledgment", async () => {
    const to = recipient();
    const key = interruptedLegacyReply(to);
    const input = { to, subject: "Re: alpha", body: "b", idempotencyKey: key };
    await expect(sendEmail(input, { playName: "alpha" })).rejects.toMatchObject({
      name: "UncertainSendError",
    });
    const db = (scratch as unknown as { db: Database }).db;
    // Older claim code treats unfamiliar statuses as accepted, but holds uncertain.
    expect(db.query("SELECT status FROM outbound_sends WHERE key = ?").get(key)).toEqual({
      status: "uncertain",
    });
    for (const status of ["failed", "not_found", "confirmed", "submitted"]) {
      expect(() =>
        db.query("UPDATE outbound_sends SET status = ? WHERE key = ?").run(status, key),
      ).toThrow(/unresolved.*evidence/);
    }
    expect(scratch.outboundSends.get(key)?.status).toBe("unresolved");
    expect(scratch.outboundSends.listUnconfirmed({ minAgeMs: 0, limit: 10 })).toEqual([]);
    await expect(sendEmail(input, { playName: "alpha" })).rejects.toMatchObject({
      name: "UncertainSendError",
    });
    expect(emailMock).not.toHaveBeenCalled();
    expect(recordReceipt).not.toHaveBeenCalled();
  });

  it("a Re: subject sent with no thread is stored as it went out, and resent the same way", async () => {
    const holdsBefore = new Set(listPaymentHolds().map((h) => h.key));
    const to = recipient();
    const key = `k:${to}`;
    const input = { to, subject: "Re: alpha", body: "b", idempotencyKey: key };
    emailMock.mockRejectedValueOnce(new Error("Job timed out after 120s"));
    await expect(sendEmail(input, { playName: "alpha" })).rejects.toThrow(/may have gone out/);
    expect(scratch.outboundSends.get(key)).toMatchObject({ subject: "alpha", threadKey: null });
    const hold = listPaymentHolds().find((h) => !holdsBefore.has(h.key))!;
    resolvePaymentHold(
      hold.key,
      hold.claim_token,
      "Confirmed non-execution and reconciled payment",
    );
    scratch.outboundSends.mark(key, "failed");
    await sendEmail(input, { playName: "alpha" });
    const calls = emailMock.mock.calls.map(
      (c) => c[0] as { reply_to_email_id?: string; subject: string; idempotencyKey: string },
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ subject: "alpha", idempotencyKey: calls[0]!.idempotencyKey });
    expect(calls[1]!.reply_to_email_id).toBeUndefined();
  });

  it("without a OneShot email id: a new email, no Re:", async () => {
    const to = recipient();
    await sendEmail(
      {
        to,
        subject: "Re: alpha",
        body: "b",
        idempotencyKey: `k:${to}`,
        thread: { identityId: ONESHOT, inReplyTo: INTRO_ID },
      },
      { playName: "alpha" },
    );
    const opts = emailMock.mock.calls[0]![0] as { reply_to_email_id?: string; subject: string };
    expect(opts.reply_to_email_id).toBeUndefined();
    expect(opts.subject).toBe("alpha");
  });
});
