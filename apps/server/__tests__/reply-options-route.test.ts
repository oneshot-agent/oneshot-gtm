import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyDraftSet, ReplyThread } from "@oneshot-gtm/shared-types";
const generate = vi.fn();
const improve = vi.fn();
const sdk = vi.fn();
const emailSend = vi.fn();
vi.mock("../src/linkedin-client.ts", () => ({ callLinkedIn: (...a: unknown[]) => sdk(...a) }));
vi.mock("../src/linkedin-sync.ts", () => ({ refreshLinkedInInbox: async () => {} }));
vi.mock("../src/api/replies-view.ts", () => ({
  collectReplies: async () => ({ threads: [] }),
  threadContextVersion: (t: { contextVersion: string }) => t.contextVersion,
}));
vi.mock("../src/api/inbox.ts", () => ({
  listInboxRoute: vi.fn(),
  draftReplyRoute: vi.fn(),
  saveDraftRoute: vi.fn(),
  steerRoute: vi.fn(),
  archiveInboxConversationRoute: vi.fn(),
  sendReplyRoute: (...a: unknown[]) => emailSend(...a),
}));
vi.mock("@oneshot-gtm/plays", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays")),
  generateReplyOptions: (...a: unknown[]) => generate(...a),
  improveReplyOption: (...a: unknown[]) => improve(...a),
}));
const { getReplyReviewStore, getLinkedInInboxStore, getLedger, loadConfig, saveConfig } =
  await import("@oneshot-gtm/core");
const ledgerForTests = (await import("@oneshot-gtm/core")).getLedger();
const {
  replyGenerateRoute,
  replyDraftSaveRoute,
  replyImproveRoute,
  replySendRoute,
  replyStateRoute,
  replyProspectsRoute,
  replyLearningRoute,
  replyOptionsContext,
} = await import("../src/api/replies.ts");
const review = getReplyReviewStore();
const linkedin = getLinkedInInboxStore();
const req = (body: unknown, origin = "http://localhost:3030") =>
  new Request("http://localhost:3030/api/replies", {
    method: "POST",
    // The Host the request gate requires: on the host machine, so the owner.
    headers: { "content-type": "application/json", origin, host: "localhost:3030" },
    body: JSON.stringify(body),
  });
const drafts = (): ReplyDraftSet => ({
  id: "generation",
  revision: 0,
  contextVersion: "context",
  read: "Question",
  originals: { direct: "Answer", technical: "Detail", warm: "Thanks" },
  edits: { direct: "My edited answer", technical: "Detail", warm: "Thanks" },
  moves: { direct: "answer", technical: "check", warm: "ask" },
  flags: { direct: [], technical: [], warm: [] },
  setFlags: [],
  selected: "direct",
  steer: "",
  generated: true,
});
function seed(channel: "email" | "linkedin" = "email") {
  const t: ReplyThread = {
    key: channel,
    channel,
    name: "Ada",
    company: null,
    address: "ada@example.com",
    subject: "Question",
    workspace: "default",
    prospectId: null,
    messages: [
      {
        id: "in",
        direction: "inbound",
        body: "How does it work?",
        at: "2026-09-17T12:00:00Z",
        human: true,
      },
    ],
    lastActivityAt: "2026-09-17T12:00:00Z",
    archivedAt: null,
    snoozedUntil: null,
    needsReply: true,
    canGenerate: true,
    canSend: true,
    contextVersion: "context",
    drafts: null,
    send: null,
  };
  if (channel === "linkedin") {
    t.accountKey = "wallet:account";
    t.conversationId = "conversation";
  } else
    t.email = {
      id: "in",
      fromEmail: "ada@example.com",
      fromRaw: "Ada",
      subject: "Question",
      body: "How does it work?",
      receivedAt: t.lastActivityAt,
      kind: "human",
      intent: null,
      intentReason: null,
      sourceIdentityId: "gmail:founder@example.com",
      sourceProvider: "gmail",
      threadId: "gmail-thread",
      messageId: "<in>",
      matched: null,
      thread: null,
    };
  review.upsert("test", t);
  return t;
}
/** The conversation's copy of the drafted reply. */
const copy = (id: string, at: string) => ({
  id,
  direction: "outbound" as const,
  body: "My edited answer",
  at,
  human: true,
});
beforeEach(() => {
  for (const table of [
    "reply_learning_state",
    "reply_learning_preferences",
    "reply_learning_observations",
    "reply_learning_artifacts",
  ])
    review.db.exec(`DELETE FROM ${table}`);
  review.db.exec("DELETE FROM review_threads; DELETE FROM review_sends; DELETE FROM review_leases");
  for (const table of ["learning_guidance", "learning_state", "learning_proposals"])
    (ledgerForTests as unknown as { db: { exec: (sql: string) => void } }).db.exec(
      `DELETE FROM ${table}`,
    );
  linkedin.db.exec("DELETE FROM accounts; DELETE FROM conversations");
  linkedin.db.query("INSERT INTO accounts VALUES(?,?)").run(
    "wallet:account",
    JSON.stringify({
      key: "wallet:account",
      wallet: "wallet",
      workspace: "default",
      account: { id: "account", status: "connected", allowed_actions: ["read", "reply"] },
      sync: null,
      checkedAt: null,
      error: null,
    }),
  );
  saveConfig({
    ...loadConfig(),
    productBrief: "TestProduct schedules and invoices field-service jobs.",
    founderVoice: "Plain and direct",
  });
  generate.mockReset().mockResolvedValue({
    drafts: { direct: "First", technical: "Second", warm: "Third" },
    read: "A question",
    moves: { direct: "answer", technical: "check", warm: "ask" },
    flags: { perVariant: { direct: [], technical: [], warm: [] }, set: [] },
  });
  improve.mockReset().mockResolvedValue("Improved current text");
  sdk.mockReset();
  emailSend
    .mockReset()
    .mockResolvedValue(Response.json({ sent: true, id: "email-send", costUsd: 0 }));
});
describe("reply options API", () => {
  it("forwards the persisted send ID for OneShot replies", async () => {
    const t = seed();
    t.email!.sourceProvider = "oneshot";
    t.email!.sourceIdentityId = "oneshot:agent@example.com";
    review.upsert("test", t);
    review.saveDrafts(t.key, drafts(), null);
    const sendId = "oneshot-reply-request-0001";
    expect((await replySendRoute(req({ key: t.key, sendId, revision: 1 }))).status).toBe(200);
    const forwarded = await (emailSend.mock.calls[0]![0] as Request).json();
    expect(forwarded).toMatchObject({ sendRequestId: sendId, replyToEmailId: "in" });
  });
  it.each([true, false])(
    "Gmail reply deadline reconciles through the status checker (in Sent: %s)",
    async (inSent) => {
      const core = await import("@oneshot-gtm/core");
      const inbox =
        await vi.importActual<typeof import("../src/api/inbox.ts")>("../src/api/inbox.ts");
      emailSend.mockImplementation(inbox.sendReplyRoute);
      const cfg = loadConfig();
      core.registerGmailIdentity({ address: "founder@example.com", refreshToken: "test-refresh" });
      vi.stubEnv("GMAIL_CLIENT_ID", "test-client");
      vi.stubEnv("GMAIL_CLIENT_SECRET", "test-secret");
      core._resetGmailCache();
      vi.useFakeTimers();
      try {
        const t = seed();
        review.saveDrafts(t.key, drafts(), null);
        const sendId = inSent ? "gmail-deadline-landed" : "gmail-deadline-missing";
        const key = core.replySendKey(sendId);
        const start = Date.now();
        let sendSignal: AbortSignal | null | undefined;
        const send = vi.fn((_url: string, init?: RequestInit) => {
          sendSignal = init?.signal;
          // Google accepts the request; its success body stalls beyond 30 seconds.
          return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });
        });
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string | URL, init?: RequestInit) => {
            const u = String(url);
            if (new URL(u).hostname === "oauth2.googleapis.com")
              return Response.json({ access_token: "test-access", expires_in: 3600 });
            if (u.endsWith("/profile"))
              return Response.json({ emailAddress: "founder@example.com" });
            if (u.endsWith("/messages/send")) return send(u, init);
            if (u.includes("/messages?")) {
              expect(new URL(u).searchParams.get("q")).toContain("in:sent to:ada@example.com");
              return Response.json({ messages: inSent ? [{ id: "sent-reply" }] : [] });
            }
            if (u.includes("/messages/sent-reply?"))
              return Response.json({
                id: "sent-reply",
                internalDate: String(start),
                payload: {
                  headers: [
                    { name: "Subject", value: "Re: Question" },
                    { name: "Message-ID", value: "<sent-reply@gmail>" },
                    { name: "In-Reply-To", value: "<in>" },
                  ],
                },
              });
            throw new Error(`unexpected fetch: ${u}`);
          }),
        );
        const pending = replySendRoute(req({ key: t.key, sendId, revision: 1 }));
        await vi.advanceTimersByTimeAsync(core.GMAIL_TIMEOUT_MS);
        expect(await (await pending).json()).toMatchObject({ status: "uncertain" });
        expect(sendSignal?.aborted).toBe(true);
        expect(getLedger().outboundSends.get(key)).toMatchObject({
          status: "uncertain",
          transport: "gmail",
          identityId: t.email!.sourceIdentityId,
          recipient: "ada@example.com",
          subject: "Re: Question",
          body: "My edited answer",
          inReplyTo: "<in>",
          references: ["<in>"],
          sentEvidence: true,
        });
        expect(
          (await replySendRoute(req({ key: t.key, sendId: "gmail-another-request", revision: 1 })))
            .status,
        ).toBe(409);
        const sweep = (nowMs: number) =>
          core.runOutboundConfirmations({
            outbound: getLedger().outboundSends,
            delivery: getLedger().sendDelivery,
            nowMs,
          });
        await sweep(start + core.CONFIRM_MIN_AGE_MS);
        const checked = await (await replySendRoute(req({ key: t.key, check: true }))).json();
        expect(checked).toMatchObject({ status: inSent ? "sent" : "uncertain" });
        if (inSent) {
          expect(review.get(t.key)?.drafts?.edits.direct).toBe("");
          // Bypass the composer too: replaying the same request cannot submit again.
          await core.replyEmail(
            {
              identityId: t.email!.sourceIdentityId!,
              to: "ada@example.com",
              subject: "Question",
              body: "My edited answer",
              sendRequestId: sendId,
              threadId: "gmail-thread",
              inReplyTo: "<in>",
            },
            { playName: "inbox-reply" },
          );
          expect(
            getLedger().countEmailSendsSince(t.email!.sourceIdentityId!, "2000-01-01 00:00:00"),
          ).toBe(0);
        } else {
          await sweep(start + core.UNCERTAIN_SETTLE_MS);
          expect(
            await (await replySendRoute(req({ key: t.key, check: true }))).json(),
          ).toMatchObject({ status: "failed" });
          expect(review.get(t.key)?.drafts?.edits.direct).toBe("My edited answer");
          send.mockImplementation(() =>
            Response.json({ id: "retry-reply", threadId: "gmail-thread" }),
          );
          expect(
            await (
              await replySendRoute(req({ key: t.key, sendId: "gmail-retry-request", revision: 1 }))
            ).json(),
          ).toMatchObject({ status: "sent" });
        }
        expect(send).toHaveBeenCalledTimes(inSent ? 1 : 2);
        const wire = JSON.parse(String(send.mock.calls[0]![1]!.body));
        expect(wire.threadId).toBe("gmail-thread");
        expect(Buffer.from(wire.raw, "base64url").toString()).toContain("In-Reply-To: <in>");
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        core._resetGmailCache();
        saveConfig(cfg);
      }
    },
  );

  it("does not disclose workspace prospects in demo mode", async () => {
    const previous = process.env.ONESHOT_GTM_DEMO;
    process.env.ONESHOT_GTM_DEMO = "1";
    try {
      const response = await replyProspectsRoute(
        new Request("http://localhost:3030/api/replies/prospects"),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ prospects: [] });
    } finally {
      if (previous === undefined) delete process.env.ONESHOT_GTM_DEMO;
      else process.env.ONESHOT_GTM_DEMO = previous;
    }
  });
  it("returns three channel-aware options without replacing existing edits, then reuses accepted options", async () => {
    const t = seed();
    const saved = review.saveDrafts(t.key, drafts(), null);
    const cached = await replyGenerateRoute(req({ key: t.key }));
    expect(await cached.json()).toMatchObject({ id: "generation" });
    expect(generate).not.toHaveBeenCalled();
    const generated = await replyGenerateRoute(
      req({ key: t.key, force: true, steer: "No meeting ask" }),
    );
    expect(generated.status).toBe(200);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "email",
        steer: "No meeting ask",
        primaryBrief: "TestProduct schedules and invoices field-service jobs.",
      }),
    );
    expect(review.get(t.key)?.drafts).toEqual(saved);
  });
  it("saves a finished generation when there is nothing to protect, keeping a single email draft", async () => {
    const t = seed();
    t.email!.thread = { draftBody: "My own draft", sent: [], steer: "", status: "needs_decision" };
    review.upsert("test", t);
    const result = await (await replyGenerateRoute(req({ key: t.key }))).json();
    expect(result).toMatchObject({ saved: true, revision: 1, generated: true });
    const stored = review.get(t.key)!.drafts!;
    expect(stored).toMatchObject({
      id: result.id,
      contextVersion: "context",
      originals: { direct: "First", technical: "Second", warm: "Third" },
      edits: { direct: "My own draft", technical: "Second", warm: "Third" },
    });
    expect(stored).not.toHaveProperty("saved");
    // The next open takes the stored set: no second generation.
    expect(await (await replyGenerateRoute(req({ key: t.key }))).json()).toMatchObject({
      id: result.id,
      saved: true,
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it("replaces an untouched set for an earlier state, never one with edits", async () => {
    const t = seed();
    const untouched = { ...drafts(), contextVersion: "earlier" };
    untouched.edits = { ...untouched.originals };
    review.saveDrafts(t.key, untouched, null);
    const replaced = await (await replyGenerateRoute(req({ key: t.key }))).json();
    expect(replaced).toMatchObject({ saved: true, revision: 2 });
    expect(review.get(t.key)!.drafts!.edits.direct).toBe("First");
    // Edits to protect: the result is only a suggestion and the stored set stays.
    const edited = review.saveDrafts(t.key, { ...drafts(), contextVersion: "earlier" }, 2);
    const suggestion = await (await replyGenerateRoute(req({ key: t.key }))).json();
    expect(suggestion).toMatchObject({ saved: false, revision: 3 });
    expect(review.get(t.key)!.drafts).toEqual(edited);
  });
  it("keeps options the founder emptied and anything saved while it ran", async () => {
    const t = seed();
    const cleared = { ...drafts(), contextVersion: "earlier" };
    cleared.edits = { direct: "", technical: "Detail", warm: "Thanks" };
    review.saveDrafts(t.key, cleared, null);
    expect(await (await replyGenerateRoute(req({ key: t.key }))).json()).toMatchObject({
      saved: false,
    });
    // A steer saved mid-generation is newer than the generation.
    const other = seed("linkedin");
    generate.mockImplementationOnce(async () => {
      review.saveDrafts(
        other.key,
        {
          ...drafts(),
          generated: false,
          edits: { direct: "", technical: "", warm: "" },
          steer: "No pricing",
        },
        null,
      );
      return {
        drafts: { direct: "First", technical: "Second", warm: "Third" },
        read: "",
        moves: {},
        flags: { perVariant: { direct: [], technical: [], warm: [] }, set: [] },
      };
    });
    expect(await (await replyGenerateRoute(req({ key: other.key }))).json()).toMatchObject({
      saved: false,
    });
    expect(review.get(other.key)!.drafts).toMatchObject({ steer: "No pricing", generated: false });
  });
  it("waits for a generation already running and returns what it saved", async () => {
    const t = seed();
    const lease = review.claim(`generate:${t.key}`)!;
    const waiting = replyGenerateRoute(req({ key: t.key }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const saved = review.saveDrafts(t.key, drafts(), null);
    review.release(`generate:${t.key}`, lease);
    const response = await waiting;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: saved.id, saved: true });
    expect(generate).not.toHaveBeenCalled();
  });
  it("improves the current edited text and never writes it over a newer save", async () => {
    const t = seed();
    review.saveDrafts(t.key, drafts(), null);
    const response = await replyImproveRoute(
      req({
        key: t.key,
        variant: "direct",
        text: "My intentional changes",
        feedback: "Keep the question",
      }),
    );
    expect(response.status).toBe(200);
    expect(improve).toHaveBeenCalledWith(
      expect.anything(),
      "My intentional changes",
      "Answer",
      "Keep the question",
    );
    expect(review.get(t.key)?.drafts?.edits.direct).toBe("My edited answer");
  });
  it("rejects stale autosaves and cross-origin mutations", async () => {
    const t = seed();
    review.saveDrafts(t.key, drafts(), null);
    expect(
      (await replyDraftSaveRoute(req({ key: t.key, drafts: drafts(), expectedRevision: null })))
        .status,
    ).toBe(409);
    expect(
      (
        await replyStateRoute(
          req({ key: t.key, action: "snooze", observedReplyIds: ["in"] }, "https://evil.example"),
        )
      ).status,
    ).toBe(403);
    expect(
      (await replyStateRoute(req({ key: t.key, action: "snooze", observedReplyIds: [] }))).status,
    ).toBe(409);
  });
  it("sends only the selected saved email body with the original thread metadata", async () => {
    const t = seed();
    const d = drafts();
    d.selected = "technical";
    d.edits.technical = "My technical edit";
    review.saveDrafts(t.key, d, null);
    const response = await replySendRoute(
      req({ key: t.key, sendId: "1234567890123456", revision: 1 }),
    );
    expect(await response.json()).toMatchObject({
      status: "sent",
      body: "My technical edit",
      variant: "technical",
    });
    const forwarded = emailSend.mock.calls[0]![0] as Request;
    expect(await forwarded.json()).toMatchObject({
      body: "My technical edit",
      threadId: "gmail-thread",
      inReplyTo: "<in>",
      identityId: "gmail:founder@example.com",
    });
    await replySendRoute(req({ key: t.key, sendId: "1234567890123456", revision: 1 }));
    expect(emailSend).toHaveBeenCalledTimes(1);
  });
  it("allows retry after a definite email failure and reconciles uncertain mailbox delivery", async () => {
    const t = seed();
    review.saveDrafts(t.key, drafts(), null);
    emailSend.mockResolvedValueOnce(
      Response.json(
        { error: "Reply was not sent. Check mailbox settings and retry." },
        { status: 400 },
      ),
    );
    expect(
      await (
        await replySendRoute(req({ key: t.key, sendId: "1234567890123456", revision: 1 }))
      ).json(),
    ).toMatchObject({ status: "failed" });
    expect(review.get(t.key)?.drafts?.edits.direct).toBe("My edited answer");
    emailSend.mockResolvedValueOnce(
      Response.json({ error: "Delivery uncertain" }, { status: 400 }),
    );
    expect(
      await (
        await replySendRoute(req({ key: t.key, sendId: "2222222222222222", revision: 1 }))
      ).json(),
    ).toMatchObject({ status: "uncertain" });
    const attempt = vi
      .spyOn(getLedger().outboundSends, "get")
      .mockImplementation((key) =>
        key.endsWith(":reply:2222222222222222")
          ? ({ status: "confirmed", submittedAt: "2026-09-17T13:00:00Z" } as never)
          : null,
      );
    try {
      expect(await (await replySendRoute(req({ key: t.key, check: true }))).json()).toMatchObject({
        status: "sent",
      });
      expect(review.get(t.key)?.drafts?.edits.direct).toBe("");
      expect(emailSend).toHaveBeenCalledTimes(2);
    } finally {
      attempt.mockRestore();
    }
  });
  it("keeps an accepted LinkedIn send pending across reloads, then confirms it without resending", async () => {
    const t = seed("linkedin");
    review.saveDrafts(t.key, drafts(), null);
    sdk
      .mockResolvedValueOnce({ request_id: "request-1", status: "processing" })
      .mockResolvedValueOnce({ status: "sent", sent_at: "2026-09-17T13:00:00Z" });
    const first = await replySendRoute(
      req({ key: t.key, sendId: "1234567890123456", revision: 1 }),
    );
    expect(await first.json()).toMatchObject({ status: "pending", requestId: "request-1" });
    expect(review.get(t.key)?.drafts?.edits.direct).toBe("My edited answer");
    const checked = await replySendRoute(req({ key: t.key, check: true }));
    expect(await checked.json()).toMatchObject({ status: "sent" });
    expect(sdk.mock.calls[1]![1]).toEqual({ kind: "wait", requestId: "request-1" });
    expect(review.get(t.key)?.drafts?.edits.direct).toBe("");
    expect(review.get(t.key)?.needsReply).toBe(false);
  });
  it("confirms a pending LinkedIn send from the message already in the conversation", async () => {
    const t = seed("linkedin");
    review.saveDrafts(t.key, drafts(), null);
    sdk.mockResolvedValue({ request_id: "request-1", status: "processing" });
    await replySendRoute(req({ key: t.key, sendId: "1234567890123456", revision: 1 }));
    const check = async () =>
      (await replySendRoute(req({ key: t.key, check: true }))).json() as Promise<{
        status: string;
      }>;
    // The same words sent before this send say nothing about it.
    const before = copy("before", new Date(Date.now() - 20_000).toISOString());
    review.upsert("test", { ...t, messages: [...t.messages, before] });
    expect(await check()).toMatchObject({ status: "pending" });
    const calls = sdk.mock.calls.length;

    const at = new Date(Date.now() + 1_000).toISOString();
    review.upsert("test", { ...t, messages: [...t.messages, before, copy("delivered", at)] });
    expect(await check()).toMatchObject({ status: "sent", sentAt: at });
    expect(sdk).toHaveBeenCalledTimes(calls);
    // A slower check answers after it: the send stays confirmed, and a draft saved since is kept.
    const { drafts: cleared, send } = review.get(t.key)!;
    const typed = { ...cleared!, edits: { ...cleared!.edits, direct: "One more thing" } };
    review.saveDrafts(t.key, typed, cleared!.revision);
    expect(review.updateSend(t.key, { ...send!, status: "pending" }).status).toBe("sent");
    review.updateSend(t.key, { ...send!, status: "sent" });
    const after = review.get(t.key)!;
    expect(after.drafts?.edits.direct).toBe("One more thing");
    expect(after.send?.status).toBe("sent");
    expect(after.messages.map((m) => m.id)).toEqual(["in", "before", "delivered"]);
  });
  it("reuses the original idempotency key after an ambiguous submission and blocks new sends", async () => {
    const t = seed("linkedin");
    review.saveDrafts(t.key, drafts(), null);
    sdk
      .mockRejectedValueOnce(new Error("Network disconnected"))
      .mockResolvedValueOnce({ request_id: "request-2", status: "processing" });
    expect(
      await (
        await replySendRoute(req({ key: t.key, sendId: "1234567890123456", revision: 1 }))
      ).json(),
    ).toMatchObject({ status: "uncertain" });
    expect(
      (await replySendRoute(req({ key: t.key, sendId: "2222222222222222", revision: 1 }))).status,
    ).toBe(409);
    await replySendRoute(req({ key: t.key, check: true }));
    expect(sdk.mock.calls[0]![1]).toMatchObject({ idempotencyKey: "1234567890123456" });
    expect(sdk.mock.calls[1]![1]).toMatchObject({ idempotencyKey: "1234567890123456" });
  });
  it("a check whose send id already ran reads the original request instead of staying uncertain", async () => {
    const t = seed("linkedin");
    review.saveDrafts(t.key, drafts(), null);
    // The first answer never arrived; the check's reply is answered 409
    // duplicate_request (the send id already ran), naming the original.
    sdk
      .mockRejectedValueOnce(new Error("Network disconnected"))
      .mockRejectedValueOnce(
        Object.assign(new Error("Tool request failed"), {
          name: "ToolError",
          statusCode: 409,
          code: "duplicate_request",
          requestId: "request-orig",
        }),
      )
      .mockResolvedValueOnce({ status: "sent", sent_at: "2026-11-03T09:00:00Z" });
    expect(
      await (
        await replySendRoute(req({ key: t.key, sendId: "1234567890123456", revision: 1 }))
      ).json(),
    ).toMatchObject({ status: "uncertain" });
    const checked = await (await replySendRoute(req({ key: t.key, check: true }))).json();
    expect(checked).toMatchObject({ status: "sent", requestId: "request-orig" });
    expect(sdk).toHaveBeenCalledTimes(3);
    expect(sdk.mock.calls[2]![1]).toEqual({ kind: "wait", requestId: "request-orig" });
    expect(sdk.mock.calls.filter((c) => (c[1] as { kind: string }).kind === "reply")).toHaveLength(
      2,
    );
  });
  it("a check whose original request failed lets the composer send again", async () => {
    const t = seed("linkedin");
    review.saveDrafts(t.key, drafts(), null);
    sdk
      .mockRejectedValueOnce(new Error("Network disconnected"))
      .mockRejectedValueOnce(
        Object.assign(new Error("Tool request failed"), {
          name: "ToolError",
          statusCode: 409,
          code: "duplicate_request",
          requestId: "request-orig",
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("Job failed: internal_error"), {
          name: "JobError",
          code: "internal_error",
        }),
      );
    await replySendRoute(req({ key: t.key, sendId: "1234567890123456", revision: 1 }));
    expect(await (await replySendRoute(req({ key: t.key, check: true }))).json()).toMatchObject({
      status: "failed",
      requestId: "request-orig",
    });
  });
  it("treats a refused payment as a definite failure and allows a fresh send", async () => {
    // 2026-10-12: an empty wallet left a reply "uncertain"; every 6-second
    // check re-ran the paid call, and the reply went out by itself once the
    // wallet was funded. OneShot bills before dispatch, so nothing was sent.
    const t = seed("linkedin");
    review.saveDrafts(t.key, drafts(), null);
    sdk
      .mockRejectedValueOnce(
        Object.assign(
          new Error("payment rejected: invalid_payload — expected $0.02, signed $0.02"),
          {
            name: "PaymentError",
          },
        ),
      )
      .mockResolvedValueOnce({ status: "sent", sent_at: "2026-10-13T00:17:17Z" });
    expect(
      await (
        await replySendRoute(req({ key: t.key, sendId: "1234567890123456", revision: 1 }))
      ).json(),
    ).toMatchObject({ status: "failed", error: /payment rejected/ });
    expect(review.get(t.key)?.drafts?.edits.direct).toBe("My edited answer");
    expect(
      await (
        await replySendRoute(req({ key: t.key, sendId: "2222222222222222", revision: 1 }))
      ).json(),
    ).toMatchObject({ status: "sent" });
    expect(sdk).toHaveBeenCalledTimes(2);
    expect(sdk.mock.calls[1]![1]).toMatchObject({
      kind: "reply",
      idempotencyKey: "2222222222222222",
    });
  });
});

it("applies approved guidance to generation and improvement without changing stored drafts", async () => {
  const t = seed("linkedin");
  review.learning.status("default");
  // Approved guidance lives in the workspace ledger (#813): one row for
  // LinkedIn replies, one for email replies. A v1 preference row is never read.
  const learning = (await import("@oneshot-gtm/core")).getLedger().learning;
  const plain = learning.addGuidance({
    instruction: "Keep language plain.",
    source: "explicit",
    channel: "linkedin",
    stage: "reply",
  });
  learning.addGuidance({ instruction: "Email only.", source: "edits", channel: "email" });
  review.db
    .query("INSERT INTO reply_learning_preferences VALUES(?,?,?,?,?,?)")
    .run("default", "legacy", "Legacy v1 preference", "explicit", 1, "[]");
  const result = (await (await replyGenerateRoute(req({ key: t.key }))).json()) as ReplyDraftSet & {
    saved?: boolean;
  };
  expect(result.learningVersion).toBe(learning.guidanceVersion());
  expect(result.learningKey).toMatch(/^[0-9a-f]{64}$/);
  expect(generate.mock.calls[0]![0].learnedPreferences).toEqual(["Keep language plain."]);
  // Nothing was saved before, so the finished generation is the stored set.
  expect(result.saved).toBe(true);
  const saved = review.get(t.key)!.drafts!;
  expect(saved).toMatchObject({ id: result.id, revision: 1, learningKey: result.learningKey });
  const improved = (await (
    await replyImproveRoute(
      req({
        key: t.key,
        variant: "direct",
        text: saved.edits.direct,
        feedback: "Always keep language plain",
      }),
    )
  ).json()) as { text: string; improvementId: string };
  expect(improved.improvementId).toBeTruthy();
  expect(improve.mock.calls[0]![0].learnedPreferences).toEqual(["Keep language plain."]);
  expect(replyOptionsContext({ ...t, channel: "email" }).learnedPreferences).toEqual([
    "Email only.",
  ]);
  // Disabling the guidance row through the status route stops it applying;
  // pausing collection does not touch approved guidance.
  await replyLearningRoute(req({ enabled: false }));
  expect(replyOptionsContext(t).learnedPreferences).toEqual(["Keep language plain."]);
  await replyLearningRoute(req({ enabled: false, preferenceId: plain.id }));
  expect(replyOptionsContext(t).learnedPreferences).toEqual([]);
  expect(review.get(t.key)!.drafts).toEqual(saved);
});
it("keeps preference controls workspace scoped and blocks foreign-origin mutations", async () => {
  review.db
    .query("INSERT INTO reply_learning_preferences VALUES(?,?,?,?,?,?)")
    .run("other", "private", "Private guidance", "explicit", 1, "[]");
  const read = await replyLearningRoute(new Request("http://localhost:3030/api/replies/learning"));
  expect(await read.json()).toMatchObject({ preferences: [] });
  const foreign = await replyLearningRoute(req({ enabled: false }, "https://evil.example"));
  expect(foreign.status).toBe(403);
  const other = await replyLearningRoute(req({ enabled: false, preferenceId: "private" }));
  expect(other.status).toBe(400);
  // The v1 row is legacy evidence now, never a live control: untouched.
  expect(
    review.db.query("SELECT enabled FROM reply_learning_preferences WHERE id='private'").get(),
  ).toEqual({ enabled: 1 });
});
it("gives the options the offer we made, the email they answered, and the classified intent", () => {
  const ledger = getLedger();
  const email = "owner@riverside-clinic.example";
  const prospectId = ledger.upsertProspect({ name: "Ada", email, company: "Riverside Clinic" });
  const offer = {
    offer: "Send reminders for next week's appointments at both clinics",
    steps: "read the booking calendar, send each reminder a day ahead",
    evidence: [],
    stage: "small business",
    level: "role",
    return: "fewer no-shows, counted against last month's",
  };
  const rowId = ledger.enqueueTarget({
    playName: "reply-options-offer",
    payload: { name: "Ada", email, company: "Riverside Clinic", yourEdge: "No-shows", offer },
    dedupeKey: `k-${email}`,
    source: "find:test",
  })!;
  ledger.setQueueProspectId(rowId, prospectId);
  ledger.setQueueStatus({ id: rowId, status: "sent" });
  // markLatestStepReplied flips the email they answered to `replied`.
  ledger.recordSequenceEvent({
    prospectId,
    playName: "reply-options-offer",
    stepIndex: 0,
    channel: "email",
    status: "replied",
    metadata: { subject: "reminders", body: "Could reminders cut your no-shows?" },
  });
  const t = { ...seed(), prospectId, intent: "question" as const };
  const context = replyOptionsContext(t);
  expect(context.offer).toEqual({
    offer: offer.offer,
    steps: offer.steps,
    return: offer.return,
  });
  expect(context.priorOutreach).toEqual(["Could reminders cut your no-shows?"]);
  expect(context.intent).toBe("question");
  expect(replyOptionsContext({ ...t, intent: null }).intent).toBeNull();
});
it("passes the configured reply terms to avoid into generation", async () => {
  const cfg = loadConfig();
  saveConfig({ ...cfg, replyAvoidTerms: [" Planner ", "", "booking engine", "Planner"] });
  try {
    const t = seed();
    expect(replyOptionsContext(t).avoidTerms).toEqual(["Planner", "booking engine"]);
    await replyGenerateRoute(req({ key: t.key }));
    expect(generate.mock.calls[0]![0].avoidTerms).toEqual(["Planner", "booking engine"]);
  } finally {
    const { replyAvoidTerms: _terms, ...rest } = loadConfig();
    saveConfig(rest);
  }
  expect(replyOptionsContext(seed()).avoidTerms).toEqual([]);
});
