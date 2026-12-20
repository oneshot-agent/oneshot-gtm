/**
 * xdataapi.io engine. A read-only X data API billed per record returned
 * (1 credit per tweet, 0.5 per retweeter profile), with one key in
 * `XDATAAPI_KEY`. Like twitterapi.io it is a third-party provider, not the X
 * API, so the first-party engine stays the default.
 *
 * Quotes share the provider's search limit (9 calls a minute on a paid key,
 * 6 a minute and 5 an hour before the first pack). A 429 or 503 with a short
 * `retry-after` is waited out; a long one stops the run and keeps the harvest.
 */

import { CostMeter, SpendExceeded } from "./_x-cost.ts";
import {
  BudgetExhausted,
  usableTweets,
  type FetchLike,
  type HarvestEngine,
  type HarvestKnobs,
} from "./_x-engine.ts";
import type { SeedTweet, XUser } from "./_x-types.ts";

const BASE = "https://api.xdataapi.io";

/** Longest `retry-after` worth sleeping through instead of stopping the run. */
const MAX_WAIT_S = 60;

/** Posts asked for per seed timeline: the most the spend check reserves. */
const TIMELINE_COUNT = 20;

/**
 * The API has no DM or bot flag, so `dmOpen` is unknown (left unset: the
 * draft defaults to a reply under their repost, and the queue does not say
 * their DMs are closed) and `automated` is left to the tweets/day guess.
 * `url` is the profile's website, already expanded; links inside the bio text
 * come back as t.co and are not used.
 */
export function mapXDataApiUser(u: any): XUser {
  const links = u.url ? [String(u.url)] : [];
  return {
    id: String(u.id ?? ""),
    username: u.handle ?? "",
    name: u.name ?? u.handle ?? "",
    description: (u.bio ?? "").trim(),
    location: u.location,
    verified: u.verified === true,
    createdAt: u.created_at,
    followers: u.followers ?? 0,
    following: u.following ?? 0,
    tweetCount: u.tweets ?? 0,
    dmOpen: undefined,
    automated: undefined,
    protected: u.protected === true,
    site: links[0],
    links,
  };
}

/** Users with a handle, at most `max`. */
function keep(users: XUser[], max: number): XUser[] {
  return users.filter((u) => u.username).slice(0, max);
}

function mapTweet(t: any) {
  return {
    id: String(t.id ?? ""),
    text: t.text ?? "",
    createdAt: t.created_at ?? new Date().toISOString(),
    retweets: t.retweets ?? 0,
  };
}

export class XDataApiEngine implements HarvestEngine {
  name = "xdataapi";
  meter: CostMeter;
  knobs: HarvestKnobs;
  private apiKey: string;
  private fetchImpl: FetchLike;

  constructor(opts: { meter: CostMeter; knobs: HarvestKnobs; apiKey?: string; fetch?: FetchLike }) {
    this.apiKey = opts.apiKey ?? process.env["XDATAAPI_KEY"] ?? "";
    if (!this.apiKey) {
      throw new Error("XDATAAPI_KEY is not set — needed for the xdataapi.io engine");
    }
    this.fetchImpl = opts.fetch ?? fetch;
    this.meter = opts.meter;
    this.knobs = opts.knobs;
  }

  /** Null on 404: the account or tweet is gone. */
  private async get(path: string, params: Record<string, string | number> = {}): Promise<any> {
    const qs = new URLSearchParams(
      Object.entries(params).map(([k, v]) => [k, String(v)]),
    ).toString();
    const url = `${BASE}${path}${qs ? `?${qs}` : ""}`;
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, { headers: { "x-api-key": this.apiKey } });
      if (res.ok) return res.json();
      if (res.status === 404) return null;
      const body = await res.text();
      let code = "";
      try {
        code = JSON.parse(body)?.error?.code ?? "";
      } catch {
        // not JSON: the status alone says enough
      }
      // 502 is worth one more try at once; 429/503 say how long to wait.
      const wait = res.status === 502 ? 0 : Number(res.headers.get("retry-after") ?? NaN);
      const tries = res.status === 502 ? 1 : 2;
      if (attempt < tries && [429, 502, 503].includes(res.status) && wait <= MAX_WAIT_S) {
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      // Out of credits, a long rate limit, or X refusing the read now: stop,
      // not crash. The partial harvest still writes.
      if ([402, 403, 429, 503].includes(res.status)) {
        throw new BudgetExhausted(`xdataapi.io ${path}: ${res.status} ${code}`.trim());
      }
      throw new Error(`xdataapi.io ${path} failed (${res.status}): ${body.slice(0, 200)}`);
    }
  }

  /**
   * Walk cursor pages up to `max` users, stopping early if the next page would
   * push the run past its ceiling. `take` maps one page to users; `cost` is
   * what a page of `n` rows is charged. A stop on a later page (a long
   * 429/503, the ceiling) carries the users of the pages already paid for, so
   * the harvester keeps them.
   */
  private async paged(
    path: string,
    max: number,
    pageSize: number,
    take: (rows: any[]) => XUser[],
    cost: (count: number) => { users?: number; posts?: number },
  ): Promise<XUser[]> {
    const out: XUser[] = [];
    let cursor = "";
    try {
      while (out.length < max) {
        const count = Math.min(pageSize, max - out.length);
        const worst = cost(count);
        if (this.meter.wouldExceed(worst.users ?? 0, worst.posts ?? 0)) {
          throw new BudgetExhausted(`spend ceiling would be exceeded fetching ${path}`);
        }
        const json = await this.get(path, cursor ? { count, cursor } : { count });
        const rows: any[] = json?.data ?? [];
        out.push(...take(rows));
        this.meter.charge(cost(rows.length));
        if (!json?.next_cursor || rows.length === 0) break;
        cursor = json.next_cursor;
      }
    } catch (e) {
      if (e instanceof BudgetExhausted || e instanceof SpendExceeded) {
        throw new BudgetExhausted(e.message, keep(out, max));
      }
      throw e;
    }
    return keep(out, max);
  }

  async resolveUser(handle: string): Promise<XUser | null> {
    // A profile lookup is 1 credit, the post rate, so it is counted as a post.
    if (this.meter.wouldExceed(0, 1)) {
      throw new BudgetExhausted("spend ceiling would be exceeded fetching a seed profile");
    }
    const json = await this.get(`/v1/users/${encodeURIComponent(handle)}`);
    this.meter.charge({ posts: json?.data ? 1 : 0 });
    return json?.data ? mapXDataApiUser(json.data) : null;
  }

  async recentTweets(_userId: string, seedHandle: string): Promise<SeedTweet[]> {
    if (this.meter.wouldExceed(0, TIMELINE_COUNT)) {
      throw new BudgetExhausted(`spend ceiling would be exceeded fetching @${seedHandle}'s posts`);
    }
    // The Posts tab: no replies, but retweets are in it.
    const json = await this.get(`/v1/users/${encodeURIComponent(seedHandle)}/tweets`, {
      count: TIMELINE_COUNT,
    });
    const raw: any[] = json?.data ?? [];
    this.meter.charge({ posts: raw.length });
    const originals = raw.filter((t) => !t.is_reply && !t.is_retweet && !t.retweeted_tweet);
    return usableTweets(originals.map(mapTweet), seedHandle, {
      sinceHours: this.knobs.sinceHours,
      minRetweets: this.knobs.minRetweets,
      limit: this.knobs.tweetsPerSeed,
    });
  }

  async retweetedBy(tweetId: string): Promise<XUser[]> {
    // 0.5 credit per profile: the retweeter rate.
    return this.paged(
      `/v1/tweets/${encodeURIComponent(tweetId)}/retweeters`,
      this.knobs.maxPerTweet,
      200,
      (rows) => rows.map(mapXDataApiUser).filter((u) => u.username),
      (n) => ({ users: n }),
    );
  }

  async quoteTweets(tweetId: string): Promise<XUser[]> {
    // Quotes come back as tweets with the author inside: 1 credit per quote
    // post, the author is free. Keep the quote text for THEIR_QUOTE.
    return this.paged(
      `/v1/tweets/${encodeURIComponent(tweetId)}/quotes`,
      this.knobs.maxPerTweet,
      50,
      (rows) =>
        rows
          .filter((t) => t.author)
          .map((t) => {
            const mapped = mapXDataApiUser(t.author);
            if (t.text) mapped.quoteText = t.text;
            return mapped;
          }),
      (n) => ({ posts: n }),
    );
  }
}
