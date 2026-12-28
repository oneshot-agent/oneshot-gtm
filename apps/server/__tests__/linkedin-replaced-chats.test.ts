import { beforeEach, expect, it, vi } from "vitest";
import type { ReplyDraftSet, RepliesResult } from "@oneshot-gtm/shared-types";

// One LinkedIn member connected twice: each connection synced the same chats
// under its own chat and message ids. Once one connection is removed, Replies
// lists each chat once, as the live connection's copy.

vi.mock("../src/linkedin-client.ts", () => ({ callLinkedIn: vi.fn() }));
vi.mock("../src/api/mailboxes.ts", () => ({ mailboxInboxView: () => ({}) }));
vi.mock("../src/api/inbox.ts", () => ({
  listInboxRoute: async () => Response.json({ replies: [], conversations: [], hasMore: false }),
}));
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  linkedInMatches: () => [],
  currentWorkspaceName: () => "default",
}));
const {
  adoptReplacedLinkedInDetails,
  getLedger,
  getLinkedInInboxStore,
  getReplyReviewStore,
  inheritReplacedLinkedInIdentities,
  linkedInConversationIndex,
} = await import("@oneshot-gtm/core");
const { collectReplies } = await import("../src/api/replies-view.ts");

const store = getLinkedInInboxStore();
const review = getReplyReviewStore();
const list = (): Promise<RepliesResult> =>
  collectReplies(
    new Request("http://127.0.0.1:3030/api/replies", { headers: { host: "127.0.0.1" } }),
  );
const keys = async () => (await list()).threads.map((t) => t.key).toSorted();

const OLD = "wallet-a:old";
const NEW = "wallet-b:new";
const oldKey = `linkedin:${OLD}:old-chat`;
const newKey = `linkedin:${NEW}:new-chat`;

function account(key: string, member: string, removed = false, ownerMember?: string) {
  const [wallet, id] = key.split(":") as [string, string];
  store.saveAccount({
    key,
    wallet,
    workspace: removed ? "first" : "second",
    account: {
      id,
      member_urn: member,
      status: "connected",
      allowed_actions: ["read", "reply"],
    } as never,
    sync: null,
    checkedAt: null,
    error: null,
    ...(removed ? { removedAt: "2026-12-01T00:00:00Z" } : {}),
    ...(ownerMember ? { ownerMember } : {}),
  });
}

interface ChatOptions {
  peer?: string | null;
  group?: string[];
  name?: string | null;
  inbound?: { text: string; at: string }[];
  outboundAt?: string;
}
/** A chat on `accountKey`: one-to-one with `peer` unless participants are unsynced or a group. */
function chat(accountKey: string, id: string, o: ChatOptions = {}) {
  const peer = o.peer === undefined ? "peer-1" : o.peer;
  const attendees = o.group
    ? o.group.map((p) => ({ is_self: false, provider_id: p, name: p }))
    : peer
      ? [{ is_self: false, provider_id: peer, name: "Pat Peer" }]
      : [];
  store.saveConversation(
    accountKey,
    {
      id,
      provider_chat_id: `${id}-provider`,
      name: o.name === undefined ? "Pat Peer" : o.name,
      attendees,
      attendees_synced: attendees.length > 0,
      type: o.group ? 1 : 0,
    } as never,
    [],
  );
  const inbound = o.inbound ?? [{ text: "Can we talk next week?", at: "2026-12-01T10:00:00.000Z" }];
  store.saveMessages(accountKey, [
    {
      id: `${id}-out`,
      conversation_id: id,
      direction: "outbound",
      sender_provider_id: "me",
      text: "Hello there",
      sent_at: o.outboundAt ?? "2026-12-01T09:00:00.595Z",
      attachments: [],
    },
    ...inbound.map((m, i) => ({
      id: `${id}-in-${i}`,
      conversation_id: id,
      direction: "inbound",
      sender_provider_id: o.group?.[0] ?? "peer-1",
      text: m.text,
      sent_at: m.at,
      attachments: [],
    })),
  ] as never);
}

function draft(edit: string, steer = ""): ReplyDraftSet {
  return {
    id: `draft-${edit}`,
    revision: 0,
    contextVersion: "v1",
    read: "Question",
    originals: { direct: "Answer", technical: "Detail", warm: "Thanks" },
    edits: { direct: edit, technical: "Detail", warm: "Thanks" },
    selected: "direct",
    moves: { direct: "answer", technical: "check", warm: "ask" },
    flags: { direct: [], technical: [], warm: [] },
    setFlags: [],
    steer,
    generated: true,
  };
}

beforeEach(() => {
  store.db.exec(
    "DELETE FROM accounts;DELETE FROM conversations;DELETE FROM messages;DELETE FROM identities;",
  );
  review.db.exec("DELETE FROM review_threads;DELETE FROM review_sends;DELETE FROM review_carries");
  account(OLD, "member-a", true);
});

it("lists a one-to-one chat once when both copies share the peer", async () => {
  chat(OLD, "old-chat");
  account(NEW, "member-a");
  chat(NEW, "new-chat", { name: "Pat P." });
  const r = await list();
  expect(r.threads.map((t) => t.key)).toEqual([newKey]);
  expect(r.threads.filter((t) => t.needsReply)).toHaveLength(1);
  expect(store.messages(OLD, "old-chat")).toHaveLength(2);
});

it("pairs on a shared inbound message while the live copy's participants are unsynced", async () => {
  chat(OLD, "old-chat");
  account(NEW, "member-a");
  chat(NEW, "new-chat", { peer: null, name: null, outboundAt: "2026-12-01T09:00:00.081Z" });
  expect(await keys()).toEqual([newKey]);
});

it("pairs on the same name and a shared inbound message despite outbound drift", async () => {
  chat(OLD, "old-chat", { peer: null });
  account(NEW, "member-a");
  chat(NEW, "new-chat", {
    peer: null,
    outboundAt: "2026-12-01T09:00:00.081Z",
    inbound: [{ text: "Can we talk next week?", at: "2026-12-01T10:00:01.000Z" }],
  });
  expect(await keys()).toEqual([newKey]);
});

it("keeps both copies when names differ or no inbound message is shared", async () => {
  chat(OLD, "old-chat", { peer: null });
  account(NEW, "member-a");
  chat(NEW, "new-chat", { peer: null, name: "Someone Else" });
  expect(await keys()).toEqual([newKey, oldKey].toSorted());
  store.db.exec("DELETE FROM conversations WHERE account_key='wallet-b:new'");
  chat(NEW, "new-chat", {
    peer: null,
    inbound: [{ text: "Other words", at: "2026-12-01T10:00:00Z" }],
  });
  expect(await keys()).toEqual([newKey, oldKey].toSorted());
});

it("pairs group chats only on a shared message", async () => {
  chat(OLD, "old-chat", { group: ["p1", "p2"], name: "Team" });
  account(NEW, "member-a");
  chat(NEW, "new-chat", {
    group: ["p1", "p2"],
    name: "Team",
    inbound: [{ text: "Different", at: "2026-12-01T10:00:00Z" }],
  });
  expect(await keys()).toEqual([newKey, oldKey].toSorted());
  store.saveMessages(NEW, [
    {
      id: "shared",
      conversation_id: "new-chat",
      direction: "inbound",
      sender_provider_id: "p1",
      text: "Can we talk next week?",
      sent_at: "2026-12-01T10:00:00.000Z",
      attachments: [],
    },
  ] as never);
  expect(await keys()).toEqual([newKey]);
});

it("never pairs a one-to-one chat with a group whose participants are unsynced", async () => {
  chat(OLD, "old-chat");
  account(NEW, "member-a");
  store.saveConversation(
    NEW,
    { id: "new-chat", name: null, attendees: [], attendees_synced: false, type: 1 } as never,
    [],
  );
  store.saveMessages(NEW, [
    {
      id: "group-in",
      conversation_id: "new-chat",
      direction: "inbound",
      sender_provider_id: "peer-1",
      text: "Can we talk next week?",
      sent_at: "2026-12-01T10:00:00.000Z",
      attachments: [],
    },
  ] as never);
  expect(await keys()).toEqual([newKey, oldKey].toSorted());
});

it("keeps the removed copy while it holds a reply the live copy lacks", async () => {
  chat(OLD, "old-chat", {
    inbound: [
      { text: "Can we talk next week?", at: "2026-12-01T10:00:00.000Z" },
      { text: "Tuesday works", at: "2026-12-01T11:00:00.000Z" },
    ],
  });
  account(NEW, "member-a");
  chat(NEW, "new-chat");
  expect(await keys()).toEqual([newKey, oldKey].toSorted());
});

it("needs a live copy of each of two identical replies", async () => {
  chat(OLD, "old-chat", {
    inbound: [
      { text: "Yes", at: "2026-12-01T10:00:00.000Z" },
      { text: "Yes", at: "2026-12-01T10:00:04.000Z" },
    ],
  });
  account(NEW, "member-a");
  chat(NEW, "new-chat", { inbound: [{ text: "Yes", at: "2026-12-01T10:00:00.000Z" }] });
  expect(await keys()).toEqual([newKey, oldKey].toSorted());
});

it("never pairs connections that different dashboard members made", async () => {
  chat(OLD, "old-chat");
  account(NEW, "member-a", false, "someone@example.test");
  chat(NEW, "new-chat");
  expect(await keys()).toEqual([newKey, oldKey].toSorted());
});

it("a second identical live reply is not covered by a carried archive", async () => {
  chat(OLD, "old-chat", { inbound: [{ text: "Yes", at: "2026-12-01T10:00:00.000Z" }] });
  await list();
  review.setState(oldKey, "archive", ["old-chat-in-0"]);
  account(NEW, "member-a");
  chat(NEW, "new-chat", {
    inbound: [
      { text: "Yes", at: "2026-12-01T10:00:00.000Z" },
      { text: "Yes", at: "2026-12-01T10:00:04.000Z" },
    ],
  });
  await list();
  expect((await list()).threads[0]).toMatchObject({ key: newKey, archivedAt: null });
});

it("never pairs across LinkedIn members", async () => {
  chat(OLD, "old-chat");
  account(NEW, "member-b");
  chat(NEW, "new-chat");
  expect(await keys()).toEqual([newKey, oldKey].toSorted());
});

it("keeps a removed copy with no live counterpart listed read-only", async () => {
  chat(OLD, "old-chat");
  account(NEW, "member-a");
  chat(NEW, "new-chat", { peer: "peer-2", name: "Other" });
  const r = await list();
  expect(r.threads.find((t) => t.key === oldKey)).toMatchObject({
    canSend: false,
    unavailableReason: "This connection was removed. Imported messages remain saved.",
  });
});

it("carries drafts, archive and owner to the live copy", async () => {
  chat(OLD, "old-chat");
  store.assign(oldKey, { workspace: "default", prospectId: 7 });
  await list();
  const saved = review.saveDrafts(oldKey, draft("Founder edit", "shorter"), null);
  review.setState(oldKey, "archive", ["old-chat-in-0"]);
  account(NEW, "member-a");
  chat(NEW, "new-chat", { peer: null, name: null });
  const [t] = (await list()).threads;
  expect(t).toMatchObject({ key: newKey, workspace: "default", prospectId: 7 });
  expect(t!.archivedAt).not.toBeNull();
  expect(t!.drafts).toMatchObject({ id: saved.id, steer: "shorter" });
  expect(t!.drafts!.edits.direct).toBe("Founder edit");
  // A later sync keeps the carried owner.
  store.saveConversation(NEW, store.thread(newKey)!.conversation, []);
  expect(store.thread(newKey)?.owner).toMatchObject({ workspace: "default", prospectId: 7 });
  // Outreach does not route by a carried owner.
  expect(
    linkedInConversationIndex("default", store)({ prospectId: 7, linkedinUrl: null }),
  ).toBeNull();
  // The carried archive covers only what it saw: a later reply brings the chat back.
  store.saveMessages(NEW, [
    {
      id: "later",
      conversation_id: "new-chat",
      direction: "inbound",
      sender_provider_id: "peer-1",
      text: "Any news?",
      sent_at: "2026-12-02T10:00:00Z",
      attachments: [],
    },
  ] as never);
  expect((await list()).threads[0]!.archivedAt).toBeNull();
});

it("a carried archive does not cover a reply only the live copy holds", async () => {
  chat(OLD, "old-chat");
  await list();
  review.setState(oldKey, "archive", ["old-chat-in-0"]);
  account(NEW, "member-a");
  chat(NEW, "new-chat", {
    inbound: [
      { text: "First, only here", at: "2026-12-01T09:30:00.000Z" },
      { text: "Can we talk next week?", at: "2026-12-01T10:00:00.000Z" },
    ],
  });
  await list();
  expect((await list()).threads[0]).toMatchObject({ key: newKey, archivedAt: null });
});

it("does not carry drafts onto a live copy assigned in another workspace", async () => {
  chat(OLD, "old-chat");
  store.assign(oldKey, { workspace: "default", prospectId: 7 });
  await list();
  review.saveDrafts(oldKey, draft("Old edit"), null);
  account(NEW, "member-a");
  chat(NEW, "new-chat");
  store.assign(newKey, { workspace: "elsewhere", prospectId: 3 });
  expect(await keys()).toEqual([]);
  expect(review.get(newKey)?.drafts ?? null).toBeNull();
  expect(store.thread(newKey)?.owner).toMatchObject({ workspace: "elsewhere", prospectId: 3 });
});

it("a carried archive does not cover a reply the removed copy saved after it", async () => {
  chat(OLD, "old-chat");
  await list();
  review.setState(oldKey, "archive", ["old-chat-in-0"]);
  store.saveMessages(OLD, [
    {
      id: "late",
      conversation_id: "old-chat",
      direction: "inbound",
      sender_provider_id: "peer-1",
      text: "One more thing",
      sent_at: "2026-12-01T10:00:03.000Z",
      attachments: [],
    },
  ] as never);
  account(NEW, "member-a");
  chat(NEW, "new-chat", {
    inbound: [
      { text: "One more thing", at: "2026-12-01T09:59:59.000Z" },
      { text: "Can we talk next week?", at: "2026-12-01T10:00:00.000Z" },
    ],
  });
  expect((await list()).threads[0]).toMatchObject({ key: newKey, archivedAt: null });
});

it("keeps the live copy's own drafts, archive state and owner", async () => {
  chat(OLD, "old-chat");
  store.assign(oldKey, { workspace: "default", prospectId: 7 });
  await list();
  review.saveDrafts(oldKey, draft("Old edit"), null);
  review.setState(oldKey, "archive", ["old-chat-in-0"]);
  store.db.exec(`UPDATE accounts SET data=json_remove(data,'$.removedAt') WHERE key='${OLD}'`);
  account(NEW, "member-a");
  chat(NEW, "new-chat");
  store.assign(newKey, { workspace: "default", prospectId: 9 });
  await list();
  const own = review.saveDrafts(newKey, draft("Own edit"), null);
  const snoozed = review.setState(newKey, "snooze", ["new-chat-in-0"]).snoozedUntil;
  store.db.exec(
    `UPDATE accounts SET data=json_set(data,'$.removedAt','2026-12-01T00:00:00Z') WHERE key='${OLD}'`,
  );
  const [t] = (await list()).threads;
  expect(t).toMatchObject({ key: newKey, prospectId: 9, archivedAt: null, snoozedUntil: snoozed });
  expect(t!.drafts).toMatchObject({ id: own.id });
  expect(t!.drafts!.edits.direct).toBe("Own edit");
});

// Chats OneShot listed before reading their participants: no attendees, no name.

it("gives the live copy the removed copy's participants, so it is named and drafts as one-to-one", async () => {
  chat(OLD, "old-chat");
  account(NEW, "member-a");
  chat(NEW, "new-chat", { peer: null, name: null });
  const [t] = (await list()).threads;
  expect(t).toMatchObject({ key: newKey, name: "Pat Peer", canGenerate: true });
  expect(store.thread(newKey)!.conversation).toMatchObject({
    attendees_synced: true,
    attendees: [{ provider_id: "peer-1", name: "Pat Peer" }],
  });
  // OneShot listing the chat again without participants keeps them.
  store.saveConversation(
    NEW,
    { ...store.thread(newKey)!.conversation, attendees: [], attendees_synced: false, name: null },
    [],
  );
  expect((await list()).threads[0]).toMatchObject({ name: "Pat Peer", canGenerate: true });
});

it("carries no participants when someone else also wrote in the live copy", async () => {
  chat(OLD, "old-chat");
  account(NEW, "member-a");
  chat(NEW, "new-chat", { peer: null, name: null });
  store.saveMessages(NEW, [
    {
      id: "stranger",
      conversation_id: "new-chat",
      direction: "inbound",
      sender_provider_id: "peer-2",
      text: "Adding a colleague here",
      sent_at: "2026-12-01T11:00:00.000Z",
      attachments: [],
    },
  ] as never);
  const [t] = (await list()).threads;
  expect(t).toMatchObject({ key: newKey, name: "LinkedIn conversation", canGenerate: false });
  expect(store.thread(newKey)!.conversation.attendees_synced).toBe(false);
});

it("names a chat without participants by who its one sender was identified as", async () => {
  store.saveIdentity(OLD, {
    providerId: "peer-1",
    profile: "linkedin.com/in/pat-peer",
    name: "Pat Peer",
    resolvedAt: "2026-11-01T00:00:00Z",
  });
  account(NEW, "member-a");
  chat(NEW, "new-chat", { peer: null, name: null });
  expect((await list()).threads[0]).toMatchObject({ name: "LinkedIn conversation" });
  // The removed connection of the same member identified them.
  expect(inheritReplacedLinkedInIdentities(store)).toBe(1);
  expect((await list()).threads[0]).toMatchObject({
    name: "Pat Peer",
    profileUrl: "https://linkedin.com/in/pat-peer",
    matchStatus: "no_prospect",
  });
});

it("names an owned chat without participants by its prospect, and never invents one", async () => {
  account(NEW, "member-a");
  chat(NEW, "new-chat", { peer: null, name: null });
  expect((await list()).threads[0]!.name).toBe("LinkedIn conversation");
  const id = getLedger().upsertProspect({
    name: "Robin Prospect",
    email: "robin@example.com",
    company: "Example Co",
  });
  store.setSentOwner(newKey, {
    workspace: "default",
    prospectId: id,
    sentAt: "2026-12-01T09:00:00Z",
  });
  expect((await list()).threads[0]).toMatchObject({
    name: "Robin Prospect",
    company: "Example Co",
    prospectId: id,
  });
});

it("counts what a removed connection would give without writing, then gives it", () => {
  chat(OLD, "old-chat");
  store.saveIdentity(OLD, {
    providerId: "peer-1",
    profile: "linkedin.com/in/pat-peer",
    name: "Pat Peer",
    resolvedAt: "2026-11-01T00:00:00Z",
  });
  account(NEW, "member-a");
  chat(NEW, "new-chat", { peer: null, name: null });
  const dry = adoptReplacedLinkedInDetails(store, { write: false });
  expect(dry).toEqual({ identities: 1, attendees: 1, waiting: { [NEW]: 0 } });
  expect(store.identity(NEW, "peer-1")).toBeNull();
  expect(store.thread(newKey)!.conversation.attendees_synced).toBe(false);
  expect(adoptReplacedLinkedInDetails(store, { write: true })).toEqual(dry);
  expect(store.identity(NEW, "peer-1")?.name).toBe("Pat Peer");
  expect(store.thread(newKey)!.conversation.attendees_synced).toBe(true);
});
