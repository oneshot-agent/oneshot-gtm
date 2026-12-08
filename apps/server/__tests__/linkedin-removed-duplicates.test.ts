import { beforeEach, expect, it, vi } from "vitest";
import type { RepliesResult } from "@oneshot-gtm/shared-types";

// The same LinkedIn member connected twice: each connection synced every chat
// under its own key. Removing one must not leave each chat listed twice.

vi.mock("../src/linkedin-client.ts", () => ({ callLinkedIn: vi.fn() }));
vi.mock("../src/api/inbox.ts", () => ({
  listInboxRoute: async () => Response.json({ replies: [], conversations: [], hasMore: false }),
}));
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  linkedInMatches: () => [],
  currentWorkspaceName: () => "default",
}));
const { getLinkedInInboxStore, getReplyReviewStore } = await import("@oneshot-gtm/core");
const { collectReplies } = await import("../src/api/replies-view.ts");

const store = getLinkedInInboxStore();
const list = (): Promise<RepliesResult> =>
  collectReplies(
    new Request("http://127.0.0.1:3030/api/replies", { headers: { host: "127.0.0.1" } }),
  );

/** A connection with one chat whose last message is an unanswered inbound reply. */
function seed(
  id: string,
  member: string,
  opts: { removed?: boolean; noHistory?: boolean; noMessages?: boolean; chat?: string } = {},
): string {
  const key = `wallet-${id}:${id}`;
  store.saveAccount({
    key,
    wallet: `wallet-${id}`,
    workspace: "default",
    account: {
      id,
      member_urn: member,
      status: "connected",
      allowed_actions: ["read", "reply"],
    } as never,
    sync: null,
    checkedAt: null,
    error: null,
    ...(opts.removed ? { removedAt: "2026-12-01T00:00:00Z" } : {}),
  });
  if (opts.noHistory) return `linkedin:${key}:${id}-chat`;
  store.saveConversation(
    key,
    {
      id: `${id}-chat`,
      provider_chat_id: opts.chat ?? "shared-provider-chat",
      attendees: [{ is_self: false, provider_id: "peer", name: "Pat Peer" }],
      attendees_synced: true,
      type: 0,
    } as never,
    [],
  );
  if (opts.noMessages) return `linkedin:${key}:${id}-chat`;
  store.saveMessages(key, [
    {
      id: `${id}-message`,
      conversation_id: `${id}-chat`,
      direction: "inbound",
      sender_provider_id: "peer",
      sender_name: "Pat Peer",
      text: "Can we talk next week?",
      sent_at: "2026-12-01T10:00:00Z",
      attachments: [],
    },
  ] as never);
  return `linkedin:${key}:${id}-chat`;
}
const needsReply = (r: RepliesResult) => r.threads.filter((t) => t.needsReply).length;

beforeEach(() => {
  store.db.exec(
    "DELETE FROM accounts;DELETE FROM conversations;DELETE FROM messages;DELETE FROM progress;DELETE FROM identities;",
  );
  getReplyReviewStore().db.exec(
    "DELETE FROM review_threads;DELETE FROM review_sends;DELETE FROM review_leases",
  );
});

it("hides a removed connection's chats when the same member has a current connection", async () => {
  seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  const r = await list();
  expect(r.threads.map((t) => t.key)).toEqual([current]);
  expect(needsReply(r)).toBe(1);
  // Nothing stored is deleted.
  expect(store.messages("wallet-old:old", "old-chat")).toHaveLength(1);
});

it("keeps a removed connection's chats when its member has no current connection", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const r = await list();
  expect(r.threads.map((t) => t.key)).toEqual([removed]);
  expect(r.threads[0]).toMatchObject({ canSend: false });
  expect(needsReply(r)).toBe(1);
});

it("keeps a removed connection's chats when the current connection is another member's", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const other = seed("new", "member-b");
  const r = await list();
  expect(r.threads.map((t) => t.key).toSorted()).toEqual([removed, other].toSorted());
  expect(needsReply(r)).toBe(2);
});

it("retains saved history while a newly adopted account has no imported conversations", async () => {
  const removed = seed("old", "member-a", { removed: true });
  seed("new", "member-a", { noHistory: true });
  expect((await list()).threads.map((t) => t.key)).toEqual([removed]);
});

it("retains saved history when the replacement conversation has no readable messages", async () => {
  const removed = seed("old", "member-a", { removed: true });
  seed("new", "member-a", { noMessages: true });
  expect((await list()).threads.map((t) => t.key)).toEqual([removed]);
});

it("retains the workspace's copy when the replacement belongs to another workspace", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  store.assign(removed, { workspace: "default", prospectId: 1 });
  store.assign(current, { workspace: "another", prospectId: 2 });
  expect((await list()).threads.map((t) => t.key)).toEqual([removed]);
});

it("hides an assigned copy only after the replacement preserves that assignment", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  store.assign(removed, { workspace: "default", prospectId: 1 });
  expect((await list()).threads).toHaveLength(2);
  store.assign(current, { workspace: "default", prospectId: 1 });
  expect((await list()).threads.map((t) => t.key)).toEqual([current]);
});

it("keeps conversations whose history has only partly reached the replacement", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  store.saveMessages("wallet-old:old", [
    {
      id: "earlier-message",
      conversation_id: "old-chat",
      direction: "outbound",
      text: "Earlier context",
      sent_at: "2026-11-30T10:00:00Z",
      attachments: [],
    },
  ] as never);
  expect((await list()).threads.map((t) => t.key).toSorted()).toEqual(
    [removed, current].toSorted(),
  );
});

it("does not collapse a different provider conversation for the same member", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a", { chat: "different-chat" });
  expect((await list()).threads.map((t) => t.key).toSorted()).toEqual(
    [removed, current].toSorted(),
  );
});
