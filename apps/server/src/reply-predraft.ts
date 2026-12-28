import {
  currentWorkspaceName,
  getLinkedInInboxStore,
  getReplyReviewStore,
  loadConfig,
  logEvent,
} from "@oneshot-gtm/core";
import type { ReplyThread } from "@oneshot-gtm/shared-types";
import { draftReplyOptions, draftsCurrent, draftsReplaceable } from "./api/replies.ts";
import {
  collectReplies,
  repliesCollectedAt,
  sharedThreadContext,
  threadContextVersion,
  type ThreadContextShared,
} from "./api/replies-view.ts";

/**
 * Generating can take over a minute, so conversations that newly need a reply
 * are drafted ahead and saved. One at a time, under the composer's lease: a
 * conversation the founder is drafting is skipped, and a composer opened
 * mid-draft waits for this one. Spend is reserved in `generateReplyOptions`.
 */
export const PREDRAFT_PER_RUN = 3;
/** Only replies this recent: a first run must not draft the whole backlog. */
export const PREDRAFT_MAX_AGE_MS = 14 * 86_400_000;
/** A conversation state tried once waits this long before another try. */
const PREDRAFT_RETRY_MS = 6 * 3_600_000;
/** The store is read again first when nothing listed the conversations for this long. */
const PREDRAFT_REFRESH_MS = 5 * 60_000;

let running = false;
const attempts = new Map<string, { version: string; at: number }>();

/** Clears what a run remembers: tests only. */
export function _resetReplyPredraft() {
  running = false;
  attempts.clear();
}

export function replyPredraftEnabled(cfg: { replyPredraft?: unknown } = loadConfig()): boolean {
  return cfg.replyPredraft !== false;
}

function lastInboundAt(t: ReplyThread): number {
  const m = t.messages.findLast((m) => m.direction === "inbound" && m.human && !m.deleted);
  return m ? Date.parse(m.at) : 0;
}

/**
 * The stored conversation as this workspace drafts it, or null when it is not
 * this workspace's to draft. Email keys are per workspace. A LinkedIn thread
 * is drafted by the workspace it is assigned to; an unassigned one (listed by
 * every workspace) only by the workspace its account belongs to, and only
 * while it has no generated set, so two workspaces never draft over each
 * other's.
 */
export function predraftThread(
  key: string,
  workspace = currentWorkspaceName(),
  shared?: ThreadContextShared,
): ReplyThread {
  const t = getReplyReviewStore().get(key);
  if (!t) throw new Error("Conversation not found");
  if (t.channel === "email") {
    if (t.workspace !== workspace) throw new Error("Another workspace's conversation");
  } else {
    const inbox = getLinkedInInboxStore();
    const owner = inbox.thread(key)?.owner ?? null;
    if ((owner?.workspace ?? null) !== t.workspace || (owner?.prospectId ?? null) !== t.prospectId)
      throw new Error("Conversation assignment changed");
    if (
      t.workspace
        ? t.workspace !== workspace
        : inbox.account(t.accountKey ?? "")?.workspace !== workspace
    )
      throw new Error("Another workspace's conversation");
  }
  return { ...t, contextVersion: threadContextVersion(t, workspace, shared) };
}

/**
 * Still waiting on a reply the founder has not hidden or started sending.
 * Email linked to no prospect is left out: it is drafted when it is opened.
 */
function waiting(t: ReplyThread, now: number): boolean {
  return (
    !(t.channel === "email" && t.prospectId == null) &&
    t.needsReply &&
    t.canGenerate &&
    !t.archivedAt &&
    !t.snoozedUntil &&
    !(t.send && ["pending", "uncertain"].includes(t.send.status)) &&
    now - lastInboundAt(t) <= PREDRAFT_MAX_AGE_MS &&
    !(t.channel === "linkedin" && !t.workspace && t.drafts?.generated)
  );
}

/** The conversation, read again, when it still needs drafting now. */
function predraftable(
  key: string,
  now: number,
  workspace: string,
  shared?: ThreadContextShared,
): ReplyThread | null {
  let t: ReplyThread;
  try {
    t = predraftThread(key, workspace, shared);
  } catch {
    return null;
  }
  const tried = attempts.get(t.key);
  if (tried?.version === t.contextVersion && now - tried.at < PREDRAFT_RETRY_MS) return null;
  return waiting(t, now) && !draftsCurrent(t) && draftsReplaceable(t) ? t : null;
}

/** Conversations to draft now, newest reply first. */
export function predraftCandidates(now = Date.now()): ReplyThread[] {
  const workspace = currentWorkspaceName();
  const review = getReplyReviewStore();
  const recent = { draftableSince: new Date(now - PREDRAFT_MAX_AGE_MS).toISOString() };
  const stored = [`email:${workspace}`, "linkedin"]
    .flatMap((scope) => review.list(scope, now, recent))
    .filter((t) => waiting(t, now));
  const shared = sharedThreadContext(stored, workspace);
  return stored
    .flatMap((t) => predraftable(t.key, now, workspace, shared) ?? [])
    .toSorted((a, b) => lastInboundAt(b) - lastInboundAt(a));
}

export interface PredraftResult {
  drafted: number;
  unsaved: number;
  busy: number;
  failed: number;
}

/**
 * One background run. Returns null when it did not run: switched off, or a
 * run is still going. A failure ends the run (a model outage costs one call,
 * not a batch) and the conversation is not tried again for its state until
 * `PREDRAFT_RETRY_MS` has passed.
 */
export async function predraftReplies(
  opts: { limit?: number; now?: number } = {},
): Promise<PredraftResult | null> {
  if (running || !replyPredraftEnabled()) return null;
  running = true;
  const result: PredraftResult = { drafted: 0, unsaved: 0, busy: 0, failed: 0 };
  try {
    // The dashboard's poll skips unmatched mailbox threads, so this reads them.
    if (Date.now() - repliesCollectedAt() > PREDRAFT_REFRESH_MS) {
      try {
        await collectReplies(new Request("http://localhost/api/replies"), null, "new");
      } catch (e) {
        // What the store already holds can still be drafted.
        logEvent(
          "replies.predraft.refresh_failed",
          { message_120: ((e as Error).message ?? "").slice(0, 120) },
          "warn",
        );
      }
    }
    const review = getReplyReviewStore();
    const workspace = currentWorkspaceName();
    for (const queued of predraftCandidates(opts.now).slice(0, opts.limit ?? PREDRAFT_PER_RUN)) {
      const key = `generate:${queued.key}`;
      const lease = review.claim(key);
      if (!lease) {
        result.busy++;
        continue;
      }
      // An earlier draft in this run took a while: read it again under the lease.
      const t = predraftable(queued.key, opts.now ?? Date.now(), workspace);
      if (!t) {
        review.release(key, lease);
        continue;
      }
      attempts.set(t.key, { version: t.contextVersion, at: Date.now() });
      try {
        const steer = t.drafts?.steer ?? t.email?.thread?.steer ?? "";
        const reread = () => {
          const now = predraftThread(t.key, workspace);
          if (!waiting(now, Date.now())) throw new Error("No longer waiting on a reply");
          return now;
        };
        // A LinkedIn account is private to the member who connected it: a
        // question from it reaches the shared code answers only when they
        // open the conversation themselves.
        const { saved } = await draftReplyOptions(t, steer, reread, {
          captureAsk: t.channel !== "linkedin",
        });
        if (saved) result.drafted++;
        else result.unsaved++;
      } catch (e) {
        result.failed++;
        logEvent(
          "replies.predraft.failed",
          { channel: t.channel, message_120: ((e as Error).message ?? "").slice(0, 120) },
          "warn",
        );
        break;
      } finally {
        review.release(key, lease);
      }
    }
    if (result.drafted + result.unsaved + result.busy + result.failed > 0)
      logEvent("replies.predraft", { ...result });
    return result;
  } finally {
    running = false;
  }
}
