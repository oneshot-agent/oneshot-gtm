import { existsSync } from "node:fs";
import { join } from "node:path";
import type { LinkedInMessage } from "./linkedin-fields.ts";
import {
  getLinkedInInboxStore,
  isHumanLinkedInReply,
  linkedInMatches,
  replyWorkspaces,
  type LinkedInAccountRecord,
  type LinkedInInboxStore,
  type LinkedInThreadRecord,
} from "./linkedin-inbox.ts";
import { replacedLinkedInChats, sameLinkedInMessageCopy } from "./linkedin-replaced-chats.ts";
import { canonicalLinkedInProfileKey } from "./ledger-prospects.ts";
import { openLedgerDatabase, type Ledger } from "./ledger.ts";
import { currentWorkspaceName, sharedDir } from "./shared-db.ts";

// A LinkedIn reply stops a cadence once the inbox knows whose it is. Profile
// matching needs a public profile URL, and a connection can sync chats whose
// participants carry only provider ids, or none at all. The cadence recorded
// the chat it sent into: that is enough to know whose the chat is.

/** A conversation a cadence recorded sending a LinkedIn message into. */
export interface LinkedInSentChat {
  workspace: string;
  prospectId: number;
  /** The connection the message went out on, as the send recorded it. */
  accountId: string;
  /** The prospect's public profile key, when the ledger has one. */
  profile: string | null;
}

/** The ledger statuses of a LinkedIn step that went out. */
const SENT_STATUSES = "('sent','replied')";
/** Two copies of one reply (or a reply and its import) carry times this close. */
const SAME_REPLY_MS = 5_000;

/**
 * Every conversation a cadence recorded sending into, in every workspace that
 * receives replies, by conversation id.
 */
export function linkedInSentChats(
  workspaces: { name: string; home: string }[] = replyWorkspaces(),
): Map<string, LinkedInSentChat[]> {
  const out = new Map<string, LinkedInSentChat[]>();
  for (const w of workspaces) {
    const db = openLedgerDatabase(join(w.home, "ledger.sqlite"), { readonly: true });
    try {
      const rows = db
        .query<
          {
            prospect_id: number;
            conversation_id: string;
            account_id: string | null;
            linkedin_url: string | null;
            source_profile_url: string | null;
          },
          []
        >(
          `SELECT DISTINCT se.prospect_id,
                  json_extract(se.metadata_json,'$.conversationId') AS conversation_id,
                  json_extract(se.metadata_json,'$.accountId') AS account_id,
                  p.linkedin_url, p.source_profile_url
             FROM sequence_events se JOIN prospects p ON p.id = se.prospect_id
            WHERE se.channel = 'linkedin' AND se.status IN ${SENT_STATUSES}
              AND json_extract(se.metadata_json,'$.conversationId') IS NOT NULL`,
        )
        .all();
      for (const r of rows) {
        if (!r.account_id) continue;
        const list = out.get(r.conversation_id) ?? [];
        list.push({
          workspace: w.name,
          prospectId: r.prospect_id,
          accountId: r.account_id,
          profile:
            canonicalLinkedInProfileKey(r.linkedin_url ?? "") ??
            canonicalLinkedInProfileKey(r.source_profile_url ?? ""),
        });
        out.set(r.conversation_id, list);
      }
    } finally {
      db.close();
    }
  }
  return out;
}

const sameProspect = (a: LinkedInSentChat, b: LinkedInSentChat) =>
  a.workspace === b.workspace && a.prospectId === b.prospectId;

/**
 * The sends recorded into each stored chat, by thread key: a recorded id
 * resolves through the chat's saved aliases, on the connection it went out
 * on (its own id or one it replaced).
 */
function claimsByThread(
  store: LinkedInInboxStore,
  accounts: LinkedInAccountRecord[],
  sent: Map<string, LinkedInSentChat[]>,
) {
  const out = new Map<string, LinkedInSentChat[]>();
  for (const a of accounts) {
    const ids = new Set([a.account.id, ...(a.previousAccountIds ?? [])]);
    for (const [conversationId, all] of sent) {
      const claims = all.filter((c) => ids.has(c.accountId));
      if (!claims.length) continue;
      const t = store.threadForConversation(a.key, conversationId);
      if (t) out.set(t.key, [...(out.get(t.key) ?? []), ...claims]);
    }
  }
  return out;
}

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

export interface LinkedInSentAttribution {
  /** The chat as it was stored before this pass. */
  thread: LinkedInThreadRecord;
  owner: LinkedInSentChat;
  /** A removed connection's copy the live copy stands in for: replies are recorded from that one. */
  replacedBy?: string;
}

/**
 * Owns each unowned chat a cadence sent into by its one prospect
 * (`owner.sent`); a removed connection's copy and its live copy share it.
 * Never replaces a profile, manual or carried owner. Remembers the chat's
 * peer as the prospect's profile. Saves nothing without `write`.
 */
export function attributeLinkedInChatsBySends(
  store: LinkedInInboxStore = getLinkedInInboxStore(),
  opts: { write?: boolean; sent?: Map<string, LinkedInSentChat[]> } = {},
): LinkedInSentAttribution[] {
  const sent = opts.sent ?? linkedInSentChats();
  if (!sent.size) return [];
  const accounts = store.accounts();
  const threads = new Map(store.threads().map((t) => [t.key, t]));
  // One prospect owns a chat; two claiming it make it nobody's.
  const own = new Map<string, LinkedInSentChat>();
  const ambiguous = new Set<string>();
  for (const [key, claims] of claimsByThread(store, accounts, sent)) {
    const first = claims[0]!;
    if (claims.every((c) => sameProspect(c, first))) own.set(key, first);
    else ambiguous.add(key);
  }
  const ownedOtherwise = (key: string) => {
    const owner = threads.get(key)?.owner;
    return !!owner && !owner.sent;
  };
  const decided = new Map(own);
  const pairs = accounts.some((a) => a.removedAt)
    ? replacedLinkedInChats(store)
    : new Map<string, LinkedInThreadRecord>();
  // Copies that disagree, or one owned another way, are left alone.
  const conflicted = new Set<string>();
  for (const [oldKey, live] of pairs) {
    const prior = decided.get(live.key);
    const owner = own.get(oldKey) ?? prior;
    if (!owner && !ambiguous.has(oldKey) && !ambiguous.has(live.key)) continue;
    if (
      !owner ||
      ambiguous.has(oldKey) ||
      ambiguous.has(live.key) ||
      conflicted.has(live.key) ||
      (prior && !sameProspect(owner, prior)) ||
      ownedOtherwise(oldKey) ||
      ownedOtherwise(live.key)
    ) {
      conflicted.add(live.key);
      decided.delete(oldKey);
      decided.delete(live.key);
      continue;
    }
    decided.set(oldKey, owner);
    decided.set(live.key, owner);
  }
  // An owner the sends gave that they no longer support is withdrawn.
  if (opts.write)
    for (const t of threads.values())
      if (t.owner?.sent && !decided.has(t.key))
        store.clearSentOwner(t.key, linkedInChatPeer(store, t));
  const out: LinkedInSentAttribution[] = [];
  for (const [key, owner] of decided) {
    const t = threads.get(key);
    if (!t || ownedOtherwise(key)) continue;
    if (opts.write) {
      store.setSentOwner(key, owner);
      rememberPeer(store, t, owner);
    }
    const replacedBy = pairs.get(key)?.key;
    out.push({ thread: t, owner, ...(replacedBy ? { replacedBy } : {}) });
  }
  return out;
}

/** The chat's one other person is the prospect: their provider id now resolves to the profile. */
function rememberPeer(store: LinkedInInboxStore, t: LinkedInThreadRecord, owner: LinkedInSentChat) {
  if (!owner.profile) return;
  const peer = linkedInChatPeer(store, t);
  if (!peer || store.identity(t.accountKey, peer)) return;
  const attendee = t.conversation.attendees.find((a) => a.provider_id === peer);
  store.saveIdentity(t.accountKey, {
    providerId: peer,
    profile: owner.profile,
    name: attendee?.name ?? null,
    resolvedAt: new Date().toISOString(),
    fromSend: true,
  });
}

/** sqlite `datetime('now')` text is UTC without a zone. */
const ledgerTime = (at: string) => Date.parse(at.includes("T") ? at : `${at.replace(" ", "T")}Z`);

interface RecordedReply {
  external_event_id: string;
  occurred_at: string;
  body: string | null;
}

/** Recorded already: under this copy's id, or as the same reply at the same time (another copy, an import). */
function alreadyRecorded(recorded: RecordedReply[], accountKey: string, m: LinkedInMessage) {
  const at = Date.parse(m.sent_at);
  return recorded.some(
    (e) =>
      e.external_event_id === `${accountKey}:${m.id}` ||
      (Math.abs(Date.parse(e.occurred_at) - at) <= SAME_REPLY_MS &&
        (e.body == null || e.body.trim() === (m.text ?? "").trim())),
  );
}

export interface LinkedInUnrecordedReply {
  accountKey: string;
  message: LinkedInMessage;
}

/**
 * Human LinkedIn replies from a prospect, newer than the first LinkedIn step
 * sent to them, that this ledger has not recorded: the check a cadence makes
 * before it sends. Looks in the chats the cadence recorded sending into, and
 * in the live connections' chats with the same one other person. Reads the
 * stored inbox only; reactions and automatic messages don't count. A reply
 * synced through two connections is returned once, as the live copy.
 */
export function unrecordedLinkedInReplies(
  ledger: Ledger,
  prospectId: number,
  store?: LinkedInInboxStore,
): LinkedInUnrecordedReply[] {
  const sentSteps = ledger
    .listSequenceEventsForProspect(prospectId)
    .filter((e) => e.channel === "linkedin" && (e.status === "sent" || e.status === "replied"));
  if (!sentSteps.length) return [];
  if (!store && !existsSync(join(sharedDir(), "linkedin-inbox.sqlite"))) return [];
  const inbox = store ?? getLinkedInInboxStore();
  const firstAt = Math.min(...sentSteps.map((e) => ledgerTime(e.created_at)));
  const accounts = inbox.accounts();
  const removed = new Set(accounts.filter((a) => a.removedAt).map((a) => a.key));

  // A chat delivery gives to someone else (a profile match, an assignment) is theirs.
  const workspace = currentWorkspaceName();
  const ours = (t: LinkedInThreadRecord | null) =>
    !t?.owner || (t.owner.workspace === workspace && t.owner.prospectId === prospectId);
  const chats = new Map<string, LinkedInThreadRecord>();
  for (const e of sentSteps) {
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(e.metadata_json ?? "{}") ?? {};
    } catch {
      continue;
    }
    const conversationId = typeof meta["conversationId"] === "string" ? meta["conversationId"] : "";
    const accountId = typeof meta["accountId"] === "string" ? meta["accountId"] : "";
    if (!conversationId || !accountId) continue;
    for (const a of accounts) {
      if (a.account.id !== accountId && !a.previousAccountIds?.includes(accountId)) continue;
      const t = inbox.threadForConversation(a.key, conversationId);
      if (t && ours(t)) chats.set(t.key, t);
    }
  }
  if (!chats.size) return [];

  const candidates = new Map<string, LinkedInUnrecordedReply>();
  const add = (accountKey: string, m: LinkedInMessage) =>
    candidates.set(`${accountKey}\u0000${m.id}`, { accountKey, message: m });
  const peers = new Set<string>();
  for (const t of chats.values()) {
    for (const m of inbox.messages(t.accountKey, t.conversation.id)) add(t.accountKey, m);
    const peer = linkedInChatPeer(inbox, t);
    if (peer) peers.add(peer);
  }
  for (const a of accounts)
    if (!removed.has(a.key))
      for (const peer of peers)
        for (const m of inbox.messagesFrom(a.key, peer))
          if (ours(inbox.threadForConversation(a.key, m.conversation_id))) add(a.key, m);

  const recorded: RecordedReply[] = ledger
    .listChannelEventsForProspect(prospectId)
    .filter((e) => e.channel === "linkedin" && e.event_type === "reply");
  const open = [...candidates.values()].filter(
    (r) =>
      isHumanLinkedInReply(r.message) &&
      Date.parse(r.message.sent_at) > firstAt &&
      !alreadyRecorded(recorded, r.accountKey, r.message),
  );
  // One reply synced through two connections: the live copy is the one kept.
  const byPreference = open.toSorted(
    (a, b) => Number(removed.has(a.accountKey)) - Number(removed.has(b.accountKey)),
  );
  const kept: LinkedInUnrecordedReply[] = [];
  for (const r of byPreference)
    if (
      !kept.some(
        (k) => k.accountKey !== r.accountKey && sameLinkedInMessageCopy(k.message, r.message),
      )
    )
      kept.push(r);
  return kept.toSorted((a, b) => a.message.sent_at.localeCompare(b.message.sent_at));
}

/** One prospect whose LinkedIn replies attribution by the cadence's own sends records. */
export interface LinkedInReattribution {
  workspace: string;
  prospectId: number;
  name: string;
  /** Human replies on the prospect's chats not recorded yet (a copied reply counts once). */
  replies: number;
  /** A reply on these chats is recorded already: the new ones are further messages of it. */
  alreadyReplied: boolean;
  /** Live (active or paused) cadences recording stops. */
  cadences: number;
  /** The chats delivered from. */
  threadKeys: string[];
}

/**
 * `linkedin reattribute`: attribute chats by the cadences' own sends and
 * record their replies through the normal delivery path. Lists each prospect
 * whose replies would be recorded or whose cadences stopped; with `write`
 * applies it. Idempotent: delivery records a reply once per connection
 * message, and a removed connection's copy is delivered only when no live
 * copy stands in for it.
 */
export function reattributeLinkedInReplies(
  opts: { write?: boolean; store?: LinkedInInboxStore } = {},
): LinkedInReattribution[] {
  const store = opts.store ?? getLinkedInInboxStore();
  const sent = linkedInSentChats();
  const attributions = attributeLinkedInChatsBySends(store, { sent });
  const homes = new Map(replyWorkspaces().map((w) => [w.name, w.home]));
  const byProspect = new Map<string, LinkedInSentAttribution[]>();
  for (const a of attributions) {
    const id = `${a.owner.workspace}\u0000${a.owner.prospectId}`;
    byProspect.set(id, [...(byProspect.get(id) ?? []), a]);
  }
  const rows: LinkedInReattribution[] = [];
  for (const group of byProspect.values()) {
    const { workspace, prospectId } = group[0]!.owner;
    const home = homes.get(workspace);
    if (!home) continue;
    const db = openLedgerDatabase(join(home, "ledger.sqlite"), { readonly: true });
    try {
      const prospect = db
        .query<{ name: string | null }, [number]>("SELECT name FROM prospects WHERE id=?")
        .get(prospectId);
      if (!prospect) continue;
      const recorded = db
        .query<RecordedReply, [number]>(
          "SELECT external_event_id, occurred_at, body FROM channel_events WHERE prospect_id=? AND channel='linkedin' AND event_type='reply'",
        )
        .all(prospectId);
      const humanOf = (t: LinkedInThreadRecord) =>
        store.messages(t.accountKey, t.conversation.id).filter(isHumanLinkedInReply);
      const delivered = group.filter((a) => !a.replacedBy);
      const human = delivered.map((a) => ({ a, replies: humanOf(a.thread) }));
      // Delivery stops cadences only for a chat holding a human reply.
      if (!human.some((h) => h.replies.length)) continue;
      const fresh = human.flatMap(({ a, replies }) =>
        replies.filter((m) => !alreadyRecorded(recorded, a.thread.accountKey, m)),
      );
      const alreadyReplied = group.some((a) =>
        humanOf(a.thread).some((m) => alreadyRecorded(recorded, a.thread.accountKey, m)),
      );
      const cadences = db
        .query<{ n: number }, [number]>(
          "SELECT COUNT(*) AS n FROM cadence_state WHERE prospect_id=? AND status IN ('active','paused')",
        )
        .get(prospectId)!.n;
      if (!fresh.length && !cadences) continue;
      rows.push({
        workspace,
        prospectId,
        name: prospect.name ?? "",
        replies: fresh.filter(
          (m, i) => !fresh.slice(0, i).some((n) => sameLinkedInMessageCopy(m, n)),
        ).length,
        alreadyReplied,
        cadences,
        threadKeys: delivered.map((a) => a.thread.key),
      });
    } finally {
      db.close();
    }
  }
  if (opts.write) {
    attributeLinkedInChatsBySends(store, { sent, write: true });
    const threads = rows
      .flatMap((r) => r.threadKeys)
      .map((key) => store.thread(key))
      .filter((t): t is LinkedInThreadRecord => !!t);
    store.deliverAll(threads, linkedInMatches());
  }
  return rows.toSorted(
    (a, b) => a.workspace.localeCompare(b.workspace) || a.prospectId - b.prospectId,
  );
}
