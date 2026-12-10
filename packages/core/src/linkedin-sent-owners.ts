import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LinkedInMessage } from "./linkedin-fields.ts";
import {
  getLinkedInInboxStore,
  isHumanLinkedInReply,
  isNativeLinkedInReplySource,
  linkedInMatches,
  replyWorkspaces,
  type LinkedInAccountRecord,
  type LinkedInInboxStore,
  type LinkedInThreadRecord,
} from "./linkedin-inbox.ts";
import {
  addLinkedInInviteChats,
  linkedInChatPeer,
  linkedInEventMeta,
  linkedInInviteChatLinks,
  linkedInInviteToLink,
  linkLinkedInInviteChats,
  uncontestedLinkedInInviteChats,
  unlinkedLinkedInInvites,
  type LinkedInInviteChatLink,
} from "./linkedin-invite-chats.ts";
import { replacedLinkedInChats, sameLinkedInMessageCopy } from "./linkedin-replaced-chats.ts";
import { LINKEDIN_INVITE_KIND } from "./ledger-cadence.ts";
import { canonicalLinkedInProfileKey } from "./ledger-prospects.ts";
import { openLedgerDatabase, type Ledger } from "./ledger.ts";
import { sqliteToIso } from "./time.ts";
import { currentWorkspaceName, getSharedDb, sharedDir } from "./shared-db.ts";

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
  /** Earliest recorded send into the chat, in SQLite UTC or ISO form. */
  sentAt: string;
}

/** The ledger statuses of a LinkedIn step that went out. */
const SENT_STATUSES = "('sent','replied')";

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
            sent_at: string;
            conversation_id: string;
            account_id: string | null;
            linkedin_url: string | null;
            source_profile_url: string | null;
          },
          []
        >(
          `SELECT DISTINCT se.prospect_id, se.created_at AS sent_at,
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
          sentAt: r.sent_at,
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

const sameProspect = (
  a: Pick<LinkedInSentChat, "workspace" | "prospectId">,
  b: Pick<LinkedInSentChat, "workspace" | "prospectId">,
) => a.workspace === b.workspace && a.prospectId === b.prospectId;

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

export interface LinkedInSentAttribution {
  /** The chat as it was stored before this pass. */
  thread: LinkedInThreadRecord;
  owner: LinkedInSentChat;
  /** A removed connection's copy the live copy stands in for: replies are recorded from that one. */
  replacedBy?: string;
}

function sentChatDecisions(store: LinkedInInboxStore, sent: Map<string, LinkedInSentChat[]>) {
  const accounts = store.accounts();
  const threads = new Map(store.threads().map((t) => [t.key, t]));
  // One prospect owns a chat; two claiming it make it nobody's.
  const own = new Map<string, LinkedInSentChat>();
  const ambiguous = new Set<string>();
  for (const [key, claims] of claimsByThread(store, accounts, sent)) {
    const first = claims[0]!;
    if (claims.every((c) => sameProspect(c, first))) own.set(key, earliestClaim(claims));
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
  // Decide a whole replacement group at once: a late conflicting copy must
  // withdraw every earlier copy too.
  const groups = new Map<string, string[]>();
  for (const [oldKey, live] of pairs)
    groups.set(live.key, [...(groups.get(live.key) ?? [live.key]), oldKey]);
  const authoritativeCopies = new Map<string, LinkedInThreadRecord>();
  for (const keys of groups.values()) {
    const claims = keys.flatMap((key) => (own.has(key) ? [own.get(key)!] : []));
    if (
      keys.some((key) => ambiguous.has(key)) ||
      claims.some((claim) => !sameProspect(claim, claims[0]!))
    ) {
      for (const key of keys) {
        decided.delete(key);
        ambiguous.add(key);
      }
      continue;
    }
    const authorities = keys.flatMap((key) =>
      ownedOtherwise(key) ? [threads.get(key)!.owner!] : [],
    );
    if (authorities.length) {
      for (const key of keys) decided.delete(key);
      if (
        claims.length &&
        [...claims, ...authorities].every((owner) => sameProspect(owner, claims[0]!))
      ) {
        const live = threads.get(keys[0]!)!;
        if (ownedOtherwise(live.key))
          for (const key of keys.slice(1)) authoritativeCopies.set(key, live);
      } else {
        for (const key of keys) ambiguous.add(key);
      }
      continue;
    }
    if (!claims.length) continue;
    const owner = earliestClaim(claims);
    for (const key of keys) decided.set(key, owner);
  }
  return { threads, decided, pairs, ownedOtherwise, ambiguous, authoritativeCopies };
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
  const { threads, decided, pairs, ownedOtherwise } = sentChatDecisions(store, sent);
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
const ledgerTime = (at: string) => Date.parse(sqliteToIso(at));
const earliestClaim = (claims: LinkedInSentChat[]) =>
  claims.reduce((a, b) => (ledgerTime(a.sentAt) <= ledgerTime(b.sentAt) ? a : b));

function sameAccountPerson(a: LinkedInAccountRecord, b: LinkedInAccountRecord) {
  const owner = getSharedDb().ownerMember()?.email ?? null;
  return (a.ownerMember || owner) === (b.ownerMember || owner);
}

interface RecordedReply {
  source: string;
  external_event_id: string;
  occurred_at: string;
  body: string | null;
}

/** Native events keep their IDs. Time/text can only identify an import or a stored copy on another connection. */
function alreadyRecorded(
  recorded: RecordedReply[],
  accountKey: string,
  m: LinkedInMessage,
  store: LinkedInInboxStore,
) {
  return recorded.some((e) => {
    if (e.external_event_id === `${accountKey}:${m.id}`) return true;
    if (
      e.source === "oneshot-linkedin" &&
      store.messageEventIds(accountKey, m.id).includes(e.external_event_id)
    )
      return true;
    if (!isNativeLinkedInReplySource(e.source))
      return (
        Date.parse(e.occurred_at) === Date.parse(m.sent_at) &&
        (e.body ?? "").trim() === (m.text ?? "").trim()
      );
    if (e.source !== "oneshot-linkedin" || e.external_event_id.startsWith(`${accountKey}:`))
      return false;
    const current = store.account(accountKey);
    if (!current?.account.member_urn) return false;
    const copyAccount = store
      .accounts()
      .find(
        (a) =>
          a.key !== accountKey &&
          e.external_event_id.startsWith(`${a.key}:`) &&
          a.account.member_urn === current.account.member_urn &&
          sameAccountPerson(a, current),
      );
    if (!copyAccount) return false;
    const row = store.db
      .query<{ data: string }, [string, string]>(
        "SELECT data FROM messages WHERE account_key=? AND id=?",
      )
      .get(copyAccount.key, e.external_event_id.slice(copyAccount.key.length + 1));
    return !!row && sameLinkedInMessageCopy(JSON.parse(row.data), m);
  });
}

/**
 * This prospect's sent invites with no chat recorded, linked to the chat
 * their note landed in, unless another prospect contests that chat.
 */
function liveInviteChats(input: {
  ledger: Ledger;
  prospectId: number;
  workspace: string;
  workspaces: { name: string; home: string }[];
  store: LinkedInInboxStore;
  sentSteps: ReturnType<Ledger["listSequenceEventsForProspect"]>;
  sent: Map<string, LinkedInSentChat[]>;
}): LinkedInInviteChatLink[] {
  const withdrawn = (e: (typeof input.sentSteps)[number]) =>
    input.ledger
      .listLinkedInInviteEvents(input.prospectId, e.play_name)
      .some((w) => w.id > e.id && w.status === "withdrawn");
  const invites = input.sentSteps.filter((e) => {
    const meta = linkedInEventMeta(e.metadata_json);
    return (
      e.status === "sent" &&
      (e.step_index === 0 || meta["kind"] === LINKEDIN_INVITE_KIND) &&
      !meta["conversationId"] &&
      !withdrawn(e)
    );
  });
  if (!invites.length) return [];
  const p = input.ledger.getProspectById(input.prospectId);
  const candidates = invites.flatMap((e) => {
    const invite = linkedInInviteToLink(input.workspace, {
      ...e,
      name: p?.name ?? null,
      linkedin_url: p?.linkedin_url ?? null,
      source_profile_url: p?.source_profile_url ?? null,
    });
    return invite ? [invite] : [];
  });
  const links = linkedInInviteChatLinks(input.store, candidates);
  if (!links.length) return [];
  return uncontestedLinkedInInviteChats({
    store: input.store,
    links,
    sent: input.sent,
    competitors: unlinkedLinkedInInvites(input.workspaces),
  });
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

  // Re-evaluate the scan without writing: an old inferred owner or an unowned
  // ambiguous chat is not authority for the pre-send path.
  const workspaces = replyWorkspaces();
  const workspace =
    workspaces.find((w) => resolve(w.home, "ledger.sqlite") === ledger.ledgerFile())?.name ??
    currentWorkspaceName();
  // An invite whose chat is not recorded yet still leads to it: the note may
  // have been answered before the sweep records the chat.
  const recordedSends = linkedInSentChats(workspaces);
  const inviteChats = liveInviteChats({
    ledger,
    prospectId,
    workspace,
    workspaces,
    store: inbox,
    sentSteps,
    sent: recordedSends,
  });
  const sent = addLinkedInInviteChats(recordedSends, inviteChats);
  const { decided: owners, ambiguous, authoritativeCopies } = sentChatDecisions(inbox, sent);
  const isOurs = (owner: Pick<LinkedInSentChat, "workspace" | "prospectId">) =>
    owner.workspace === workspace && owner.prospectId === prospectId;
  const ours = (t: LinkedInThreadRecord | null) => {
    if (!t) return false;
    if (t.owner && !t.owner.sent) return isOurs(t.owner);
    const owner = owners.get(t.key);
    return !!owner && isOurs(owner);
  };
  const chats = new Map<string, LinkedInThreadRecord>();
  const recordedChats = sentSteps.flatMap((e) => {
    const meta = linkedInEventMeta(e.metadata_json);
    const conversationId = typeof meta["conversationId"] === "string" ? meta["conversationId"] : "";
    const accountId = typeof meta["accountId"] === "string" ? meta["accountId"] : "";
    return conversationId && accountId ? [{ conversationId, accountId }] : [];
  });
  for (const { conversationId, accountId } of [...recordedChats, ...inviteChats]) {
    for (const a of accounts) {
      if (a.account.id !== accountId && !a.previousAccountIds?.includes(accountId)) continue;
      const t = inbox.threadForConversation(a.key, conversationId);
      if (t && ours(t)) chats.set(t.key, t);
      else if (t) {
        const live = authoritativeCopies.get(t.key);
        if (live && ours(live)) chats.set(live.key, live);
      }
    }
  }
  if (!chats.size) return [];

  const candidates = new Map<string, LinkedInUnrecordedReply>();
  const add = (accountKey: string, m: LinkedInMessage) =>
    candidates.set(`${accountKey}\u0000${m.id}`, { accountKey, message: m });
  const peers: { peer: string; account: LinkedInAccountRecord }[] = [];
  for (const t of chats.values()) {
    for (const m of inbox.messages(t.accountKey, t.conversation.id)) add(t.accountKey, m);
    const peer = linkedInChatPeer(inbox, t);
    const account = inbox.account(t.accountKey);
    if (peer && account) peers.push({ peer, account });
  }
  for (const a of accounts)
    if (!removed.has(a.key))
      for (const { peer, account } of peers)
        if (
          sameAccountPerson(a, account) &&
          a.account.member_urn &&
          a.account.member_urn === account.account.member_urn
        )
          for (const m of inbox.messagesFrom(a.key, peer)) {
            const thread = inbox.threadForConversation(a.key, m.conversation_id);
            // Messages can arrive before their conversation. The source chat
            // is uncontested; reject any contrary claim on this new copy too.
            const claims = (sent.get(m.conversation_id) ?? []).filter(
              (c) => c.accountId === a.account.id || a.previousAccountIds?.includes(c.accountId),
            );
            const decided =
              thread && (thread.owner || owners.has(thread.key) || ambiguous.has(thread.key));
            if (decided ? ours(thread) : claims.every(isOurs)) add(a.key, m);
          }

  const recorded: RecordedReply[] = ledger
    .listChannelEventsForProspect(prospectId)
    .filter((e) => e.channel === "linkedin" && e.event_type === "reply");
  const open = [...candidates.values()].filter(
    (r) =>
      isHumanLinkedInReply(r.message) &&
      Date.parse(r.message.sent_at) > firstAt &&
      !alreadyRecorded(recorded, r.accountKey, r.message, inbox),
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
 * Accepted invites with no chat recorded, in these workspaces (every one that
 * receives replies by default), linked to the chat their note landed in.
 * Records each link only with `write`.
 */
export function linkAcceptedLinkedInInviteChats(
  opts: {
    write?: boolean;
    store?: LinkedInInboxStore;
    workspaces?: { name: string; home: string }[];
  } = {},
): LinkedInInviteChatLink[] {
  const all = replyWorkspaces();
  return linkLinkedInInviteChats({
    store: opts.store ?? getLinkedInInboxStore(),
    workspaces: opts.workspaces ?? all,
    allWorkspaces: all,
    sent: linkedInSentChats(all),
    write: opts.write === true,
  });
}

/**
 * `linkedin reattribute`: attribute chats by the cadences' own sends and
 * record their replies through the normal delivery path. Lists each prospect
 * whose replies would be recorded or whose cadences stopped; with `write`
 * applies it. Idempotent: delivery records a reply once per connection
 * message, and a removed connection's copy is delivered only when no live
 * copy stands in for it. `inviteChats` counts as sends, recorded or not.
 */
export function reattributeLinkedInReplies(
  opts: {
    write?: boolean;
    store?: LinkedInInboxStore;
    inviteChats?: LinkedInInviteChatLink[];
  } = {},
): LinkedInReattribution[] {
  const store = opts.store ?? getLinkedInInboxStore();
  const sent = addLinkedInInviteChats(linkedInSentChats(), opts.inviteChats ?? []);
  const attributions = attributeLinkedInChatsBySends(store, { sent });
  const homes = new Map(replyWorkspaces().map((w) => [w.name, w.home]));
  const matches = linkedInMatches();
  type Effect = {
    workspace: string;
    prospectId: number;
    attribution: LinkedInSentAttribution;
    message: LinkedInMessage;
    attributed: boolean;
  };
  const byProspect = new Map<string, Effect[]>();
  for (const a of attributions) {
    if (a.replacedBy) continue;
    const thread = { ...a.thread, owner: { ...a.owner, sent: true as const } };
    for (const message of store
      .messages(thread.accountKey, thread.conversation.id)
      .filter(isHumanLinkedInReply)) {
      for (const target of store.replyTargets(thread, message, matches)) {
        const id = `${target.workspace}\u0000${target.prospectId}`;
        const effect = {
          workspace: target.workspace,
          prospectId: target.prospectId,
          attribution: a,
          message,
          attributed: sameProspect(target, a.owner),
        };
        byProspect.set(id, [...(byProspect.get(id) ?? []), effect]);
      }
    }
  }
  const rows: LinkedInReattribution[] = [];
  for (const group of byProspect.values()) {
    const { workspace, prospectId } = group[0]!;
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
          "SELECT source, external_event_id, occurred_at, body FROM channel_events WHERE prospect_id=? AND channel='linkedin' AND event_type='reply'",
        )
        .all(prospectId);
      const attributed = group.filter((effect) => effect.attributed);
      const fresh = attributed.filter(
        ({ attribution: a, message }) =>
          !alreadyRecorded(recorded, a.thread.accountKey, message, store),
      );
      const alreadyReplied = attributed.some(({ attribution: a, message }) =>
        alreadyRecorded(recorded, a.thread.accountKey, message, store),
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
        replies: fresh.length,
        alreadyReplied,
        cadences,
        threadKeys: [...new Set(group.map((effect) => effect.attribution.thread.key))],
      });
    } finally {
      db.close();
    }
  }
  if (opts.write) {
    attributeLinkedInChatsBySends(store, { sent, write: true });
    const threads = [...new Set(rows.flatMap((r) => r.threadKeys))]
      .map((key) => store.thread(key))
      .filter((t): t is LinkedInThreadRecord => !!t);
    store.deliverAll(threads, matches);
  }
  return rows.toSorted(
    (a, b) => a.workspace.localeCompare(b.workspace) || a.prospectId - b.prospectId,
  );
}
