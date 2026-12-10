import {
  acknowledgementReply,
  currentWorkspaceName,
  demoMode,
  getLedger,
  getStoredNewsfeed,
  logEvent,
  newsfeedSeedUrl,
  readPersonHalf,
} from "@oneshot-gtm/core";
import { safePersonNewsfeed } from "@oneshot-gtm/find";
import { storedPostsFromSeeds } from "@oneshot-gtm/plays";
import type { ReplyThread } from "@oneshot-gtm/shared-types";

/**
 * The posts a curious reply option may ask about. They come from the
 * newsfeed capture bought when the prospect was approved, read at any age;
 * a person with no capture at all gets one bought before their first draft.
 */

/** `linkedin.com/in/ACoAA…`: a provider id, not a profile any feed is stored under. */
const PROVIDER_ID_PROFILE = /\/in\/AC[\w-]{20,}\/?$/i;

function prospectOf(t: ReplyThread) {
  return t.prospectId == null || t.workspace !== currentWorkspaceName()
    ? null
    : getLedger().getProspectById(t.prospectId);
}

/** The profile their posts are stored under: the prospect's own URLs first, then the chat's. */
export function replyFeedSeed(t: ReplyThread): string | null {
  const p = prospectOf(t);
  const half = readPersonHalf(p?.dossier_json);
  const person = half && typeof half === "object" ? (half as Record<string, unknown>) : {};
  const feed = person["newsfeed"] as { url?: unknown } | undefined;
  return newsfeedSeedUrl(
    [feed?.url, person["linkedinUrl"], p?.linkedin_url, p?.source_profile_url, t.profileUrl].filter(
      (u) => typeof u === "string" && !PROVIDER_ID_PROFILE.test(u.trim()),
    ),
  );
}

export function storedReplyPosts(
  t: ReplyThread,
  now: Date = new Date(),
): { capturedAt: string; lines: string[] } | null {
  const seed = replyFeedSeed(t);
  return seed ? storedPostsFromSeeds([seed], now) : null;
}

const tried = new Set<string>();

/** Tests only. */
export function _resetReplyFeed() {
  tried.clear();
}

/**
 * Buy one newsfeed read for someone who answered with a pleasantry and has
 * no capture stored at all. Once per person per process; the paid cache
 * keeps the result for every workspace, and its daily spend reservation
 * applies. Never throws: a failed read only means no post to ask about.
 */
export async function ensureReplyFeed(t: ReplyThread): Promise<void> {
  if (demoMode() || t.channel !== "linkedin" || !acknowledgementReply(t.messages, t.intent)) return;
  const seed = replyFeedSeed(t);
  if (!seed || tried.has(seed) || getStoredNewsfeed(seed)) return;
  tried.add(seed);
  const outcome = await safePersonNewsfeed(seed, {
    playName: "reply-options",
    memo: "recent posts, to ask about what they are working on",
    decisionContext: { source: "reply-curious", prospectId: t.prospectId },
  });
  logEvent("replies.curious_feed", {
    status: outcome.status,
    cost_usd: outcome.costUsd,
    ...(outcome.status === "skipped" ? { reason: outcome.reason } : {}),
  });
}
