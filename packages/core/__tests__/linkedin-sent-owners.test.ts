import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// A chat whose participants carry only provider ids matches no prospect by
// profile. The cadence recorded the chat it sent into, so a reply there is
// still that prospect's and stops their cadence.

const registry = vi.hoisted(() => ({ list: [] as [string, { home: string }][] }));
vi.mock("../src/workspaces.ts", async () => ({
  ...(await vi.importActual<typeof import("../src/workspaces.ts")>("../src/workspaces.ts")),
  listWorkspaces: () => registry.list,
}));
const { Ledger } = await import("../src/ledger.ts");
const { configDir } = await import("../src/config.ts");
const { LinkedInInboxStore, linkedInMatches } = await import("../src/linkedin-inbox.ts");
const { attributeLinkedInChatsBySends, reattributeLinkedInReplies, unrecordedLinkedInReplies } =
  await import("../src/linkedin-sent-owners.ts");

type LedgerType = InstanceType<typeof Ledger>;
type Store = InstanceType<typeof LinkedInInboxStore>;

const LIVE = "wallet:acct-live";
const OLD = "wallet:acct-old";
const PEER = "ACoAAPeerProviderId0001";
const OTHER_PEER = "ACoAAOtherProviderId002";
const PLAY = "design-partner";
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

interface Workspace {
  name: string;
  home: string;
  ledger: LedgerType;
}
let workspaces: Workspace[] = [];
let store: Store;

function workspace(name: string): Workspace {
  const home = join(configDir(), `${name}-${randomUUID()}`);
  mkdirSync(home, { recursive: true });
  const ws = { name, home, ledger: new Ledger(join(home, "ledger.sqlite")) };
  workspaces.push(ws);
  registry.list.push([name, { home }]);
  return ws;
}

function prospect(ws: Workspace, name: string, slug: string): number {
  const id = ws.ledger.upsertProspect({
    name,
    email: null,
    linkedin_url: `https://www.linkedin.com/in/${slug}`,
  });
  ws.ledger.enrollCadence({ prospectId: id, playName: PLAY, nextDueAt: later(60 * 24) });
  return id;
}

/** The cadence's LinkedIn step as the send records it. */
function sentInto(
  ws: Workspace,
  prospectId: number,
  conversationId: string | null,
  accountId = "acct-live",
  body = "Hi Dana, what are you building right now?",
) {
  ws.ledger.recordSequenceEvent({
    prospectId,
    playName: PLAY,
    stepIndex: 1,
    channel: "linkedin",
    status: "sent",
    metadata: {
      subject: "LinkedIn message",
      body,
      ...(conversationId ? { conversationId, accountId, accountWorkspace: ws.name } : {}),
    },
  });
}

function account(key: string, removed = false, ownerMember?: string) {
  const [wallet, id] = key.split(":") as [string, string];
  store.saveAccount({
    key,
    ownerMember,
    wallet,
    workspace: "alpha",
    account: {
      id,
      member_urn: "member-1",
      status: "connected",
      allowed_actions: ["read", "reply"],
    } as never,
    sync: null,
    checkedAt: null,
    error: null,
    ...(removed ? { removedAt: "2026-12-08T00:00:00Z" } : {}),
  });
}

interface ChatOptions {
  peer?: string;
  /** A public profile URL for the peer; by default only a provider-id URL syncs. */
  profileUrl?: string;
  outbound?: string;
  inbound?: { text: string; at: string; deleted?: boolean }[];
}
function chat(accountKey: string, id: string, o: ChatOptions = {}) {
  const peer = o.peer ?? PEER;
  store.saveConversation(
    accountKey,
    {
      id,
      provider_chat_id: `${id}-provider`,
      name: "Dana Lee",
      attendees: [
        {
          is_self: false,
          provider_id: peer,
          name: "Dana Lee",
          profile_url: o.profileUrl ?? `https://www.linkedin.com/in/${peer}`,
        },
      ],
      attendees_synced: true,
      type: 0,
    } as never,
    linkedInMatches(),
  );
  store.saveMessages(accountKey, [
    {
      id: `${id}-out`,
      conversation_id: id,
      direction: "outbound",
      sender_provider_id: "ACoAASelfProviderId0001",
      text: o.outbound ?? "Hi Dana, what are you building right now?",
      sent_at: later(1),
      attachments: [],
    },
    ...(o.inbound ?? [{ text: "An agent runtime. Happy to talk.", at: later(5) }]).map((m, i) => ({
      id: `${id}-in-${i}`,
      conversation_id: id,
      direction: "inbound",
      sender_provider_id: peer,
      text: m.text,
      sent_at: m.at,
      deleted: m.deleted ?? false,
      attachments: [],
    })),
  ] as never);
}

/** What a sync of these connections does after saving their chats. */
function sync(accountKeys = [LIVE]) {
  const matches = linkedInMatches();
  for (const t of store.threads()) store.saveConversation(t.accountKey, t.conversation, matches);
  attributeLinkedInChatsBySends(store, { write: true });
  store.deliverAll(
    store.threads().filter((t) => accountKeys.includes(t.accountKey)),
    matches,
  );
}

const status = (ws: Workspace, id: number) => ws.ledger.getCadence(id, PLAY)?.status;
const replies = (ws: Workspace, id: number) =>
  ws.ledger
    .listChannelEventsForProspect(id)
    .filter((e) => e.channel === "linkedin" && e.event_type === "reply");

beforeEach(() => {
  registry.list = [];
  workspaces = [];
  store = new LinkedInInboxStore(join(configDir(), `inbox-${randomUUID()}.sqlite`));
  account(LIVE);
});
afterEach(() => {
  store.close();
  for (const ws of workspaces) ws.ledger.close();
});

it("a reply in a chat known only by the cadence's own send stops the cadence", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  chat(LIVE, "chat-1");
  sentInto(alpha, dana, "chat-1");
  // No profile matches a provider-id URL.
  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toBeNull();

  sync();

  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toEqual({
    workspace: "alpha",
    prospectId: dana,
    sent: true,
    sentAt: expect.any(String),
  });
  expect(status(alpha, dana)).toBe("replied");
  expect(replies(alpha, dana).map((e) => e.external_event_id)).toEqual([`${LIVE}:chat-1-in-0`]);
  // The person's provider id now resolves to the prospect's profile.
  expect(store.identity(LIVE, PEER)?.profile).toBe("linkedin.com/in/dana-lee");
});

it("a reply on a removed connection's copy, paired with the live copy, stops the cadence once", () => {
  account(OLD, true);
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const reply = { text: "Building an agent runtime, you?", at: later(5) };
  chat(OLD, "old-chat", { inbound: [reply] });
  chat(LIVE, "live-chat", { inbound: [reply] });
  // The send went out on the connection since removed.
  sentInto(alpha, dana, "old-chat", "acct-old");

  sync();

  const owner = { workspace: "alpha", prospectId: dana, sent: true, sentAt: expect.any(String) };
  expect(store.thread(`linkedin:${OLD}:old-chat`)!.owner).toEqual(owner);
  expect(store.thread(`linkedin:${LIVE}:live-chat`)!.owner).toEqual(owner);
  expect(status(alpha, dana)).toBe("replied");
  // Recorded from the live copy only.
  expect(replies(alpha, dana).map((e) => e.external_event_id)).toEqual([`${LIVE}:live-chat-in-0`]);
});

it("a template text shared with another chat attributes nothing", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  const note = "Saw you in the spring cohort. Would be good to connect.";
  chat(LIVE, "dana-chat", { outbound: note, inbound: [] });
  sentInto(alpha, dana, "dana-chat", "acct-live", note);
  // Sam got the same note as an invite: no chat was recorded for it.
  sentInto(alpha, sam, null, "acct-live", note);
  chat(LIVE, "sam-chat", { peer: OTHER_PEER, outbound: note });

  sync();

  expect(store.thread(`linkedin:${LIVE}:sam-chat`)!.owner).toBeNull();
  expect(status(alpha, sam)).toBe("active");
  expect(replies(alpha, sam)).toEqual([]);
});

it("two prospects recorded for one chat attribute neither", () => {
  const alpha = workspace("alpha");
  const beta = workspace("beta");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const other = prospect(beta, "Dana Lee", "dana-lee-2");
  chat(LIVE, "chat-1");
  sentInto(alpha, dana, "chat-1");
  sentInto(beta, other, "chat-1");

  sync();

  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toBeNull();
  expect(status(alpha, dana)).toBe("active");
  expect(status(beta, other)).toBe("active");
});

it("a chat renamed since the send is found through its saved alias", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  chat(LIVE, "chat-new");
  store.db
    .query("INSERT INTO conversation_aliases VALUES(?,?,?)")
    .run(LIVE, "chat-old", `linkedin:${LIVE}:chat-new`);
  sentInto(alpha, dana, "chat-old");

  sync();

  expect(store.thread(`linkedin:${LIVE}:chat-new`)!.owner).toMatchObject({ prospectId: dana });
  expect(status(alpha, dana)).toBe("replied");
});

it("a second prospect recorded for the chat later withdraws the owner the first gave", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  chat(LIVE, "chat-1", { inbound: [] });
  sentInto(alpha, dana, "chat-1");
  attributeLinkedInChatsBySends(store, { write: true });
  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toMatchObject({ prospectId: dana });

  expect(store.identity(LIVE, PEER)?.profile).toBe("linkedin.com/in/dana-lee");

  sentInto(alpha, sam, "chat-1");
  attributeLinkedInChatsBySends(store, { write: true });

  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toBeNull();
  // The identity inferred from Dana's send goes with it: a later reply is nobody's.
  expect(store.identity(LIVE, PEER)).toBeNull();
  store.saveMessages(LIVE, [
    {
      id: "chat-1-in-late",
      conversation_id: "chat-1",
      direction: "inbound",
      sender_provider_id: PEER,
      text: "Sure, let's talk.",
      sent_at: later(9),
      attachments: [],
    },
  ] as never);
  sync();
  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toBeNull();
  expect(status(alpha, dana)).toBe("active");
  expect(status(alpha, sam)).toBe("active");
});

it("a removed copy claimed once does not lend its owner to a live copy two claim", () => {
  account(OLD, true);
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  const reply = { text: "Building an agent runtime, you?", at: later(5) };
  chat(OLD, "old-chat", { inbound: [reply] });
  chat(LIVE, "live-chat", { inbound: [reply] });
  sentInto(alpha, dana, "old-chat", "acct-old");
  sentInto(alpha, dana, "live-chat");
  sentInto(alpha, sam, "live-chat");

  sync();

  expect(store.thread(`linkedin:${OLD}:old-chat`)!.owner).toBeNull();
  expect(store.thread(`linkedin:${LIVE}:live-chat`)!.owner).toBeNull();
  expect(status(alpha, dana)).toBe("active");
});

it("a profile match replaces the owner the send gave", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  chat(LIVE, "chat-1", { inbound: [] });
  sentInto(alpha, dana, "chat-1");
  sync();
  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toMatchObject({ prospectId: dana });

  // The participants sync again, now with a public profile: it is Sam's.
  chat(LIVE, "chat-1", { peer: OTHER_PEER, profileUrl: "https://www.linkedin.com/in/sam-park" });
  sync();

  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toEqual({
    workspace: "alpha",
    prospectId: sam,
  });
  expect(status(alpha, sam)).toBe("replied");
  expect(status(alpha, dana)).toBe("active");
});

it("reattribute lists without writing; with write it records once", () => {
  account(OLD, true);
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  // Only the removed connection holds this chat: nothing syncs it any more.
  chat(OLD, "old-chat");
  sentInto(alpha, dana, "old-chat", "acct-old");

  const listed = [
    {
      workspace: "alpha",
      prospectId: dana,
      name: "Dana Lee",
      replies: 1,
      alreadyReplied: false,
      cadences: 1,
      threadKeys: [`linkedin:${OLD}:old-chat`],
    },
  ];
  expect(reattributeLinkedInReplies({ store })).toEqual(listed);
  expect(store.thread(`linkedin:${OLD}:old-chat`)!.owner).toBeNull();
  expect(store.identity(OLD, PEER)).toBeNull();
  expect(status(alpha, dana)).toBe("active");
  expect(replies(alpha, dana)).toEqual([]);

  expect(reattributeLinkedInReplies({ store, write: true })).toEqual(listed);
  expect(status(alpha, dana)).toBe("replied");
  expect(replies(alpha, dana)).toHaveLength(1);

  expect(reattributeLinkedInReplies({ store, write: true })).toEqual([]);
  expect(replies(alpha, dana)).toHaveLength(1);
});

it("finds an unrecorded reply before a send, preferring the live copy", () => {
  account(OLD, true);
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const reply = { text: "Building an agent runtime, you?", at: later(5) };
  chat(OLD, "old-chat", { inbound: [reply] });
  // The live copy has no participants synced: found by the sender's provider id.
  store.saveMessages(LIVE, [
    {
      id: "live-in-0",
      conversation_id: "live-chat",
      direction: "inbound",
      sender_provider_id: PEER,
      text: reply.text,
      sent_at: reply.at,
      attachments: [],
    },
  ] as never);
  sentInto(alpha, dana, "old-chat", "acct-old");

  const found = unrecordedLinkedInReplies(alpha.ledger, dana, store);
  expect(found.map((r) => [r.accountKey, r.message.id])).toEqual([[LIVE, "live-in-0"]]);

  alpha.ledger.recordLinkedInReply({
    prospectId: dana,
    accountKey: LIVE,
    source: "oneshot-linkedin",
    externalEventId: `${LIVE}:live-in-0`,
    occurredAt: reply.at,
  });
  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
});

it("skips a chat assigned to someone else", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  chat(LIVE, "chat-1");
  sentInto(alpha, dana, "chat-1");
  store.assign(`linkedin:${LIVE}:chat-1`, { workspace: "alpha", prospectId: sam });

  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
  expect(unrecordedLinkedInReplies(alpha.ledger, sam, store)).toEqual([]);
});

it("ignores deleted and automatic messages, and replies older than the first LinkedIn step", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  chat(LIVE, "chat-1", {
    inbound: [
      { text: "Thanks for reaching out last year.", at: "2025-01-01T00:00:00.000Z" },
      { text: "I am out of the office until Monday.", at: later(5) },
      { text: "Sounds good", at: later(6), deleted: true },
    ],
  });
  sentInto(alpha, dana, "chat-1");

  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
});

it("operator regression: contested send-derived identity must not recreate its owner on the next sync", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  chat(LIVE, "chat-contested", { inbound: [] });
  sentInto(alpha, dana, "chat-contested");
  attributeLinkedInChatsBySends(store, { write: true });
  expect(store.identity(LIVE, PEER)?.profile).toBe("linkedin.com/in/dana-lee");
  sentInto(alpha, sam, "chat-contested");
  attributeLinkedInChatsBySends(store, { write: true });
  expect(store.thread(`linkedin:${LIVE}:chat-contested`)!.owner).toBeNull();
  chat(LIVE, "chat-contested", {
    inbound: [{ text: "A new reply after the competing claim", at: later(10) }],
  });
  sync();
  expect(replies(alpha, dana)).toEqual([]);
  expect(replies(alpha, sam)).toEqual([]);
  expect(store.thread(`linkedin:${LIVE}:chat-contested`)!.owner).toBeNull();
});

it("operator regression: ordinary sync withdraws contested inferred identity before profile promotion", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  chat(LIVE, "chat-contested", { inbound: [] });
  sentInto(alpha, dana, "chat-contested");
  attributeLinkedInChatsBySends(store, { write: true });
  expect(store.identity(LIVE, PEER)?.profile).toBe("linkedin.com/in/dana-lee");
  sentInto(alpha, sam, "chat-contested");
  chat(LIVE, "chat-contested", {
    inbound: [{ text: "A new reply after the competing claim", at: later(10) }],
  });
  sync();
  expect(replies(alpha, dana)).toEqual([]);
  expect(replies(alpha, sam)).toEqual([]);
  expect(store.thread(`linkedin:${LIVE}:chat-contested`)!.owner).toBeNull();
});

it("operator regression: send ownership does not deliver messages predating that send", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  chat(LIVE, "chat-old", {
    inbound: [{ text: "A reply before this outreach", at: "2025-01-01T10:00:00Z" }],
  });
  sentInto(alpha, dana, "chat-old");
  sync();
  expect(replies(alpha, dana)).toEqual([]);
});

it("operator regression: an explicitly successful empty send scan withdraws inferred owners", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  chat(LIVE, "chat-gone", { inbound: [] });
  sentInto(alpha, dana, "chat-gone");
  attributeLinkedInChatsBySends(store, { write: true });
  expect(store.thread(`linkedin:${LIVE}:chat-gone`)!.owner?.sent).toBe(true);
  attributeLinkedInChatsBySends(store, { write: true, sent: new Map() });
  expect(store.thread(`linkedin:${LIVE}:chat-gone`)!.owner).toBeNull();
});

it("distinct native replies with the same text and timestamp remain unrecorded separately", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const reply = { text: "Sounds good", at: later(5) };
  chat(LIVE, "chat-repeat", { inbound: [reply, reply] });
  sentInto(alpha, dana, "chat-repeat");
  alpha.ledger.recordLinkedInReply({
    prospectId: dana,
    accountKey: LIVE,
    source: "oneshot-linkedin",
    externalEventId: `${LIVE}:chat-repeat-in-0`,
    occurredAt: reply.at,
    body: reply.text,
  });
  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store).map((r) => r.message.id)).toEqual([
    "chat-repeat-in-1",
  ]);
});

it("reattribution preview counts distinct native messages exactly as delivery does", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const reply = { text: "Sounds good", at: later(5) };
  chat(LIVE, "chat-repeat", { inbound: [reply, reply] });
  sentInto(alpha, dana, "chat-repeat");
  expect(reattributeLinkedInReplies({ store })[0]!.replies).toBe(2);
  reattributeLinkedInReplies({ store, write: true });
  expect(replies(alpha, dana)).toHaveLength(2);
});

it("a conflict on a live copy withdraws every paired removed copy", () => {
  const secondOld = "wallet:acct-old2";
  account(OLD, true);
  account(secondOld, true);
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  const reply = { text: "Sounds good", at: later(5) };
  chat(OLD, "old-a", { inbound: [reply] });
  chat(secondOld, "old-b", { inbound: [reply] });
  chat(LIVE, "live", { inbound: [reply] });
  sentInto(alpha, dana, "old-a", "acct-old");
  sentInto(alpha, sam, "old-b", "acct-old2");
  attributeLinkedInChatsBySends(store, { write: true });
  expect(store.threads().map((t) => t.owner)).toEqual([null, null, null]);
});

it("unrecorded replies never expand into a different dashboard person's connection", () => {
  const alice = "wallet:alice";
  const bob = "wallet:bob";
  account(alice, true, "alice@example.com");
  account(bob, false, "bob@example.com");
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  chat(alice, "alice-chat", { inbound: [] });
  chat(bob, "bob-chat", { inbound: [{ text: "Bob's private reply", at: later(5) }] });
  sentInto(alpha, dana, "alice-chat", "alice");
  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
});

it("a failed send scan preserves existing owners", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  chat(LIVE, "chat-1", { inbound: [] });
  sentInto(alpha, dana, "chat-1");
  attributeLinkedInChatsBySends(store, { write: true });
  const corrupt = join(configDir(), `corrupt-${randomUUID()}`);
  mkdirSync(corrupt);
  writeFileSync(join(corrupt, "ledger.sqlite"), "not a database");
  registry.list.push(["corrupt", { home: corrupt }]);
  expect(() => attributeLinkedInChatsBySends(store, { write: true })).toThrow();
  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toMatchObject({
    prospectId: dana,
    sent: true,
  });
});

it("manual ownership still delivers a historical human reply", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  chat(LIVE, "manual", { inbound: [{ text: "Earlier discussion", at: "2025-01-01T10:00:00Z" }] });
  store.assign(`linkedin:${LIVE}:manual`, { workspace: "alpha", prospectId: dana });
  sync();
  expect(replies(alpha, dana)).toHaveLength(1);
});

it("the pre-send reply check rejects an unowned chat with competing send claims", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  chat(LIVE, "ambiguous");
  sentInto(alpha, dana, "ambiguous");
  sentInto(alpha, sam, "ambiguous");
  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
  expect(unrecordedLinkedInReplies(alpha.ledger, sam, store)).toEqual([]);
});

it.each([false, true])(
  "keeps recorded reply identity after replacement removes its source (deduped=%s)",
  (duplicate) => {
    const alpha = workspace("alpha");
    const dana = prospect(alpha, "Dana Lee", "dana-lee");
    account(OLD);
    chat(LIVE, "chat-replaced", { inbound: [{ text: "Sounds good", at: later(5) }] });
    sentInto(alpha, dana, "chat-replaced");
    const message = {
      ...store.messages(LIVE, "chat-replaced").find((m) => m.direction === "inbound")!,
      provider_message_id: "stable-provider-reply",
    };
    store.saveMessages(LIVE, [message]);
    if (duplicate) store.saveMessages(OLD, [{ ...message, id: "retained-reply" }]);
    alpha.ledger.recordLinkedInReply({
      prospectId: dana,
      accountKey: LIVE,
      source: "oneshot-linkedin",
      externalEventId: `${LIVE}:${message.id}`,
      occurredAt: message.sent_at,
      body: message.text,
    });
    store.replaceAccount(OLD, store.account(LIVE)!.account, []);
    expect(store.account(LIVE)).toBeNull();
    expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
    store.saveMessages(OLD, [message]);
    expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
  },
);

it("finds a new reply in an unclaimed chat with the same verified account and peer", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  chat(LIVE, "sent-chat", { inbound: [] });
  sentInto(alpha, dana, "sent-chat");
  chat(LIVE, "new-chat", { inbound: [{ text: "A new reply", at: later(5) }] });
  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store).map((r) => r.message.id)).toEqual([
    "new-chat-in-0",
  ]);
});

it("rejects a conflicting peer chat while the source chat has a sole claim", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  chat(LIVE, "sent-chat", { inbound: [] });
  sentInto(alpha, dana, "sent-chat");
  chat(LIVE, "new-chat", { inbound: [{ text: "A new reply", at: later(5) }] });
  sentInto(alpha, dana, "new-chat");
  sentInto(alpha, sam, "new-chat");
  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
});

it.each(["manual", "profile"])(
  "reaches an authoritative %s live copy from its removed send source",
  (authority) => {
    const alpha = workspace("alpha");
    const dana = prospect(alpha, "Dana Lee", "dana-lee");
    account(OLD, true);
    const inbound = [{ text: "A reply on the new connection", at: later(5) }];
    chat(OLD, "old-authority", { inbound });
    chat(LIVE, "live-authority", {
      inbound,
      ...(authority === "profile" ? { profileUrl: "https://www.linkedin.com/in/dana-lee" } : {}),
    });
    if (authority === "manual")
      store.assign(`linkedin:${LIVE}:live-authority`, { workspace: "alpha", prospectId: dana });
    sentInto(alpha, dana, "old-authority", "acct-old");
    expect(unrecordedLinkedInReplies(alpha.ledger, dana, store).map((r) => r.message.id)).toEqual([
      "live-authority-in-0",
    ]);
  },
);

it("delivery reuses the event alias after replacing a recorded source connection", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  account(OLD);
  chat(LIVE, "alias-delivery");
  sentInto(alpha, dana, "alias-delivery");
  const m = store.messages(LIVE, "alias-delivery").find((m) => m.direction === "inbound")!;
  alpha.ledger.recordLinkedInReply({
    prospectId: dana,
    accountKey: LIVE,
    source: "oneshot-linkedin",
    externalEventId: `${LIVE}:${m.id}`,
    occurredAt: m.sent_at,
    body: m.text,
  });
  store.replaceAccount(OLD, store.account(LIVE)!.account, []);
  sync([OLD]);
  const replies = alpha.ledger
    .listChannelEventsForProspect(dana)
    .filter((e) => e.channel === "linkedin" && e.event_type === "reply");
  expect(replies).toHaveLength(1);
  expect(replies[0]!.external_event_id).toBe(`${LIVE}:${m.id}`);
});

it("preview lists every cadence suppressed by verified message targets", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  chat(LIVE, "mixed-profiles");
  store.saveIdentity(LIVE, {
    providerId: OTHER_PEER,
    profile: "linkedin.com/in/sam-park",
    name: "Sam",
    resolvedAt: new Date().toISOString(),
  });
  store.saveMessages(LIVE, [
    {
      id: "sam-reply",
      conversation_id: "mixed-profiles",
      direction: "inbound",
      sender_provider_id: OTHER_PEER,
      text: "My reply",
      sent_at: later(6),
      attachments: [],
    },
  ] as never);
  sentInto(alpha, dana, "mixed-profiles");
  const preview = reattributeLinkedInReplies({ store });
  expect(preview.map((r) => [r.prospectId, r.cadences])).toEqual([
    [dana, 1],
    [sam, 1],
  ]);
  expect(reattributeLinkedInReplies({ store, write: true })).toEqual(preview);
  expect(alpha.ledger.getCadence(sam, PLAY)?.status).toBe("replied");
});
