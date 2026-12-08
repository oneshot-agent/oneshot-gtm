import { beforeEach, expect, it, vi } from "vitest";
import type { ReplyDraftSet, RepliesResult } from "@oneshot-gtm/shared-types";

// The same LinkedIn member connected twice: each connection synced every chat
// under its own key. Removing one must not leave each chat listed twice.

vi.mock("../src/linkedin-client.ts", () => ({ callLinkedIn: vi.fn() }));
vi.mock("../src/api/inbox.ts", () => ({
  listInboxRoute: async () => Response.json({ replies: [], conversations: [], hasMore: false }),
  draftReplyRoute: vi.fn(),
  saveDraftRoute: vi.fn(),
  steerRoute: vi.fn(),
  archiveInboxConversationRoute: vi.fn(),
  sendReplyRoute: vi.fn(),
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
    "DELETE FROM accounts;DELETE FROM conversations;DELETE FROM messages;DELETE FROM progress;DELETE FROM identities;DELETE FROM message_intents;",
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

it("keeps a confirmed send on its own key until provider capture covers it", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  await list();
  const review = getReplyReviewStore();
  const saved = review.saveDrafts(removed, draft(), null);
  const pending = review.beginSend(
    removed,
    {
      id: "confirmed",
      status: "pending",
      body: "Yes, next week works.",
      generationId: saved.id,
      variant: "direct",
    },
    saved.revision,
  );
  review.updateSend(removed, { ...pending, status: "sent", sentAt: "2026-12-01T11:00:00Z" });
  expect(review.get(removed)?.drafts?.edits.direct).toBe("");
  const r = await list();
  expect(r.threads.map((t) => t.key).toSorted()).toEqual([removed, current].toSorted());
  expect(r.threads.find((t) => t.key === removed)?.needsReply).toBe(false);
  expect(review.get(current)?.messages.some((m) => m.id === "sent:confirmed")).toBe(false);
  expect(r.threads.find((t) => t.key === current)?.needsReply).toBe(false);
  // The removed account cannot refresh: only the current connection captures the send.
  for (const id of ["new"])
    store.saveMessages(`wallet-${id}:${id}`, [
      {
        id: `${id}-out`,
        conversation_id: `${id}-chat`,
        direction: "outbound",
        text: pending.body,
        sent_at: "2026-12-01T11:00:00Z",
        attachments: [],
      },
    ] as never);
  const captured = await list();
  expect(captured.threads.map((t) => t.key)).toEqual([current]);
  expect(captured.threads[0]!.needsReply).toBe(false);
});

it("refreshes the hidden key so stale archive acknowledgments see the new reply", async () => {
  const removed = seed("old", "member-a", { removed: true });
  await list();
  const current = seed("new", "member-a");
  for (const id of ["old", "new"])
    store.saveMessages(`wallet-${id}:${id}`, [
      {
        id: `${id}-later`,
        conversation_id: `${id}-chat`,
        direction: "inbound",
        sender_provider_id: "peer",
        text: "Another question",
        sent_at: "2026-12-01T12:00:00Z",
        attachments: [],
      },
    ] as never);
  expect((await list()).threads.map((t) => t.key)).toEqual([current]);
  expect(
    getReplyReviewStore()
      .get(removed)!
      .messages.map((m) => m.id),
  ).toContain("old-later");
});

it("requires separate replacement rows for identical saved messages", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  const first = store.messages("wallet-old:old", "old-chat")[0]!;
  store.saveMessages("wallet-old:old", [{ ...first, id: "old-second-identical" }]);
  expect((await list()).threads.map((t) => t.key).toSorted()).toEqual(
    [removed, current].toSorted(),
  );
});

it("retains an unchecked intent warning until the replacement carries its own warning", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  const label = {
    intent: "interested" as const,
    reason: "Needs a human check",
    confidence: 0.4,
    probabilities: null,
    classifier: "test",
    costMicros: 0,
    review: true,
  };
  store.setMessageIntent("wallet-old:old", "old-message", label, { copy: false });
  const before = await list();
  expect(before.threads.map((t) => t.key).toSorted()).toEqual([removed, current].toSorted());
  expect(before.threads.find((t) => t.key === removed)?.intentReview).toBe(true);
  store.setMessageIntent("wallet-new:new", "new-message", label, { copy: false });
  const after = await list();
  expect(after.threads.map((t) => t.key)).toEqual([current]);
  expect(after.threads[0]!.intentReview).toBe(true);
});

function draft(): ReplyDraftSet {
  return {
    id: "draft-1",
    revision: 0,
    contextVersion: "v1",
    read: "Question",
    originals: { direct: "Answer", technical: "Detail", warm: "Thanks" },
    edits: { direct: "Edited answer", technical: "Detail", warm: "Thanks" },
    selected: "direct",
    moves: { direct: "answer", technical: "check", warm: "ask" },
    flags: { direct: [], technical: [], warm: [] },
    setFlags: [],
    steer: "",
    generated: true,
  };
}

it("retains actionable drafts and pending sends on the removed copy", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  await list();
  const review = getReplyReviewStore();
  const saved = review.saveDrafts(removed, draft(), null);
  expect((await list()).threads.map((t) => t.key).toSorted()).toEqual(
    [removed, current].toSorted(),
  );
  review.beginSend(
    removed,
    { id: "pending", status: "pending", body: "Answer", generationId: saved.id, variant: "direct" },
    saved.revision,
  );
  expect((await list()).threads.map((t) => t.key).toSorted()).toEqual(
    [removed, current].toSorted(),
  );
});

it.each(["archive", "snooze"] as const)(
  "keeps the active copy when %s did not acknowledge a later-imported older reply",
  async (action) => {
    const removed = seed("old", "member-a", { removed: true });
    const current = seed("new", "member-a");
    const earlier = {
      conversation_id: "old-chat",
      id: "old-earlier",
      direction: "inbound",
      sender_provider_id: "peer",
      text: "A question before that",
      sent_at: "2026-12-01T09:00:00Z",
      attachments: [],
    };
    store.saveMessages("wallet-old:old", [earlier] as never);
    await list();
    const review = getReplyReviewStore();
    review.setState(current, action, ["new-message"]);
    store.saveMessages("wallet-new:new", [
      { ...earlier, conversation_id: "new-chat", id: "new-earlier" },
    ] as never);
    const partial = await list();
    expect(partial.threads.map((t) => t.key).toSorted()).toEqual([removed, current].toSorted());
    expect(partial.threads.find((t) => t.key === removed)?.archivedAt).toBeNull();
    expect(partial.threads.find((t) => t.key === removed)?.snoozedUntil).toBeNull();
    review.setState(current, action, ["new-message", "new-earlier"]);
    expect((await list()).threads.map((t) => t.key)).toEqual([current]);
  },
);

it("does not collapse a distinct confirmed send into a nearby equal-body outbound or copy it across workspaces", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  for (const id of ["old", "new"])
    store.saveMessages(`wallet-${id}:${id}`, [
      {
        id: `${id}-earlier-out`,
        conversation_id: `${id}-chat`,
        direction: "outbound",
        text: "Private answer",
        sent_at: "2026-12-01T09:59:50Z",
        attachments: [],
      },
    ] as never);
  await list();
  const review = getReplyReviewStore();
  const saved = review.saveDrafts(removed, draft(), null);
  const pending = review.beginSend(
    removed,
    {
      id: "distinct",
      status: "pending",
      body: "Private answer",
      generationId: saved.id,
      variant: "direct",
    },
    saved.revision,
  );
  review.updateSend(removed, { ...pending, status: "sent", sentAt: "2026-12-01T10:00:20Z" });
  const r = await list();
  expect(r.threads.map((t) => t.key).toSorted()).toEqual([removed, current].toSorted());
  expect(r.threads.find((t) => t.key === removed)?.needsReply).toBe(false);
  expect(review.get(current)?.messages.some((m) => m.id === "sent:distinct")).toBe(false);
  expect(r.threads.find((t) => t.key === current)?.needsReply).toBe(false);
  expect(review.get(current)?.needsReply).toBe(true);
  store.saveMessages("wallet-new:new", [
    {
      id: "later-in",
      conversation_id: "new-chat",
      direction: "inbound",
      sender_provider_id: "peer",
      text: "One more question",
      sent_at: "2026-12-01T10:01:00Z",
      attachments: [],
    },
  ] as never);
  expect((await list()).threads.find((t) => t.key === current)?.needsReply).toBe(true);
  store.assign(removed, { workspace: "another", prospectId: 2 });
  // A direct replacement-key read, before another collection, contains no carried text.
  expect(review.get(current)?.messages.some((m) => m.at === "2026-12-01T10:00:20Z")).toBe(false);
  expect((await list()).threads.map((t) => t.key)).toEqual([current]);
});

it("retains an untimed confirmation without suppressing a replacement reply", async () => {
  const removed = seed("old", "member-a", { removed: true });
  const current = seed("new", "member-a");
  await list();
  const review = getReplyReviewStore();
  const saved = review.saveDrafts(removed, draft(), null);
  const pending = review.beginSend(
    removed,
    { id: "untimed", status: "pending", body: "Answer", generationId: saved.id, variant: "direct" },
    saved.revision,
  );
  review.updateSend(removed, { ...pending, status: "sent" });
  const result = await list();
  expect(result.threads.map((t) => t.key).toSorted()).toEqual([removed, current].toSorted());
  expect(result.threads.every((t) => t.needsReply)).toBe(true);
  expect(result.threads.flatMap((t) => t.messages).some((m) => m.id.startsWith("sent:"))).toBe(
    false,
  );
});
