import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";

// An accepted invite's note opens a chat, and the person often answers there.
// The invite records that chat, so the reply is the prospect's like any reply
// in a chat a cadence sent into.

const registry = vi.hoisted(() => ({ list: [] as [string, { home: string }][] }));
vi.mock("../src/workspaces.ts", async () => ({
  ...(await vi.importActual<typeof import("../src/workspaces.ts")>("../src/workspaces.ts")),
  listWorkspaces: () => registry.list,
}));
const { Ledger } = await import("../src/ledger.ts");
const { configDir } = await import("../src/config.ts");
const { LinkedInInboxStore, linkedInMatches } = await import("../src/linkedin-inbox.ts");
const { findLinkedInInviteChat, sameLinkedInPersonName } =
  await import("../src/linkedin-invite-chats.ts");
const {
  attributeLinkedInChatsBySends,
  linkAcceptedLinkedInInviteChats,
  reattributeLinkedInReplies,
  unrecordedLinkedInReplies,
} = await import("../src/linkedin-sent-owners.ts");

type LedgerType = InstanceType<typeof Ledger>;
type Store = InstanceType<typeof LinkedInInboxStore>;

const LIVE = "wallet:acct-live";
const OTHER = "wallet:acct-other";
const PEER = "ACoAAPeerProviderId0001";
const PLAY = "design-partner";
const NOTE = "hey Dana - building in agent infra. Would be good to connect.";
const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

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
  ws.ledger.enrollCadence({ prospectId: id, playName: PLAY, nextDueAt: at(60 * 24) });
  return id;
}

/** The connection request as the send records it, accepted unless `acceptedAt` is null. */
function invited(
  ws: Workspace,
  prospectId: number,
  o: { note?: string; accountId?: string; acceptedAt?: string | null } = {},
) {
  const acceptedAt = o.acceptedAt === undefined ? at(1) : o.acceptedAt;
  return ws.ledger.recordLinkedInInviteEvent({
    prospectId,
    playName: PLAY,
    stepIndex: 0,
    status: "sent",
    metadata: {
      label: "connection request",
      note: o.note ?? NOTE,
      invitationId: randomUUID(),
      accountId: o.accountId ?? "acct-live",
      accountWorkspace: ws.name,
      ...(acceptedAt ? { acceptedAt, invitationStatus: "accepted" } : {}),
    },
  });
}

function account(key: string) {
  const [wallet, id] = key.split(":") as [string, string];
  store.saveAccount({
    key,
    wallet,
    workspace: "alpha",
    account: { id, member_urn: `member-${id}`, status: "connected" } as never,
    sync: null,
    checkedAt: null,
    error: null,
  });
}

/** The chat an accepted note opens: our note first, then their answer. Only a provider-id URL syncs. */
function noteChat(
  accountKey: string,
  id: string,
  o: {
    name?: string;
    note?: string;
    noteAt?: string;
    peer?: string;
    reply?: string;
    synced?: boolean;
  } = {},
) {
  const peer = o.peer ?? PEER;
  store.saveConversation(
    accountKey,
    {
      id,
      provider_chat_id: `${id}-provider`,
      name: o.name ?? "Dana Lee",
      attendees: [
        {
          is_self: false,
          provider_id: peer,
          name: o.name ?? "Dana Lee",
          profile_url: `https://www.linkedin.com/in/${peer}`,
        },
      ],
      attendees_synced: o.synced ?? true,
      type: 0,
    } as never,
    linkedInMatches(),
  );
  store.saveMessages(accountKey, [
    {
      id: `${id}-note`,
      conversation_id: id,
      direction: "outbound",
      sender_provider_id: "ACoAASelfProviderId0001",
      text: o.note ?? NOTE,
      sent_at: o.noteAt ?? at(1),
      attachments: [],
    },
    {
      id: `${id}-reply`,
      conversation_id: id,
      direction: "inbound",
      sender_provider_id: peer,
      text: o.reply ?? "Glad to connect. What are you building?",
      sent_at: at(2),
      deleted: false,
      attachments: [],
    },
  ] as never);
}

function inviteMeta(ws: Workspace, eventId: number) {
  const db = new Database(join(ws.home, "ledger.sqlite"), { readonly: true });
  try {
    const row = db
      .query<{ m: string }, [number]>("SELECT metadata_json m FROM sequence_events WHERE id=?")
      .get(eventId)!;
    return JSON.parse(row.m) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

const status = (ws: Workspace, id: number) => ws.ledger.getCadence(id, PLAY)?.status;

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

it("an accepted invite is linked to the chat its note opened, and the reply there stops the cadence", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const event = invited(alpha, dana);
  noteChat(LIVE, "chat-1");
  // Before the link, the pre-send check already sees the reply in the note's chat.
  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store).map((r) => r.message.id)).toEqual([
    "chat-1-reply",
  ]);

  const links = linkAcceptedLinkedInInviteChats({ store, write: true });

  expect(links).toMatchObject([{ prospectId: dana, conversationId: "chat-1", via: "note" }]);
  expect(inviteMeta(alpha, event)).toMatchObject({
    conversationId: "chat-1",
    conversationVia: "note",
    accountId: "acct-live",
  });
  attributeLinkedInChatsBySends(store, { write: true });
  store.deliverAll(store.threads(), linkedInMatches());
  expect(status(alpha, dana)).toBe("replied");
  // A second pass finds nothing left to link.
  expect(linkAcceptedLinkedInInviteChats({ store, write: true })).toEqual([]);
});

it("a chat with the person a profile read resolved is linked by peer, whatever its name or first message", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  invited(alpha, dana);
  store.saveIdentity(LIVE, {
    providerId: PEER,
    profile: "linkedin.com/in/dana-lee",
    name: "Dana Lee",
    resolvedAt: at(0),
  });
  noteChat(LIVE, "chat-1", { name: "D. L.", note: "Thanks for connecting!" });

  expect(linkAcceptedLinkedInInviteChats({ store })).toMatchObject([
    { prospectId: dana, conversationId: "chat-1", via: "peer" },
  ]);
});

it("two chats that both fit are ambiguous: nothing is linked", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const event = invited(alpha, dana);
  noteChat(LIVE, "chat-1");
  noteChat(LIVE, "chat-2", { peer: "ACoAASecondPeerId00002" });

  const invite = {
    workspace: "alpha",
    prospectId: dana,
    accountId: "acct-live",
    note: NOTE,
    invitedAt: at(0),
    acceptedAt: at(1),
    name: "Dana Lee",
    profile: "linkedin.com/in/dana-lee",
  };
  expect(findLinkedInInviteChat(store, invite)).toEqual({ found: false, reason: "ambiguous" });
  expect(linkAcceptedLinkedInInviteChats({ store, write: true })).toEqual([]);
  expect(inviteMeta(alpha, event).conversationId).toBeUndefined();
});

it("two prospects' invites leading to one chat link neither", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const other = prospect(alpha, "Dana Lee", "dana-lee-2");
  invited(alpha, dana);
  invited(alpha, other);
  noteChat(LIVE, "chat-1");

  expect(linkAcceptedLinkedInInviteChats({ store })).toEqual([]);
});

it("a chat on another connection is never linked, even with the same note and name", () => {
  account(OTHER);
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  invited(alpha, dana);
  noteChat(OTHER, "chat-1");

  expect(linkAcceptedLinkedInInviteChats({ store })).toEqual([]);
  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
});

it("a note outside the invite's window, or a chat with someone else's name, is not linked", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  invited(alpha, dana, { acceptedAt: at(1) });
  noteChat(LIVE, "chat-old", { noteAt: at(-60 * 24 * 30) });
  noteChat(LIVE, "chat-name", { name: "Sam Park", peer: "ACoAASecondPeerId00002" });

  expect(linkAcceptedLinkedInInviteChats({ store })).toEqual([]);
});

it("the backfill's dry run reports links and replies and writes nothing", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const event = invited(alpha, dana);
  noteChat(LIVE, "chat-1");

  const inviteChats = linkAcceptedLinkedInInviteChats({ store });
  const rows = reattributeLinkedInReplies({ store, inviteChats });

  expect(inviteChats).toHaveLength(1);
  expect(rows).toMatchObject([{ prospectId: dana, replies: 1, cadences: 1 }]);
  expect(inviteMeta(alpha, event).conversationId).toBeUndefined();
  expect(store.thread(`linkedin:${LIVE}:chat-1`)!.owner).toBeNull();
  expect(status(alpha, dana)).toBe("active");
});

it("names match across accents, case and extra words, never on one shared first name", () => {
  expect(sameLinkedInPersonName("José  Núñez", "jose nunez")).toBe(true);
  expect(sameLinkedInPersonName("Dana Lee", "Dr. Dana Lee, PhD")).toBe(true);
  expect(sameLinkedInPersonName("Dana", "Dana Lee")).toBe(false);
  expect(sameLinkedInPersonName("Dana Lee", null)).toBe(false);
});

it("a chat whose members have not synced yet is not linked: it may be a group", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  invited(alpha, dana);
  noteChat(LIVE, "chat-1", { synced: false });

  expect(linkAcceptedLinkedInInviteChats({ store })).toEqual([]);
});

it("two fitting chats stay ambiguous when another prospect owns one of them", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  invited(alpha, dana);
  noteChat(LIVE, "chat-1");
  noteChat(LIVE, "chat-2", { peer: "ACoAASecondPeerId00002" });
  store.assign(`linkedin:${LIVE}:chat-2`, { workspace: "alpha", prospectId: sam, manual: true });

  expect(linkAcceptedLinkedInInviteChats({ store })).toEqual([]);
});

it("another prospect's send recorded under one of the chat's older ids contests it", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const sam = prospect(alpha, "Sam Park", "sam-park");
  invited(alpha, dana);
  noteChat(LIVE, "chat-1");
  store.db
    .query("INSERT INTO conversation_aliases VALUES(?,?,?)")
    .run(LIVE, "chat-before", `linkedin:${LIVE}:chat-1`);
  alpha.ledger.recordSequenceEvent({
    prospectId: sam,
    playName: PLAY,
    stepIndex: 1,
    channel: "linkedin",
    status: "sent",
    metadata: { conversationId: "chat-before", accountId: "acct-live", accountWorkspace: "alpha" },
  });

  expect(linkAcceptedLinkedInInviteChats({ store })).toEqual([]);
});

it("another workspace's unlinked invite to the same chat contests it, accepted or not, in the sweep and before a send", () => {
  const alpha = workspace("alpha");
  const beta = workspace("beta");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const twin = prospect(beta, "Dana Lee", "dana-lee-2");
  invited(alpha, dana);
  invited(beta, twin, { acceptedAt: null });
  noteChat(LIVE, "chat-1");

  const alphaOnly = [{ name: alpha.name, home: alpha.home }];
  expect(linkAcceptedLinkedInInviteChats({ store, workspaces: alphaOnly })).toEqual([]);
  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
  expect(unrecordedLinkedInReplies(beta.ledger, twin, store)).toEqual([]);
});

it("another prospect's invite reaching the chat by its resolved peer contests a note link, whatever its note", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const other = prospect(alpha, "Dana Lee", "dana-lee-real");
  invited(alpha, dana);
  invited(alpha, other, { note: "Different words entirely.", acceptedAt: null });
  store.saveIdentity(LIVE, {
    providerId: PEER,
    profile: "linkedin.com/in/dana-lee-real",
    name: "Dana Lee",
    resolvedAt: at(0),
  });
  noteChat(LIVE, "chat-1");

  expect(linkAcceptedLinkedInInviteChats({ store })).toEqual([]);
});

it("a withdrawn invite does not contest another prospect's link", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const other = prospect(alpha, "Dana Lee", "dana-lee-2");
  invited(alpha, dana);
  invited(alpha, other, { acceptedAt: null });
  alpha.ledger.recordLinkedInInviteEvent({
    prospectId: other,
    playName: PLAY,
    stepIndex: 0,
    status: "withdrawn",
    metadata: { withdrawStatus: "withdrawn", withdrawnBy: "timeout" },
  });
  noteChat(LIVE, "chat-1");

  expect(linkAcceptedLinkedInInviteChats({ store })).toMatchObject([
    { prospectId: dana, conversationId: "chat-1" },
  ]);
});

it("before a send, a withdrawn invite of the prospect leads to no chat", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  invited(alpha, dana, { acceptedAt: null });
  alpha.ledger.recordLinkedInInviteEvent({
    prospectId: dana,
    playName: PLAY,
    stepIndex: 0,
    status: "withdrawn",
    metadata: { withdrawStatus: "withdrawn", withdrawnBy: "timeout" },
  });
  noteChat(LIVE, "chat-1");

  expect(unrecordedLinkedInReplies(alpha.ledger, dana, store)).toEqual([]);
});

it("another prospect's invite whose note opened the chat contests a peer link made with a different note", () => {
  const alpha = workspace("alpha");
  const dana = prospect(alpha, "Dana Lee", "dana-lee");
  const other = prospect(alpha, "Dana Lee", "dana-lee-2");
  invited(alpha, dana, { note: "An older note to the same person." });
  invited(alpha, other, { acceptedAt: null });
  store.saveIdentity(LIVE, {
    providerId: PEER,
    profile: "linkedin.com/in/dana-lee",
    name: "Dana Lee",
    resolvedAt: at(0),
  });
  noteChat(LIVE, "chat-1");

  expect(linkAcceptedLinkedInInviteChats({ store })).toEqual([]);
});
