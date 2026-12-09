import type { LinkedInMessage } from "./linkedin-fields.ts";
import {
  isHumanLinkedInReply,
  type LinkedInInboxStore,
  type LinkedInThreadRecord,
  type LinkedInViewer,
} from "./linkedin-inbox.ts";
import { getSharedDb } from "./shared-db.ts";

/** Two copies of one message, synced through two connections, land this close together. */
const SAME_MESSAGE_MS = 5_000;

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
  Math.abs(Date.parse(a.sent_at) - Date.parse(b.sent_at)) <= SAME_MESSAGE_MS &&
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
 * The chats of a removed connection that a live connection of the same
 * LinkedIn member also holds, by the removed copy's thread key. Chat and
 * message ids differ per connection, so copies pair by the one-to-one peer,
 * else by shared inbound messages.
 */
export function replacedLinkedInChats(
  store: LinkedInInboxStore,
  viewer?: LinkedInViewer,
): Map<string, LinkedInThreadRecord> {
  const accounts = store.accounts(viewer);
  // Copies pair only within one dashboard person: unrecorded accounts are the install owner's.
  const installOwner = getSharedDb().ownerMember()?.email ?? null;
  const person = (a: (typeof accounts)[number]) => a.ownerMember || installOwner;
  const live = accounts.filter((a) => !a.removedAt && a.account.member_urn);
  const replaced = new Map<string, LinkedInThreadRecord>();
  const liveShapes = new Map<string, ChatShape[]>();
  for (const removed of accounts.filter((a) => a.removedAt && a.account.member_urn)) {
    // Only a live copy Replies lists (one with an inbound message) stands in for the removed one.
    const current = live
      .filter(
        (a) => a.account.member_urn === removed.account.member_urn && person(a) === person(removed),
      )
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
