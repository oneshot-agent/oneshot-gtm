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
} from "@oneshot-gtm/core";
import type { LinkedInMessage, LinkedInThreadRecord, LinkedInViewer } from "@oneshot-gtm/core";
import type {
  InboxResult,
  ReplyMessage,
  RepliesResult,
  ReplyThread,
} from "@oneshot-gtm/shared-types";
import { backfillStatus } from "../linkedin-backfill.ts";
import { linkedInViewer } from "../members.ts";
import * as inboxApi from "./inbox.ts";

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

interface ThreadContextShared {
  cfg: ReturnType<typeof loadConfig>;
  brief: string | null;
  learning: number;
  avoidTerms: ReturnType<typeof replyAvoidTermsOf>;
  prospects: Map<number, ReturnType<ReturnType<typeof getLedger>["getProspectById"]>>;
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
 * boot). A member's list leaves out other members' LinkedIn accounts, so it
 * does not count.
 */
let collectedAt = 0;
export function repliesCollectedAt(): number {
  return collectedAt;
}

/**
 * Every conversation the request's member may see, saved to the review store
 * first. `viewer` null lists every LinkedIn account's conversations: only the
 * background pre-draft passes it, and it returns nothing to a browser.
 */
export async function collectReplies(
  req: Request,
  viewer: LinkedInViewer | null = linkedInViewer(req),
): Promise<RepliesResult> {
  const inbox: InboxResult =
    Object.hasOwn(inboxApi, "collectInbox") && typeof inboxApi.collectInbox === "function"
      ? await inboxApi.collectInbox()
      : ((await (await inboxApi.listInboxRoute(req)).json()) as InboxResult);
  const workspace = currentWorkspaceName();
  if (demoMode()) {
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
  const ledger = getLedger();
  const review = getReplyReviewStore();
  const incoming = [
    ...emailThreads(inbox, workspace, (email) => ledger.getProspectByEmail(email)?.id ?? null),
    ...linkedInThreads(
      viewer ?? undefined,
      carryOverReplacedChats(replacedLinkedInChats(getLinkedInInboxStore(), viewer ?? undefined)),
    ),
  ];
  // Hoist config, brief, learning guidance version, and prospect lookups out of
  // the per-thread loop, and commit all upserts in a single SQLite transaction.
  const cfg = loadConfig();
  const incomingProspectIds = incoming
    .filter((t) => t.prospectId != null && t.workspace === workspace)
    .map((t) => t.prospectId!);
  const prospects = loadProspectsMap(incomingProspectIds, ledger);
  const sharedCtx: ThreadContextShared = {
    cfg,
    brief: productBriefText(cfg),
    learning: guidanceVersionOrZero(),
    avoidTerms: replyAvoidTermsOf(cfg),
    prospects,
  };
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
  if (!viewer || viewer.onlyUser) collectedAt = Date.now();
  // Retain older unmatched email threads even after they leave the live provider window.
  const matchedInboundIds = new Set(
    incoming
      .filter((t) => t.channel === "email" && t.prospectId != null)
      .flatMap((t) => t.messages.filter((m) => m.direction === "inbound").map((m) => m.id)),
  );
  const retainedEmail = review
    .list(`email:${workspace}`)
    .filter(
      (t) =>
        t.prospectId != null ||
        !t.messages.some((m) => m.direction === "inbound" && matchedInboundIds.has(m.id)),
    );
  const linkedInKeys = incoming.filter((t) => t.channel === "linkedin").map((t) => t.key);
  const linkedInByKey =
    typeof review.getMany === "function"
      ? review.getMany(linkedInKeys)
      : new Map(
          linkedInKeys
            .map((key) => [key, review.get(key)] as const)
            .filter((entry): entry is readonly [string, ReplyThread] => entry[1] != null),
        );
  const threads = [
    ...retainedEmail,
    ...linkedInKeys.map((key) => linkedInByKey.get(key)!).filter(Boolean),
  ];
  // Batch-load any retained email prospect IDs not already in `prospects`.
  const missingIds = threads
    .filter(
      (t) => t.prospectId != null && t.workspace === workspace && !prospects.has(t.prospectId),
    )
    .map((t) => t.prospectId!);
  if (missingIds.length > 0) {
    for (const [id, p] of loadProspectsMap(missingIds, ledger)) {
      prospects.set(id, p);
    }
  }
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
    threads: threads.toSorted((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)),
    accounts,
    mailboxes: inbox.mailboxes ?? [],
    workspace,
    hasMore: inbox.hasMore,
    error: inbox.error,
  };
}
