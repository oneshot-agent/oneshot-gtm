import {
  canonicalXProfileUrl,
  findEmail,
  getLedger,
  personFollowers,
  withPaymentLiability,
  xHandleFrom,
  type ProspectRecord,
} from "@oneshot-gtm/core";
import { completeWithReceipt, loadPrompt } from "@oneshot-gtm/intel";
import { finderChannelList } from "./_channels-context.ts";
import { isDudDomain } from "./_findemail-prescreen.ts";
import {
  NEWSFEED_COST_ESTIMATE_USD,
  safePersonNewsfeed,
  type FinderSpendReservation,
} from "./_newsfeed.ts";
import { dropReason } from "./_x-score.ts";
import type { XUser } from "./_x-types.ts";
import type { FinderResult, RunOpts } from "./_types.ts";

const SOURCE = "audience-influencers";
const PLAY = "influencer";
const CONTEXT = { playName: SOURCE };
const ROUTED_PLAYS = [PLAY, "x-repost-intro", "x-amplify", "x-amplify-dm"];
const DAY = 86_400_000;

export interface AudienceInfluencersOpts extends RunOpts {
  buyers?: { icp?: "pass"; engagedOnly?: boolean; max?: number };
  minBuyers?: number;
  minFollowers?: number;
  maxFollowers?: number;
  spendReservation?: FinderSpendReservation;
}

export interface AudienceInfluencersResult extends FinderResult {
  buyersRead: number;
  accountsCounted: number;
  dropsByReason: Record<string, number>;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(...values: unknown[]): string {
  return values.find((v): v is string => typeof v === "string" && !!v.trim())?.trim() ?? "";
}

function count(...values: unknown[]): number {
  const n = values.find((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  return typeof n === "number" ? n : 0;
}

function buyerHandle(p: ProspectRecord): string | null {
  const source = xHandleFrom(p.source_profile_url);
  if (source) return source.toLowerCase();
  const visit = (value: unknown, key = ""): string | null => {
    if (typeof value === "string") {
      if (/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\//i.test(value)) {
        return xHandleFrom(canonicalXProfileUrl(value))?.toLowerCase() ?? null;
      }
      if (/^(twitter|x)(Url|_url|Handle|_handle)?$/i.test(key)) {
        return xHandleFrom(value)?.toLowerCase() ?? null;
      }
      return null;
    }
    for (const [k, v] of Object.entries(record(value))) {
      // Company and newsfeed text may name other accounts, not this buyer.
      if (["company", "organizations", "product", "bio", "summary", "newsfeed"].includes(k))
        continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          const handle = visit(item, k);
          if (handle) return handle;
        }
      } else {
        const handle = visit(v, k);
        if (handle) return handle;
      }
    }
    return null;
  };
  try {
    return visit(JSON.parse(p.dossier_json ?? "null"));
  } catch {
    return null;
  }
}

function followedUser(raw: unknown): XUser | null {
  const u = record(raw);
  const username = xHandleFrom(
    str(u["username"], u["userName"], u["screen_name"], u["handle"], u["url"]),
  );
  if (!username) return null;
  const profile = record(u["profile_bio"]);
  const entities = record(u["entities"] ?? profile["entities"]);
  const links: string[] = [];
  for (const key of ["url", "description"]) {
    const urls = record(entities[key])["urls"];
    if (Array.isArray(urls))
      for (const link of urls) {
        const expanded = str(record(link)["expanded_url"]);
        if (expanded) links.push(expanded);
      }
  }
  links.push(
    str(u["website"], u["site"], u["bio_link"]),
    str(u["company_domain"], record(u["company"])["domain"]),
  );
  const metrics = record(u["public_metrics"]);
  return {
    id: str(u["id"]),
    username: username.toLowerCase(),
    name: str(u["name"], u["display_name"], username),
    description: str(u["description"], u["bio"], profile["description"]),
    followers: count(u["followers"], u["followers_count"], metrics["followers_count"]),
    following: count(
      u["following"],
      u["friends_count"],
      u["following_count"],
      metrics["following_count"],
    ),
    tweetCount: count(u["statusesCount"], u["statuses_count"], metrics["tweet_count"]),
    createdAt: str(u["createdAt"], u["created_at"]),
    automated: u["isAutomated"] === true || u["automated"] === true,
    protected: u["protected"] === true || u["isProtected"] === true,
    dmOpen: u["canDm"] === true,
    links: links.filter(Boolean),
  };
}

function domainFor(user: XUser): string | undefined {
  const bioLinks = user.description.match(/https?:\/\/[^\s<>]+/g) ?? [];
  for (const link of [...user.links, ...bioLinks]) {
    try {
      const url = new URL(link.includes("://") ? link : `https://${link}`);
      if (
        ["http:", "https:"].includes(url.protocol) &&
        url.hostname.includes(".") &&
        !isDudDomain(url.hostname)
      )
        return url.hostname;
    } catch {
      /* An invalid profile link is not an email domain. */
    }
  }
  return undefined;
}

function option(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function audienceInfluencersMaxCost(value: unknown): number {
  return option(value, 10);
}

export async function runAudienceInfluencersFinder(
  opts: AudienceInfluencersOpts,
): Promise<AudienceInfluencersResult> {
  const ledger = getLedger();
  const limit = Math.floor(option(opts.limit, 25));
  const maxCost = audienceInfluencersMaxCost(opts.maxCostUsd);
  const minBuyers = Math.max(1, Math.floor(option(opts.minBuyers, 3)));
  const minFollowers = option(opts.minFollowers, 5_000);
  const maxFollowers = option(opts.maxFollowers, 150_000);
  const result: AudienceInfluencersResult = {
    source: `find:${SOURCE}`,
    candidates: 0,
    buyersRead: 0,
    accountsCounted: 0,
    droppedIcp: 0,
    droppedDuplicate: 0,
    droppedEnrichment: 0,
    droppedLowSignal: 0,
    enqueued: 0,
    costUsd: 0,
    dropsByReason: {},
  };
  const drop = (reason: string) => {
    result.dropsByReason[reason] = (result.dropsByReason[reason] ?? 0) + 1;
    if (reason === "duplicate") result.droppedDuplicate++;
    else if (reason === "organisation") result.droppedIcp++;
    else if (reason.endsWith("failed") || reason.startsWith("newsfeed")) result.droppedEnrichment++;
    else result.droppedLowSignal!++;
  };
  const runActive = () => {
    if (opts.spendReservation && !opts.spendReservation.isActive()) {
      result.halted = "spend reservation expired";
      return false;
    }
    return true;
  };
  const budget = (estimate: number) => {
    if (!runActive()) return false;
    if (result.costUsd + estimate <= maxCost + 1e-9) return true;
    result.halted = `max-cost cap (${maxCost})`;
    return false;
  };
  const paid = async <T>(
    estimate: number,
    fn: () => Promise<T>,
    cost: (out: T) => number | undefined,
  ) => {
    // Failed calls can still be billed; retain the reservation when no receipt returns.
    result.costUsd += estimate;
    // The run total ends with the run; a purchase with no known outcome must outlive it.
    const out = await withPaymentLiability(estimate, fn);
    result.costUsd += option(cost(out), estimate) - estimate;
    return out;
  };
  // Channels come first: nothing is paid for a contact route the run may not use.
  // The trigger's list, else the workspace's, else email with the X DM fallback.
  const channels = finderChannelList(["email", "x"]);
  const emailOk = channels.includes("email");
  const xOk = channels.includes("x");
  // Listed X before email: every candidate has a handle, so no email lookup.
  const xFirst = xOk && (!emailOk || channels.indexOf("x") < channels.indexOf("email"));
  if (!emailOk && !xOk) {
    result.halted = "no email or x channel";
    return result;
  }
  const handles = new Set(
    ledger
      .listAudienceBuyers(opts.buyers?.engagedOnly === true)
      .map(buyerHandle)
      .filter((h): h is string => !!h),
  );
  const accounts = new Map<string, { user: XUser; buyers: Set<string> }>();
  if (opts.dryRun || limit === 0) return result;
  for (const handle of [...handles].slice(0, Math.floor(option(opts.buyers?.max, 150)))) {
    if (!budget(0.04)) break;
    try {
      const out = await paid(
        0.04,
        () =>
          personFollowers(
            { socialMediaUrl: `https://x.com/${handle}`, type: "following" },
            CONTEXT,
          ),
        (out) => out.result.cost,
      );
      result.buyersRead++;
      for (const raw of out.result.result?.following ?? []) {
        const user = followedUser(raw);
        if (!user) continue;
        const entry = accounts.get(user.username) ?? { user, buyers: new Set<string>() };
        entry.buyers.add(handle);
        accounts.set(user.username, entry);
      }
    } catch {
      drop("following failed");
    }
  }
  result.accountsCounted = result.candidates = accounts.size;
  const ranked = [...accounts.values()].toSorted(
    (a, b) =>
      b.buyers.size - a.buyers.size ||
      b.user.followers - a.user.followers ||
      a.user.username.localeCompare(b.user.username),
  );
  const now = Date.now();
  let selected = 0;
  for (const { user, buyers } of ranked) {
    const handle = user.username;
    const duplicate = () =>
      ROUTED_PLAYS.some((play) =>
        ["x-reposters", SOURCE].some((prefix) =>
          ledger.isQueueDuplicate(play, `${prefix}:${handle}`),
        ),
      );
    const reason = handles.has(handle)
      ? "buyer"
      : buyers.size < minBuyers
        ? "min buyers"
        : duplicate()
          ? "duplicate"
          : user.followers < minFollowers || user.followers > maxFollowers
            ? "follower band"
            : dropReason(user, { seeds: handles, blocked: new Set() }, new Date(now));
    if (reason) {
      drop(reason);
      continue;
    }
    if (selected >= limit) break;
    const bioEmail = emailOk
      ? user.description.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]
      : undefined;
    const domain = emailOk && !xFirst && !bioEmail ? domainFor(user) : undefined;
    // Without X, a candidate with no bio email and no domain to look one up on
    // has no route: drop it before any paid call.
    if (!xOk && !bioEmail && !domain) {
      drop("no email route");
      continue;
    }
    if (!budget(0.002)) break;
    try {
      const answer = await paid(
        0.002,
        () =>
          completeWithReceipt(
            {
              messages: [
                { role: "system", content: loadPrompt("audience-influencer-person") },
                {
                  role: "user",
                  content: JSON.stringify({ name: user.name, bio: user.description }),
                },
              ],
              temperature: 0,
              maxTokens: 10,
            },
            { ...CONTEXT, memo: "classify influencer account", estimatedCostUsd: 0.002 },
          ),
        (out) => out.costUsd ?? undefined,
      );
      const verdict = answer.content.trim().toUpperCase();
      if (verdict === "YES") {
        drop("organisation");
        continue;
      }
      if (verdict !== "NO") {
        drop("classification failed");
        continue;
      }
    } catch {
      drop("classification failed");
      continue;
    }
    selected++;
    if (!budget(NEWSFEED_COST_ESTIMATE_USD)) break;
    const feed = await safePersonNewsfeed(`https://x.com/${handle}`, CONTEXT, {
      remainingUsd: maxCost - result.costUsd,
      // A direct run has no reservation to cover a read that fails or outlives it.
      liability: true,
      ...(opts.spendReservation ? { reservation: opts.spendReservation } : {}),
    });
    if (feed.status === "skipped") {
      drop(`newsfeed ${feed.reason}`);
      if (feed.reason === "no-profile") continue;
      // The breaker, the daily ceiling and the cost cap hold for every later candidate.
      result.halted ??= `newsfeed ${feed.reason}`;
      break;
    }
    // A failed call may still be billed: keep the estimate, as for other paid calls.
    result.costUsd += feed.status === "failed" ? NEWSFEED_COST_ESTIMATE_USD : feed.costUsd;
    if (feed.status === "failed") {
      drop("newsfeed failed");
      continue;
    }
    const recent = feed.feed.posts.filter((p) => {
      const at = Date.parse(p.postedAt ?? "");
      return (
        !p.isRepost && p.content?.trim() && Number.isFinite(at) && at >= now - 60 * DAY && at <= now
      );
    });
    if (!recent.length) {
      drop("inactive");
      continue;
    }
    const recentPosts = recent
      .toSorted((a, b) => Date.parse(b.postedAt!) - Date.parse(a.postedAt!))
      .slice(0, 5)
      .map((p) => `${new Date(p.postedAt!).toISOString().slice(0, 10)}: ${p.content}`);
    let email = bioEmail;
    let lookupFailed = false;
    if (!email && domain) {
      if (!budget(0.005)) break;
      try {
        const found = await paid(
          0.005,
          () => findEmail({ fullName: user.name, companyDomain: domain }, CONTEXT),
          (out) => out.result.cost,
        );
        email = found.result.email?.trim() || undefined;
      } catch {
        lookupFailed = true;
      }
    }
    const channel = email && !xFirst ? "email" : xOk ? "x" : null;
    // A failed lookup only drops the candidate when X cannot carry it instead.
    if (!channel) {
      drop(lookupFailed ? "email lookup failed" : "no email found");
      continue;
    }
    if (!runActive()) break;
    // One write lock over the recheck and the insert: x-reposters in another
    // process cannot queue this handle between them.
    const id = ledger.inTransaction(() =>
      duplicate()
        ? null
        : ledger.enqueueTarget({
            playName: PLAY,
            source: `find:${SOURCE}`,
            dedupeKey: `${SOURCE}:${handle}`,
            channel,
            payload: {
              name: user.name,
              handle,
              twitterUrl: `https://x.com/${handle}`,
              buyers: buyers.size,
              followers: user.followers,
              recentPosts,
              ...(channel === "email" ? { email } : {}),
            },
          }),
    );
    if (id !== null) result.enqueued++;
    else drop("duplicate");
  }
  return result;
}
