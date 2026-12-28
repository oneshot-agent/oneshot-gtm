import type { LinkedInAttendeeFill } from "./linkedin-chat-attendees.ts";
import { getReplyReviewStore } from "./reply-review-store.ts";
import { sqliteToIso } from "./time.ts";
import { triggerAngleRefresh } from "./angle.ts";
import { Database } from "bun:sqlite";
import { openStateDatabase } from "./sqlite-open.ts";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LinkedInAccount } from "@oneshot-agent/sdk";
import {
  type LinkedInConversation,
  type LinkedInMessage,
  type LinkedInSyncStatus,
  withLegacyLinkedInNames,
} from "./linkedin-fields.ts";
import { sharedDir, currentWorkspaceName } from "./shared-db.ts";
import { listWorkspaces } from "./workspaces.ts";
import { configDir, loadConfig } from "./config.ts";
import { canonicalLinkedInProfileKey } from "./ledger-prospects.ts";
import { Ledger, openLedgerDatabase } from "./ledger.ts";
import { hasChannelEventIntent } from "./contact-optout.ts";
import { classifyReply } from "./reply-classify.ts";
import { logEvent } from "./events.ts";
import type { InboxEmail } from "./oneshot.ts";
import {
  REPLY_INTENTS,
  isReplyIntent,
  replyIntentMeta,
  type ReplyIntent,
} from "@oneshot-gtm/shared-types";

/**
 * The `channel_events` sources this install writes for a LinkedIn reply: the
 * inbox's own capture and a reply the founder marked by hand. Any other
 * source is history imported from another tool.
 */
const NATIVE_LINKEDIN_REPLY_SOURCES: ReadonlySet<string> = new Set(["oneshot-linkedin", "manual"]);
export const isNativeLinkedInReplySource = (source: string) =>
  NATIVE_LINKEDIN_REPLY_SOURCES.has(source);

export function isHumanLinkedInReply(m: LinkedInMessage): boolean {
  const kind = classifyReply({ subject: "", body: m.text ?? "" });
  return m.direction === "inbound" && !m.deleted && (kind === "human" || kind === "unsubscribe");
}
export interface LinkedInIdentity {
  providerId: string;
  profile: string | null;
  name: string | null;
  resolvedAt: string;
  requestId?: string;
  failure?: { code: string; message: string };
  /** Inferred from a cadence's send into the chat, not read from a profile: withdrawn with that owner. */
  fromSend?: boolean;
}
export interface LinkedInWorkspaceCounts {
  imported: number;
  matched: number;
  unresolved: number;
  noProspect: number;
  stoppedCadences: number;
}
export interface LinkedInAccountRecord {
  key: string;
  wallet: string;
  workspace: string;
  account: LinkedInAccount;
  sync: LinkedInSyncStatus | null;
  checkedAt: string | null;
  error: string | null;
  /** Local removal tombstone: retain history, prevent discovery from restoring access. */
  removedAt?: string;
  permissionUpgradeError?: string;
  previousAccountIds?: string[];
  /**
   * The member who connected the account, by email. Unset on an account
   * connected before members existed, by an owner with no email, or found on
   * the wallet by a sync: that account belongs to the install's owner.
   */
  ownerMember?: string | null;
}
/**
 * Who is reading the inbox. A LinkedIn account is one person's identity, so a
 * lookup given a viewer returns only the accounts that member connected, with
 * their threads and messages. Background jobs pass no viewer and see every
 * account.
 */
export interface LinkedInViewer {
  /** The member's email. Null for the local owner of an install that lists no owner. */
  email: string | null;
  /** The install's owner also holds every account no member is recorded for. */
  installOwner: boolean;
  /** No member is listed: the one person using the install sees every account. */
  onlyUser?: boolean;
}
/**
 * Whether a viewer may read an account. A missing record proves nobody's
 * ownership: what is still saved under its key (a review copy left behind when
 * a replacement connection was merged into the original account) is refused to
 * every member, the install's owner included.
 */
export function linkedInAccountVisible(
  account: Pick<LinkedInAccountRecord, "ownerMember"> | null,
  viewer?: LinkedInViewer,
): boolean {
  if (!viewer || viewer.onlyUser) return true;
  if (!account) return false;
  return account.ownerMember ? account.ownerMember === viewer.email : viewer.installOwner;
}
/**
 * A replacement merge refused because the record it would move conversations
 * from is not the destination owner's. Nothing was written; the replacement
 * can be retried once the records agree.
 */
export class LinkedInReplacementOwnerMismatchError extends Error {
  constructor(
    readonly sourceKey: string,
    readonly sourceOwner: string | null,
    readonly destinationOwner: string | null,
  ) {
    super(
      "The new LinkedIn connection's saved conversations do not belong to this account's owner, so they were not merged into it.",
    );
    this.name = "LinkedInReplacementOwnerMismatchError";
  }
}
export class LinkedInReplacementPendingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkedInReplacementPendingError";
  }
}
export interface LinkedInOwner {
  workspace: string;
  prospectId: number;
  manual?: boolean;
  /** Taken from a removed connection's copy of the chat; a match of its own replaces it. */
  carried?: boolean;
  /**
   * The one prospect a cadence recorded sending into this chat
   * (`attributeLinkedInChatsBySends`). A profile match or a manual assignment
   * replaces it.
   */
  sent?: boolean;
  /** Earliest qualifying send; an inferred owner cannot claim earlier history. */
  sentAt?: string;
}
export interface LinkedInThreadRecord {
  key: string;
  accountKey: string;
  conversation: LinkedInConversation;
  owner: LinkedInOwner | null;
  sourceAccountId?: string;
}
export interface LinkedInMatch extends LinkedInOwner {
  name: string;
  profile: string;
  home: string;
}
export function replyWorkspaces() {
  const active = { name: currentWorkspaceName(), home: configDir() };
  return [active, ...listWorkspaces().map(([name, entry]) => ({ name, home: entry.home }))].filter(
    (w, i, all) =>
      existsSync(join(w.home, "ledger.sqlite")) &&
      all.findIndex((x) => x.name === w.name || resolve(x.home) === resolve(w.home)) === i,
  );
}
const linkedInMatchesCache = new Map<string, { fp: string; matches: LinkedInMatch[] }>();

function ledgerFingerprint(dbPath: string): string {
  const part = (p: string): string => {
    try {
      const st = statSync(p, { bigint: true });
      return `${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
      return "none";
    }
  };
  return `${part(dbPath)}|${part(`${dbPath}-wal`)}`;
}

export function linkedInMatches(): LinkedInMatch[] {
  const matches: LinkedInMatch[] = [];
  for (const w of replyWorkspaces()) {
    const dbPath = join(w.home, "ledger.sqlite");
    const fp = ledgerFingerprint(dbPath);
    const cacheKey = `${w.name}:${resolve(dbPath)}`;
    const cached = linkedInMatchesCache.get(cacheKey);
    if (cached && cached.fp === fp) {
      matches.push(...cached.matches);
      continue;
    }
    const workspaceMatches: LinkedInMatch[] = [];
    const db = openLedgerDatabase(dbPath, { readonly: true });
    try {
      const rows = db
        .query<
          {
            id: number;
            name: string | null;
            linkedin_url: string | null;
            source_profile_url: string | null;
          },
          []
        >("SELECT id,name,linkedin_url,source_profile_url FROM prospects")
        .all();
      for (const p of rows) {
        const profile =
          canonicalLinkedInProfileKey(p.linkedin_url ?? "") ??
          canonicalLinkedInProfileKey(p.source_profile_url ?? "");
        if (profile)
          workspaceMatches.push({
            workspace: w.name,
            home: w.home,
            prospectId: p.id,
            name: p.name ?? profile,
            profile,
          });
      }
    } finally {
      db.close();
    }
    linkedInMatchesCache.set(cacheKey, { fp, matches: workspaceMatches });
    matches.push(...workspaceMatches);
  }
  return matches;
}
/** Provider IDs sometimes arrive disguised as /in/ URLs; those are not public identity evidence. */
export function verifiedLinkedInProfileKey(
  value: string,
  providerId?: string | null,
): string | null {
  const key = canonicalLinkedInProfileKey(value);
  if (!key) return null;
  const slug = key.slice("linkedin.com/in/".length);
  if (
    (providerId && slug === providerId.toLowerCase()) ||
    /^(?:aco|acw)[a-z0-9_-]{12,}$/i.test(slug) ||
    slug.startsWith("urn:")
  )
    return null;
  return key;
}
export function conversationMatches(c: LinkedInConversation, matches: LinkedInMatch[]) {
  const peers = c.attendees.filter((a) => !a.is_self);
  if (peers.length !== 1) return [];
  const profile = verifiedLinkedInProfileKey(peers[0]!.profile_url ?? "", peers[0]!.provider_id);
  return profile ? matches.filter((m) => m.profile === profile) : [];
}

/**
 * A reply label as the store keeps it: the shape `classifyReplyIntent`
 * (packages/intel) returns, which labels email replies too.
 */
export interface LinkedInReplyLabel {
  intent: ReplyIntent;
  reason: string | null;
  confidence: number | null;
  probabilities: Record<string, number> | null;
  /** `<engine>:<model>` that produced the label. */
  classifier: string | null;
  costMicros: number | null;
  /** Under the workspace's confidence floor: shown for checking. */
  review: boolean;
}
export interface StoredLinkedInReplyLabel extends LinkedInReplyLabel {
  messageId: string;
  classifiedAt: string;
}
/** A human inbound message no label has been stored for yet. */
export interface UnlabelledLinkedInReply {
  accountKey: string;
  message: LinkedInMessage;
}
/** Where a label was copied to: the reply's row in a workspace that received it. */
export interface LinkedInLabelDelivery {
  workspace: string;
  prospectId: number;
  /** Live cadences the label's opt-out stopped there. */
  cadencesStopped: number;
}
/** A failed label is retried this many times, then left for `backfill-intent --linkedin --retry-failed`. */
const LABEL_MAX_ATTEMPTS = 3;
/** How long a claim holds a message: longer than one classify call with its fallback. */
const LABEL_CLAIM_MS = 5 * 60_000;
/** A classify call (retries and fallback included) is abandoned after this, inside its claim. */
const LABEL_CLASSIFY_TIMEOUT_MS = 4 * 60_000;
/** Labels that opt the person out: one survives a merge with any other label. */
const OPT_OUT_INTENTS: string[] = REPLY_INTENTS.filter((i) => i.optOut).map((i) => i.label);
/** A failed label waits this long per failure before it is paid for again. */
const LABEL_RETRY_BACKOFF_MS = 60 * 60_000;

/** Reuse workspace connections within one delivery batch, then release them together. */
class LinkedInDeliveryHandles {
  private ledgers = new Map<string, Ledger>();
  private databases = new Map<string, Database>();
  ledger(home: string): Ledger {
    const key = resolve(home);
    let ledger = this.ledgers.get(key);
    if (!ledger) {
      ledger = new Ledger(join(key, "ledger.sqlite"));
      this.ledgers.set(key, ledger);
    }
    return ledger;
  }
  database(home: string): Database {
    const key = resolve(home);
    let db = this.databases.get(key);
    if (!db) {
      db = openLedgerDatabase(join(key, "ledger.sqlite"));
      this.databases.set(key, db);
    }
    return db;
  }
  close() {
    try {
      for (const db of this.databases.values()) db.close();
    } finally {
      for (const ledger of this.ledgers.values()) ledger.close();
    }
  }
}

export class LinkedInInboxStore {
  readonly db: Database;
  constructor(path = join(sharedDir(), "linkedin-inbox.sqlite")) {
    this.db = openStateDatabase(path, { busyTimeoutMs: 10000 });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS identities(account_key TEXT,provider_id TEXT,data TEXT NOT NULL,PRIMARY KEY(account_key,provider_id));
      CREATE TABLE IF NOT EXISTS accounts(key TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations(key TEXT PRIMARY KEY,account_key TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(account_key TEXT NOT NULL,id TEXT NOT NULL,conversation_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(account_key,id));
      CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages(account_key,conversation_id);
      CREATE INDEX IF NOT EXISTS messages_by_provider ON messages(account_key,json_extract(data,'$.provider_message_id'));
      CREATE INDEX IF NOT EXISTS messages_by_sender ON messages(account_key,json_extract(data,'$.sender_provider_id'));
      CREATE INDEX IF NOT EXISTS conversations_by_provider ON conversations(account_key,json_extract(data,'$.conversation.provider_chat_id'));
      CREATE INDEX IF NOT EXISTS conversations_by_id ON conversations(account_key,json_extract(data,'$.conversation.id'));
      CREATE TABLE IF NOT EXISTS progress(key TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries(account_key TEXT,message_id TEXT,workspace TEXT,prospect_id INTEGER,PRIMARY KEY(account_key,message_id,workspace,prospect_id));
      CREATE TABLE IF NOT EXISTS conversation_aliases(account_key TEXT,conversation_id TEXT,thread_key TEXT,PRIMARY KEY(account_key,conversation_id));
      CREATE TABLE IF NOT EXISTS message_redirects(account_key TEXT,duplicate_id TEXT,canonical_id TEXT,PRIMARY KEY(account_key,duplicate_id));
      CREATE TABLE IF NOT EXISTS assignments(id INTEGER PRIMARY KEY,thread_key TEXT,old_owner TEXT,new_owner TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS message_intents(account_key TEXT NOT NULL,message_id TEXT NOT NULL,intent TEXT,reason TEXT,confidence REAL,probs TEXT,classifier TEXT,cost_micros INTEGER,classified_at TEXT,review INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,claimed_until INTEGER,PRIMARY KEY(account_key,message_id));
      CREATE TABLE IF NOT EXISTS label_copies(account_key TEXT,message_id TEXT,workspace TEXT,prospect_id INTEGER,PRIMARY KEY(account_key,message_id,workspace,prospect_id));
      CREATE TABLE IF NOT EXISTS delivery_targets(account_key TEXT,message_id TEXT,workspace TEXT,prospect_id INTEGER,event_key TEXT NOT NULL,PRIMARY KEY(account_key,message_id,workspace,prospect_id,event_key));
    `);
    this.addLegacyNames();
  }
  /**
   * Rows saved with only OneShot's renamed LinkedIn fields get the old names
   * the indexes and matching read. Each query selects only rows still missing
   * them, so a store that has been through this reads nothing.
   */
  private addLegacyNames() {
    const pending = [
      "SELECT rowid, data, 'messages' AS tbl FROM messages WHERE json_extract(data,'$.external_message_id') IS NOT NULL AND json_extract(data,'$.provider_message_id') IS NULL",
      "SELECT rowid, data, 'conversations' AS tbl FROM conversations WHERE json_extract(data,'$.conversation.external_chat_id') IS NOT NULL AND json_extract(data,'$.conversation.provider_chat_id') IS NULL",
      "SELECT rowid, data, 'accounts' AS tbl FROM accounts WHERE json_extract(data,'$.sync.coverage.history_sync_status') IS NOT NULL AND json_extract(data,'$.sync.coverage.provider_history') IS NULL",
    ];
    const update = {
      messages: this.db.query("UPDATE messages SET data=? WHERE rowid=?"),
      conversations: this.db.query("UPDATE conversations SET data=? WHERE rowid=?"),
      accounts: this.db.query("UPDATE accounts SET data=? WHERE rowid=?"),
    };
    for (const sql of pending)
      for (const r of this.db
        .query<{ rowid: number; data: string; tbl: keyof typeof update }, []>(sql)
        .all())
        update[r.tbl].run(JSON.stringify(withLegacyLinkedInNames(JSON.parse(r.data))), r.rowid);
  }

  close() {
    this.db.close();
  }
  /** Every account, or with a viewer only the ones that member connected. */
  accounts(viewer?: LinkedInViewer): LinkedInAccountRecord[] {
    const all: LinkedInAccountRecord[] = this.db
      .query<{ data: string }, []>("SELECT data FROM accounts")
      .all()
      .map((r) => JSON.parse(r.data));
    return viewer ? all.filter((a) => linkedInAccountVisible(a, viewer)) : all;
  }
  account(key: string, viewer?: LinkedInViewer) {
    return this.accounts(viewer).find((a) => a.key === key) ?? null;
  }
  /**
   * Whether the viewer may read or act through this account. The yes/no a
   * route needs to refuse another member's account without reading it.
   */
  visibleTo(accountKey: string, viewer?: LinkedInViewer): boolean {
    return linkedInAccountVisible(this.account(accountKey), viewer);
  }
  /** The test `visibleTo` applies, with the accounts read once for a whole list. */
  private visibility(viewer?: LinkedInViewer): (accountKey: string) => boolean {
    if (!viewer || viewer.onlyUser) return () => true;
    const accounts = new Map(this.accounts().map((a) => [a.key, a]));
    return (accountKey) => linkedInAccountVisible(accounts.get(accountKey) ?? null, viewer);
  }
  saveAccount(a: LinkedInAccountRecord) {
    const saved = this.account(a.key);
    // Whoever a record was first saved for stays its owner: a later save never
    // drops or replaces them. A record saved with no member is the install
    // owner's, so a member who connects that account afterwards does not claim it.
    if (saved) a = { ...a, ownerMember: saved.ownerMember || undefined };
    const removedAt = saved?.removedAt ?? a.removedAt;
    if (removedAt)
      a = { ...a, removedAt, account: { ...a.account, status: "revoked", allowed_actions: [] } };
    this.db
      .query("INSERT INTO accounts VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data")
      .run(a.key, JSON.stringify(a));
  }
  /** Verified replacement keeps the local account/thread/message keys used by review and replay. */
  replaceAccount(accountKey: string, account: LinkedInAccount, matches: LinkedInMatch[]) {
    const previous = this.account(accountKey);
    if (!previous) throw new Error("Original LinkedIn account not found");
    const review = getReplyReviewStore();
    const leases: Array<[string, string]> = [];
    try {
      for (const key of new Set([accountKey, `${previous.wallet}:${account.id}`])) {
        const leaseKey = `attendees:${key}`;
        const token = review.claim(leaseKey, 120_000);
        if (!token)
          throw new LinkedInReplacementPendingError(
            "A participant fill is active; wait before merging",
          );
        leases.push([leaseKey, token]);
      }
      this.mergeAccount(accountKey, account, matches);
    } finally {
      for (const [key, token] of leases) review.release(key, token);
    }
  }
  private mergeAccount(accountKey: string, account: LinkedInAccount, matches: LinkedInMatch[]) {
    this.db
      .transaction(() => {
        const previous = this.account(accountKey);
        if (!previous) throw new Error("Original LinkedIn account not found");
        if (previous.removedAt) throw new Error("This LinkedIn connection has been removed.");
        if (!previous.account.member_urn || previous.account.member_urn !== account.member_urn)
          throw new Error("Replacement LinkedIn identity does not match the original account");
        if (account.status !== "connected")
          throw new Error("Replacement LinkedIn account is not connected");
        if (previous.account.id === account.id) return;
        const discoveredKey = `${previous.wallet}:${account.id}`;
        const imported = this.threads(discoveredKey);
        // A conversation never changes owner. Conversations move only from a record saved
        // for the destination's owner; an unset owner is the install owner's, so it matches
        // only another unset owner. History under a key with no record has no proven owner.
        const source = this.account(discoveredKey);
        const sourceOwner = source?.ownerMember || null;
        const destinationOwner = previous.ownerMember || null;
        const hasHistory =
          imported.length > 0 ||
          !!this.db
            .query<{ one: number }, [string]>("SELECT 1 AS one FROM messages WHERE account_key=?")
            .get(discoveredKey);
        if (source ? sourceOwner !== destinationOwner : hasHistory)
          throw new LinkedInReplacementOwnerMismatchError(
            discoveredKey,
            sourceOwner,
            destinationOwner,
          );
        if (imported.some((t) => t.owner?.manual))
          throw new Error(
            "Replacement already has manual assignments; review before merging accounts",
          );
        const replacementJob = this.progress<{ pending?: unknown }>(`backfill:${discoveredKey}`);
        if (replacementJob?.pending)
          throw new Error("Replacement has pending provider work; wait before merging");
        const destinationFill =
          this.progress<LinkedInAttendeeFill>(`attendees:${accountKey}`) ?? {};
        const sourceFill = this.progress<LinkedInAttendeeFill>(`attendees:${discoveredKey}`) ?? {};
        if (source?.removedAt && sourceFill.pending)
          throw new Error("Replacement connection was removed with pending participant work.");
        // An unresolved purchase must settle on its original connection under its original key.
        if (destinationFill.pending || sourceFill.pending)
          throw new LinkedInReplacementPendingError(
            "A participant run is pending; wait before merging",
          );
        const latestRun =
          (Date.parse(sourceFill.lastRunAt ?? "") || 0) >
          (Date.parse(destinationFill.lastRunAt ?? "") || 0)
            ? sourceFill
            : destinationFill;
        const latestBackoff =
          (Date.parse(sourceFill.nextAttemptAt ?? "") || 0) >
          (Date.parse(destinationFill.nextAttemptAt ?? "") || 0)
            ? sourceFill
            : destinationFill;
        this.saveProgress(`attendees:${accountKey}`, {
          ...latestRun,
          noProgressChecked:
            latestRun.noProgressChecked ?? latestRun.error === "the last run filled no chat",
          nextAttemptAt: latestBackoff.nextAttemptAt,
          error: latestBackoff.error,
        });
        this.saveAccount({
          ...previous,
          account,
          sync: null,
          checkedAt: null,
          error: null,
          permissionUpgradeError: undefined,
          previousAccountIds: [
            ...new Set([...(previous.previousAccountIds ?? []), previous.account.id]),
          ],
        });
        for (const t of imported)
          this.saveConversation(accountKey, t.conversation, matches, account.id);
        const kept = this.saveMessages(accountKey, this.allMessages(discoveredKey));
        // Labels move with their messages, so none is paid for again.
        for (const [from, to] of kept) {
          this.moveMessageIntent(discoveredKey, from, accountKey, to);
          this.moveDeliveries(discoveredKey, from, accountKey, to);
          this.carryMessageEventIds(discoveredKey, from, accountKey, to);
        }
        // The source copies have now been merged by stable provider IDs in this same transaction.
        this.db.query("DELETE FROM conversations WHERE account_key=?").run(discoveredKey);
        this.db.query("DELETE FROM messages WHERE account_key=?").run(discoveredKey);
        this.db.query("DELETE FROM accounts WHERE key=?").run(discoveredKey);
        this.db.query("DELETE FROM progress WHERE key=?").run(`attendees:${discoveredKey}`);
        for (const resource of ["active", "archived", "messages"])
          this.saveProgress(`${accountKey}:${resource}`, { started: new Date().toISOString() });
        const job = this.progress<Record<string, unknown>>(`backfill:${accountKey}`);
        if (job)
          this.saveProgress(`backfill:${accountKey}`, {
            ...job,
            stage: "capture",
            error: undefined,
            resumeStage: undefined,
          });
      })
      .immediate();
  }
  progress<T>(key: string): T | null {
    const r = this.db
      .query<{ data: string }, [string]>("SELECT data FROM progress WHERE key=?")
      .get(key);
    return r ? JSON.parse(r.data) : null;
  }
  saveProgress(key: string, data: unknown) {
    this.db
      .query("INSERT INTO progress VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data")
      .run(key, JSON.stringify(data));
  }
  /** Threads of one account or of all; with a viewer, only those on accounts that member connected. */
  threads(accountKey?: string, viewer?: LinkedInViewer): LinkedInThreadRecord[] {
    const all: LinkedInThreadRecord[] = (
      accountKey
        ? this.db
            .query<{ data: string }, [string]>("SELECT data FROM conversations WHERE account_key=?")
            .all(accountKey)
        : this.db.query<{ data: string }, []>("SELECT data FROM conversations").all()
    ).map((r) => JSON.parse(r.data));
    if (!viewer) return all;
    const visible = this.visibility(viewer);
    return all.filter((t) => visible(t.accountKey));
  }
  thread(key: string, viewer?: LinkedInViewer): LinkedInThreadRecord | null {
    const r = this.db
      .query<{ data: string }, [string]>("SELECT data FROM conversations WHERE key=?")
      .get(key);
    const t: LinkedInThreadRecord | null = r ? JSON.parse(r.data) : null;
    return t && (!viewer || this.visibleTo(t.accountKey, viewer)) ? t : null;
  }
  threadForConversation(
    accountKey: string,
    conversationId: string,
    viewer?: LinkedInViewer,
  ): LinkedInThreadRecord | null {
    if (viewer && !this.visibleTo(accountKey, viewer)) return null;
    const row = this.db
      .query<{ data: string }, [string, string]>(
        "SELECT data FROM conversations WHERE account_key=? AND json_extract(data,'$.conversation.id')=?",
      )
      .get(accountKey, conversationId);
    if (row) return JSON.parse(row.data);
    const alias = this.db
      .query<{ thread_key: string }, [string, string]>(
        "SELECT thread_key FROM conversation_aliases WHERE account_key=? AND conversation_id=?",
      )
      .get(accountKey, conversationId);
    return alias ? this.thread(alias.thread_key, viewer) : null;
  }
  saveConversation(
    accountKey: string,
    conversation: LinkedInConversation,
    matches: LinkedInMatch[],
    sourceAccountId?: string,
  ) {
    this.rememberAttendees(accountKey, conversation.attendees, conversation.updated_at);
    return this.db
      .transaction(() => {
        let previous = this.threadForConversation(accountKey, conversation.id);
        if (!previous && conversation.provider_chat_id) {
          const row = this.db
            .query<{ data: string }, [string, string]>(
              "SELECT data FROM conversations WHERE account_key=? AND json_extract(data,'$.conversation.provider_chat_id')=?",
            )
            .get(accountKey, conversation.provider_chat_id);
          if (row) previous = JSON.parse(row.data);
        }
        // A local ownership replay must not restore pre-replacement provider IDs.
        if (
          !sourceAccountId &&
          previous?.sourceAccountId &&
          previous.conversation.id !== conversation.id
        )
          conversation = previous.conversation;
        // A listing that has not fetched the participants yet never erases ones already known.
        if (!conversation.attendees_synced && previous?.conversation.attendees_synced)
          conversation = {
            ...conversation,
            attendees: previous.conversation.attendees,
            attendees_synced: true,
            type: conversation.type ?? previous.conversation.type,
            name: conversation.name ?? previous.conversation.name,
          };
        const key = previous?.key ?? `linkedin:${accountKey}:${conversation.id}`;
        if (previous && previous.conversation.id !== conversation.id) {
          this.db
            .query(
              "UPDATE messages SET conversation_id=?,data=json_set(data,'$.conversation_id',?) WHERE account_key=? AND conversation_id=?",
            )
            .run(conversation.id, conversation.id, accountKey, previous.conversation.id);
        }
        const found = this.threadMatches(accountKey, conversation, matches);
        const owner = previous?.owner?.manual
          ? previous.owner
          : found.length === 1
            ? { workspace: found[0]!.workspace, prospectId: found[0]!.prospectId }
            : previous?.owner?.carried || previous?.owner?.sent
              ? previous.owner
              : null;
        const row: LinkedInThreadRecord = {
          key,
          accountKey,
          conversation,
          owner,
          sourceAccountId: sourceAccountId ?? previous?.sourceAccountId,
        };
        this.db
          .query(
            "INSERT INTO conversations VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",
          )
          .run(key, accountKey, JSON.stringify(row));
      })
      .immediate();
  }
  /**
   * Each participant with a public profile is who their provider id names on
   * this account. A verified profile replaces a send's inference, a failed
   * lookup or an identity with no profile.
   */
  private rememberAttendees(
    accountKey: string,
    attendees: LinkedInConversation["attendees"],
    at: string | null | undefined,
  ) {
    for (const attendee of attendees) {
      const profile = verifiedLinkedInProfileKey(attendee.profile_url ?? "", attendee.provider_id);
      if (attendee.is_self || !attendee.provider_id || !profile) continue;
      const known = this.identity(accountKey, attendee.provider_id);
      if (known?.profile && !known.fromSend && !known.failure) continue;
      this.saveIdentity(accountKey, {
        providerId: attendee.provider_id,
        profile,
        name: attendee.name,
        resolvedAt: at ?? new Date().toISOString(),
      });
    }
  }
  /**
   * Gives a chat whose participants have not synced the participants another
   * copy of the same chat holds. A chat whose participants have synced keeps
   * its own. True when the chat took them.
   */
  fillAttendees(
    key: string,
    from: Pick<LinkedInConversation, "attendees" | "type" | "name">,
  ): boolean {
    const t = this.thread(key);
    if (!t || t.conversation.attendees_synced || !from.attendees.length) return false;
    this.rememberAttendees(t.accountKey, from.attendees, null);
    const conversation: LinkedInConversation = {
      ...t.conversation,
      attendees: from.attendees,
      attendees_synced: true,
      type: t.conversation.type ?? from.type,
      name: t.conversation.name ?? from.name,
    };
    return (
      this.db
        .query(
          `UPDATE conversations SET data=json_set(data,'$.conversation',json(?)) WHERE key=?
            AND NOT COALESCE(json_extract(data,'$.conversation.attendees_synced'),0)`,
        )
        .run(JSON.stringify(conversation), key).changes > 0
    );
  }
  /**
   * Copies the people another connection of the same LinkedIn member
   * identified (a provider id is the same person on every connection) to
   * `toKey`, where it has none or only a send's inference, a failed lookup or
   * no profile. Send inferences and failed lookups are not copied. Returns
   * how many it copied.
   */
  inheritIdentities(fromKey: string, toKey: string): number {
    return this.db
      .query(
        `INSERT INTO identities(account_key,provider_id,data)
           SELECT ?, provider_id, data FROM identities
            WHERE account_key=? AND json_extract(data,'$.profile') IS NOT NULL
              AND NOT COALESCE(json_extract(data,'$.fromSend'),0)
              AND json_extract(data,'$.failure') IS NULL
         ON CONFLICT(account_key,provider_id) DO UPDATE SET data=excluded.data
           WHERE json_extract(identities.data,'$.profile') IS NULL
              OR COALESCE(json_extract(identities.data,'$.fromSend'),0)
              OR json_extract(identities.data,'$.failure') IS NOT NULL`,
      )
      .run(toKey, fromKey).changes;
  }
  identity(accountKey: string, providerId: string): LinkedInIdentity | null {
    const row = this.db
      .query<{ data: string }, [string, string]>(
        "SELECT data FROM identities WHERE account_key=? AND provider_id=?",
      )
      .get(accountKey, providerId);
    return row ? JSON.parse(row.data) : null;
  }
  saveIdentity(accountKey: string, identity: LinkedInIdentity) {
    this.db
      .query(
        "INSERT INTO identities VALUES(?,?,?) ON CONFLICT(account_key,provider_id) DO UPDATE SET data=excluded.data",
      )
      .run(accountKey, identity.providerId, JSON.stringify(identity));
  }
  allMessages(accountKey: string, viewer?: LinkedInViewer): LinkedInMessage[] {
    if (viewer && !this.visibleTo(accountKey, viewer)) return [];
    return this.db
      .query<{ data: string }, [string]>("SELECT data FROM messages WHERE account_key=?")
      .all(accountKey)
      .map((r) => JSON.parse(r.data));
  }
  senderProfile(accountKey: string, c: LinkedInConversation, m: LinkedInMessage): string | null {
    if (m.sender_provider_id) {
      const cached = this.identity(accountKey, m.sender_provider_id);
      // A send-derived identity is evidence for its chat, not a verified profile match.
      if (cached?.profile && !cached.fromSend) return cached.profile;
      const attendee = c.attendees.find(
        (a) => !a.is_self && a.provider_id === m.sender_provider_id,
      );
      if (attendee)
        return verifiedLinkedInProfileKey(attendee.profile_url ?? "", attendee.provider_id);
      // A sender ID that disagrees with the attendee must never inherit their identity.
      if (c.attendees.some((a) => a.provider_id)) return null;
    }
    const peers = c.attendees.filter((a) => !a.is_self);
    return peers.length === 1
      ? verifiedLinkedInProfileKey(
          peers[0]!.profile_url ?? "",
          peers[0]!.provider_id ?? m.sender_provider_id,
        )
      : null;
  }
  messageMatches(
    accountKey: string,
    c: LinkedInConversation,
    m: LinkedInMessage,
    matches: LinkedInMatch[],
  ) {
    const profile = this.senderProfile(accountKey, c, m);
    return profile ? matches.filter((match) => match.profile === profile) : [];
  }
  threadMatches(accountKey: string, c: LinkedInConversation, matches: LinkedInMatch[]) {
    const direct = conversationMatches(c, matches);
    if (direct.length) return direct;
    const inbound = this.messages(accountKey, c.id).filter(
      (m) => m.direction === "inbound" && !m.deleted,
    );
    const profiles = new Set(inbound.map((m) => this.senderProfile(accountKey, c, m)));
    if (profiles.size !== 1 || profiles.has(null)) return [];
    return matches.filter((m) => profiles.has(m.profile));
  }
  counts(accountKey: string, matches: LinkedInMatch[]): Record<string, LinkedInWorkspaceCounts> {
    const messages = this.allMessages(accountKey);
    const conversations = new Map(
      this.threads(accountKey).map((t) => [t.conversation.id, t.conversation]),
    );
    const counts: Record<string, LinkedInWorkspaceCounts> = {};
    for (const w of replyWorkspaces()) {
      const c = (counts[w.name] = {
        imported: messages.length,
        matched: 0,
        unresolved: 0,
        noProspect: 0,
        stoppedCadences: 0,
      });
      const ledgerDb = openLedgerDatabase(join(w.home, "ledger.sqlite"), { readonly: true });
      try {
        if (ledgerDb.query("SELECT 1 FROM sqlite_master WHERE name='linkedin_cadence_stops'").get())
          c.stoppedCadences = (
            ledgerDb
              .query("SELECT COUNT(*) n FROM linkedin_cadence_stops WHERE account_key=?")
              .get(accountKey) as { n: number }
          ).n;
      } finally {
        ledgerDb.close();
      }
      for (const m of messages.filter(isHumanLinkedInReply)) {
        const conversation = conversations.get(m.conversation_id);
        const profile = conversation
          ? this.senderProfile(accountKey, conversation, m)
          : m.sender_provider_id
            ? this.identity(accountKey, m.sender_provider_id)?.profile
            : null;
        if (!profile) c.unresolved++;
        else if (matches.some((match) => match.workspace === w.name && match.profile === profile))
          c.matched++;
        else c.noProspect++;
      }
    }
    return counts;
  }
  assign(key: string, owner: LinkedInOwner) {
    this.db
      .transaction(() => {
        const t = this.thread(key);
        if (!t) throw new Error("Conversation not found");
        this.db
          .query("INSERT INTO assignments(thread_key,old_owner,new_owner) VALUES(?,?,?)")
          .run(key, JSON.stringify(t.owner), JSON.stringify(owner));
        t.owner = { ...owner, manual: true };
        this.db.query("UPDATE conversations SET data=? WHERE key=?").run(JSON.stringify(t), key);
      })
      .immediate();
  }
  /** Gives an unowned conversation the owner of the removed copy it replaces. */
  carryOwner(key: string, owner: LinkedInOwner) {
    this.db
      .query(
        "UPDATE conversations SET data=json_set(data,'$.owner',json(?)) WHERE key=? AND json_extract(data,'$.owner') IS NULL",
      )
      .run(
        JSON.stringify({ workspace: owner.workspace, prospectId: owner.prospectId, carried: true }),
        key,
      );
  }
  /**
   * Gives a chat the prospect a cadence sent into it for. Only a chat with no
   * owner, or one already owned this way, takes it: a profile match, a manual
   * assignment or a carried owner stays.
   */
  setSentOwner(
    key: string,
    owner: Pick<LinkedInOwner, "workspace" | "prospectId"> & { sentAt: string },
  ) {
    return (
      this.db
        .query(
          `UPDATE conversations SET data=json_set(data,'$.owner',json(?)) WHERE key=?
            AND (json_extract(data,'$.owner') IS NULL OR json_extract(data,'$.owner.sent'))`,
        )
        .run(
          JSON.stringify({
            workspace: owner.workspace,
            prospectId: owner.prospectId,
            sent: true,
            sentAt: owner.sentAt,
          }),
          key,
        ).changes > 0
    );
  }
  /**
   * Withdraws an owner the cadence's sends gave, and the peer identity
   * inferred from it; any other owner or identity stays.
   */
  clearSentOwner(key: string, peer: string | null) {
    const t = this.thread(key);
    this.db
      .query(
        "UPDATE conversations SET data=json_set(data,'$.owner',json('null')) WHERE key=? AND json_extract(data,'$.owner.sent')",
      )
      .run(key);
    if (t && peer)
      this.db
        .query(
          "DELETE FROM identities WHERE account_key=? AND provider_id=? AND json_extract(data,'$.fromSend')",
        )
        .run(t.accountKey, peer);
  }
  /** Returns the id each message is kept under, by its incoming id (a provider-id match keeps the old one). */
  saveMessages(
    accountKey: string,
    messages: LinkedInMessage[],
    sourceAccountId?: string,
  ): Map<string, string> {
    return this.db.transaction(() => {
      const kept = new Map<string, string>();
      for (const incoming of messages) {
        const existing = incoming.provider_message_id
          ? this.db
              .query<{ id: string }, [string, string]>(
                "SELECT id FROM messages WHERE account_key=? AND json_extract(data,'$.provider_message_id')=?",
              )
              .get(accountKey, incoming.provider_message_id)
          : null;
        const m = {
          ...incoming,
          id: existing?.id ?? incoming.id,
          ...(sourceAccountId ? { connectionId: sourceAccountId } : {}),
        };
        if (!this.threadForConversation(accountKey, m.conversation_id))
          this.saveConversation(
            accountKey,
            {
              id: m.conversation_id,
              provider_chat_id: "",
              name: m.sender_name,
              subject: null,
              type: null,
              attendees: [],
              attendees_synced: false,
              unread_count: 0,
              archived: false,
              read_only: 1,
              muted_until: null,
              last_message_at: m.sent_at,
              updated_at: m.updated_at,
            },
            [],
          );
        this.db
          .query(
            "INSERT INTO messages VALUES(?,?,?,?) ON CONFLICT(account_key,id) DO UPDATE SET data=excluded.data,conversation_id=excluded.conversation_id",
          )
          .run(accountKey, m.id, m.conversation_id, JSON.stringify(m));
        if (incoming.id !== m.id)
          this.carryMessageEventIds(accountKey, incoming.id, accountKey, m.id);
        kept.set(incoming.id, m.id);
      }
      return kept;
    })();
  }
  /** Upstream reconnects can change even provider IDs. Only unique exact cross-connection
   * message evidence may bridge chats; names and same-connection lookalikes never do. */
  reconcileReplacementHistory(accountKey: string) {
    const account = this.account(accountKey);
    if (!account?.previousAccountIds?.length) return;
    this.db
      .transaction(() => {
        type StoredMessage = LinkedInMessage & { connectionId?: string };
        const threads = new Map(this.threads(accountKey).map((t) => [t.conversation.id, t]));
        const grouped = new Map<string, StoredMessage[]>();
        for (const m of this.allMessages(accountKey) as StoredMessage[]) {
          if (!m.connectionId) {
            m.connectionId =
              threads.get(m.conversation_id)?.sourceAccountId ?? account.previousAccountIds![0];
            this.db
              .query("UPDATE messages SET data=? WHERE account_key=? AND id=?")
              .run(JSON.stringify(m), accountKey, m.id);
          }
          if (!m.sender_provider_id || !m.sent_at || !m.text?.trim()) continue;
          const fingerprint = JSON.stringify([
            m.sender_provider_id,
            m.direction,
            m.sent_at,
            m.text,
            (m.attachments ?? []).map((a) => [a.type, a.mimetype, a.size, a.file_name]),
          ]);
          const rows = grouped.get(fingerprint) ?? [];
          rows.push(m);
          grouped.set(fingerprint, rows);
        }
        const pairs: Array<{ old: StoredMessage; fresh: StoredMessage }> = [];
        const oldTargets = new Map<string, Set<string>>();
        const newSources = new Map<string, Set<string>>();
        for (const rows of grouped.values()) {
          const old = rows.filter((m) => m.connectionId !== account.account.id);
          const fresh = rows.filter((m) => m.connectionId === account.account.id);
          if (old.length !== 1 || fresh.length !== 1) continue;
          pairs.push({ old: old[0]!, fresh: fresh[0]! });
          const targets = oldTargets.get(old[0]!.conversation_id) ?? new Set<string>();
          targets.add(fresh[0]!.conversation_id);
          oldTargets.set(old[0]!.conversation_id, targets);
          const sources = newSources.get(fresh[0]!.conversation_id) ?? new Set<string>();
          sources.add(old[0]!.conversation_id);
          newSources.set(fresh[0]!.conversation_id, sources);
        }
        const merged = new Set<string>();
        for (const pair of pairs) {
          if (
            oldTargets.get(pair.old.conversation_id)?.size !== 1 ||
            newSources.get(pair.fresh.conversation_id)?.size !== 1
          )
            continue;
          const old = threads.get(pair.old.conversation_id),
            fresh = threads.get(pair.fresh.conversation_id);
          if (!old || !fresh || (fresh.key !== old.key && fresh.owner?.manual)) continue;
          if (!merged.has(old.key)) {
            const row = {
              ...old,
              conversation: fresh.conversation,
              sourceAccountId: account.account.id,
              owner: old.owner?.manual ? old.owner : (fresh.owner ?? old.owner),
            };
            this.db
              .query("UPDATE conversations SET data=? WHERE key=?")
              .run(JSON.stringify(row), old.key);
            if (old.key !== fresh.key)
              this.db.query("DELETE FROM conversations WHERE key=?").run(fresh.key);
            this.db
              .query(
                "UPDATE messages SET conversation_id=?,data=json_set(data,'$.conversation_id',?) WHERE account_key=? AND conversation_id=?",
              )
              .run(fresh.conversation.id, fresh.conversation.id, accountKey, old.conversation.id);
            for (const id of [old.conversation.id, fresh.conversation.id])
              this.db
                .query(
                  "INSERT INTO conversation_aliases VALUES(?,?,?) ON CONFLICT(account_key,conversation_id) DO UPDATE SET thread_key=excluded.thread_key",
                )
                .run(accountKey, id, old.key);
            merged.add(old.key);
          }
          this.carryMessageEventIds(accountKey, pair.fresh.id, accountKey, pair.old.id);
          this.db
            .query("UPDATE messages SET data=?,conversation_id=? WHERE account_key=? AND id=?")
            .run(
              JSON.stringify({ ...pair.fresh, id: pair.old.id }),
              pair.fresh.conversation_id,
              accountKey,
              pair.old.id,
            );
          this.db
            .query("DELETE FROM messages WHERE account_key=? AND id=?")
            .run(accountKey, pair.fresh.id);
          this.db
            .query("INSERT OR IGNORE INTO message_redirects VALUES(?,?,?)")
            .run(accountKey, pair.fresh.id, pair.old.id);
          this.db
            .query(
              "INSERT OR IGNORE INTO deliveries SELECT account_key,?,workspace,prospect_id FROM deliveries WHERE account_key=? AND message_id=?",
            )
            .run(pair.old.id, accountKey, pair.fresh.id);
          this.db
            .query("DELETE FROM deliveries WHERE account_key=? AND message_id=?")
            .run(accountKey, pair.fresh.id);
          // The duplicate's ledger event is renamed or removed on delivery,
          // whose replay records the kept message's targets afresh.
          for (const table of ["delivery_targets", "label_copies"])
            this.db
              .query(`DELETE FROM ${table} WHERE account_key=? AND message_id=?`)
              .run(accountKey, pair.fresh.id);
          // A label follows its message, as delivery does, so it is not paid for twice.
          this.moveMessageIntent(accountKey, pair.fresh.id, accountKey, pair.old.id);
        }
      })
      .immediate();
  }
  messages(accountKey: string, conversationId: string, viewer?: LinkedInViewer): LinkedInMessage[] {
    if (viewer && !this.visibleTo(accountKey, viewer)) return [];
    return this.db
      .query<{ data: string }, [string, string]>(
        "SELECT data FROM messages WHERE account_key=? AND conversation_id=?",
      )
      .all(accountKey, conversationId)
      .map((r) => JSON.parse(r.data) as LinkedInMessage)
      .toSorted((a, b) => a.sent_at.localeCompare(b.sent_at) || a.id.localeCompare(b.id));
  }
  /** Every message one person sent on this account, in any chat, oldest first. */
  messagesFrom(accountKey: string, senderProviderId: string): LinkedInMessage[] {
    return this.db
      .query<{ data: string }, [string, string]>(
        "SELECT data FROM messages WHERE account_key=? AND json_extract(data,'$.sender_provider_id')=?",
      )
      .all(accountKey, senderProviderId)
      .map((r) => JSON.parse(r.data) as LinkedInMessage)
      .toSorted((a, b) => a.sent_at.localeCompare(b.sent_at) || a.id.localeCompare(b.id));
  }
  /**
   * Human inbound messages on these accounts with no label yet, newest
   * first. Skips a message whose label failed `LABEL_MAX_ATTEMPTS` times and
   * one under a live claim (a failure's backoff is a claim too), unless
   * `includeExhausted` (a dry run of `--retry-failed`). Deleted and automatic
   * messages are never labelled.
   */
  unlabelledReplies(
    accountKeys: string[],
    opts: { limit: number; now?: number; includeExhausted?: boolean },
  ): UnlabelledLinkedInReply[] {
    if (!accountKeys.length || opts.limit <= 0) return [];
    const now = opts.now ?? Date.now();
    const page = this.db.query<{ account_key: string; data: string }, Array<string | number>>(
      `SELECT m.account_key, m.data FROM messages m
          LEFT JOIN message_intents mi ON mi.account_key = m.account_key AND mi.message_id = m.id
          WHERE m.account_key IN (${accountKeys.map(() => "?").join(",")})
            AND json_extract(m.data,'$.direction') = 'inbound'
            AND NOT coalesce(json_extract(m.data,'$.deleted'), 0)
            AND (mi.message_id IS NULL OR (mi.intent IS NULL AND (
              (mi.attempts < ? AND (mi.claimed_until IS NULL OR mi.claimed_until <= ?))
              OR (? AND mi.attempts >= ?))))
          ORDER BY json_extract(m.data,'$.sent_at') DESC, m.id DESC
          LIMIT ? OFFSET ?`,
    );
    // Read in pages: automatic replies are filtered here, after the read.
    const size = Math.max(opts.limit * 2, 100);
    const out: UnlabelledLinkedInReply[] = [];
    for (let offset = 0; out.length < opts.limit; offset += size) {
      const rows = page.all(
        ...accountKeys,
        LABEL_MAX_ATTEMPTS,
        now,
        opts.includeExhausted ? 1 : 0,
        LABEL_MAX_ATTEMPTS,
        size,
        offset,
      );
      for (const r of rows) {
        const message = JSON.parse(r.data) as LinkedInMessage;
        if (!isHumanLinkedInReply(message)) continue;
        out.push({ accountKey: r.account_key, message });
        if (out.length >= opts.limit) break;
      }
      if (rows.length < size) break;
    }
    return out;
  }
  /**
   * Take a message for labelling. Only one caller wins (the 4 workspace
   * servers and a CLI backfill can race), and the claim lapses on its own if
   * the winner dies mid-call. Returns the claim, which the store and failure
   * calls check, so a winner whose claim lapsed writes nothing. Only a message
   * the store still holds, undeleted, can be claimed: one merged into another
   * meanwhile is not paid for again.
   */
  claimMessageIntent(accountKey: string, messageId: string, now = Date.now()): number | null {
    const claim = now + LABEL_CLAIM_MS;
    const changes = this.db
      .query(
        `INSERT INTO message_intents(account_key,message_id,claimed_until)
           SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM messages WHERE account_key=? AND id=?
             AND NOT coalesce(json_extract(data,'$.deleted'), 0))
         ON CONFLICT(account_key,message_id) DO UPDATE SET claimed_until=excluded.claimed_until
         WHERE message_intents.intent IS NULL AND message_intents.attempts < ?
           AND (message_intents.claimed_until IS NULL OR message_intents.claimed_until <= ?)`,
      )
      .run(accountKey, messageId, claim, accountKey, messageId, LABEL_MAX_ATTEMPTS, now).changes;
    return changes > 0 ? claim : null;
  }
  /**
   * A classify call failed: count it and hold the message back before the
   * next try. With `claim`, only the claimed row is updated, and only while
   * that claim holds: a row merged away meanwhile is not revived.
   */
  recordMessageIntentFailure(
    accountKey: string,
    messageId: string,
    now = Date.now(),
    claim: number | null = null,
    /** The text that failed: an edit since frees the claim without charging an attempt. */
    text: string | null = null,
  ) {
    if (claim != null) {
      const same = `(? IS NULL OR EXISTS (SELECT 1 FROM messages WHERE account_key=? AND id=?
        AND coalesce(json_extract(data,'$.text'), '') = ?))`;
      this.db
        .query(
          `UPDATE message_intents SET attempts=attempts+(CASE WHEN ${same} THEN 1 ELSE 0 END),
             claimed_until=CASE WHEN ${same} THEN ?+(attempts+1)*? ELSE NULL END
           WHERE account_key=? AND message_id=? AND intent IS NULL
             AND claimed_until=? AND claimed_until>?`,
        )
        .run(
          text,
          accountKey,
          messageId,
          text,
          text,
          accountKey,
          messageId,
          text,
          now,
          LABEL_RETRY_BACKOFF_MS,
          accountKey,
          messageId,
          claim,
          now,
        );
      return;
    }
    this.db
      .query(
        `INSERT INTO message_intents(account_key,message_id,attempts,claimed_until) VALUES(?,?,1,?)
         ON CONFLICT(account_key,message_id) DO UPDATE SET attempts=message_intents.attempts+1,
           claimed_until=?+(message_intents.attempts+1)*?
         WHERE message_intents.intent IS NULL`,
      )
      .run(accountKey, messageId, now + LABEL_RETRY_BACKOFF_MS, now, LABEL_RETRY_BACKOFF_MS);
  }
  /** Unlabelled messages on these accounts that failed `LABEL_MAX_ATTEMPTS` times. */
  exhaustedReplyCount(accountKeys: string[]): number {
    if (!accountKeys.length) return 0;
    return this.db
      .query<{ n: number }, Array<string | number>>(
        `SELECT count(*) AS n FROM message_intents mi
          JOIN messages m ON m.account_key = mi.account_key AND m.id = mi.message_id
          WHERE mi.account_key IN (${accountKeys.map(() => "?").join(",")})
            AND mi.intent IS NULL AND mi.attempts >= ?`,
      )
      .get(...accountKeys, LABEL_MAX_ATTEMPTS)!.n;
  }
  /** `backfill-intent --linkedin --retry-failed`: give exhausted messages their attempts back. */
  resetExhaustedReplies(accountKeys: string[]): number {
    if (!accountKeys.length) return 0;
    return this.db
      .query(
        `UPDATE message_intents SET attempts=0, claimed_until=NULL
          WHERE account_key IN (${accountKeys.map(() => "?").join(",")})
            AND intent IS NULL AND attempts >= ?`,
      )
      .run(...accountKeys, LABEL_MAX_ATTEMPTS).changes;
  }
  /**
   * Move a message's label row to the id its message is kept under. A stored
   * label replaces claim or failure state there; a stored label there stays,
   * unless the moved one is an opt-out and it is not: the opt-out must hold.
   */
  private moveMessageIntent(fromKey: string, fromId: string, toKey: string, toId: string) {
    if (fromKey === toKey && fromId === toId) return;
    const optOuts = OPT_OUT_INTENTS.map(() => "?").join(",");
    const replaced = this.db
      .query(
        `INSERT INTO message_intents
         SELECT ?,?,intent,reason,confidence,probs,classifier,cost_micros,classified_at,review,attempts,claimed_until
           FROM message_intents WHERE account_key=? AND message_id=?
         ON CONFLICT(account_key,message_id) DO UPDATE SET intent=excluded.intent,reason=excluded.reason,
           confidence=excluded.confidence,probs=excluded.probs,classifier=excluded.classifier,
           cost_micros=excluded.cost_micros,classified_at=excluded.classified_at,review=excluded.review,
           attempts=excluded.attempts,claimed_until=excluded.claimed_until
         WHERE excluded.intent IS NOT NULL AND (message_intents.intent IS NULL OR
           (excluded.intent IN (${optOuts}) AND message_intents.intent NOT IN (${optOuts})))`,
      )
      .run(toKey, toId, fromKey, fromId, ...OPT_OUT_INTENTS, ...OPT_OUT_INTENTS).changes;
    // A replaced label is copied to the kept message's deliveries again.
    if (replaced)
      this.db
        .query("DELETE FROM label_copies WHERE account_key=? AND message_id=?")
        .run(toKey, toId);
    this.db
      .query("DELETE FROM message_intents WHERE account_key=? AND message_id=?")
      .run(fromKey, fromId);
  }
  /**
   * Carry a message's deliveries and their ledger targets to the id it is
   * kept under. Targets keep their original event ids, which the ledgers
   * still hold; the copies are redone.
   */
  private moveDeliveries(fromKey: string, fromId: string, toKey: string, toId: string) {
    if (fromKey === toKey && fromId === toId) return;
    this.db
      .query(
        "INSERT OR IGNORE INTO deliveries SELECT ?,?,workspace,prospect_id FROM deliveries WHERE account_key=? AND message_id=?",
      )
      .run(toKey, toId, fromKey, fromId);
    this.db
      .query(
        "INSERT OR IGNORE INTO delivery_targets SELECT ?,?,workspace,prospect_id,event_key FROM delivery_targets WHERE account_key=? AND message_id=?",
      )
      .run(toKey, toId, fromKey, fromId);
    this.db.query("DELETE FROM label_copies WHERE account_key=? AND message_id=?").run(toKey, toId);
    for (const table of ["deliveries", "delivery_targets", "label_copies"])
      this.db
        .query(`DELETE FROM ${table} WHERE account_key=? AND message_id=?`)
        .run(fromKey, fromId);
  }
  /** Exact event identities carried by verified account/message replacement. */
  messageEventIds(accountKey: string, messageId: string): string[] {
    return [
      `${accountKey}:${messageId}`,
      ...(this.progress<string[]>(`message-events:${JSON.stringify([accountKey, messageId])}`) ??
        []),
    ];
  }
  private carryMessageEventIds(fromKey: string, fromId: string, toKey: string, toId: string) {
    this.saveProgress(`message-events:${JSON.stringify([toKey, toId])}`, [
      ...new Set([...this.messageEventIds(toKey, toId), ...this.messageEventIds(fromKey, fromId)]),
    ]);
  }
  /** A message's stored label, or null when it has none. */
  messageIntent(accountKey: string, messageId: string): StoredLinkedInReplyLabel | null {
    const row = this.db
      .query<MessageIntentRow, [string, string]>(
        "SELECT * FROM message_intents WHERE account_key=? AND message_id=? AND intent IS NOT NULL",
      )
      .get(accountKey, messageId);
    return row ? labelOfRow(row) : null;
  }
  /** The stored labels of one conversation's messages, by message id. */
  conversationIntents(
    accountKey: string,
    conversationId: string,
  ): Map<string, StoredLinkedInReplyLabel> {
    const rows = this.db
      .query<MessageIntentRow, [string, string]>(
        // CROSS JOIN: the conversation's messages first, not every label on the account.
        `SELECT mi.* FROM messages m
          CROSS JOIN message_intents mi ON m.account_key = mi.account_key AND m.id = mi.message_id
          WHERE m.account_key = ? AND m.conversation_id = ? AND mi.intent IS NOT NULL`,
      )
      .all(accountKey, conversationId);
    const out = new Map<string, StoredLinkedInReplyLabel>();
    for (const row of rows) {
      const label = labelOfRow(row);
      if (label) out.set(row.message_id, label);
    }
    return out;
  }
  /**
   * Store a message's label and copy it to every workspace it was delivered
   * to; an opt-out also runs `stopCadences` (plays' stopCadencesForOptOut:
   * core cannot import it). A stored label is never replaced. With `claim`
   * nothing is written unless the claim holds (unexpired, not retaken) and
   * the message is undeleted with the classified `text`. Null when nothing
   * was stored; a failed copy is logged and left for `copyLabels`.
   */
  setMessageIntent(
    accountKey: string,
    messageId: string,
    label: LinkedInReplyLabel,
    opts: {
      claim?: number | null;
      stopCadences?: ((ledger: Ledger, prospectId: number) => number) | undefined;
      now?: number;
      /** False: store the label only; the workspace server's pass copies it. */
      copy?: boolean;
      /** The text the label was classified from; checked with `claim`. */
      text?: string | null;
    } = {},
  ): LinkedInLabelDelivery[] | null {
    const claim = opts.claim ?? null;
    const values = [
      label.intent,
      label.reason,
      label.confidence,
      label.probabilities ? JSON.stringify(label.probabilities) : null,
      label.classifier,
      label.costMicros,
      new Date().toISOString(),
      label.review ? 1 : 0,
    ] as const;
    // A claimed completion only updates the row it claimed: when that row was
    // merged into another message meanwhile, an insert would revive it.
    const stored =
      claim != null
        ? this.db
            .query(
              `UPDATE message_intents SET intent=?,reason=?,confidence=?,probs=?,classifier=?,
                 cost_micros=?,classified_at=?,review=?,claimed_until=NULL
               WHERE account_key=? AND message_id=? AND intent IS NULL
                 AND claimed_until=? AND claimed_until>?
                 AND EXISTS (SELECT 1 FROM messages WHERE account_key=? AND id=?
                   AND NOT coalesce(json_extract(data,'$.deleted'), 0)
                   AND (? IS NULL OR coalesce(json_extract(data,'$.text'), '') = ?))`,
            )
            .run(
              ...values,
              accountKey,
              messageId,
              claim,
              opts.now ?? Date.now(),
              accountKey,
              messageId,
              opts.text ?? null,
              opts.text ?? null,
            ).changes
        : this.db
            .query(
              `INSERT INTO message_intents(account_key,message_id,intent,reason,confidence,probs,classifier,cost_micros,classified_at,review,claimed_until)
               VALUES(?,?,?,?,?,?,?,?,?,?,NULL)
               ON CONFLICT(account_key,message_id) DO UPDATE SET intent=excluded.intent,reason=excluded.reason,
                 confidence=excluded.confidence,probs=excluded.probs,classifier=excluded.classifier,
                 cost_micros=excluded.cost_micros,classified_at=excluded.classified_at,
                 review=excluded.review,claimed_until=NULL
               WHERE message_intents.intent IS NULL`,
            )
            .run(accountKey, messageId, ...values).changes;
    if (stored === 0) return null;
    if (opts.copy === false) return [];
    const copied = this.copyLabels([accountKey], {
      messageId,
      stopCadences: opts.stopCadences,
    });
    for (const err of copied.errors) logLabelCopyFailed(err);
    return copied.deliveries;
  }
  /**
   * Copy stored labels onto each delivery's ledger targets (recorded when it
   * was delivered), and for an opt-out run `stopCadences` there. A delivery
   * stays pending until every target took the label and the stop ran, so a
   * later pass finishes a failed copy or a reply labelled before delivery.
   * Errors are returned per delivery, not thrown.
   */
  copyLabels(
    accountKeys: string[],
    opts: {
      messageId?: string;
      stopCadences?: ((ledger: Ledger, prospectId: number) => number) | undefined;
    } = {},
  ): { deliveries: LinkedInLabelDelivery[]; errors: Error[] } {
    const out = { deliveries: [] as LinkedInLabelDelivery[], errors: [] as Error[] };
    if (!accountKeys.length) return out;
    const pending = this.db
      .query<
        {
          account_key: string;
          message_id: string;
          workspace: string;
          prospect_id: number;
          intent: string;
          review: number;
          sent_at: string | null;
          conversation_id: string | null;
        },
        string[]
      >(
        `SELECT d.account_key, d.message_id, d.workspace, d.prospect_id, mi.intent, mi.review,
                json_extract(m.data,'$.sent_at') AS sent_at, m.conversation_id
           FROM deliveries d
           JOIN message_intents mi ON mi.account_key = d.account_key AND mi.message_id = d.message_id
           LEFT JOIN messages m ON m.account_key = d.account_key AND m.id = d.message_id
          WHERE d.account_key IN (${accountKeys.map(() => "?").join(",")})
            ${opts.messageId != null ? "AND d.message_id = ?" : ""}
            AND mi.intent IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM label_copies lc
              WHERE lc.account_key = d.account_key AND lc.message_id = d.message_id
                AND lc.workspace = d.workspace AND lc.prospect_id = d.prospect_id)`,
      )
      .all(...accountKeys, ...(opts.messageId != null ? [opts.messageId] : []));
    if (!pending.length) return out;
    const targetsOf = this.db.query<{ event_key: string }, [string, string, string, number]>(
      "SELECT event_key FROM delivery_targets WHERE account_key=? AND message_id=? AND workspace=? AND prospect_id=?",
    );
    const homes = new Map(replyWorkspaces().map((w) => [w.name, w.home]));
    const handles = new LinkedInDeliveryHandles();
    // Finished only while the label read is still stored and the delivery's
    // targets are the ones labelled: a merge that replaced the label, or a
    // replay (in any server) that added a target, leaves the copy open.
    const finish = (d: (typeof pending)[number], targets: number | null) =>
      this.db
        .query(
          `INSERT OR IGNORE INTO label_copies SELECT ?,?,?,?
            WHERE EXISTS (SELECT 1 FROM message_intents WHERE account_key=? AND message_id=? AND intent=?)
              AND (? IS NULL OR ? = (SELECT count(*) FROM delivery_targets
                WHERE account_key=? AND message_id=? AND workspace=? AND prospect_id=?))`,
        )
        .run(
          d.account_key,
          d.message_id,
          d.workspace,
          d.prospect_id,
          d.account_key,
          d.message_id,
          d.intent,
          targets,
          targets,
          d.account_key,
          d.message_id,
          d.workspace,
          d.prospect_id,
        );
    try {
      for (const d of pending) {
        // A workspace no longer registered keeps its copy pending.
        const home = homes.get(d.workspace);
        if (!home) continue;
        // Only the workspace that owns the thread now takes its labels. One
        // it left, or a thread with no owner, stays pending until it returns.
        const owner = d.conversation_id
          ? this.threadForConversation(d.account_key, d.conversation_id)?.owner
          : null;
        if (owner?.workspace !== d.workspace) continue;
        try {
          const optOut = replyIntentMeta(d.intent)?.optOut === true;
          // An opt-out with nothing to stop it stays pending for a caller that can.
          if (optOut && !opts.stopCadences) continue;
          if (!isReplyIntent(d.intent)) {
            finish(d, null);
            continue;
          }
          const targets = targetsOf
            .all(d.account_key, d.message_id, d.workspace, d.prospect_id)
            .map((t) => t.event_key);
          // Not replayed since targets were recorded: the next sync does it.
          if (!targets.length) continue;
          const ledger = handles.ledger(home);
          const db = handles.database(home);
          const intent = { intent: d.intent, intentReview: d.review === 1 };
          const labelled = targets.map((key) =>
            key.startsWith("row:")
              ? ledger.setChannelEventIntent({
                  id: Number(key.slice(4)),
                  prospectId: d.prospect_id,
                  ...intent,
                })
              : key.startsWith("ext:")
                ? ledger.setLinkedInReplyIntent({
                    source: "oneshot-linkedin",
                    externalEventId: key.slice(4),
                    prospectId: d.prospect_id,
                    ...intent,
                  }).length > 0
                : !optOut ||
                  ledger.recordLinkedInOptOut({
                    prospectId: d.prospect_id,
                    externalEventId: `${key.slice(7)}:opt-out:${d.prospect_id}`,
                    occurredAt: d.sent_at ?? new Date().toISOString(),
                  }),
          );
          // An imported row deleted since is retired, but only while another
          // target took the label: with none, the copy stays pending.
          const gone = targets.filter(
            (key, i) =>
              !labelled[i] &&
              key.startsWith("row:") &&
              !db.query("SELECT 1 FROM channel_events WHERE id=?").get(Number(key.slice(4))),
          );
          const standing = labelled.some(Boolean);
          if (standing)
            for (const key of gone)
              this.db
                .query(
                  "DELETE FROM delivery_targets WHERE account_key=? AND message_id=? AND workspace=? AND prospect_id=? AND event_key=?",
                )
                .run(d.account_key, d.message_id, d.workspace, d.prospect_id, key);
          const cadencesStopped =
            optOut && opts.stopCadences ? opts.stopCadences(ledger, d.prospect_id) : 0;
          out.deliveries.push({
            workspace: d.workspace,
            prospectId: d.prospect_id,
            cadencesStopped,
          });
          const done = targets.every((key, i) => labelled[i] || (standing && gone.includes(key)));
          if (done) finish(d, targets.length - (standing ? gone.length : 0));
        } catch (err) {
          out.errors.push(err instanceof Error ? err : new Error(String(err)));
        }
      }
    } finally {
      handles.close();
    }
    return out;
  }
  /** One attribution per message; sibling matches only stop outreach. Imported history remains intact. */
  deliver(t: LinkedInThreadRecord, matches: LinkedInMatch[]) {
    this.deliverAll([t], matches);
  }
  /** Attribute a capture batch without repeating workspace initialization for every thread. */
  deliverAll(threads: LinkedInThreadRecord[], matches: LinkedInMatch[]) {
    const handles = new LinkedInDeliveryHandles();
    try {
      // Correct only the duplicate events introduced by reimport. Original attribution stays intact.
      const redirects = this.db
        .query<{ account_key: string; duplicate_id: string; canonical_id: string }, []>(
          "SELECT * FROM message_redirects",
        )
        .all();
      if (redirects.length)
        for (const home of new Set([
          ...replyWorkspaces().map((w) => w.home),
          ...matches.map((m) => m.home),
        ])) {
          const db = handles.database(home);
          const labelled = hasChannelEventIntent(db);
          db.transaction(() => {
            for (const r of redirects) {
              const oldId = `${r.account_key}:${r.canonical_id}`,
                duplicateId = `${r.account_key}:${r.duplicate_id}`;
              const original = db
                .query(
                  "SELECT prospect_id,occurred_at,body FROM channel_events WHERE source='oneshot-linkedin' AND external_event_id=?",
                )
                .get(oldId) as {
                prospect_id: number;
                occurred_at: string;
                body: string | null;
              } | null;
              if (!original)
                db.query(
                  "UPDATE channel_events SET external_event_id=? WHERE source='oneshot-linkedin' AND external_event_id=?",
                ).run(oldId, duplicateId);
              else {
                // The duplicate's unsubscribe moves onto the kept row first:
                // the opt-out must outlive the row that carried it.
                if (labelled)
                  db.query(
                    `UPDATE channel_events SET intent='unsubscribe', intent_review=0
                      WHERE source='oneshot-linkedin' AND external_event_id=?
                        AND coalesce(intent,'') <> 'unsubscribe'
                        AND EXISTS (SELECT 1 FROM channel_events WHERE source='oneshot-linkedin'
                          AND external_event_id=? AND prospect_id=? AND occurred_at=? AND body IS ?
                          AND intent='unsubscribe')`,
                  ).run(
                    oldId,
                    duplicateId,
                    original.prospect_id,
                    original.occurred_at,
                    original.body,
                  );
                db.query(
                  "DELETE FROM channel_events WHERE source='oneshot-linkedin' AND external_event_id=? AND prospect_id=? AND occurred_at=? AND body IS ?",
                ).run(duplicateId, original.prospect_id, original.occurred_at, original.body);
              }
            }
          }).immediate();
        }
      for (const t of threads) this.deliverWithHandles(t, matches, handles);
    } finally {
      handles.close();
    }
  }
  /**
   * This prospect's reply recorded from another connection of the same
   * LinkedIn member's copy of the same message: same text, sent within
   * `LINKEDIN_COPY_SKEW_MS`, and not already standing for another message of
   * this connection. Recording it again would count one reply twice.
   */
  private copyRecordedElsewhere(
    db: Database,
    accountKey: string,
    prospectId: number,
    m: LinkedInMessage,
  ): { prospect_id: number; external_event_id: string } | null {
    const member = this.account(accountKey)?.account.member_urn;
    // Stored as recordLinkedInReply keeps it: trimmed, null when empty (an attachment).
    const body = (m.text ?? "").trim() || null;
    const at = Date.parse(m.sent_at);
    if (!member || !Number.isFinite(at)) return null;
    const siblings = this.accounts()
      .filter((a) => a.key !== accountKey && a.account.member_urn === member)
      .map((a) => `${a.key}:`);
    if (!siblings.length) return null;
    // An event already standing for another message of this connection, delivered or only adopted.
    const delivered = this.db.query<{ n: number }, [string, string, string]>(
      "SELECT COUNT(*) AS n FROM delivery_targets WHERE account_key=? AND message_id<>? AND event_key=?",
    );
    const aliases = `message-events:${JSON.stringify([accountKey]).slice(0, -1)},`;
    const adopted = this.db.query<{ n: number }, [number, string, string, string]>(
      `SELECT COUNT(*) AS n FROM progress WHERE substr(key,1,?)=? AND key<>?
         AND EXISTS (SELECT 1 FROM json_each(progress.data) WHERE value=?)`,
    );
    const ownKey = `message-events:${JSON.stringify([accountKey, m.id])}`;
    const taken = (eventId: string) =>
      !!delivered.get(accountKey, m.id, `ext:${eventId}`)?.n ||
      !!adopted.get(aliases.length, aliases, ownKey, eventId)?.n;
    return (
      db
        .query<
          { prospect_id: number; external_event_id: string; occurred_at: string },
          [number, string | null]
        >(
          `SELECT prospect_id, external_event_id, occurred_at FROM channel_events
            WHERE source='oneshot-linkedin' AND channel='linkedin' AND event_type='reply'
              AND prospect_id=? AND body IS ?`,
        )
        .all(prospectId, body)
        .find(
          (r) =>
            siblings.some((k) => r.external_event_id.startsWith(k)) &&
            Math.abs(Date.parse(r.occurred_at) - at) <= LINKEDIN_COPY_SKEW_MS &&
            !taken(r.external_event_id),
        ) ?? null
    );
  }
  /**
   * The same reply synced through another connection, recorded from there
   * already: kept as this message's event, so a later reassignment finds it
   * by id like any other and never records the reply a second time.
   */
  private adoptCopyEvent(
    handles: LinkedInDeliveryHandles,
    match: LinkedInMatch,
    accountKey: string,
    m: LinkedInMessage,
  ) {
    const copy = this.copyRecordedElsewhere(
      handles.database(match.home),
      accountKey,
      match.prospectId,
      m,
    );
    if (copy)
      this.saveProgress(`message-events:${JSON.stringify([accountKey, m.id])}`, [
        ...new Set([...this.messageEventIds(accountKey, m.id), copy.external_event_id]),
      ]);
    return copy;
  }
  /** The exact prospects whose cadences normal delivery will stop for a human reply. */
  replyTargets(
    t: LinkedInThreadRecord,
    m: LinkedInMessage,
    matches: LinkedInMatch[],
  ): LinkedInMatch[] {
    const targets = this.messageMatches(t.accountKey, t.conversation, m, matches);
    // Manual ownership remains authoritative for attribution. It does not hide other verified matches.
    // A chat our cadence sent into is that prospect's until a profile match replaces the owner.
    if (
      (t.owner?.manual ||
        (t.owner?.sent &&
          t.owner.sentAt &&
          Date.parse(m.sent_at) >= Date.parse(sqliteToIso(t.owner.sentAt)))) &&
      !targets.some(
        (x) => x.workspace === t.owner!.workspace && x.prospectId === t.owner!.prospectId,
      )
    ) {
      const home = replyWorkspaces().find((w) => w.name === t.owner!.workspace)?.home;
      if (home) targets.push({ ...t.owner, home, name: "", profile: "" });
    }
    return targets;
  }

  private deliverWithHandles(
    t: LinkedInThreadRecord,
    matches: LinkedInMatch[],
    handles: LinkedInDeliveryHandles,
  ) {
    const inbound = this.messages(t.accountKey, t.conversation.id).filter(isHumanLinkedInReply);
    if (!inbound.length) return;
    for (const m of inbound) {
      const targets = this.replyTargets(t, m, matches);
      for (const match of targets) {
        const ledger = handles.ledger(match.home);
        if (!ledger.getProspectById(match.prospectId)) continue;
        const isOwner =
          match.workspace === t.owner?.workspace && match.prospectId === t.owner?.prospectId;
        // The same reply already imported from another tool: keep that
        // record and do not count the message a second time.
        const imported = isOwner ? legacyLinkedInReplyEvents(ledger, match.prospectId, m) : [];
        const legacy = imported.length > 0;
        // Always replay suppression. Delivery markers deduplicate attribution, never suppression.

        // The ledger rows a label is copied onto. When another prospect holds
        // the event (a reassigned thread), `optout:` records an opt-out for
        // this one instead, leaving that row's attribution alone.
        let targets: string[] = [];
        const existing =
          this.messageEventIds(t.accountKey, m.id)
            .map((id) =>
              handles
                .database(match.home)
                .query<{ prospect_id: number; external_event_id: string }, [string]>(
                  "SELECT prospect_id, external_event_id FROM channel_events WHERE source='oneshot-linkedin' AND external_event_id=?",
                )
                .get(id),
            )
            .find((row) => row != null) ?? this.adoptCopyEvent(handles, match, t.accountKey, m);
        const eventId = existing?.external_event_id ?? `${t.accountKey}:${m.id}`;
        // An imported reply an earlier owner here was delivered: it is that
        // prospect's, found by the row its delivery saved.
        const importedElsewhere =
          isOwner &&
          !legacy &&
          !existing &&
          this.db
            .query<{ event_key: string }, [string, string, string, number]>(
              "SELECT event_key FROM delivery_targets WHERE account_key=? AND message_id=? AND workspace=? AND prospect_id<>? AND event_key LIKE 'row:%'",
            )
            .all(t.accountKey, m.id, match.workspace, match.prospectId)
            .some(
              (r) =>
                handles
                  .database(match.home)
                  .query("SELECT 1 FROM channel_events WHERE id=?")
                  .get(Number(r.event_key.slice(4))) != null,
            );
        if (
          isOwner &&
          !legacy &&
          !importedElsewhere &&
          (!existing || existing.prospect_id === match.prospectId)
        ) {
          // A label stored before delivery goes on the row now; one stored
          // after is copied by setMessageIntent. Either way a later replay
          // fills a row left without one, and the labelling pass finishes the
          // delivery's pending copy (an opt-out's cadence stop) via copyLabels.
          const label = this.messageIntent(t.accountKey, m.id);
          const recorded = ledger.recordLinkedInReply({
            prospectId: match.prospectId,
            accountKey: t.accountKey,
            source: "oneshot-linkedin",
            externalEventId: eventId,
            occurredAt: m.sent_at,
            body: m.text,
            intent: label?.intent ?? null,
            intentReview: label?.review ?? false,
          });
          // A human LinkedIn reply is new evidence for the prospect's angle
          // (#813), exactly as a human email reply is: proposes a revision.
          if (!recorded.duplicate) triggerAngleRefresh(match.prospectId);
          targets = [`ext:${eventId}`];
        } else {
          ledger.suppressCadencesForReply(match.prospectId, t.accountKey);
          targets = legacy ? imported.map((e) => `row:${e.id}`) : [`optout:${eventId}`];
        }
        if (isOwner) {
          this.db
            .query("INSERT OR IGNORE INTO deliveries VALUES(?,?,?,?)")
            .run(t.accountKey, m.id, match.workspace, match.prospectId);
          // A new target reopens a finished copy, so it gets the label too.
          this.db.transaction(() => {
            let added = 0;
            for (const key of targets)
              added += this.db
                .query("INSERT OR IGNORE INTO delivery_targets VALUES(?,?,?,?,?)")
                .run(t.accountKey, m.id, match.workspace, match.prospectId, key).changes;
            if (added)
              this.db
                .query(
                  "DELETE FROM label_copies WHERE account_key=? AND message_id=? AND workspace=? AND prospect_id=?",
                )
                .run(t.accountKey, m.id, match.workspace, match.prospectId);
          })();
        }
      }
    }
  }
}
/** Two copies of one message, synced through two connections, land this close together. */
export const LINKEDIN_COPY_SKEW_MS = 5_000;

/** The same reply imported from another tool for this prospect: its rows, matched by time and text. */
function legacyLinkedInReplyEvents(ledger: Ledger, prospectId: number, m: LinkedInMessage) {
  return ledger
    .listChannelEventsForProspect(prospectId)
    .filter(
      (e) =>
        e.channel === "linkedin" &&
        e.event_type === "reply" &&
        !isNativeLinkedInReplySource(e.source) &&
        Date.parse(e.occurred_at) === Date.parse(m.sent_at) &&
        (e.body ?? "").trim() === (m.text ?? "").trim(),
    );
}
interface MessageIntentRow {
  message_id: string;
  intent: string | null;
  reason: string | null;
  confidence: number | null;
  probs: string | null;
  classifier: string | null;
  cost_micros: number | null;
  classified_at: string | null;
  review: number;
}
function labelOfRow(row: MessageIntentRow): StoredLinkedInReplyLabel | null {
  // A label string a later build retired reads as none, like email's.
  if (!isReplyIntent(row.intent)) return null;
  let probabilities: Record<string, number> | null = null;
  try {
    probabilities = row.probs ? JSON.parse(row.probs) : null;
  } catch {
    probabilities = null;
  }
  return {
    messageId: row.message_id,
    intent: row.intent,
    reason: row.reason,
    confidence: row.confidence,
    probabilities,
    classifier: row.classifier,
    costMicros: row.cost_micros,
    review: row.review === 1,
    classifiedAt: row.classified_at ?? "",
  };
}

let singleton: LinkedInInboxStore | undefined;
export function getLinkedInInboxStore() {
  return (singleton ??= new LinkedInInboxStore());
}

/**
 * A finished profile view names the person's provider id: the id their chat
 * messages carry. Saved for the connection that viewed them, under the public
 * profile the view returned (never the URL it was asked for, which a resumed
 * view may no longer match), so a chat with them matches before its
 * participants sync. Best-effort.
 */
export function rememberLinkedInViewIdentity(
  accountId: string,
  profile: Record<string, unknown>,
): boolean {
  try {
    const text = (k: string) => {
      const v = profile[k];
      return typeof v === "string" && v.trim() ? v.trim() : null;
    };
    const providerId = text("provider_id") ?? text("external_id");
    if (!providerId) return false;
    const slug = text("public_identifier");
    const key = slug
      ? verifiedLinkedInProfileKey(
          `https://www.linkedin.com/in/${encodeURIComponent(slug)}`,
          providerId,
        )
      : null;
    if (!key) return false;
    const store = getLinkedInInboxStore();
    const account = store.accounts().find((a) => a.account.id === accountId && !a.removedAt);
    if (!account) return false;
    const known = store.identity(account.key, providerId);
    if (known?.profile === key && !known.fromSend && !known.failure) return false;
    store.saveIdentity(account.key, {
      providerId,
      profile: key,
      name: text("name"),
      resolvedAt: new Date().toISOString(),
    });
    return true;
  } catch {
    return false;
  }
}
/** Resolve only the workspace's selection; grants never change which account it uses. */
function selectedLinkedInAccount(): LinkedInAccountRecord | null {
  const accounts = getLinkedInInboxStore().accounts();
  const key = loadConfig().linkedin?.accountKey;
  const connected = accounts.filter((a) => !a.removedAt && a.account.status === "connected");
  return key
    ? (connected.find((a) => a.key === key) ?? null)
    : connected.length === 1
      ? connected[0]!
      : null;
}

/** A selection problem blocks both outreach and live reads, including browser fallback. */
export function linkedInAccountSelectionBlocker(): "ambiguous" | "missing" | "disconnected" | null {
  const accounts = getLinkedInInboxStore().accounts();
  const key = loadConfig().linkedin?.accountKey;
  if (key) {
    const account = accounts.find((a) => a.key === key);
    if (!account || account.removedAt) return "missing";
    return account.account.status === "connected" ? null : "disconnected";
  }
  return accounts.filter((a) => !a.removedAt && a.account.status === "connected").length > 1
    ? "ambiguous"
    : null;
}

/** Reconnecting under another wallet preserves member identity, even after removing the old connection. */
export function sameLinkedInMember(
  a: { workspace: string; accountId: string },
  b: { workspace: string; accountId: string },
): boolean {
  if (a.workspace === b.workspace && a.accountId === b.accountId) return true;
  const accounts = getLinkedInInboxStore().accounts();
  const memberOf = (x: { workspace: string; accountId: string }) =>
    accounts.find((r) => r.workspace === x.workspace && r.account.id === x.accountId)?.account
      .member_urn;
  const member = memberOf(a);
  return Boolean(member) && member === memberOf(b);
}

/** The workspace's sender and its owning workspace (whose wallet makes the call). */
export function linkedInOutreachAccount(): {
  workspace: string;
  accountId: string;
  canInvite: boolean;
} | null {
  const pick = selectedLinkedInAccount();
  return pick
    ? {
        workspace: pick.workspace,
        accountId: pick.account.id,
        canInvite: pick.account.allowed_actions.includes("invite"),
      }
    : null;
}

/** Profile reads use the same selected account, only when it grants profile views. */
export function linkedInProfileReadAccount(): { workspace: string; accountId: string } | null {
  const pick = selectedLinkedInAccount();
  return pick?.account.allowed_actions.includes("view_profile")
    ? { workspace: pick.workspace, accountId: pick.account.id }
    : null;
}

/** Why live account reads are unavailable; selection errors also forbid browser fallback. */
export function linkedInProfileReadBlocker():
  | "none"
  | "disconnected"
  | "no-grant"
  | "ambiguous"
  | "missing"
  | null {
  const selection = linkedInAccountSelectionBlocker();
  if (selection) return selection;
  if (linkedInProfileReadAccount()) return null;
  const accounts = getLinkedInInboxStore()
    .accounts()
    .filter((a) => !a.removedAt);
  if (accounts.length === 0) return "none";
  return accounts.some((a) => a.account.status === "connected") ? "no-grant" : "disconnected";
}

/**
 * The profile key of the one other person in a 1:1 thread (by verified URL or
 * a resolved identity), or null for a group thread or an unidentified peer.
 */
function oneToOnePeerKey(store: LinkedInInboxStore, t: LinkedInThreadRecord): string | null {
  const peers = t.conversation.attendees.filter((a) => !a.is_self);
  if (peers.length !== 1) return null;
  const peer = peers[0]!;
  const verified = verifiedLinkedInProfileKey(peer.profile_url ?? "", peer.provider_id);
  if (verified) return verified;
  const resolved = peer.provider_id ? store.identity(t.accountKey, peer.provider_id) : null;
  return resolved?.profile ? canonicalLinkedInProfileKey(resolved.profile) : null;
}

/**
 * Whether an account already has a 1:1 conversation with this profile that
 * holds at least one message. The invite guard reads it: someone the account
 * is already talking to gets no cold connection request, whoever started the
 * conversation (another tool, another workspace, or the account owner).
 */
export function linkedInHasConversationWith(
  linkedinUrl: string | null | undefined,
  store: LinkedInInboxStore = getLinkedInInboxStore(),
): boolean {
  const key = linkedinUrl ? canonicalLinkedInProfileKey(linkedinUrl) : null;
  if (!key) return false;
  const removed = new Set(
    store
      .accounts()
      .filter((a) => a.removedAt)
      .map((a) => a.key),
  );
  for (const t of store.threads()) {
    if (removed.has(t.accountKey)) continue;
    if (oneToOnePeerKey(store, t) !== key) continue;
    if (store.messages(t.accountKey, t.conversation.id).length > 0) return true;
  }
  return false;
}

/**
 * Which prospects have a synced 1:1 conversation, read once: the lookup the
 * LinkedIn funnel (#792) runs for every invite. Same test as
 * `linkedInConversationFor` (a thread this workspace owns for the prospect, or
 * a 1:1 thread whose only other person is the prospect's profile, on an
 * account that is connected and not removed), without a scan per person.
 */
export function linkedInConversationIndex(
  workspace: string,
  store: LinkedInInboxStore = getLinkedInInboxStore(),
  accountKey?: string,
): (person: { prospectId: number; linkedinUrl: string | null }) => string | null {
  const byProspect = new Map<number, string>();
  const byProfile = new Map<string, string>();
  const live = new Set(
    store
      .accounts()
      .filter(
        (a) =>
          !a.removedAt && a.account.status === "connected" && (!accountKey || a.key === accountKey),
      )
      .map((a) => a.key),
  );
  if (live.size === 0) return () => null;
  for (const t of store.threads(accountKey)) {
    if (!live.has(t.accountKey)) continue;
    // A carried owner lists a chat in Replies; it does not choose where outreach goes.
    if (
      t.owner?.workspace === workspace &&
      !t.owner.carried &&
      !byProspect.has(t.owner.prospectId)
    ) {
      byProspect.set(t.owner.prospectId, t.conversation.id);
    }
    const peer = oneToOnePeerKey(store, t);
    if (peer && !byProfile.has(peer)) byProfile.set(peer, t.conversation.id);
  }
  return ({ prospectId, linkedinUrl }) => {
    const key = linkedinUrl ? canonicalLinkedInProfileKey(linkedinUrl) : null;
    return byProspect.get(prospectId) ?? (key ? (byProfile.get(key) ?? null) : null);
  };
}

/** Pre-indexed conversation lookup scoped to the selected LinkedIn outreach account. */
export function selectedLinkedInConversationIndex(
  workspace: string,
  store: LinkedInInboxStore = getLinkedInInboxStore(),
): (person: { prospectId: number; linkedinUrl: string | null }) => string | null {
  const selected = selectedLinkedInAccount();
  if (!selected) return () => null;
  return linkedInConversationIndex(workspace, store, selected.key);
}

/**
 * The LinkedIn conversation a prospect has with a connected account, if one
 * has synced: the thread this workspace owns for the prospect, or a 1:1
 * thread whose only other person is the prospect's profile (by verified URL
 * or a resolved identity). A LinkedIn cadence reads its existence as "the
 * invite was accepted", and sends its messages into it.
 */
export function linkedInConversationFor(input: {
  workspace: string;
  prospectId: number;
  linkedinUrl: string | null;
}): { conversationId: string; accountId: string; workspace: string } | null {
  const store = getLinkedInInboxStore();
  const selected = selectedLinkedInAccount();
  if (!selected) return null;
  const account = store.account(selected.key);
  if (!account || account.removedAt || account.account.status !== "connected") return null;
  const key = input.linkedinUrl ? canonicalLinkedInProfileKey(input.linkedinUrl) : null;
  for (const t of store.threads(selected.key)) {
    let match =
      t.owner?.workspace === input.workspace &&
      !t.owner.carried &&
      t.owner.prospectId === input.prospectId;
    if (!match && key) match = oneToOnePeerKey(store, t) === key;
    if (match) {
      return {
        conversationId: t.conversation.id,
        accountId: account.account.id,
        workspace: account.workspace,
      };
    }
  }
  return null;
}

/** Labels one reply. `classifyReplyIntent` (packages/intel) in production; core cannot import it. */
export type LinkedInReplyClassifier = (
  email: InboxEmail,
) => Promise<LinkedInReplyLabel & { fellBack?: boolean }>;

export interface LinkedInLabelResult {
  checked: number;
  labelled: number;
  failed: number;
  /** Another caller held the claim. */
  skipped: number;
  cadencesStopped: number;
  costMicros: number;
  /** What each label was, for a caller that prints them (backfill-intent). */
  labels: Array<{ accountKey: string; messageId: string; intent: ReplyIntent; review: boolean }>;
}

/** The LinkedIn accounts a workspace owns, whose replies it labels. */
export function workspaceLinkedInAccountKeys(
  store: LinkedInInboxStore,
  workspace = currentWorkspaceName(),
): string[] {
  return store
    .accounts()
    .filter((a) => a.workspace === workspace && !a.removedAt)
    .map((a) => a.key);
}

/**
 * Label one batch of this workspace's unlabelled human LinkedIn replies
 * with email's reply classifier and config. Claims each message first, so
 * overlapping callers pay once; a failure is counted and retried, never
 * thrown. `dryRun` classifies (still paid) without claiming or storing.
 * Ledger copies are synchronous, so one server's passes never interleave.
 */
export async function labelLinkedInReplyBatch(opts: {
  classify: LinkedInReplyClassifier;
  stopCadences?: (ledger: Ledger, prospectId: number) => number;
  limit?: number;
  workspace?: string;
  store?: LinkedInInboxStore;
  dryRun?: boolean;
  /** Also list replies whose label failed every retry (a dry run of `--retry-failed`). */
  includeExhausted?: boolean;
  /** Tests: how long one classify call may take; defaults inside the claim. */
  classifyTimeoutMs?: number;
  /**
   * False: store labels only. Copies run in the workspace server alone, so
   * one process writes them: the CLI backfill passes false.
   */
  copy?: boolean;
}): Promise<LinkedInLabelResult> {
  const store = opts.store ?? getLinkedInInboxStore();
  const workspace = opts.workspace ?? currentWorkspaceName();
  const out: LinkedInLabelResult = {
    checked: 0,
    labelled: 0,
    failed: 0,
    skipped: 0,
    cadencesStopped: 0,
    costMicros: 0,
    labels: [],
  };
  // Best effort: a locked database must not throw away the batch's results.
  // The claim lapses either way, so the message is picked up again.
  const recordFailure = (m: LinkedInMessage, accountKey: string, claim: number | null) => {
    try {
      store.recordMessageIntentFailure(accountKey, m.id, Date.now(), claim, m.text ?? "");
    } catch (err) {
      logEvent(
        "linkedin.reply.failure_record_failed",
        { message_120: ((err as Error)?.message ?? "").slice(0, 120) },
        "warn",
      );
    }
  };
  const accountKeys = workspaceLinkedInAccountKeys(store, workspace);
  // Labels stored earlier whose copy or opt-out stop did not finish: a
  // workspace was locked, or the reply was delivered after it was labelled.
  const copy = !opts.dryRun && opts.copy !== false;
  if (copy) {
    try {
      // Removed accounts too: a label stored before removal still applies.
      const owned = store
        .accounts()
        .filter((a) => a.workspace === workspace)
        .map((a) => a.key);
      const retried = store.copyLabels(owned, { stopCadences: opts.stopCadences });
      for (const d of retried.deliveries) out.cadencesStopped += d.cadencesStopped;
      for (const err of retried.errors) logLabelCopyFailed(err);
    } catch (err) {
      logLabelCopyFailed(err);
    }
  }
  const rows = store.unlabelledReplies(accountKeys, {
    limit: opts.limit ?? 25,
    ...(opts.includeExhausted ? { includeExhausted: true } : {}),
  });
  out.checked = rows.length;
  for (const { accountKey, message: m } of rows) {
    const claim = opts.dryRun ? null : store.claimMessageIntent(accountKey, m.id);
    if (!opts.dryRun && claim == null) {
      out.skipped++;
      continue;
    }
    let label: Awaited<ReturnType<LinkedInReplyClassifier>>;
    try {
      const thread = store.threadForConversation(accountKey, m.conversation_id);
      const profile = thread ? store.senderProfile(accountKey, thread.conversation, m) : null;
      label = await withinClaim(
        opts.classify({
          id: `linkedin:${accountKey}:${m.id}`,
          from: [m.sender_name, profile].filter(Boolean).join(" ") || "LinkedIn member",
          subject: "",
          body: m.text ?? "",
          received_at: m.sent_at,
        } as InboxEmail),
        opts.classifyTimeoutMs ?? LABEL_CLASSIFY_TIMEOUT_MS,
      );
    } catch (err) {
      if (!opts.dryRun) recordFailure(m, accountKey, claim);
      out.failed++;
      logEvent(
        "linkedin.reply.triage_failed",
        { message_120: ((err as Error)?.message ?? "").slice(0, 120) },
        "warn",
      );
      continue;
    }
    out.costMicros += label.costMicros ?? 0;
    const shown = { accountKey, messageId: m.id, intent: label.intent, review: label.review };
    if (opts.dryRun) {
      out.labels.push(shown);
      continue;
    }
    let delivered: LinkedInLabelDelivery[] = [];
    try {
      const stored = store.setMessageIntent(accountKey, m.id, label, {
        claim,
        stopCadences: opts.stopCadences,
        text: m.text ?? "",
        copy,
      });
      // The claim lapsed (another caller's label stands), or the message was
      // deleted or edited meanwhile: nothing was stored.
      if (!stored) {
        out.skipped++;
        continue;
      }
      delivered = stored;
    } catch (err) {
      const message_120 = ((err as Error)?.message ?? "").slice(0, 120);
      // The label row itself was not written: a failure, not a label.
      if (!store.messageIntent(accountKey, m.id)?.intent) {
        recordFailure(m, accountKey, claim);
        out.failed++;
        logEvent("linkedin.reply.label_store_failed", { message_120 }, "warn");
        continue;
      }
      // Stored, but the copy failed outside a delivery: the next pass retries it.
      logEvent("linkedin.reply.label_copy_failed", { message_120 }, "warn");
    }
    for (const d of delivered) out.cadencesStopped += d.cadencesStopped;
    out.labels.push(shown);
    out.labelled++;
    logEvent("reply.intent.classified", {
      channel: "linkedin",
      intent: label.intent,
      classifier: label.classifier,
      confidence: label.confidence,
      review: label.review,
      cost_micros: label.costMicros,
      fell_back: label.fellBack ?? false,
      delivered: delivered.length,
    });
  }
  return out;
}

/** Abandon a classify call that outlives its claim: its late result is never stored. */
async function withinClaim<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`classify timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function logLabelCopyFailed(err: unknown) {
  logEvent(
    "linkedin.reply.label_copy_failed",
    { message_120: ((err as Error)?.message ?? "").slice(0, 120) },
    "warn",
  );
}
