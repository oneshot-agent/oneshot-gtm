import type { LinkedInMessage } from "./linkedin-fields.ts";
import {
  isHumanLinkedInReply,
  LINKEDIN_COPY_SKEW_MS,
  type LinkedInAccountRecord,
  type LinkedInInboxStore,
  type LinkedInThreadRecord,
  type LinkedInViewer,
} from "./linkedin-inbox.ts";
import { linkedInChatsAwaitingAttendees } from "./linkedin-chat-attendees.ts";
import { getSharedDb } from "./shared-db.ts";

interface ChatShape {
  thread: LinkedInThreadRecord;
  /** The other member of a one-to-one chat, when its participants have synced. */
  peer: string | null;
  group: boolean;
  name: string;
  inbound: LinkedInMessage[];
}

function shapesOf(store: LinkedInInboxStore, accountKey: string): ChatShape[] {
  const inbound = Map.groupBy(
    store.allMessages(accountKey).filter((m) => m.direction === "inbound" && !m.deleted),
    (m) => m.conversation_id,
  );
  return store.threads(accountKey).map((thread) => {
    const c = thread.conversation;
    const peers = c.attendees_synced ? c.attendees.filter((p) => !p.is_self) : [];
    const group = c.type === 1 || (c.attendees_synced && peers.length > 1);
    return {
      thread,
      peer: !group && peers.length === 1 ? (peers[0]!.provider_id ?? null) : null,
      group,
      name: c.name?.trim() ?? "",
      inbound: inbound.get(c.id) ?? [],
    };
  });
}

/** The same message synced through two connections: ids and outbound times differ per connection. */
export const sameLinkedInMessageCopy = (a: LinkedInMessage, b: LinkedInMessage) =>
  (a.text ?? "").trim() === (b.text ?? "").trim() &&
  Math.abs(Date.parse(a.sent_at) - Date.parse(b.sent_at)) <= LINKEDIN_COPY_SKEW_MS &&
  (!a.sender_provider_id || !b.sender_provider_id || a.sender_provider_id === b.sender_provider_id);
const sameMessage = (a: LinkedInMessage, b: LinkedInMessage) =>
  !!a.text?.trim() && sameLinkedInMessageCopy(a, b);

/** A reply only the removed copy holds would vanish with it; each needs its own live copy. */
function covers(current: ChatShape, old: ChatShape): boolean {
  const left = [...current.inbound];
  return old.inbound.filter(isHumanLinkedInReply).every((m) => {
    const i = left.findIndex((n) => sameLinkedInMessageCopy(m, n));
    if (i < 0) return false;
    left.splice(i, 1);
    return true;
  });
}

const known = (c: ChatShape) => c.peer !== null || c.group;

/**
 * Without both peers to compare: a shared inbound message, and the same name
 * when both copies have one. A copy still syncing its participants has none.
 */
function sameChatByMessages(old: ChatShape, current: ChatShape): boolean {
  if (known(old) && known(current) && !(old.group && current.group)) return false;
  if (old.name && current.name && old.name !== current.name) return false;
  return old.inbound.some((m) => current.inbound.some((n) => sameMessage(m, n)));
}

/**
 * Each removed connection with the live connections of the same LinkedIn
 * member, connected by the same dashboard person (an account with no member
 * recorded is the install owner's).
 */
export function replacedLinkedInAccounts(
  store: LinkedInInboxStore,
  viewer?: LinkedInViewer,
): { removed: LinkedInAccountRecord; live: LinkedInAccountRecord[] }[] {
  const accounts = store.accounts(viewer);
  const installOwner = getSharedDb().ownerMember()?.email ?? null;
  const person = (a: LinkedInAccountRecord) => a.ownerMember || installOwner;
  const live = accounts.filter((a) => !a.removedAt && a.account.member_urn);
  return accounts
    .filter((a) => a.removedAt && a.account.member_urn)
    .map((removed) => ({
      removed,
      live: live.filter(
        (a) => a.account.member_urn === removed.account.member_urn && person(a) === person(removed),
      ),
    }))
    .filter((p) => p.live.length > 0);
}

/**
 * The people a removed connection identified, copied to each live
 * connection of the same member, so a chat the live connection holds with
 * them matches without a new lookup. Returns how many it copied.
 */
export function inheritReplacedLinkedInIdentities(store: LinkedInInboxStore): number {
  let copied = 0;
  for (const { removed, live } of replacedLinkedInAccounts(store))
    for (const a of live) copied += store.inheritIdentities(removed.key, a.key);
  return copied;
}

/**
 * The removed copy's participants, given to its live copy while the live
 * copy's own have not synced, so the chat shows who it is with and reads as
 * one-to-one or group. Only when every reply on the live copy came from one
 * of them: a pairing that disagrees with the senders carries nothing.
 */
export function carryReplacedLinkedInAttendees(
  store: LinkedInInboxStore,
  oldKey: string,
  current: LinkedInThreadRecord,
): boolean {
  const old = store.thread(oldKey);
  const live = store.thread(current.key);
  if (!old?.conversation.attendees_synced || !live || live.conversation.attendees_synced)
    return false;
  const others = new Set(
    old.conversation.attendees.filter((a) => !a.is_self && a.provider_id).map((a) => a.provider_id),
  );
  const inbound = store
    .messages(live.accountKey, live.conversation.id)
    .filter((m) => m.direction === "inbound");
  if (!others.size || !inbound.length) return false;
  if (!inbound.every((m) => m.sender_provider_id && others.has(m.sender_provider_id))) return false;
  return store.fillAttendees(live.key, old.conversation);
}

/**
 * The chats of a removed connection that a live connection of the same
 * LinkedIn member also holds, by the removed copy's thread key. Chat and
 * message ids differ per connection, so copies pair by the one-to-one peer,
 * else by shared inbound messages.
 */
export function replacedLinkedInChats(
  store: LinkedInInboxStore,
  viewer?: LinkedInViewer,
): Map<string, LinkedInThreadRecord> {
  const replaced = new Map<string, LinkedInThreadRecord>();
  const liveShapes = new Map<string, ChatShape[]>();
  for (const { removed, live } of replacedLinkedInAccounts(store, viewer)) {
    // Only a live copy Replies lists (one with an inbound message) stands in for the removed one.
    const current = live
      .flatMap((a) => {
        if (!liveShapes.has(a.key)) liveShapes.set(a.key, shapesOf(store, a.key));
        return liveShapes.get(a.key)!;
      })
      .filter((c) => c.inbound.length > 0);
    if (!current.length) continue;
    const byPeer = new Map(current.filter((c) => c.peer).map((c) => [c.peer!, c]));
    for (const old of shapesOf(store, removed.key)) {
      const match =
        (old.peer ? byPeer.get(old.peer) : undefined) ??
        current.find((c) => sameChatByMessages(old, c));
      if (match && covers(match, old)) replaced.set(old.thread.key, match.thread);
    }
  }
  return replaced;
}

/** What `adoptReplacedLinkedInDetails` copied, or would copy. */
export interface LinkedInReplacedAdoption {
  /** People identified on a removed connection, copied to a live one. */
  identities: number;
  /** Live chats that took the participants of their removed copy. */
  attendees: number;
  /** Per live account: chats with replies still waiting for participants afterwards. */
  waiting: Record<string, number>;
}

/**
 * Everything a removed connection knew about who its chats are with, given
 * to the live connections of the same member: identified people
 * (inheritReplacedLinkedInIdentities) and participants
 * (carryReplacedLinkedInAttendees). Replies does both as it lists; this does
 * them for every chat at once. With `write` off it counts and changes
 * nothing.
 */
export function adoptReplacedLinkedInDetails(
  store: LinkedInInboxStore,
  opts: { write: boolean },
): LinkedInReplacedAdoption {
  const pairs = replacedLinkedInChats(store);
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const identities = inheritReplacedLinkedInIdentities(store);
    let attendees = 0;
    for (const [oldKey, current] of pairs)
      if (carryReplacedLinkedInAttendees(store, oldKey, current)) attendees++;
    const waiting = Object.fromEntries(
      store
        .accounts()
        .filter((a) => !a.removedAt)
        .map((a) => [a.key, linkedInChatsAwaitingAttendees(store, a.key).length]),
    );
    store.db.exec(opts.write ? "COMMIT" : "ROLLBACK");
    return { identities, attendees, waiting };
  } catch (e) {
    store.db.exec("ROLLBACK");
    throw e;
  }
}
