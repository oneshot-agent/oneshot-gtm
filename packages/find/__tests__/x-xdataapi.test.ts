import { describe, expect, test } from "vitest";
import { CostMeter } from "../src/_x-cost.ts";
import { BudgetExhausted, DEFAULT_KNOBS } from "../src/_x-engine.ts";
import { XDataApiEngine, mapXDataApiUser } from "../src/_x-xdataapi.ts";

const KNOBS = { ...DEFAULT_KNOBS.xdataapi };

/** A retweeters row, shaped like the documented `User`. */
function row(over: Record<string, unknown> = {}) {
  return {
    id: "42",
    handle: "someone",
    name: "Some One",
    bio: "building an agent runtime ",
    location: "SF",
    url: "https://github.com/someone",
    verified: true,
    protected: false,
    followers: 8000,
    following: 900,
    tweets: 4000,
    created_at: "2021-01-01T00:00:00Z",
    collected_at: "2026-12-20T08:00:00Z",
    ...over,
  };
}

function fake(pages: unknown[]) {
  let i = 0;
  const calls: { url: string; key: string | null }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), key: new Headers(init?.headers).get("x-api-key") });
    const body = pages[Math.min(i++, pages.length - 1)];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

/** Every call answers with this error. */
function failing(status: number, code: string, headers: Record<string, string> = {}) {
  return (async () =>
    new Response(JSON.stringify({ error: { code, message: code }, request_id: "r" }), {
      status,
      headers,
    })) as unknown as typeof fetch;
}

/** Answers the calls in order; the last answer repeats. */
function sequence(answers: { status: number; body: unknown; headers?: Record<string, string> }[]) {
  let i = 0;
  const calls: string[] = [];
  const impl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    const a = answers[Math.min(i++, answers.length - 1)]!;
    return new Response(JSON.stringify(a.body), { status: a.status, headers: a.headers ?? {} });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const longLimit = {
  status: 429,
  body: { error: { code: "rate_limited", message: "" }, request_id: "r" },
  headers: { "retry-after": "1800" },
};

const engine = (impl: typeof fetch, ceiling = Infinity) =>
  new XDataApiEngine({
    apiKey: "k",
    fetch: impl,
    meter: new CostMeter("xdataapi", ceiling),
    knobs: KNOBS,
  });

describe("mapXDataApiUser", () => {
  test("maps every field the scoring depends on", () => {
    const u = mapXDataApiUser(row());
    expect(u.username).toBe("someone");
    expect(u.description).toBe("building an agent runtime");
    expect(u.followers).toBe(8000);
    expect(u.following).toBe(900);
    expect(u.tweetCount).toBe(4000); // tweets
    expect(u.verified).toBe(true);
    expect(u.createdAt).toBe("2021-01-01T00:00:00Z");
    expect(u.site).toBe("https://github.com/someone");
    expect(u.links).toEqual(["https://github.com/someone"]);
  });

  test("has no DM or bot flag to read: DM status is unknown, not closed", () => {
    const u = mapXDataApiUser(row());
    expect(u.dmOpen).toBeUndefined();
    expect(u.automated).toBeUndefined();
  });

  test("survives a sparse row without throwing", () => {
    const u = mapXDataApiUser({ id: "1", handle: "x" });
    expect(u.followers).toBe(0);
    expect(u.links).toEqual([]);
    expect(u.site).toBeUndefined();
  });
});

describe("retweetedBy", () => {
  test("follows next_cursor and charges per user returned", async () => {
    const { impl, calls } = fake([
      { data: [row({ handle: "a" }), row({ handle: "b" })], next_cursor: "c1" },
      { data: [row({ handle: "c" })] },
    ]);
    const e = engine(impl);
    const users = await e.retweetedBy("t1");
    expect(users.map((u) => u.username)).toEqual(["a", "b", "c"]);
    expect(e.meter.users).toBe(3);
    expect(calls[0]!.url).toBe("https://api.xdataapi.io/v1/tweets/t1/retweeters?count=50");
    expect(calls[0]!.key).toBe("k");
    expect(calls[1]!.url).toContain("cursor=c1");
  });

  test("stops at the last page rather than looping", async () => {
    const { impl, calls } = fake([{ data: [row()] }]);
    await engine(impl).retweetedBy("t1");
    expect(calls).toHaveLength(1);
  });

  test("refuses the next page when it would break the ceiling", async () => {
    const { impl } = fake([{ data: [row()], next_cursor: "c" }]);
    await expect(engine(impl, 0.000001).retweetedBy("t1")).rejects.toBeInstanceOf(BudgetExhausted);
  });

  test("a stop on a later page keeps the users of the pages already paid for", async () => {
    const { impl } = sequence([
      { status: 200, body: { data: [row({ handle: "a" })], next_cursor: "c1" } },
      longLimit,
    ]);
    const e = engine(impl);
    const err = await e.retweetedBy("t1").catch((x: unknown) => x);
    expect(err).toBeInstanceOf(BudgetExhausted);
    expect((err as BudgetExhausted).partial.map((u) => u.username)).toEqual(["a"]);
    expect(e.meter.users).toBe(1);
  });

  test("out of credits stops the run instead of crashing it", async () => {
    const impl = failing(402, "no_credits");
    await expect(engine(impl).retweetedBy("t1")).rejects.toBeInstanceOf(BudgetExhausted);
  });

  test("X refusing the read now stops the run instead of crashing it", async () => {
    const impl = failing(403, "access_denied");
    await expect(engine(impl).retweetedBy("t1")).rejects.toBeInstanceOf(BudgetExhausted);
  });

  test("a wrong key is an error, not a quiet stop", async () => {
    const run = engine(failing(401, "invalid_key")).retweetedBy("t1");
    await expect(run).rejects.toThrow(/failed \(401\)/);
    await expect(run).rejects.not.toBeInstanceOf(BudgetExhausted);
  });
});

describe("rate limits", () => {
  test("waits out a short retry-after and sends the call again", async () => {
    let n = 0;
    const impl = (async () => {
      n++;
      if (n === 1) {
        return new Response(JSON.stringify({ error: { code: "rate_limited", message: "" } }), {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }
      return new Response(JSON.stringify({ data: [row()] }), { status: 200 });
    }) as unknown as typeof fetch;
    const users = await engine(impl).retweetedBy("t1");
    expect(users).toHaveLength(1);
    expect(n).toBe(2);
  });

  test("a long retry-after stops the run", async () => {
    const impl = failing(429, "rate_limited", { "retry-after": "1800" });
    await expect(engine(impl).quoteTweets("t1")).rejects.toBeInstanceOf(BudgetExhausted);
  });
});

describe("quoteTweets", () => {
  test("returns the quoting authors with their text and charges for posts only", async () => {
    const { impl, calls } = fake([
      { data: [{ id: "q1", text: "this is great", author: row({ handle: "quoter" }) }] },
    ]);
    const e = engine(impl);
    const users = await e.quoteTweets("t1");
    expect(users.map((u) => u.username)).toEqual(["quoter"]);
    expect(users[0]!.quoteText).toBe("this is great");
    expect(e.meter.posts).toBe(1);
    expect(e.meter.users).toBe(0);
    expect(calls[0]!.url).toBe("https://api.xdataapi.io/v1/tweets/t1/quotes?count=50");
  });
});

describe("quoteTweets stops", () => {
  test("a stop on a later quotes page keeps the quoters already paid for", async () => {
    const { impl } = sequence([
      {
        status: 200,
        body: { data: [{ id: "q1", text: "yes", author: row({ handle: "q" }) }], next_cursor: "c" },
      },
      { ...longLimit, status: 503 },
    ]);
    const e = engine(impl);
    const err = await e.quoteTweets("t1").catch((x: unknown) => x);
    expect(err).toBeInstanceOf(BudgetExhausted);
    const partial = (err as BudgetExhausted).partial;
    expect(partial.map((u) => u.username)).toEqual(["q"]);
    expect(partial[0]!.quoteText).toBe("yes");
    expect(e.meter.posts).toBe(1);
  });

  test("a ceiling stop before the next page keeps the page already bought", async () => {
    // The ceiling fits page 1's reservation of 50 posts. Page 1 charges 3 posts (one with no
    // author), so page 2's reservation of 48 more breaks it and is refused before the call.
    const { impl, calls } = fake([
      {
        data: [
          { id: "q1", text: "a", author: row({ handle: "q1" }) },
          { id: "q2", text: "b", author: row({ handle: "q2" }) },
          { id: "q3", text: "c" },
        ],
        next_cursor: "c",
      },
    ]);
    const err = await engine(impl, 50 * 0.000125)
      .quoteTweets("t1")
      .catch((x: unknown) => x);
    expect(err).toBeInstanceOf(BudgetExhausted);
    expect((err as BudgetExhausted).partial.map((u) => u.username)).toEqual(["q1", "q2"]);
    expect(calls).toHaveLength(1);
  });
});

describe("resolveUser", () => {
  test("a missing account is null, not an error", async () => {
    const impl = failing(404, "not_found");
    await expect(engine(impl).resolveUser("gone")).resolves.toBeNull();
  });

  test("charges a seed profile at 1 credit, the post rate", async () => {
    const { impl } = fake([{ data: row() }]);
    const e = engine(impl);
    await e.resolveUser("someone");
    expect(e.meter.posts).toBe(1);
    expect(e.meter.total).toBeCloseTo(0.000125, 9);
  });

  test("checks the ceiling before the request, so a zero budget buys nothing", async () => {
    const { impl, calls } = fake([{ data: row() }]);
    await expect(engine(impl, 0).resolveUser("someone")).rejects.toBeInstanceOf(BudgetExhausted);
    expect(calls).toHaveLength(0);
  });
});

describe("recentTweets", () => {
  test("drops replies and retweets and applies the freshness and repost filters", async () => {
    const fresh = new Date(Date.now() - 3600_000).toISOString();
    const { impl, calls } = fake([
      {
        data: [
          { id: "a", text: "reply", created_at: fresh, retweets: 50, is_reply: true },
          { id: "r", text: "RT @x: hi", created_at: fresh, retweets: 70, is_retweet: true },
          { id: "b", text: "quiet", created_at: fresh, retweets: 1 },
          { id: "c", text: "good", created_at: fresh, retweets: 40 },
          { id: "d", text: "old", created_at: "2020-01-01T00:00:00Z", retweets: 90 },
        ],
      },
    ]);
    const tweets = await engine(impl).recentTweets("1", "someseed");
    expect(tweets.map((t) => t.id)).toEqual(["c"]);
    expect(tweets[0]!.url).toBe("https://x.com/someseed/status/c");
    expect(calls[0]!.url).toBe("https://api.xdataapi.io/v1/users/someseed/tweets?count=20");
  });

  test("checks the ceiling for a full timeline page before the request", async () => {
    const { impl, calls } = fake([{ data: [] }]);
    const run = engine(impl, 19 * 0.000125).recentTweets("1", "someseed");
    await expect(run).rejects.toBeInstanceOf(BudgetExhausted);
    expect(calls).toHaveLength(0);
  });
});

describe("constructor", () => {
  test("names the missing key", () => {
    const before = process.env["XDATAAPI_KEY"];
    delete process.env["XDATAAPI_KEY"];
    try {
      const make = () => new XDataApiEngine({ meter: new CostMeter("xdataapi", 1), knobs: KNOBS });
      expect(make).toThrow(/XDATAAPI_KEY/);
    } finally {
      if (before !== undefined) process.env["XDATAAPI_KEY"] = before;
    }
  });
});
