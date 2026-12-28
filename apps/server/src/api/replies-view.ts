import {
  acknowledgementReply,
  classifyReply,
  demoMode,
  demoFixture,
  currentWorkspaceName,
  getLedger,
  getLinkedInInboxStore,
  getReplyReviewStore,
  isHumanLinkedInReply,
  loadConfig,
  linkedInMatches,
  replyAvoidTermsOf,
  replyContextVersion,
  productBriefText,
  replacedLinkedInChats,
  sameLinkedInMessageCopy,
  carryReplacedLinkedInAttendees,
  logEvent,
  syncSmartleadMailboxes,
  withDeadline,
} from "@oneshot-gtm/core";
import type {
  LinkedInMessage,
  LinkedInThreadRecord,
  LinkedInViewer,
  MailboxThreadScope,
} from "@oneshot-gtm/core";
import type {
  InboxResult,
  ReplyMessage,
  RepliesResult,
  ReplyThread,
  UnmatchedRepliesResult,
} from "@oneshot-gtm/shared-types";
import { backfillStatus } from "../linkedin-backfill.ts";
import { linkedInViewer } from "../members.ts";
import * as inboxApi from "./inbox.ts";
import { mailboxInboxView } from "./mailboxes.ts";

import { emailThreads } from "@oneshot-gtm/shared-types";

/**
 * A removed connection's chat that a live connection of the same member also
 * holds is listed once, as the live copy. Nothing is deleted: the live copy
 * takes the removed copy's owner, participants and review state where it has
 * none of its own.
 */
export function carryOverReplacedChats(
  replaced: Map<string, LinkedInThreadRecord>,
): ReadonlySet<string> {
  const store = getLinkedInInboxStore();
  const review = getReplyReviewStore();
  for (const [oldKey, current] of replaced) {
    const old = store.thread(oldKey);
    const owner = old?.owner;
    if (owner && !current.owner) store.carryOwner(current.key, owner);
    carryReplacedLinkedInAttendees(store, oldKey, current);
    const liveOwner = store.thread(current.key)?.owner;
    // Drafts and archive decisions made for one workspace's prospect stay there.
    if (!old || (owner && liveOwner && owner.workspace !== liveOwner.workspace)) continue;
    // A carried archive covers only the live copies of replies it covered on the removed copy.
    review.carryOver(oldKey, current.key, () => {
      const held = store
        .messages(old.accountKey, old.conversation.id)
        .filter((h) => h.direction === "inbound");
      return store
        .messages(current.accountKey, current.conversation.id)
        .filter(
          (m) =>
            m.direction === "inbound" &&
            !m.deleted &&
            classifyReply({ subject: "", body: m.text ?? "" }) === "human",
        )
        .map((m) => {
          const i = held.findIndex((h) => sameLinkedInMessageCopy(h, m));
          return { id: m.id, at: m.sent_at, heldId: i < 0 ? null : held.splice(i, 1)[0]!.id };
        });
    });
  }
  return new Set(replaced.keys());
}

/**
 * The LinkedIn conversations this workspace lists. With a viewer, only those
 * on accounts that member connected, matched to a prospect or not: every
 * route passes one. `hidden` are removed copies listed through a live copy.
 */
export function linkedInThreads(
  viewer?: LinkedInViewer,
  hidden: ReadonlySet<string> = new Set(),
): ReplyThread[] {
  const store = getLinkedInInboxStore();
  const workspace = currentWorkspaceName();
  // Index matches by profile key once: O(T + P) instead of O(T × P).
  const matchesByProfile = new Map<string, ReturnType<typeof linkedInMatches>>();
  for (const m of linkedInMatches()) {
    const bucket = matchesByProfile.get(m.profile);
    if (bucket) bucket.push(m);
    else matchesByProfile.set(m.profile, [m]);
  }
  const accountByKey = new Map(store.accounts(viewer).map((a) => [a.key, a]));
  const rawThreads = store
    .threads(undefined, viewer)
    .filter((t) => !hidden.has(t.key) && (!t.owner || t.owner.workspace === workspace));
  // Batch-load owned prospect records once instead of N+1 getProspectById calls.
  const ownedIds = rawThreads
    .map((t) => t.owner?.prospectId)
    .filter((id): id is number => id != null);
  const ownedProspects = loadProspectsMap(ownedIds);

  return rawThreads.flatMap((t) => {
    const a = accountByKey.get(t.accountKey);
    if (!a) return [];
    const c = t.conversation;
    const rawMessages = store.messages(a.key, c.id, viewer);
    const sender = rawMessages.findLast((m) => m.direction === "inbound" && !m.deleted);
    const profile = sender ? store.senderProfile(a.key, c, sender) : null;
    const found = profile ? (matchesByProfile.get(profile) ?? []) : [];
    const matchStatus = t.owner
      ? ("matched" as const)
      : !profile
        ? ("missing_identity" as const)
        : found.length
          ? ("ambiguous" as const)
          : ("no_prospect" as const);
    const history: ReplyMessage[] = rawMessages.map((m) => ({
      id: m.id,
      direction: m.direction,
      body: m.text ?? "",
      at: m.sent_at,
      human:
        m.direction === "outbound" ||
        classifyReply({ subject: "", body: m.text ?? "" }) === "human",
      attachment: m.attachments.length > 0,
      deleted: m.deleted,
    }));
    const latest = history.findLast((m) => m.direction === "inbound" && !m.deleted);
    if (!latest) return [];
    // The label of the newest human reply only, as email reads its latest
    // reply. An older label never stands in for an unlabelled newer reply:
    // reply options take it as the intent of the message they answer.
    // Only human inbound messages are ever labelled.
    const labels = store.conversationIntents(a.key, c.id);
    const newestHuman = rawMessages.findLast(isHumanLinkedInReply);
    const label = (newestHuman && labels.get(newestHuman.id)) ?? null;
    const peers = c.attendees.filter((p) => !p.is_self);
    const peer = peers[0];
    const named = peer?.name || sender?.sender_name || c.name || null;
    const onePerson = c.type !== 1 && peers.length <= 1;
    // Participants not synced yet: who the one person writing here was identified as.
    const writer = !named && onePerson ? soleSender(rawMessages) : null;
    const identified = writer ? store.identity(a.key, writer) : null;
    // A send's inference names the prospect the chat is owned for: the owner below says that.
    const identifiedName =
      (identified && !identified.failure && !identified.fromSend && identified.name) || null;
    // The prospect the chat belongs to, for a name or company LinkedIn has not given.
    const prospect =
      t.owner && onePerson && (!(named || identifiedName) || !peer?.occupation)
        ? (ownedProspects.get(t.owner.prospectId) ?? null)
        : null;
    const currentConnection = !a.previousAccountIds?.length || t.sourceAccountId === a.account.id;
    const connectionAvailable =
      !a.removedAt &&
      a.account.status === "connected" &&
      a.sync?.sync_state !== "reconnect_required" &&
      a.account.allowed_actions.includes("reply");
    const canSend = connectionAvailable && currentConnection && !c.read_only;
    // LinkedIn marks a group chat `type: 1` (even when only one other member
    // is left). Some direct chats sync with no type at all; with exactly one
    // other attendee those are one-to-one too, not groups.
    const oneToOne = c.attendees_synced && (c.type === 0 || c.type == null) && peers.length === 1;
    const canGenerate =
      !a.removedAt && currentConnection && oneToOne && !!latest.body.trim() && latest.human;
    const linkedinConnectionState = !connectionAvailable
      ? ("unavailable" as const)
      : !currentConnection
        ? ("restoring" as const)
        : ("connected" as const);
    const reason = !connectionAvailable
      ? a.removedAt
        ? "This connection was removed. Imported messages remain saved."
        : "Connect an account with reply permission to send."
      : !currentConnection
        ? "LinkedIn is connected. This saved conversation is waiting to be restored through the new connection before you can send. Check the history import under Connections."
        : c.read_only
          ? "This conversation is read-only on LinkedIn."
          : !oneToOne
            ? c.attendees_synced
              ? "Review this group conversation and write a reply manually."
              : "Participant details are incomplete. Review the conversation and write a reply manually."
            : !latest.body.trim()
              ? "This message has no text. Review it on LinkedIn before replying."
              : undefined;
    return [
      {
        key: t.key,
        channel: "linkedin" as const,
        name: named || identifiedName || prospect?.name || "LinkedIn conversation",
        company: peer?.occupation || prospect?.company || null,
        subject: c.subject ?? "LinkedIn conversation",
        address: peer?.profile_url ?? "",
        workspace: t.owner?.workspace ?? null,
        prospectId: t.owner?.prospectId ?? null,
        messages: history,
        lastActivityAt: history.at(-1)?.at ?? c.last_message_at,
        archivedAt: null,
        snoozedUntil: null,
        needsReply: history.findLast((m) => m.human && !m.deleted)?.direction === "inbound",
        canSend,
        linkedinConnectionState,
        canGenerate,
        intent: label?.intent ?? null,
        intentReview: label?.review ?? false,
        // The LinkedIn account is shared by every workspace: an unassigned
        // conversation drafts as the workspace it is opened in, with no
        // prospect research behind it. Say so wherever its drafts show.
        ...(t.owner || !canGenerate
          ? {}
          : {
              draftingWarning: `Not assigned to a prospect. Drafts use the ${workspace} workspace's product, brief and voice, with no prospect research. If this person is a prospect, assign them under "Contact details & assignment".`,
            }),
        unavailableReason: reason,
        contextVersion: "",
        drafts: null,
        send: null,
        accountKey: a.key,
        conversationId: c.id,
        profileUrl: profile ? `https://${profile}` : peer?.profile_url,
        matchStatus,
      },
    ];
  });
}

/** The provider id of the one person every inbound message came from, if there is one. */
function soleSender(messages: LinkedInMessage[]): string | null {
  const senders = new Set(
    messages.filter((m) => m.direction === "inbound").map((m) => m.sender_provider_id),
  );
  const [only] = senders;
  return senders.size === 1 && only ? only : null;
}

/**
 * What a thread's drafts were written against, for the workspace handling the
 * request. Unassigned LinkedIn conversations are listed by every workspace
 * and saved to one shared store, so the stored value is whichever workspace
 * listed last: always recompute it here instead of trusting the store.
 */
function loadProspectsMap(
  ids: readonly number[],
  ledger: ReturnType<typeof getLedger> = getLedger(),
): Map<number, ReturnType<ReturnType<typeof getLedger>["getProspectById"]>> {
  const out = new Map<number, ReturnType<ReturnType<typeof getLedger>["getProspectById"]>>();
  if (ids.length === 0) return out;
  if (typeof ledger.listProspectsByIds === "function") {
    for (const [id, p] of ledger.listProspectsByIds([...ids])) out.set(id, p);
  } else {
    for (const id of new Set(ids)) {
      const p = ledger.getProspectById(id);
      if (p) out.set(id, p);
    }
  }
  return out;
}

/** What every thread's version reads alike, loaded once for a batch. */
export interface ThreadContextShared {
  cfg: ReturnType<typeof loadConfig>;
  brief: string | null;
  learning: number;
  avoidTerms: ReturnType<typeof replyAvoidTermsOf>;
  prospects: Map<number, ReturnType<ReturnType<typeof getLedger>["getProspectById"]>>;
}

export function sharedThreadContext(
  threads: readonly ReplyThread[],
  workspace: string,
): ThreadContextShared {
  const cfg = loadConfig();
  return {
    cfg,
    brief: productBriefText(cfg),
    learning: guidanceVersionOrZero(),
    avoidTerms: replyAvoidTermsOf(cfg),
    prospects: loadProspectsMap(
      threads
        .filter((t) => t.prospectId != null && t.workspace === workspace)
        .map((t) => t.prospectId!),
    ),
  };
}

export function threadContextVersion(
  t: ReplyThread,
  workspace: string = currentWorkspaceName(),
  shared?: ThreadContextShared,
): string {
  const cfg = shared ? shared.cfg : loadConfig();
  const prospect =
    t.prospectId != null && t.workspace === workspace
      ? shared
        ? (shared.prospects.get(t.prospectId) ?? null)
        : getLedger().getProspectById(t.prospectId)
      : null;
  return replyContextVersion({
    messages: t.messages.map((m) => [m.id, m.direction, m.body, m.deleted]),
    // Unassigned LinkedIn drafts as the viewing workspace: a draft made in
    // another workspace is for another product, so it must read as stale here.
    workspace: t.workspace ?? (t.channel === "linkedin" ? workspace : null),
    prospect: t.prospectId,
    // The composed brief: approving a code answer makes cached drafts stale.
    brief: shared ? shared.brief : productBriefText(cfg),
    voice: cfg.founderVoice,
    productOneLiner: cfg.productOneLiner ?? "",
    founderCalendarUrl:
      (cfg as unknown as { founderCalendarUrl?: string }).founderCalendarUrl ?? "",
    dossier: prospect?.dossier_json,
    angle: prospect?.angle_json,
    // Approved guidance moved: a cached generation no longer reflects it (#813).
    learning: shared ? shared.learning : guidanceVersionOrZero(),
    // The options read the classified intent: a relabel makes them stale.
    intent: t.intent ?? null,
    avoidTerms: shared ? shared.avoidTerms : replyAvoidTermsOf(cfg),
    // 2: options see the offer and intent and can take the scope move.
    prompt: 2,
    // Set only for a pleasantry, so only those drafts go stale and are drafted again.
    curious: t.channel === "linkedin" && acknowledgementReply(t.messages, t.intent) ? 1 : undefined,
  });
}

/** The ledger's guidance version; 0 when a ledger double has no learning store. */
function guidanceVersionOrZero(): number {
  try {
    return getLedger().learning.guidanceVersion();
  } catch {
    return 0;
  }
}

/**
 * When every conversation was last read into the review store (0: not since
 * boot). A member's list leaves out other members' LinkedIn accounts, and the
 * default list leaves out unmatched mailbox threads, so neither counts.
 */
let collectedAt = 0;
export function repliesCollectedAt(): number {
  return collectedAt;
}

/**
 * When each mailbox store was last read into the review store. Kept in memory:
 * the two are separate databases, so after a restart (a restored ledger, say)
 * the first read must go through every thread again.
 */
const mailboxReadAt = new WeakMap<object, string>();
/** Another process can stamp a message before its write lands: read that much again. */
const MAILBOX_READ_OVERLAP_MS = 86_400_000;

/**
 * The mailbox threads that changed since they were last all read into the
 * review store. Everything the first time after a start.
 */
function newMailboxThreads(): MailboxThreadScope {
  const store = getLedger().mailboxes;
  const at = store && mailboxReadAt.get(store);
  return at
    ? { storedSince: new Date(Date.parse(at) - MAILBOX_READ_OVERLAP_MS).toISOString() }
    : "all";
}

/** The email conversations behind `scope`, read from the mailboxes and the ledger. */
async function readInbox(
  req: Request,
  scope: MailboxThreadScope,
  live: inboxApi.LiveInboxMode,
): Promise<InboxResult> {
  return Object.hasOwn(inboxApi, "collectInbox") && typeof inboxApi.collectInbox === "function"
    ? await inboxApi.collectInbox(scope, live)
    : ((await (await inboxApi.listInboxRoute(req)).json()) as InboxResult);
}

/** Save freshly read conversations, with the version their drafts are checked against. */
function saveThreads(incoming: ReplyThread[], workspace: string): ThreadContextShared["prospects"] {
  const review = getReplyReviewStore();
  const sharedCtx = sharedThreadContext(incoming, workspace);
  const toUpsert: Array<{ scope: string; thread: ReplyThread }> = [];
  for (const t of incoming) {
    t.contextVersion = threadContextVersion(t, workspace, sharedCtx);
    toUpsert.push({ scope: t.channel === "email" ? `email:${workspace}` : "linkedin", thread: t });
  }
  if (typeof review.upsertMany === "function") {
    review.upsertMany(toUpsert);
  } else {
    for (const item of toUpsert) review.upsert(item.scope, item.thread);
  }
  return sharedCtx.prospects;
}

/** Name the prospect a listed conversation belongs to, from its current record. */
function applyProspects(
  threads: ReplyThread[],
  workspace: string,
  prospects: ThreadContextShared["prospects"],
): void {
  // Batch-load any retained email prospect IDs not already in `prospects`.
  const missingIds = threads
    .filter(
      (t) => t.prospectId != null && t.workspace === workspace && !prospects.has(t.prospectId),
    )
    .map((t) => t.prospectId!);
  for (const [id, p] of loadProspectsMap(missingIds)) prospects.set(id, p);
  for (const t of threads) {
    // Resolve saved conversations against this workspace only, including records
    // outside the live provider window and fields cleared since the last sync.
    const prospect =
      t.prospectId != null && t.workspace === workspace
        ? (prospects.get(t.prospectId) ?? null)
        : null;
    t.matchedProspect = prospect
      ? { id: prospect.id, name: prospect.name ?? null, email: prospect.email ?? null }
      : null;
    if (t.channel === "email" && prospect) {
      t.name = prospect.name || t.name;
      t.company = prospect.company;
      t.profileUrl = prospect.linkedin_url ?? null;
    } else {
      t.profileUrl = t.profileUrl || prospect?.linkedin_url || null;
    }
  }
}

/** `t` with its prospect's current name, company and profile. */
export function withProspect(t: ReplyThread): ReplyThread {
  applyProspects([t], currentWorkspaceName(), new Map());
  return t;
}

const newestFirst = (threads: ReplyThread[]): ReplyThread[] =>
  threads.toSorted((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));

/** Longer than any list preview, with the quoted mail below it cut off. */
const SUMMARY_BODY_CHARS = 300;

/** Enough to show that a draft exists. */
const mark = (text: string) => (text.trim() ? "…" : "");

/** What the list shows of a conversation: `replyThreadRoute` returns the rest. */
function summarize(t: ReplyThread): ReplyThread {
  const last = t.messages.findLast((m) => !m.deleted) ?? t.messages.at(-1);
  const {
    email: _email,
    contextVersion: _version,
    matchedProspect: _prospect,
    mailboxThreadKey: _mailbox,
    ...rest
  } = t;
  return {
    ...rest,
    summary: true,
    contextVersion: "",
    messages: last ? [{ ...last, body: last.body.slice(0, SUMMARY_BODY_CHARS) }] : [],
    drafts: t.drafts && {
      ...t.drafts,
      read: "",
      steer: "",
      moves: {},
      originals: { direct: "", technical: "", warm: "" },
      edits: {
        direct: mark(t.drafts.edits.direct),
        technical: mark(t.drafts.edits.technical),
        warm: mark(t.drafts.edits.warm),
      },
    },
  };
}

/**
 * Email no prospect is matched to, as summaries. A sending mailbox holds tens
 * of thousands of these, so the default list leaves them out and this one
 * sends only what a list row shows.
 */
export async function collectUnmatchedReplies(
  req: Request,
  live: inboxApi.LiveInboxMode = "wait",
): Promise<UnmatchedRepliesResult> {
  // A demo's default list already holds every conversation.
  if (demoMode()) return { threads: [] };
  const workspace = currentWorkspaceName();
  const { inbox, incoming } = await collectEmail(req, workspace, "new", live);
  const matchedInboundIds = new Set(
    incoming
      .filter((t) => t.prospectId != null)
      .flatMap((t) => t.messages.filter((m) => m.direction === "inbound").map((m) => m.id)),
  );
  // An unmatched thread stays listed after it leaves the live provider window,
  // unless the same reply is now in a matched one.
  const threads = getReplyReviewStore()
    .list(`email:${workspace}`, Date.now(), { matched: false })
    .filter(
      (t) =>
        t.prospectId == null &&
        !t.messages.some((m) => m.direction === "inbound" && matchedInboundIds.has(m.id)),
    );
  applyProspects(threads, workspace, new Map());
  return { threads: newestFirst(threads).map(summarize), refreshing: inbox.refreshing };
}

/**
 * Read the email conversations and save them. Mailbox threads matched to a
 * prospect are always read; `mailbox` adds the ones named, or with "new" every
 * one that changed since they were last all read.
 */
async function collectEmail(
  req: Request,
  workspace: string,
  mailbox: string[] | "new",
  live: inboxApi.LiveInboxMode,
) {
  const startedAt = new Date().toISOString();
  const inbox = await readInbox(
    req,
    mailbox === "new" ? newMailboxThreads() : { keys: mailbox },
    live,
  );
  const ledger = getLedger();
  const incoming = emailThreads(
    inbox,
    workspace,
    (email) => ledger.getProspectByEmail(email)?.id ?? null,
  );
  const prospects = saveThreads(incoming, workspace);
  if (mailbox === "new" && ledger.mailboxes) mailboxReadAt.set(ledger.mailboxes, startedAt);
  return { inbox, incoming, prospects };
}

const THREAD_SYNC_TIMEOUT_MS = 15_000;

/**
 * Save the current state of one mailbox thread. Its mailbox is synced first:
 * the page drafts from what this saves.
 */
export async function refreshMailboxThread(threadKey: string): Promise<void> {
  if (demoMode()) return;
  const identityId = getLedger().mailboxes.thread(threadKey).at(-1)?.identityId;
  if (identityId) {
    try {
      const sync = syncSmartleadMailboxes(false, [identityId]);
      await withDeadline(sync, THREAD_SYNC_TIMEOUT_MS, `mailbox '${identityId}'`);
    } catch (e) {
      const message_120 = ((e as Error).message ?? "").slice(0, 120);
      logEvent("replies.thread_sync_failed", { message_120 }, "warn");
    }
  }
  const workspace = currentWorkspaceName();
  const { mailboxThreads } = mailboxInboxView({ only: threadKey });
  saveThreads(
    emailThreads({ replies: [], conversations: [], hasMore: false, mailboxThreads }, workspace),
    workspace,
  );
}

/**
 * Every conversation with a prospect and every LinkedIn one the request's
 * member may see, saved to the review store first. Email from anyone else is
 * `collectUnmatchedReplies`. `viewer` null lists every LinkedIn account's
 * conversations: only the background pre-draft passes it, and it returns
 * nothing to a browser. `mailbox` is as for `collectEmail`, `live` as for
 * `collectInbox`.
 */
export async function collectReplies(
  req: Request,
  viewer: LinkedInViewer | null = linkedInViewer(req),
  mailbox: string[] | "new" = [],
  live: inboxApi.LiveInboxMode = "wait",
): Promise<RepliesResult> {
  const workspace = currentWorkspaceName();
  if (demoMode()) {
    const inbox = await readInbox(req, "all", live);
    const linkedin =
      demoFixture<Pick<RepliesResult, "threads" | "accounts">>("linkedin-replies.json");
    return {
      threads: [...emailThreads(inbox, workspace), ...(linkedin?.threads ?? [])].toSorted((a, b) =>
        b.lastActivityAt.localeCompare(a.lastActivityAt),
      ),
      accounts: linkedin?.accounts ?? [],
      mailboxes: inbox.mailboxes ?? [],
      workspace,
      hasMore: inbox.hasMore,
      error: inbox.error,
    };
  }
  const { inbox, prospects } = await collectEmail(req, workspace, mailbox, live);
  const review = getReplyReviewStore();
  const linkedIn = linkedInThreads(
    viewer ?? undefined,
    carryOverReplacedChats(replacedLinkedInChats(getLinkedInInboxStore(), viewer ?? undefined)),
  );
  for (const [id, p] of saveThreads(linkedIn, workspace)) prospects.set(id, p);
  if (mailbox === "new" && (!viewer || viewer.onlyUser)) collectedAt = Date.now();
  const matchedEmail = review
    .list(`email:${workspace}`, Date.now(), { matched: true })
    .filter((t) => t.prospectId != null);
  const linkedInKeys = linkedIn.map((t) => t.key);
  const linkedInByKey =
    typeof review.getMany === "function"
      ? review.getMany(linkedInKeys)
      : new Map(
          linkedInKeys
            .map((key) => [key, review.get(key)] as const)
            .filter((entry): entry is readonly [string, ReplyThread] => entry[1] != null),
        );
  const threads = [
    ...matchedEmail,
    ...linkedInKeys.map((key) => linkedInByKey.get(key)!).filter(Boolean),
  ];
  applyProspects(threads, workspace, prospects);
  // Every member sees which accounts are connected and whether they work:
  // a workspace may send from any of them. Import detail and provider errors
  // go to the member who connected the account, like its messages.
  const store = getLinkedInInboxStore();
  const accounts = store
    .accounts()
    .filter((a) => !a.removedAt)
    .map((a) => {
      const mine = store.visibleTo(a.key, viewer ?? undefined);
      return {
        key: a.key,
        id: a.account.id,
        name: a.account.display_name ?? "LinkedIn",
        workspace: a.workspace,
        status: a.account.status,
        syncState: a.sync?.sync_state ?? "never_synced",
        complete:
          !!a.sync?.coverage.complete &&
          ["active", "archived", "messages"].every(
            (r) => store.progress<{ complete?: boolean }>(`${a.key}:${r}`)?.complete,
          ),
        lastCheckedAt: a.checkedAt,
        error: mine ? a.error : null,
        canReply: a.account.allowed_actions.includes("reply"),
        canResolve: a.account.allowed_actions.includes("view_profile"),
        canInvite: a.account.allowed_actions.includes("invite"),
        permissionUpgradeError: mine ? a.permissionUpgradeError : undefined,
        backfill: mine ? backfillStatus(a.key) : null,
        ownerMember: a.ownerMember || null,
        mine,
      };
    });
  return {
    threads: newestFirst(threads),
    accounts,
    mailboxes: inbox.mailboxes ?? [],
    workspace,
    hasMore: inbox.hasMore,
    error: inbox.error,
    refreshing: inbox.refreshing,
  };
}
