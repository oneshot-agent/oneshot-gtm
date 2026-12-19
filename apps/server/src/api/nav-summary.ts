import {
  callsOf,
  currentWorkspaceName,
  demoMode,
  getLedger,
  getLinkedInInboxStore,
  getReplyReviewStore,
  loadConfig,
  mailboxHealth,
} from "@oneshot-gtm/core";
import type { NavSummary, ReplyThread } from "@oneshot-gtm/shared-types";
import { linkedInViewer } from "../members.ts";
import { jsonResponse } from "../server.ts";
import { noOfferPlayNames } from "./queue.ts";

/**
 * Matches `replyNeedsAttention` (`apps/web/src/lib/replies.ts`): an unarchived,
 * unsnoozed thread waiting for a reply or carrying a `commits-terms` draft flag.
 */
function threadNeedsAttention(t: ReplyThread, now: number): boolean {
  if (t.archivedAt) return false;
  if (t.snoozedUntil && Date.parse(t.snoozedUntil) > now) return false;
  return Boolean(t.needsReply || t.drafts?.flags[t.drafts.selected]?.includes("commits-terms"));
}

/**
 * GET /api/nav-summary — fast local-SQLite-only summary for the sidebar alert
 * dots and conditional Calls nav item. Makes zero outbound network calls and
 * never opens sibling workspaces' databases.
 */
export function navSummaryRoute(req: Request): Response {
  const cfg = loadConfig();
  const callsEnabled = callsOf(cfg).enabled === true;

  let queuePendingReview = 0;
  let meetingsAwaitingOutcome = 0;
  let missingMailboxCredentials = 0;
  try {
    const ledger = getLedger();
    const pending = ledger.countQueue({ status: "pending" });
    if (pending > 0) {
      const noOffer = ledger.countPendingOfferSkips(noOfferPlayNames());
      queuePendingReview = Math.max(0, pending - Math.min(pending, Math.max(0, noOffer)));
    }
    if (!demoMode() && cfg.calendarIdentityId) {
      meetingsAwaitingOutcome = ledger.listPendingOutcomeMeetings().length;
    }
    missingMailboxCredentials = mailboxHealth().filter(
      (health) => health.status === "credentials_missing",
    ).length;
  } catch {
    // Degrade gracefully if ledger isn't initialized yet.
  }

  let inboxNeedsAttention = false;
  if (!demoMode()) {
    try {
      const now = Date.now();
      const workspace = currentWorkspaceName();
      const review = getReplyReviewStore();
      const emailThreads = review.list(`email:${workspace}`, now);
      if (emailThreads.some((t) => threadNeedsAttention(t, now))) {
        inboxNeedsAttention = true;
      } else {
        const viewer = linkedInViewer(req);
        const store = getLinkedInInboxStore();
        const visibleAccounts = new Set(store.accounts(viewer).map((a) => a.key));
        if (visibleAccounts.size > 0) {
          const linkedInThreads = review.list("linkedin", now);
          inboxNeedsAttention = linkedInThreads.some(
            (t) =>
              (!t.workspace || t.workspace === workspace) &&
              (!t.accountKey || visibleAccounts.has(t.accountKey)) &&
              threadNeedsAttention(t, now),
          );
        }
      }
    } catch {
      // Reply review store absent or unreadable: keep false.
    }
  }

  const body: NavSummary = {
    queuePendingReview,
    inboxNeedsAttention,
    ...(missingMailboxCredentials ? { missingMailboxCredentials } : {}),
    meetingsAwaitingOutcome,
    callsEnabled,
  };
  return jsonResponse(body, 200, req);
}
