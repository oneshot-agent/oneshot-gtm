import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Ledger } from "../../../packages/core/src/ledger.ts";
import type { MailboxMessage } from "../../../packages/core/src/mailbox-store.ts";

let ledger: Ledger;
const syncMock = vi.fn(async () => {});
const verifyMock = vi.fn(async () => {});
const saveMock = vi.fn();
const invalidateDoctorCacheMock = vi.fn();
vi.mock("@oneshot-gtm/core", async (original) => ({
  ...(await original<typeof import("@oneshot-gtm/core")>()),
  getLedger: () => ledger,
  syncSmartleadMailboxes: syncMock,
  verifyMailboxConnection: verifyMock,
  mailboxHealth: () => [
    {
      identityId: "smartlead:me@example.com",
      address: "me@example.com",
      status: "connected",
      lastSyncAt: "2026-09-11T00:00:00Z",
      error: null,
      backfillRemaining: false,
      messages: 1,
    },
  ],
}));
vi.mock("../../../packages/core/src/mailbox-config.ts", async (original) => ({
  ...(await original<typeof import("../../../packages/core/src/mailbox-config.ts")>()),
  saveMailboxConnection: saveMock,
}));
vi.mock("../src/api/doctor.ts", async (original) => ({
  ...(await original<typeof import("../src/api/doctor.ts")>()),
  invalidateDoctorCache: invalidateDoctorCacheMock,
}));
const {
  mailboxInboxView,
  mailboxStateRoute,
  mailboxMatchRoute,
  mailboxRefreshRoute,
  mailboxConnectRoute,
} = await import("../src/api/mailboxes.ts");
const message: MailboxMessage = {
  id: "mailbox:message",
  identityId: "smartlead:me@example.com",
  threadKey: "mailbox:thread",
  messageId: "<inbound@example.com>",
  references: [],
  gmailThreadId: null,
  from: "sender@example.org",
  to: ["me@example.com"],
  replyTo: null,
  subject: "Question",
  body: "Tell me more",
  at: "2026-09-11T00:00:00Z",
  direction: "inbound",
  kind: "human",
  autoSubmitted: null,
  prospectId: null,
};
function request(body: unknown, origin = "http://localhost:4031") {
  return new Request("http://localhost/api/inbox/thread-state", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  ledger = new Ledger(":memory:");
  ledger.mailboxes.put(message);
  syncMock.mockClear();
  verifyMock.mockClear();
  saveMock.mockClear();
  invalidateDoctorCacheMock.mockClear();
});
afterEach(() => ledger.close());

it("returns durable unmatched threads, drafts, and receiving health", () => {
  ledger.upsertInboxDraft({
    threadKey: message.threadKey,
    inboundEmailId: message.id,
    toEmail: message.from,
    subject: message.subject,
    identityId: message.identityId,
    body: "draft",
  });
  const view = mailboxInboxView();
  expect(view.mailboxThreads?.[0]).toMatchObject({
    prospectId: null,
    unread: true,
    reply: { thread: { draftBody: "draft" }, sourceProvider: "smartlead" },
  });
  expect(view.mailboxes?.[0]?.status).toBe("connected");
  expect(JSON.stringify(view)).not.toContain("password");
});

it("archives and restores an unmatched thread without needing a prospect", async () => {
  const archive = await mailboxStateRoute(
    request({
      threadKey: message.threadKey,
      observedReplyIds: [message.id],
      read: true,
      archived: true,
    }),
  );
  expect(archive.status).toBe(200);
  expect(ledger.mailboxes.threadState(message.threadKey)).toMatchObject({
    unread: false,
    archivedAt: expect.any(String),
  });
  const restore = await mailboxStateRoute(
    request({ threadKey: message.threadKey, observedReplyIds: [], archived: false }),
  );
  expect(restore.status).toBe(200);
  expect(ledger.mailboxes.threadState(message.threadKey).archivedAt).toBeNull();
});

it("blocks cross-origin state changes and rejects stale archive snapshots", async () => {
  expect(
    (
      await mailboxStateRoute(
        request(
          { threadKey: message.threadKey, observedReplyIds: [message.id], archived: true },
          "https://evil.example",
        ),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await mailboxStateRoute(
        request({ threadKey: message.threadKey, observedReplyIds: [], archived: true }),
      )
    ).status,
  ).toBe(409);
  expect(ledger.mailboxes.threadState(message.threadKey).archivedAt).toBeNull();
});

it("matches a thread to an existing workspace prospect and rejects unknown prospects", async () => {
  const id = ledger.upsertProspect({ email: "known@example.org", name: "Known" });
  expect(
    (await mailboxMatchRoute(request({ threadKey: message.threadKey, email: "KNOWN@example.org" })))
      .status,
  ).toBe(200);
  expect(mailboxInboxView().mailboxThreads?.[0]?.prospectId).toBe(id);
  expect(
    (
      await mailboxMatchRoute(
        request({ threadKey: message.threadKey, email: "foreign@example.org" }),
      )
    ).status,
  ).toBe(400);
});

it("invalidates the doctor cache after mailbox refresh and connect", async () => {
  const refresh = await mailboxRefreshRoute(
    new Request("http://localhost/api/inbox/mailboxes/refresh", {
      method: "POST",
      headers: { origin: "http://localhost:4031" },
    }),
  );
  expect(refresh.status).toBe(200);
  expect(invalidateDoctorCacheMock).toHaveBeenCalledTimes(1);

  const connect = await mailboxConnectRoute(
    request({
      identityId: "smartlead:me@example.com",
      address: "me@example.com",
      imap: { host: "imap.example.com", port: 993, secure: true, user: "me", pass: "pw-1" },
      smtp: { host: "smtp.example.com", port: 587, secure: false, user: "me", pass: "pw-2" },
    }),
  );
  expect(connect.status).toBe(200);
  expect(saveMock).toHaveBeenCalledTimes(1);
  expect(invalidateDoctorCacheMock).toHaveBeenCalledTimes(2);
});
