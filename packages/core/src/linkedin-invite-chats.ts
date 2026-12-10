import { join } from "node:path";
import type { LinkedInMessage } from "./linkedin-fields.ts";
import type {
  LinkedInAccountRecord,
  LinkedInInboxStore,
  LinkedInThreadRecord,
} from "./linkedin-inbox.ts";
import type { LinkedInSentChat } from "./linkedin-sent-owners.ts";
import { LINKEDIN_INVITE_KIND, updateLinkedInInviteEvent } from "./ledger-cadence.ts";
import { canonicalLinkedInProfileKey } from "./ledger-prospects.ts";
import { openLedgerDatabase } from "./ledger.ts";
import { sqliteToIso } from "./time.ts";

// An accepted invite's note is the first message of a new chat, and the
// person often answers there. Recording that chat on the invite event lets
// send attribution and the pre-send reply check treat it like any chat a
// cadence sent into. OneShot's invitation record carries neither a chat id
// nor the recipient's provider id, so the chat is found in the stored inbox.

/** The note can land a little before the recorded invite time (clock skew). */
const BEFORE_INVITE_MS = 10 * 60_000;
/** Acceptance read by the sweep may be recorded after the note landed, never long before. */
const AFTER_ACCEPT_MS = 24 * 3600_000;

/**
 * The provider id of the one other person in a chat: its single synced
 * participant, else the one sender of every inbound message. Null for a
 * group, or when nobody is known.
 */
export function linkedInChatPeer(store: LinkedInInboxStore, t: LinkedInThreadRecord) {
  const c = t.conversation;
  const peers = c.attendees.filter((a) => !a.is_self);
  if (peers.length > 1 || c.type === 1) return null;
  if (peers.length === 1) return peers[0]!.provider_id ?? null;
  const senders = new Set(
    store
      .messages(t.accountKey, c.id)
      .filter((m) => m.direction === "inbound")
      .map((m) => m.sender_provider_id),
  );
  const [only] = senders;
  return senders.size === 1 && only ? only : null;
}

/** A sent invite whose chat is looked for. */
export interface LinkedInInviteToLink {
  workspace: string;
  prospectId: number;
  /** The connection the invite went out on. */
  accountId: string;
  note: string | null;
  /** The invite event's time, SQLite UTC or ISO. */
  invitedAt: string;
  acceptedAt: string | null;
  name: string | null;
  /** The prospect's canonical profile key. */
  profile: string | null;
}

export type LinkedInInviteChat =
  | { found: true; conversationId: string; threadKey: string; via: "peer" | "note" }
  | { found: false; reason: "none" | "ambiguous" };

const nameTokens = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Same person's name: equal, or every word of a two-word-or-longer name in the other. */
export function sameLinkedInPersonName(a: string | null, b: string | null): boolean {
  const x = nameTokens(a ?? "");
  const y = nameTokens(b ?? "");
  if (!x.length || !y.length) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.every((t) => long.includes(t)) && (short.length >= 2 || x.length === y.length);
}

/** The invite's own connection: its id now, or one it replaced. Never another connection. */
const inviteAccounts = (store: LinkedInInboxStore, accountId: string) =>
  store
    .accounts()
    .filter((a) => a.account.id === accountId || a.previousAccountIds?.includes(accountId));

/** A chat synced from a message alone may be a group whose other members are not known yet. */
const membersKnown = (t: LinkedInThreadRecord) => t.conversation.attendees_synced === true;

const ownedByOther = (t: LinkedInThreadRecord, invite: LinkedInInviteToLink) =>
  !!t.owner &&
  !t.owner.sent &&
  (t.owner.workspace !== invite.workspace || t.owner.prospectId !== invite.prospectId);

function peerChats(
  store: LinkedInInboxStore,
  accounts: LinkedInAccountRecord[],
  invite: LinkedInInviteToLink,
): LinkedInThreadRecord[] {
  if (!invite.profile) return [];
  const out: LinkedInThreadRecord[] = [];
  for (const a of accounts) {
    // An identity a send inferred is not evidence of who the invite went to.
    const peers = store.db
      .query<{ provider_id: string }, [string, string]>(
        `SELECT provider_id FROM identities WHERE account_key=? AND json_extract(data,'$.profile')=?
           AND NOT COALESCE(json_extract(data,'$.fromSend'),0) AND json_extract(data,'$.failure') IS NULL`,
      )
      .all(a.key, invite.profile)
      .map((r) => r.provider_id);
    for (const peer of peers) {
      const ids = new Set([
        ...store.db
          .query<{ id: string }, [string, string]>(
            "SELECT json_extract(data,'$.conversation.id') AS id FROM conversations WHERE account_key=? AND instr(data,?)>0",
          )
          .all(a.key, JSON.stringify(peer))
          .map((r) => r.id),
        ...store.messagesFrom(a.key, peer).map((m) => m.conversation_id),
      ]);
      for (const id of ids) {
        const t = store.threadForConversation(a.key, id);
        if (t && membersKnown(t) && linkedInChatPeer(store, t) === peer) out.push(t);
      }
    }
  }
  return out;
}

function noteChats(
  store: LinkedInInboxStore,
  accounts: LinkedInAccountRecord[],
  invite: LinkedInInviteToLink,
  now: number,
): LinkedInThreadRecord[] {
  const note = invite.note?.trim();
  if (!note) return [];
  const from = Date.parse(sqliteToIso(invite.invitedAt)) - BEFORE_INVITE_MS;
  const accepted = invite.acceptedAt ? Date.parse(invite.acceptedAt) : Number.NaN;
  const to = (Number.isFinite(accepted) ? accepted : now) + AFTER_ACCEPT_MS;
  const out: LinkedInThreadRecord[] = [];
  for (const a of accounts) {
    const sent = store.db
      .query<{ data: string }, [string, string]>(
        `SELECT data FROM messages WHERE account_key=? AND json_extract(data,'$.direction')='outbound'
           AND trim(json_extract(data,'$.text'))=?`,
      )
      .all(a.key, note)
      .map((r) => JSON.parse(r.data) as LinkedInMessage);
    for (const m of sent) {
      const at = Date.parse(m.sent_at);
      if (!(at >= from && at <= to) || m.deleted) continue;
      const t = store.threadForConversation(a.key, m.conversation_id);
      if (!t || !membersKnown(t) || t.conversation.type === 1) continue;
      const peers = t.conversation.attendees.filter((p) => !p.is_self);
      if (peers.length > 1) continue;
      const first = store
        .messages(a.key, t.conversation.id)
        .find((x) => x.direction === "outbound" && !x.deleted);
      if (first?.id !== m.id) continue;
      const chatName = peers[0]?.name || t.conversation.name;
      if (sameLinkedInPersonName(chatName ?? null, invite.name)) out.push(t);
    }
  }
  return out;
}

function unique(
  threads: LinkedInThreadRecord[],
  invite: LinkedInInviteToLink,
): LinkedInThreadRecord | "none" | "ambiguous" {
  const byKey = new Map(threads.map((t) => [t.key, t]));
  if (byKey.size > 1) return "ambiguous";
  const [only] = byKey.values();
  return only && !ownedByOther(only, invite) ? only : "none";
}

/**
 * The chat an invite's note landed in, on the invite's own connection only:
 * the one-to-one chat with the person a resolved profile names, else the one
 * chat whose first outbound message is this exact note, sent between the
 * invite and a day after its acceptance, with a person of the prospect's
 * name. A chat another prospect owns is never taken; two candidates are
 * ambiguous and nothing is linked.
 */
export function findLinkedInInviteChat(
  store: LinkedInInboxStore,
  invite: LinkedInInviteToLink,
  now = Date.now(),
): LinkedInInviteChat {
  const accounts = inviteAccounts(store, invite.accountId);
  if (!accounts.length) return { found: false, reason: "none" };
  const byPeer = unique(peerChats(store, accounts, invite), invite);
  if (byPeer === "ambiguous") return { found: false, reason: "ambiguous" };
  if (byPeer !== "none")
    return {
      found: true,
      conversationId: byPeer.conversation.id,
      threadKey: byPeer.key,
      via: "peer",
    };
  const byNote = unique(noteChats(store, accounts, invite, now), invite);
  if (byNote === "ambiguous") return { found: false, reason: "ambiguous" };
  if (byNote !== "none")
    return {
      found: true,
      conversationId: byNote.conversation.id,
      threadKey: byNote.key,
      via: "note",
    };
  return { found: false, reason: "none" };
}

/** A sent invite event with its prospect's name and profile URLs. */
export interface LinkedInInviteRow {
  id: number;
  prospect_id: number;
  created_at: string;
  metadata_json: string | null;
  name: string | null;
  linkedin_url: string | null;
  source_profile_url: string | null;
}

/** A sequence event's metadata object; empty when missing or invalid. */
export const linkedInEventMeta = (json: string | null): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(json ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** A sent invite event as the chat search reads it; null without the connection it went out on. */
export function linkedInInviteToLink(
  workspace: string,
  row: LinkedInInviteRow,
): (LinkedInInviteToLink & { eventId: number }) | null {
  const m = linkedInEventMeta(row.metadata_json);
  const accountId = str(m["accountId"]);
  if (!accountId) return null;
  return {
    eventId: row.id,
    workspace,
    prospectId: row.prospect_id,
    accountId,
    note: str(m["note"]),
    invitedAt: row.created_at,
    acceptedAt: str(m["acceptedAt"]),
    name: row.name,
    profile:
      canonicalLinkedInProfileKey(row.linkedin_url ?? "") ??
      canonicalLinkedInProfileKey(row.source_profile_url ?? ""),
  };
}

const INVITE_ROWS_SQL = `SELECT se.id, se.prospect_id, se.created_at, se.metadata_json,
       p.name, p.linkedin_url, p.source_profile_url
  FROM sequence_events se JOIN prospects p ON p.id = se.prospect_id
 WHERE se.channel = 'linkedin' AND se.status = 'sent' AND json_valid(se.metadata_json)
   AND (se.step_index = 0 OR json_extract(se.metadata_json,'$.kind') = ?)
   AND json_extract(se.metadata_json,'$.conversationId') IS NULL
   AND NOT EXISTS (SELECT 1 FROM sequence_events w
        WHERE w.prospect_id = se.prospect_id AND w.play_name = se.play_name AND w.id > se.id
          AND w.channel = 'linkedin' AND w.status = 'withdrawn')`;

type InviteCandidate = LinkedInInviteToLink & { eventId: number };

/** Sent invites with no chat recorded in these workspaces; with `acceptedOnly`, accepted ones. */
export function unlinkedLinkedInInvites(
  workspaces: { name: string; home: string }[],
  opts: { acceptedOnly?: boolean } = {},
): InviteCandidate[] {
  const out: InviteCandidate[] = [];
  for (const w of workspaces) {
    const db = openLedgerDatabase(join(w.home, "ledger.sqlite"), { readonly: true });
    try {
      const accepted = opts.acceptedOnly
        ? " AND json_extract(se.metadata_json,'$.acceptedAt') IS NOT NULL"
        : "";
      for (const row of db
        .query<LinkedInInviteRow, [string]>(INVITE_ROWS_SQL + accepted)
        .all(LINKEDIN_INVITE_KIND)) {
        const invite = linkedInInviteToLink(w.name, row);
        if (invite) out.push(invite);
      }
    } finally {
      db.close();
    }
  }
  return out;
}

/** An invite event given its chat. */
export interface LinkedInInviteChatLink {
  workspace: string;
  prospectId: number;
  name: string;
  eventId: number;
  accountId: string;
  conversationId: string;
  threadKey: string;
  via: "peer" | "note";
  note: string | null;
  /** The invite's time: the chat's sentAt for attribution. */
  invitedAt: string;
  profile: string | null;
}

/** Each invite's chat, where one is found. */
export function linkedInInviteChatLinks(
  store: LinkedInInboxStore,
  invites: InviteCandidate[],
  now?: number,
): LinkedInInviteChatLink[] {
  return invites.flatMap((invite) => {
    const chat = findLinkedInInviteChat(store, invite, now);
    return chat.found
      ? [
          {
            workspace: invite.workspace,
            prospectId: invite.prospectId,
            name: invite.name ?? "",
            eventId: invite.eventId,
            accountId: invite.accountId,
            conversationId: chat.conversationId,
            threadKey: chat.threadKey,
            via: chat.via,
            note: invite.note,
            invitedAt: invite.invitedAt,
            profile: invite.profile,
          },
        ]
      : [];
  });
}

/** Every conversation id that resolves to this chat on its connection: its own and its saved aliases. */
function chatIds(store: LinkedInInboxStore, accountKey: string, threadKey: string) {
  const t = store.thread(threadKey);
  return [
    ...(t ? [t.conversation.id] : []),
    ...store.db
      .query<{ conversation_id: string }, [string, string]>(
        "SELECT conversation_id FROM conversation_aliases WHERE account_key=? AND thread_key=?",
      )
      .all(accountKey, threadKey)
      .map((r) => r.conversation_id),
  ];
}

/** The chat's first outbound message: an invite with that note reaches this chat by note. */
function openingText(store: LinkedInInboxStore, threadKey: string): string | null {
  const t = store.thread(threadKey);
  const first = t
    ? store
        .messages(t.accountKey, t.conversation.id)
        .find((m) => m.direction === "outbound" && !m.deleted)
    : null;
  return first?.text?.trim() || null;
}

/** The verified profile of the chat's one other person: an invite to it reaches this chat by peer. */
function peerProfile(store: LinkedInInboxStore, threadKey: string): string | null {
  const t = store.thread(threadKey);
  const peer = t && linkedInChatPeer(store, t);
  const identity = peer ? store.identity(t.accountKey, peer) : null;
  return identity && !identity.fromSend && !identity.failure ? identity.profile : null;
}

/**
 * The links no other prospect contests: no recorded send claims the chat
 * (through any of its ids, on its connection), and no other prospect's
 * unlinked invite, accepted or not, leads to the same chat.
 */
export function uncontestedLinkedInInviteChats(opts: {
  store: LinkedInInboxStore;
  links: LinkedInInviteChatLink[];
  sent: Map<string, LinkedInSentChat[]>;
  /** Every unlinked invite that could compete, in every workspace that receives replies. */
  competitors: InviteCandidate[];
  now?: number;
}): LinkedInInviteChatLink[] {
  const { store } = opts;
  const competing = new Map<string, LinkedInInviteChatLink[]>();
  const competitorChats = (l: LinkedInInviteChatLink) => {
    const key = `${l.note ?? ""}\u0000${l.profile ?? ""}\u0000${l.threadKey}`;
    let found = competing.get(key);
    if (!found) {
      const notes = new Set([l.note?.trim(), openingText(store, l.threadKey)].filter(Boolean));
      const profiles = new Set([l.profile, peerProfile(store, l.threadKey)].filter(Boolean));
      found = linkedInInviteChatLinks(
        store,
        opts.competitors.filter(
          (c) => (!!c.note && notes.has(c.note.trim())) || (!!c.profile && profiles.has(c.profile)),
        ),
        opts.now,
      );
      competing.set(key, found);
    }
    return found;
  };
  const accounts = store.accounts();
  return opts.links.filter((l) => {
    const same = (o: { workspace: string; prospectId: number }) =>
      o.workspace === l.workspace && o.prospectId === l.prospectId;
    const t = store.thread(l.threadKey);
    const a = accounts.find((x) => x.key === t?.accountKey);
    if (!t || !a) return false;
    const ids = new Set([a.account.id, ...(a.previousAccountIds ?? [])]);
    const claims = chatIds(store, a.key, t.key).flatMap((id) =>
      (opts.sent.get(id) ?? []).filter((c) => ids.has(c.accountId)),
    );
    const rivals = [...opts.links, ...competitorChats(l)].filter((o) => o.threadKey === t.key);
    return [...claims, ...rivals].every(same);
  });
}

/** The links as the sends attribution reads, merged into `sent`. */
export function addLinkedInInviteChats(
  sent: Map<string, LinkedInSentChat[]>,
  links: LinkedInInviteChatLink[],
) {
  for (const l of links) {
    const list = sent.get(l.conversationId) ?? [];
    list.push({
      workspace: l.workspace,
      prospectId: l.prospectId,
      accountId: l.accountId,
      sentAt: l.invitedAt,
      profile: l.profile,
    });
    sent.set(l.conversationId, list);
  }
  return sent;
}

/**
 * Accepted invites in `workspaces` with no chat recorded, linked to the chat
 * their note landed in (findLinkedInInviteChat), when no other prospect
 * contests it (uncontestedLinkedInInviteChats, against `allWorkspaces`).
 * With `write`, records `conversationId` on each invite event that still has
 * none and returns only the links it recorded; otherwise only returns them.
 */
export function linkLinkedInInviteChats(opts: {
  store: LinkedInInboxStore;
  workspaces: { name: string; home: string }[];
  allWorkspaces: { name: string; home: string }[];
  sent: Map<string, LinkedInSentChat[]>;
  write?: boolean;
  now?: number;
}): LinkedInInviteChatLink[] {
  const found = linkedInInviteChatLinks(
    opts.store,
    unlinkedLinkedInInvites(opts.workspaces, { acceptedOnly: true }),
    opts.now,
  );
  const links = found.length
    ? uncontestedLinkedInInviteChats({
        store: opts.store,
        links: found,
        sent: opts.sent,
        competitors: unlinkedLinkedInInvites(opts.allWorkspaces),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
      })
    : [];
  if (!opts.write) return links;
  const written: LinkedInInviteChatLink[] = [];
  for (const w of opts.workspaces) {
    const mine = links.filter((l) => l.workspace === w.name);
    if (!mine.length) continue;
    const db = openLedgerDatabase(join(w.home, "ledger.sqlite"));
    try {
      const linkedAt = new Date().toISOString();
      const stillUnlinked = db.query<{ n: number }, [number]>(
        "SELECT COUNT(*) AS n FROM sequence_events WHERE id=? AND json_extract(metadata_json,'$.conversationId') IS NULL",
      );
      // Another sweep or CLI run may have linked the invite since it was read.
      db.transaction(() => {
        for (const l of mine) {
          if (!stillUnlinked.get(l.eventId)?.n) continue;
          updateLinkedInInviteEvent(db, {
            id: l.eventId,
            metadata: {
              conversationId: l.conversationId,
              conversationVia: l.via,
              conversationLinkedAt: linkedAt,
            },
          });
          written.push(l);
        }
      }).immediate();
    } finally {
      db.close();
    }
  }
  return written;
}
