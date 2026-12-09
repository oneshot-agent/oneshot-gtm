import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentWorkspaceName,
  getSharedDb,
  Ledger,
  listPaymentHolds,
  loadConfig,
  protectPayments,
  resolvePaymentHold,
  saveConfig,
} from "@oneshot-gtm/core";
import { withFinderChannels } from "../src/_channels-context.ts";
import { influencerPosts } from "../../plays/src/_influencer-ask.ts";

let ledger: Ledger;
const following = vi.fn(),
  posts = vi.fn(),
  email = vi.fn(),
  model = vi.fn();
const deepResearch = vi.fn();
const reserve = vi.fn();
vi.mock("../../core/src/ledger.ts", async () => ({
  ...(await vi.importActual<typeof import("../../core/src/ledger.ts")>("../../core/src/ledger.ts")),
  getLedger: () => ledger,
}));
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  getLedger: () => ledger,
  personFollowers: (...args: unknown[]) => following(...args),
  personNewsfeed: (...args: unknown[]) => posts(...args),
  findEmail: (...args: unknown[]) => email(...args),
  deepResearchPerson: (...args: unknown[]) => deepResearch(...args),
  tryReserveDailySpend: (...args: unknown[]) => reserve(...args),
}));
vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  completeWithReceipt: (...args: unknown[]) => model(...args),
}));
const { runAudienceInfluencersFinder: run } = await import("../src/audience-influencers.ts");
const { runTriggerNow, runDueTriggers, fireTriggerNow, TRIGGERS } =
  await import("../src/registry.ts");
const { tryReserveDailySpend: realReserve, dailySpendStatus } =
  await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
const { _resetNewsfeed, _setNewsfeedSleep, safePersonNewsfeed } =
  await import("../src/_newsfeed.ts");
const opts = { dryRun: false };
const user = (username: string, extra = {}) => ({
  username,
  name: `Writer ${username}`,
  description: "I write about software",
  followers_count: 6000,
  friends_count: 500,
  statuses_count: 100,
  ...extra,
});
const feed = (following: unknown[], cost = 0.04) => ({
  result: { status: "completed", result: { following }, cost },
});
function buyer(handle: string, extra = {}) {
  const id = ledger.upsertProspect({
    name: `Buyer ${handle}`,
    email: `${handle}@example.com`,
    source_profile_url: `https://x.com/${handle}`,
    ...extra,
  });
  ledger.setProspectIcpVerdict(id, "pass", "buyer");
  return id;
}
const lost = () => Object.assign(new Error("socket hang up"), { name: "FetchError" });
const queued = () => ledger.listPendingQueueAfterId(0).filter((r) => r.play_name === "influencer");
const payloads = () => queued().map((r) => JSON.parse(r.payload_json));
beforeEach(() => {
  ledger = new Ledger(":memory:");
  vi.resetAllMocks();
  _resetNewsfeed();
  reserve.mockReturnValue({ granted: true, expiresAtMs: Date.now() + 60_000, release: () => {} });
  for (const handle of ["buyerone", "buyertwo", "buyerthree"]) buyer(handle);
  following.mockResolvedValue(feed([user("writer")]));
  posts.mockResolvedValue({
    result: {
      result: [{ content: "Typed APIs for small teams", posted_at: new Date().toISOString() }],
      cost: 0.07,
    },
  });
  email.mockResolvedValue({ result: { email: null, cost: 0.005 } });
  model.mockResolvedValue({ content: "NO", costUsd: 0.002 });
});
afterEach(() => {
  ledger.close();
});

describe("audience influencers", () => {
  it("ranks distinct buyers before followers and filters the inclusive follower band", async () => {
    const common = [
      user("buyerone"),
      user("small", { followers_count: 4999 }),
      user("large", { followers_count: 150001 }),
      user("writer"),
      user("writer"),
    ];
    const tie = [
      user("upper", { followers_count: 150000 }),
      user("lower", { followers_count: 5000 }),
    ];
    following
      .mockResolvedValueOnce(feed([...common, ...tie, user("solo")]))
      .mockResolvedValueOnce(feed([...common, ...tie]))
      .mockResolvedValueOnce(feed(common));
    const result = await run({ ...opts, minBuyers: 2 });
    expect(
      payloads()
        .toSorted((a, b) => a.handle.localeCompare(b.handle))
        .map((p) => [p.handle, p.buyers]),
    ).toEqual([
      ["lower", 2],
      ["upper", 2],
      ["writer", 3],
    ]);
    expect(posts.mock.calls.map(([i]) => i.socialMediaUrl)).toEqual([
      "https://x.com/writer",
      "https://x.com/upper",
      "https://x.com/lower",
    ]);
    expect(result).toMatchObject({
      buyersRead: 3,
      accountsCounted: 7,
      enqueued: 3,
      dropsByReason: { buyer: 1, "follower band": 2, "min buyers": 1 },
    });
  });

  it("dedupes both namespaces across plays and preserves contacted rows", async () => {
    const id = ledger.enqueueTarget({
      playName: "x-amplify-dm",
      source: "find:x-reposters",
      dedupeKey: "x-reposters:writer",
      payload: { handle: "writer" },
    })!;
    ledger.setQueueStatus({ id, status: "sent" });
    ledger.enqueueTarget({
      playName: "influencer",
      source: "find:audience-influencers",
      dedupeKey: "audience-influencers:other",
      payload: { handle: "other" },
    });
    following.mockResolvedValue(feed([user("writer"), user("other")]));
    expect((await run(opts)).droppedDuplicate).toBe(2);
    expect(model).not.toHaveBeenCalled();
    expect(posts).not.toHaveBeenCalled();
  });

  it("holds one write lock over the last duplicate check and the insert", async () => {
    let locked = false;
    const lock = ledger.inTransaction.bind(ledger);
    vi.spyOn(ledger, "inTransaction").mockImplementation((fn) =>
      lock(() => {
        locked = true;
        try {
          return fn();
        } finally {
          locked = false;
        }
      }),
    );
    const checks: boolean[] = [];
    const check = ledger.isQueueDuplicate.bind(ledger);
    vi.spyOn(ledger, "isQueueDuplicate").mockImplementation((play, key) => {
      checks.push(locked);
      return check(play, key);
    });
    const insert = ledger.enqueueTarget.bind(ledger);
    const inserts: boolean[] = [];
    vi.spyOn(ledger, "enqueueTarget").mockImplementation((row) => {
      inserts.push(locked);
      return insert(row);
    });
    expect((await run(opts)).enqueued).toBe(1);
    expect(inserts).toEqual([true]);
    expect(checks.at(-1)).toBe(true);
  });

  it("uses the organisation verdict and hard drops before buying posts", async () => {
    following.mockResolvedValue(
      feed([
        user("brand"),
        user("person"),
        user("bot", { isAutomated: true }),
        user("private", { protected: true }),
        user("empty", { description: " " }),
        user("farm", { friends_count: 60000 }),
      ]),
    );
    model.mockImplementation(async ({ messages }) => ({
      content: messages[1].content.includes("brand") ? "YES" : "NO",
      costUsd: 0.002,
    }));
    const result = await run(opts);
    expect(result.dropsByReason).toMatchObject({
      organisation: 1,
      "flagged automated by the provider": 1,
      "protected account": 1,
      "no bio": 1,
      "follows 10.0x more than follow back": 1,
    });
    expect(payloads().map((p) => p.handle)).toEqual(["person"]);
    expect(posts).toHaveBeenCalledTimes(1);
  });

  it("takes a bio email first, then name/domain lookup, then queues a manual X DM", async () => {
    following.mockResolvedValue(
      feed([
        user("bio", { description: "Contact bio@example.com", website: "https://bio.example" }),
        user("lookup", { website: "https://author.example/about" }),
        user("none", { company_domain: "company.example" }),
      ]),
    );
    email.mockImplementation(async (input) => ({
      result: {
        email: input.companyDomain === "author.example" ? "author@author.example" : null,
        cost: 0.005,
      },
    }));
    await run(opts);
    expect(email.mock.calls.map(([input]) => input)).toEqual([
      { fullName: "Writer lookup", companyDomain: "author.example" },
      { fullName: "Writer none", companyDomain: "company.example" },
    ]);
    expect(queued().find((r) => r.dedupe_key.endsWith(":bio"))?.channel).toBe("email");
    expect(queued().find((r) => r.dedupe_key.endsWith(":none"))?.channel).toBe("x");
    expect(payloads().find((p) => p.handle === "bio").email).toBe("bio@example.com");
    expect(deepResearch).not.toHaveBeenCalled();
  });

  it("honors trigger and workspace X restrictions while retaining the unset fallback", async () => {
    following.mockResolvedValue(
      feed([user("writer"), user("contact", { description: "contact@example.com" })]),
    );
    expect((await withFinderChannels(["email"], () => run(opts))).enqueued).toBe(1);
    expect(queued().map((r) => r.channel)).toEqual(["email"]);
    const config = loadConfig();
    saveConfig({ ...config, channels: ["email"] });
    try {
      expect((await run(opts)).enqueued).toBe(0);
      saveConfig({ ...config, channels: [] });
      expect((await run(opts)).enqueued).toBe(0);
      ledger.upsertTrigger({
        name: "audience-influencers",
        enabled: true,
        configJson: JSON.stringify({ channels: [] }),
      });
      expect((await runTriggerNow("audience-influencers")).result?.enqueued).toBe(0);
      expect((await withFinderChannels(["email", "x"], () => run(opts))).enqueued).toBe(1);
      expect(queued().find((r) => r.dedupe_key === "audience-influencers:writer")?.channel).toBe(
        "x",
      );
    } finally {
      saveConfig(config);
    }
  });

  it("stops at the cost cap and retains queued partial results", async () => {
    following.mockResolvedValue(feed([user("first"), user("second")]));
    const result = await run({ ...opts, maxCostUsd: 0.194 });
    expect(result.halted).toContain("max-cost cap");
    expect(result.costUsd).toBeCloseTo(0.194);
    expect(result.enqueued).toBe(1);
    expect(payloads()[0].handle).toBe("first");
    expect(posts).toHaveBeenCalledTimes(1);
    expect((await run({ ...opts, maxCostUsd: 0 })).costUsd).toBe(0);
  });

  it("does not leak buyer names, handles or addresses into payloads or summaries", async () => {
    const result = await run(opts);
    expect(influencerPosts(payloads()[0])).toHaveLength(1);
    const stored = JSON.stringify({ payloads: payloads(), result });
    for (const handle of ["buyerone", "buyertwo", "buyerthree"])
      expect(stored).not.toContain(handle);
    expect(payloads()[0]).toMatchObject({
      buyers: 3,
      followers: 6000,
      recentPosts: [`${new Date().toISOString().slice(0, 10)}: Typed APIs for small teams`],
    });
  });

  it("selects ICP-pass buyers with replies or accepted invites and extracts dossier handles", async () => {
    const accepted = buyer("accepted", {
      source_profile_url: null,
      dossier_json: JSON.stringify({
        person: { social_profiles: [{ url: "https://twitter.com/accepted" }] },
      }),
    });
    ledger.recordSequenceEvent({
      prospectId: accepted,
      playName: "profile-intro",
      stepIndex: 0,
      channel: "linkedin",
      status: "sent",
      metadata: { acceptedAt: new Date().toISOString() },
    });
    const replied = buyer("replied");
    ledger.recordInboxReply({
      id: "reply",
      threadKey: "reply",
      body: "Thanks",
      fromEmail: "replied@example.com",
      prospectId: replied,
      receivedAt: new Date().toISOString(),
    });
    const rejected = buyer("rejected");
    ledger.setProspectIcpVerdict(rejected, "reject", "not a buyer");
    await run({ ...opts, buyers: { engagedOnly: true, max: 1 }, minBuyers: 1 });
    expect(following).toHaveBeenCalledTimes(1);
    expect(following.mock.calls[0]?.[0]).toEqual({
      socialMediaUrl: "https://x.com/accepted",
      type: "following",
    });
    expect(ledger.listAudienceBuyers(true).map((p) => p.id)).toEqual([accepted, replied]);
  });

  it("ignores dossier post URLs when resolving a buyer's own X profile", async () => {
    buyer("profile", {
      source_profile_url: "https://linkedin.com/in/profile",
      dossier_json: JSON.stringify({
        person: {
          articles: [{ url: "https://x.com/other/status/123" }],
          social_profiles: [{ url: "https://twitter.com/Profile" }],
        },
      }),
    });
    buyer("postonly", {
      source_profile_url: null,
      dossier_json: JSON.stringify({
        person: { articles: ["https://twitter.com/other/status/456"] },
      }),
    });
    buyer("source", {
      dossier_json: JSON.stringify({ person: { twitter: "different" } }),
    });
    await run(opts);
    expect(following.mock.calls.map(([input]) => input.socialMediaUrl)).toEqual([
      "https://x.com/buyerone",
      "https://x.com/buyertwo",
      "https://x.com/buyerthree",
      "https://x.com/profile",
      "https://x.com/source",
    ]);
  });

  it("buys following lists only for human or legacy replies when engagedOnly is enabled", async () => {
    const kinds = ["auto", "unsubscribe", "auto_permanent", "human", null] as const;
    const ids = kinds.map((kind) => {
      const handle = kind ?? "legacy";
      const id = buyer(handle);
      ledger.recordInboxReply({
        id: `reply-${handle}`,
        threadKey: `reply-${handle}`,
        prospectId: id,
        fromEmail: `${handle}@example.com`,
        body: "Reply",
        receivedAt: new Date().toISOString(),
        kind,
      });
      return id;
    });

    const result = await run({ ...opts, buyers: { engagedOnly: true }, minBuyers: 1 });
    expect(following.mock.calls.map(([input]) => input.socialMediaUrl)).toEqual([
      "https://x.com/human",
      "https://x.com/legacy",
    ]);
    expect(result.buyersRead).toBe(2);
    expect(payloads()[0].buyers).toBe(2);
    expect(ledger.listAudienceBuyers(true).map((p) => p.id)).toEqual(ids.slice(3));
    expect(ledger.listAudienceBuyers(false).map((p) => p.id)).toEqual(expect.arrayContaining(ids));
  });

  it("excludes unsubscribe intents while retaining legacy replies and accepted invites", async () => {
    const expected: number[] = [];
    for (const channel of ["email", "linkedin"] as const) {
      for (const intent of ["unsubscribe", "interested", null]) {
        const handle = `${channel}${intent === null ? "legacy" : intent === "unsubscribe" ? "optout" : "reply"}`;
        const id = buyer(handle);
        if (intent !== "unsubscribe") expected.push(id);
        if (channel === "email") {
          ledger.recordInboxReply({
            id: handle,
            threadKey: handle,
            prospectId: id,
            fromEmail: `${handle}@example.com`,
            body: "Reply",
            receivedAt: new Date().toISOString(),
            kind: "human",
          });
          ledger.setInboxReplyIntent(handle, intent, null);
        } else {
          ledger.recordLinkedInReply({
            prospectId: id,
            source: "test",
            externalEventId: handle,
            occurredAt: new Date().toISOString(),
            intent,
          });
        }
      }
    }
    expect(ledger.listAudienceBuyers(true).map((p) => p.id)).toEqual(expected);
    const accepted = buyer("emailoptout");
    ledger.recordSequenceEvent({
      prospectId: accepted,
      playName: "profile-intro",
      stepIndex: 0,
      channel: "linkedin",
      status: "sent",
      metadata: { acceptedAt: new Date().toISOString() },
    });
    expected.push(accepted);
    expect(ledger.listAudienceBuyers(true).map((p) => p.id)).toEqual(
      expected.toSorted((a, b) => a - b),
    );
    const result = await run({ ...opts, buyers: { engagedOnly: true }, minBuyers: 1 });
    expect(result.buyersRead).toBe(5);
    expect(following.mock.calls.map(([input]) => input.socialMediaUrl)).not.toContain(
      "https://x.com/linkedinoptout",
    );
  });

  it("rejects stale, invalid and future post dates; only enriches the top limit", async () => {
    following.mockResolvedValue(feed([user("first"), user("second")]));
    posts.mockResolvedValue({
      result: {
        cost: 0.07,
        result: [
          { content: "Old", posted_at: new Date(Date.now() - 61 * 86400000).toISOString() },
          { content: "Invalid", posted_at: "bad date" },
          { content: "Future", posted_at: new Date(Date.now() + 86400000).toISOString() },
        ],
      },
    });
    expect((await run({ ...opts, limit: 1 })).dropsByReason.inactive).toBe(1);
    expect(posts).toHaveBeenCalledTimes(1);
    expect(queued()).toHaveLength(0);
  });

  it("requires recent original text before queuing or looking up email", async () => {
    following.mockResolvedValue(feed([user("writer", { website: "https://writer.example" })]));
    const result = [
      { content: "RT @other: Someone else's post", posted_at: new Date().toISOString() },
      { content: "  ", posted_at: new Date().toISOString() },
    ];
    posts.mockResolvedValue({ result: { cost: 0.07, result } });
    expect((await run(opts)).dropsByReason.inactive).toBe(1);
    expect(queued()).toHaveLength(0);
    expect(email).not.toHaveBeenCalled();
    result.push({ content: "My own post", posted_at: new Date().toISOString() });
    expect((await run(opts)).enqueued).toBe(1);
    expect(payloads()[0].recentPosts).toEqual([
      `${new Date().toISOString().slice(0, 10)}: My own post`,
    ]);
  });

  it("keeps failed classification retryable and charges failed paid calls conservatively", async () => {
    model.mockRejectedValueOnce(new Error("unavailable"));
    expect((await run(opts)).dropsByReason["classification failed"]).toBe(1);
    expect(queued()).toHaveLength(0);
    expect((await run(opts)).enqueued).toBe(1);
    following.mockRejectedValue(new Error("unavailable"));
    const result = await run({ ...opts, maxCostUsd: 0.04 });
    expect(result).toMatchObject({
      buyersRead: 0,
      costUsd: 0.04,
      dropsByReason: { "following failed": 1 },
    });
  });

  it.each(["now", "watch"])(
    "clears the trigger claim after shared spend status fails from %s",
    async (source) => {
      const config = loadConfig();
      saveConfig({ ...config, dailySpendCeilingUsd: 1 });
      for (const spec of TRIGGERS) {
        ledger.upsertTrigger({ name: spec.name, configJson: "{}", enabled: false });
      }
      const name = "audience-influencers";
      ledger.upsertTrigger({
        name,
        enabled: true,
        configJson: JSON.stringify({ maxCostUsd: 0.04 }),
      });
      reserve.mockImplementation((amount: number) => realReserve(amount));
      const read = vi.spyOn(getSharedDb(), "paymentHolds").mockImplementation(() => {
        throw new Error("shared database unavailable");
      });
      try {
        const out =
          source === "now"
            ? await runTriggerNow(name)
            : (await runDueTriggers()).find((r) => r.name === name)!;
        expect(out.fired).toBe(false);
        expect(JSON.parse(ledger.getTrigger(name)!.last_run_summary!).error).toContain(
          "unresolved payments could not be read",
        );
        expect(ledger.getTrigger(name)!.running_started_at).toBeNull();
        expect(ledger.getTrigger(name)!.last_polled_at).toBeNull();
        expect(following).not.toHaveBeenCalled();
        read.mockRestore();
        expect(dailySpendStatus().reservedUsd).toBe(0);
        expect((await runTriggerNow(name)).fired).toBe(true);
      } finally {
        read.mockRestore();
        saveConfig(config);
      }
    },
  );
  it("admits queued unreserved purchases against the liability left by their predecessor", async () => {
    const config = loadConfig();
    saveConfig({ ...config, dailySpendCeilingUsd: 0.07 });
    reserve.mockImplementation((amount: number) => realReserve(amount));
    const call = vi.fn().mockRejectedValue(lost());
    const provider = protectPayments({ personPosts: call }, "test-wallet");
    posts.mockImplementation(async (input, _ctx, options) => {
      if (options?.cacheOnly) throw new Error("not cached");
      return { result: await provider.personPosts(input), receiptId: 0 };
    });
    try {
      const first = safePersonNewsfeed("https://x.com/first", { playName: "test" });
      const second = safePersonNewsfeed("https://x.com/second", { playName: "test" });
      expect((await first).status).toBe("failed");
      expect(await second).toMatchObject({ status: "skipped", reason: "spend-ceiling" });
      expect(call).toHaveBeenCalledTimes(1);
      expect(dailySpendStatus()).toMatchObject({ spentUsd: 0, reservedUsd: 0.07 });
    } finally {
      saveConfig(config);
      for (const hold of listPaymentHolds())
        getSharedDb().releasePayment(hold.key, hold.claim_token);
    }
  });

  it("keeps an unreserved newsfeed charge held when its receipt write fails", async () => {
    const provider = protectPayments(
      {
        personPosts: vi.fn().mockResolvedValue({ request_id: "posts-receipt-failed", cost: 0.07 }),
      },
      "test-wallet",
    );
    posts.mockImplementation(async (input, _ctx, options) => {
      if (options?.cacheOnly) throw new Error("not cached");
      await provider.personPosts(input);
      throw new Error("receipt write failed");
    });
    try {
      expect((await safePersonNewsfeed("https://x.com/writer", { playName: "test" })).status).toBe(
        "failed",
      );
      expect(listPaymentHolds()).toMatchObject([{ request_id: "posts-receipt-failed" }]);
      expect(dailySpendStatus()).toMatchObject({ spentUsd: 0, reservedUsd: 0.07 });
    } finally {
      for (const hold of listPaymentHolds())
        getSharedDb().releasePayment(hold.key, hold.claim_token);
    }
  });

  it("keeps a purchase with no known outcome in the spend after the run, until its hold is resolved", async () => {
    const followers = vi.fn();
    const feedPosts = vi.fn();
    // The production guard under the finder's wrappers, on the real shared database.
    const agent = protectPayments(
      { personFollowers: followers, personPosts: feedPosts },
      "0xWallet",
    );
    following.mockImplementation(async (input) => {
      const out = await agent.personFollowers(input);
      ledger.recordReceipt({
        playName: "test",
        callType: "research.following",
        signedReceipt: out,
        costUsd: out.result.cost,
      });
      return out;
    });
    posts.mockImplementation(async (input, _ctx, o) => {
      if (o?.cacheOnly) throw new Error("not cached");
      return agent.personPosts(input);
    });
    try {
      followers.mockRejectedValueOnce(lost()).mockResolvedValue(feed([user("writer")]));
      const result = await run(opts);
      expect(result.dropsByReason).toEqual({ "following failed": 1, "min buyers": 1 });
      // The two answered reads left nothing behind; the lost one outlives the run.
      expect(listPaymentHolds()).toHaveLength(1);
      expect(dailySpendStatus().reservedUsd).toBeCloseTo(0.04);

      feedPosts.mockRejectedValue(lost());
      const spendReservation = { isActive: () => true, hold: () => {} };
      const read = await run({ ...opts, minBuyers: 1, spendReservation });
      // The held read is refused unsent and counted once.
      expect(read.dropsByReason).toEqual({ "following failed": 1, "newsfeed failed": 1 });
      expect(followers).toHaveBeenCalledTimes(5);
      expect(dailySpendStatus().reservedUsd).toBeCloseTo(0.11);

      const tomorrow = new Date(Date.now() + 86_400_000);
      expect(dailySpendStatus(tomorrow).reservedUsd).toBeCloseTo(0.11);
      const held = listPaymentHolds().find((h) => h.method === "personFollowers")!;
      resolvePaymentHold(held.key, held.claim_token, "provider reported no charge");
      expect(dailySpendStatus(tomorrow).reservedUsd).toBeCloseTo(0.07);
    } finally {
      for (const hold of listPaymentHolds())
        getSharedDb().releasePayment(hold.key, hold.claim_token);
    }
  });

  it.each([false, true])(
    "keeps a late post read counted through receipt posting (write fails: %s)",
    async (writeFails) => {
      vi.useFakeTimers();
      const answer = Promise.withResolvers<unknown>();
      const started = Promise.withResolvers<void>();
      const provider = (_input: unknown) => {
        started.resolve();
        return answer.promise;
      };
      const agent = protectPayments({ personPosts: provider }, "0xWallet");
      posts.mockImplementation(async (input, _ctx, o) => {
        if (o?.cacheOnly) throw new Error("not cached");
        const result = (await agent.personPosts(input)) as { cost: number };
        const receiptId = ledger.recordReceipt({
          playName: "test",
          callType: "research.newsfeed",
          costUsd: result.cost,
          signedReceipt: result,
        });
        return { result, receiptId };
      });
      try {
        const spendReservation = { isActive: () => true, hold: () => {} };
        const done = run({ ...opts, minBuyers: 1, spendReservation });
        await started.promise;
        await vi.advanceTimersByTimeAsync(120_001);
        expect((await done).dropsByReason).toEqual({ "newsfeed failed": 1 });
        // The run is over and the purchase is still out.
        expect(dailySpendStatus().reservedUsd).toBeCloseTo(0.07);

        if (writeFails)
          vi.spyOn(ledger, "recordReceipt").mockImplementationOnce(() => {
            throw new Error("receipt write failed");
          });
        answer.resolve({ result: [], cost: 0.07 });
        await vi.advanceTimersByTimeAsync(0);
        expect(listPaymentHolds()).toHaveLength(writeFails ? 1 : 0);
        expect(dailySpendStatus()).toMatchObject({
          spentUsd: writeFails ? 0 : 0.07,
          reservedUsd: writeFails ? 0.07 : 0,
        });
      } finally {
        vi.useRealTimers();
        for (const hold of listPaymentHolds())
          getSharedDb().releasePayment(hold.key, hold.claim_token);
      }
    },
  );

  it("counts a direct run's post reads with no trigger reservation: one lost, one answered late", async () => {
    const releases: ReturnType<typeof vi.fn>[] = [];
    reserve.mockImplementation((amount: number) => {
      const admission = realReserve(amount);
      if (!admission.granted) return admission;
      const release = vi.fn(admission.release);
      releases.push(release);
      return { ...admission, release };
    });
    const provider = vi.fn();
    const agent = protectPayments({ personPosts: provider }, "0xWallet");
    posts.mockImplementation(async (input, _ctx, o) => {
      if (o?.cacheOnly) throw new Error("not cached");
      const result = (await agent.personPosts(input)) as { cost: number };
      const receiptId = ledger.recordReceipt({
        playName: "test",
        callType: "research.newsfeed",
        costUsd: result.cost,
        signedReceipt: result,
      });
      return { result, receiptId };
    });
    const clear = () => {
      for (const hold of listPaymentHolds())
        getSharedDb().releasePayment(hold.key, hold.claim_token);
    };
    try {
      provider.mockRejectedValueOnce(lost());
      const failed = await run({ ...opts, minBuyers: 1 });
      expect(failed.dropsByReason).toEqual({ "newsfeed failed": 1 });
      expect(listPaymentHolds()).toMatchObject([
        { method: "personPosts", workspace: currentWorkspaceName(), amount_usd: 0.07 },
      ]);
      expect(dailySpendStatus().reservedUsd).toBeCloseTo(0.07);
      clear();

      vi.useFakeTimers();
      const answer = Promise.withResolvers<unknown>();
      const started = Promise.withResolvers<void>();
      provider.mockImplementationOnce(() => {
        started.resolve();
        return answer.promise;
      });
      const done = run({ ...opts, minBuyers: 1 });
      await started.promise;
      await vi.advanceTimersByTimeAsync(120_001);
      expect((await done).dropsByReason).toEqual({ "newsfeed failed": 1 });
      // The run is over; unrelated work still sees the purchase until its receipt posts.
      expect(dailySpendStatus().reservedUsd).toBeCloseTo(0.07);
      expect(releases).toHaveLength(2);
      expect(releases[0]).toHaveBeenCalledTimes(1);
      expect(releases[1]).not.toHaveBeenCalled();

      answer.resolve({ result: [], cost: 0.07 });
      await vi.advanceTimersByTimeAsync(0);
      expect(listPaymentHolds()).toEqual([]);
      expect(dailySpendStatus()).toMatchObject({ spentUsd: 0.07, reservedUsd: 0 });
      expect(releases[1]).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      clear();
    }
  });

  it("reserves the resolved finder budget for both Run now and watch", async () => {
    for (const spec of TRIGGERS) {
      ledger.upsertTrigger({ name: spec.name, configJson: "{}", enabled: false });
    }
    const name = "audience-influencers";
    for (const maxCostUsd of [undefined, null, -1, "invalid", 0.04]) {
      const expected = maxCostUsd === 0.04 ? 0.04 : 10;
      ledger.upsertTrigger({
        name,
        enabled: true,
        configJson: JSON.stringify({ maxCostUsd, maxSpendPerRun: -9 }),
      });
      reserve.mockImplementation((amount) => ({
        granted: amount <= 1,
        expiresAtMs: Date.now() + 60_000,
        reason: "daily ceiling",
        release: () => {},
      }));
      for (const trigger of [
        () => runTriggerNow(name),
        async () => (await runDueTriggers()).find((r) => r.name === name)!,
      ]) {
        reserve.mockClear();
        following.mockClear();
        const out = await trigger();
        expect(reserve).toHaveBeenCalledWith(expected);
        expect(out.fired).toBe(expected <= 1);
        expect(following).toHaveBeenCalledTimes(expected <= 1 ? 1 : 0);
        if (out.fired) expect(out.result?.costUsd).toBeCloseTo(expected);
        ledger.updateTriggerLastPoll({ name, retryAfter: "2000-01-01T00:00:00.000Z", summary: {} });
      }
    }
  });

  it("is opt-in and persists the finder summary without prospect deep research", async () => {
    const spec = TRIGGERS.find((t) => t.name === "audience-influencers")!;
    expect(spec.enabledByDefault).toBe(false);
    expect(spec.defaultConfig).toEqual({
      buyers: { icp: "pass", engagedOnly: false, max: 150 },
      minBuyers: 3,
      minFollowers: 5000,
      maxFollowers: 150000,
      limit: 25,
      maxCostUsd: 10,
    });
    ledger.upsertTrigger({
      name: spec.name,
      enabled: true,
      configJson: JSON.stringify(spec.defaultConfig),
    });
    await runTriggerNow(spec.name);
    expect(JSON.parse(ledger.getTrigger(spec.name)!.last_run_summary!)).toMatchObject({
      buyersRead: 3,
      accountsCounted: 1,
      enqueued: 1,
      costUsd: expect.any(Number),
      dropsByReason: {},
    });
    expect(deepResearch).not.toHaveBeenCalled();
  });
  it("lets a live run spend inside its own reservation, from Run now and from watch", async () => {
    const config = loadConfig();
    saveConfig({ ...config, dailySpendCeilingUsd: 10 });
    try {
      reserve.mockImplementation((amount: number) => realReserve(amount));
      const live = posts.getMockImplementation()!;
      // Cache misses, so every post read is a live call under the ceiling check.
      posts.mockImplementation(async (input, ctx, o) => {
        if (o?.cacheOnly) throw new Error("not cached");
        return live(input, ctx, o);
      });
      for (const spec of TRIGGERS) {
        ledger.upsertTrigger({ name: spec.name, configJson: "{}", enabled: false });
      }
      const name = "audience-influencers";
      const spec = TRIGGERS.find((t) => t.name === name)!;
      ledger.upsertTrigger({
        name,
        enabled: true,
        configJson: JSON.stringify(spec.defaultConfig),
      });
      following.mockResolvedValue(feed([user("first")]));
      const now = await runTriggerNow(name);
      expect(reserve).toHaveBeenCalledWith(10);
      expect(now.result).toMatchObject({ enqueued: 1 });
      expect(now.result?.halted).toBeUndefined();
      ledger.updateTriggerLastPoll({ name, retryAfter: "2000-01-01T00:00:00.000Z", summary: {} });
      following.mockResolvedValue(feed([user("second")]));
      const watched = (await runDueTriggers()).find((r) => r.name === name)!;
      expect(watched.result).toMatchObject({ enqueued: 1 });
      expect(payloads().map((p) => p.handle)).toEqual(["first", "second"]);
    } finally {
      saveConfig(config);
    }
  });

  it.each(["now", "watch"])(
    "counts covered purchases once during a live run from %s",
    async (source) => {
      const config = loadConfig();
      saveConfig({ ...config, dailySpendCeilingUsd: 10.01 });
      const observations: { method: string; reservedUsd: number; admitted: boolean }[] = [];
      const observe = (method: string) => {
        const reservedUsd = dailySpendStatus().reservedUsd;
        const other = realReserve(0.01);
        observations.push({ method, reservedUsd, admitted: other.granted });
        if (other.granted) other.release();
      };
      const provider = protectPayments(
        {
          personFollowers: async () => {
            observe("following");
            return feed([user("writer")], 0);
          },
          personPosts: async () => {
            observe("posts");
            return {
              result: {
                result: [
                  { content: "Typed APIs", posted_at: new Date(Date.now() - 1000).toISOString() },
                ],
                cost: 0,
              },
            };
          },
        },
        "test-wallet",
      );
      following.mockImplementation(async () => {
        const out = await provider.personFollowers();
        ledger.recordReceipt({
          playName: "test",
          callType: "research.following",
          signedReceipt: out,
          costUsd: out.result.cost,
        });
        return out;
      });
      posts.mockImplementation(async (_input, _ctx, options) => {
        if (options?.cacheOnly) throw new Error("not cached");
        const out = await provider.personPosts();
        ledger.recordReceipt({
          playName: "test",
          callType: "research.newsfeed",
          signedReceipt: out,
          costUsd: out.result.cost,
        });
        return out;
      });
      reserve.mockImplementation((amount: number) => realReserve(amount));
      for (const spec of TRIGGERS) {
        ledger.upsertTrigger({ name: spec.name, configJson: "{}", enabled: false });
      }
      const name = "audience-influencers";
      ledger.upsertTrigger({ name, enabled: true, configJson: JSON.stringify({ maxCostUsd: 10 }) });
      try {
        const out =
          source === "now"
            ? await runTriggerNow(name)
            : (await runDueTriggers()).find((r) => r.name === name)!;
        expect(observations).toEqual([
          ...Array.from({ length: 3 }, () => ({
            method: "following",
            reservedUsd: 10,
            admitted: true,
          })),
          { method: "posts", reservedUsd: 10, admitted: true },
        ]);
        expect(out.result?.enqueued).toBe(1);
        expect(dailySpendStatus().reservedUsd).toBe(0);
      } finally {
        saveConfig(config);
      }
    },
  );

  it.each(["now", "watch"])(
    "covers another finder's live payment reservation from %s",
    async (source) => {
      const config = loadConfig();
      saveConfig({ ...config, dailySpendCeilingUsd: 1.01 });
      reserve.mockImplementation((amount: number) => realReserve(amount));
      for (const spec of TRIGGERS)
        ledger.upsertTrigger({ name: spec.name, configJson: "{}", enabled: false });
      const name = "hiring-signal";
      ledger.upsertTrigger({
        name,
        enabled: true,
        configJson: JSON.stringify({
          roles: ["Engineer"],
          yourClaim: "Less manual work",
          maxCostUsd: 1,
          productResearch: false,
        }),
      });
      const observed: Array<{ reserved: number; admitted: boolean }> = [];
      const provider = protectPayments(
        {
          personPosts: async () => {
            const reserved = dailySpendStatus().reservedUsd;
            const other = realReserve(0.01);
            observed.push({ reserved, admitted: other.granted });
            if (other.granted) other.release();
            throw new Error("unknown outcome");
          },
        },
        "test-wallet",
      );
      const spec = TRIGGERS.find((t) => t.name === name)!;
      const run = vi.spyOn(spec, "run").mockImplementation(async () => {
        await expect(provider.personPosts()).rejects.toMatchObject({ name: "PaymentHeldError" });
        return {
          source: name,
          candidates: 0,
          droppedIcp: 0,
          droppedDuplicate: 0,
          droppedEnrichment: 0,
          enqueued: 0,
          costUsd: 0.07,
        };
      });
      try {
        const result =
          source === "now"
            ? await runTriggerNow(name)
            : (await runDueTriggers()).find((r) => r.name === name)!;
        expect(result.result).toMatchObject({ costUsd: 0.07 });
        expect(observed).toEqual([{ reserved: 1, admitted: true }]);
        expect(dailySpendStatus().reservedUsd).toBe(0.07);
      } finally {
        run.mockRestore();
        for (const hold of listPaymentHolds())
          getSharedDb().releasePayment(hold.key, hold.claim_token);
        saveConfig(config);
      }
    },
  );

  it("keeps a successful direct post read held until its receipt is written", async () => {
    const result = { request_id: "direct-post", result: [], cost: 0.07 };
    const provider = protectPayments(
      { personPosts: vi.fn().mockResolvedValue(result) },
      "test-wallet",
    );
    posts.mockImplementation(async (_input, _ctx, options) => {
      if (options?.cacheOnly) throw new Error("not cached");
      const out = await provider.personPosts();
      expect(listPaymentHolds()).toMatchObject([{ method: "personPosts", amount_usd: 0.07 }]);
      const receiptId = ledger.recordReceipt({
        playName: "test",
        callType: "research.newsfeed",
        costUsd: out.cost,
        signedReceipt: out,
        oneshotRequestId: out.request_id,
      });
      return { result: out, receiptId };
    });
    await run({ ...opts, minBuyers: 1 });
    expect(posts).toHaveBeenCalled();
    expect(listPaymentHolds()).toEqual([]);
    expect(dailySpendStatus()).toMatchObject({ spentUsd: 0.07, reservedUsd: 0 });
  });

  it.each(["charged", "refused"])(
    "keeps a second trigger purchase gated until reconciliation: %s",
    async (outcome) => {
      const config = loadConfig();
      saveConfig({ ...config, dailySpendCeilingUsd: 0.07 });
      const provider = vi.fn().mockRejectedValue(
        Object.assign(new Error("unknown settlement"), {
          name: "SettlementAmbiguousError",
          settlementId: "following-settlement",
        }),
      );
      const agent = protectPayments({ personFollowers: provider }, "test-wallet");
      following.mockImplementation(async (input) => {
        const out = await agent.personFollowers(input);
        ledger.recordReceipt({
          playName: "test",
          callType: "research.following",
          costUsd: 0.04,
          oneshotRequestId: "second-trigger-purchase",
          signedReceipt: out,
        });
        return out;
      });
      reserve.mockImplementation((amount: number) => realReserve(amount));
      ledger.upsertTrigger({
        name: "audience-influencers",
        enabled: true,
        configJson: JSON.stringify({ maxCostUsd: 0.04 }),
      });
      try {
        expect((await runTriggerNow("audience-influencers")).fired).toBe(true);
        expect(provider).toHaveBeenCalledTimes(1);
        expect(dailySpendStatus()).toMatchObject({
          spentUsd: 0,
          reservedUsd: 0.04,
          effectiveUsd: 0.04,
        });
        expect(ledger.getTrigger("audience-influencers")?.running_started_at).toBeNull();
        ledger.setProspectIcpVerdict(
          ledger.findProspectByEmail("buyerone@example.com")!.id,
          "reject",
          "not selected",
        );
        expect((await runTriggerNow("audience-influencers")).fired).toBe(false);
        expect(provider).toHaveBeenCalledTimes(1);
        const hold = listPaymentHolds()[0]!;
        if (outcome === "charged") {
          ledger.recordReceipt({
            playName: "test",
            callType: "research.following",
            costUsd: 0.04,
            oneshotRequestId: "first-trigger-purchase",
          });
        }
        resolvePaymentHold(hold.key, hold.claim_token, outcome);
        expect(dailySpendStatus().effectiveUsd).toBe(outcome === "charged" ? 0.04 : 0);
        provider.mockResolvedValue(feed([]));
        expect((await runTriggerNow("audience-influencers")).fired).toBe(outcome === "refused");
        expect(provider).toHaveBeenCalledTimes(outcome === "refused" ? 2 : 1);
        if (outcome === "refused") {
          expect(provider.mock.calls[0]![0]).not.toEqual(provider.mock.calls[1]![0]);
          expect(dailySpendStatus()).toMatchObject({ reservedUsd: 0, spentUsd: 0.04 });
        }
      } finally {
        for (const hold of listPaymentHolds())
          resolvePaymentHold(hold.key, hold.claim_token, "Test cleanup");
        saveConfig(config);
      }
    },
  );

  it("a replaced trigger cannot start another purchase or clear its successor", async () => {
    const name = "audience-influencers";
    const next = new Date(Date.now() + 4 * 3_600_000 + 1).toISOString();
    following.mockImplementation(() => {
      expect(ledger.markTriggerRunning(name, next, next)).toBe(true);
      return feed([user("writer")]);
    });
    const result = await runTriggerNow(name);
    expect(result.result?.halted).toBe("spend reservation expired");
    expect(following).toHaveBeenCalledTimes(1);
    expect(ledger.getTrigger(name)?.running_started_at).toBe(next);
  });

  it("stops starting paid work once the trigger hold expires", async () => {
    vi.useFakeTimers();
    try {
      const expiresAtMs = Date.now() + 60_000;
      reserve.mockReturnValue({ granted: true, expiresAtMs, release: () => {} });
      following.mockImplementation(() => {
        vi.setSystemTime(expiresAtMs);
        return feed([user("writer")]);
      });
      const result = await runTriggerNow("audience-influencers");
      expect(result.result?.halted).toBe("spend reservation expired");
      expect(following).toHaveBeenCalledTimes(1);
      expect(model).not.toHaveBeenCalled();
      expect(posts).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks expiry again after a cache miss, just before buying posts", async () => {
    vi.useFakeTimers();
    try {
      const expiresAtMs = Date.now() + 60_000;
      reserve.mockReturnValue({ granted: true, expiresAtMs, release: () => {} });
      posts.mockImplementation((_input, _ctx, options) => {
        expect(options?.cacheOnly).toBe(true);
        vi.setSystemTime(expiresAtMs);
        throw new Error("not cached");
      });
      const result = await runTriggerNow("audience-influencers");
      expect(result.result?.halted).toBe("newsfeed spend-ceiling");
      expect(posts).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the trigger reservation past the post deadline until billing settles", async () => {
    vi.useFakeTimers();
    const released = vi.fn();
    const live = Promise.withResolvers<never>();
    const started = Promise.withResolvers<void>();
    try {
      reserve.mockReturnValue({
        granted: true,
        expiresAtMs: Date.now() + 60_000,
        release: released,
      });
      posts.mockImplementation((_input, _ctx, options) => {
        if (options?.cacheOnly) throw new Error("not cached");
        started.resolve();
        return live.promise;
      });
      const done = runTriggerNow("audience-influencers");
      await started.promise;
      await vi.advanceTimersByTimeAsync(120_001);
      expect((await done).fired).toBe(true);
      expect(released).not.toHaveBeenCalled();
      live.reject(new Error("provider settled"));
      await Promise.resolve();
      expect(released).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["run now", "scheduled"])(
    "keeps local finder headroom after %s returns with an outstanding purchase",
    async (path) => {
      const config = loadConfig();
      saveConfig({ ...config, dailySpendCeilingUsd: 10 });
      reserve.mockImplementation(realReserve);
      const live = Promise.withResolvers<void>();
      const local = TRIGGERS.find((spec) => spec.name === "local-business")!;
      const run = vi.spyOn(local, "run").mockImplementation(async (_cfg, reservation) => {
        expect(reservation?.isActive()).toBe(true);
        reservation!.hold(live.promise);
        return {
          source: "find:free-pilot",
          candidates: 1,
          enqueued: 0,
          droppedIcp: 0,
          droppedDuplicate: 0,
          droppedEnrichment: 1,
          costUsd: 0,
          halted: "peopleSearch still outstanding",
        };
      });
      try {
        for (const spec of TRIGGERS)
          ledger.upsertTrigger({ name: spec.name, configJson: "{}", enabled: false });
        ledger.upsertTrigger({
          name: local.name,
          enabled: true,
          configJson: JSON.stringify({
            engine: "local",
            industries: ["Dentists"],
            locations: ["Vienna"],
            yourEdge: "clinic operations",
            researchProduct: false,
            maxCostUsd: 8,
          }),
        });
        if (path === "run now") expect((await runTriggerNow(local.name)).fired).toBe(true);
        else
          expect((await runDueTriggers()).find((result) => result.name === local.name)?.fired).toBe(
            true,
          );
        const competing = realReserve(3);
        if (competing.granted) competing.release();
        expect(competing.granted).toBe(false);
        live.resolve();
        await Promise.resolve();
        const afterSettlement = realReserve(3);
        if (afterSettlement.granted) afterSettlement.release();
        expect(afterSettlement.granted).toBe(true);
      } finally {
        live.resolve();
        await Promise.resolve();
        run.mockRestore();
        saveConfig(config);
      }
    },
  );

  it("runs a saved dry run without reserving budget, even at the ceiling", async () => {
    const config = loadConfig();
    saveConfig({ ...config, dailySpendCeilingUsd: 10 });
    const held = realReserve(10);
    try {
      expect(held.granted).toBe(true);
      for (const spec of TRIGGERS) {
        ledger.upsertTrigger({ name: spec.name, configJson: "{}", enabled: false });
      }
      const name = "audience-influencers";
      ledger.upsertTrigger({ name, enabled: true, configJson: JSON.stringify({ dryRun: true }) });
      expect(() => fireTriggerNow(name)).not.toThrow();
      await vi.waitFor(() => expect(ledger.getTrigger(name)?.running_started_at).toBeNull());
      ledger.updateTriggerLastPoll({ name, retryAfter: "2000-01-01T00:00:00.000Z", summary: {} });
      expect((await runTriggerNow(name)).fired).toBe(true);
      ledger.updateTriggerLastPoll({ name, retryAfter: "2000-01-01T00:00:00.000Z", summary: {} });
      expect((await runDueTriggers()).find((r) => r.name === name)?.fired).toBe(true);
      expect(reserve).not.toHaveBeenCalled();
      expect(following).not.toHaveBeenCalled();
      expect(queued()).toHaveLength(0);
    } finally {
      if (held.granted) held.release();
      saveConfig(config);
    }
  });

  it("treats an empty workspace channel list as no channel for a fresh candidate", async () => {
    following.mockResolvedValue(feed([user("fresh", { description: "Mail fresh@example.com" })]));
    const config = loadConfig();
    saveConfig({ ...config, channels: [] });
    try {
      const result = await run(opts);
      expect(result).toMatchObject({ enqueued: 0, costUsd: 0, halted: "no email or x channel" });
      expect(following).not.toHaveBeenCalled();
      expect(model).not.toHaveBeenCalled();
      expect(queued()).toHaveLength(0);
    } finally {
      saveConfig(config);
    }
  });

  it("honours a saved dryRun on the registered trigger: no paid call, no row", async () => {
    ledger.upsertTrigger({
      name: "audience-influencers",
      enabled: true,
      configJson: JSON.stringify({ dryRun: true }),
    });
    const out = await runTriggerNow("audience-influencers");
    expect(out.result).toMatchObject({ buyersRead: 0, enqueued: 0, costUsd: 0 });
    expect(following).not.toHaveBeenCalled();
    expect(queued()).toHaveLength(0);
  });

  it("reads posts through the shared newsfeed path: cache first, 429 waits and retries", async () => {
    _setNewsfeedSleep(async () => {});
    const live = posts.getMockImplementation();
    posts
      .mockRejectedValueOnce(new Error("not cached"))
      .mockRejectedValueOnce(
        Object.assign(new Error("rate limited"), {
          statusCode: 429,
          responseBody: JSON.stringify({ retry_after: 1 }),
        }),
      )
      .mockImplementation(live!);
    expect((await run(opts)).enqueued).toBe(1);
    expect(posts.mock.calls.map(([, , o]) => o)).toEqual([
      { cacheOnly: true },
      undefined,
      undefined,
    ]);
  });

  it("stops buying posts once the shared newsfeed breaker opens", async () => {
    following.mockResolvedValue(feed(["a", "b", "c", "d", "e"].map((h) => user(h))));
    posts.mockRejectedValue(new Error("tool execution failed"));
    const result = await run(opts);
    // Three transient failures open the breaker; the fourth candidate never calls.
    expect(result.dropsByReason).toMatchObject({
      "newsfeed failed": 3,
      "newsfeed circuit-open": 1,
    });
    expect(result.halted).toBe("newsfeed circuit-open");
    expect(posts.mock.calls.filter(([, , o]) => o?.cacheOnly !== true)).toHaveLength(3);
  });

  it("resolves channels before paid enrichment and queues only on an allowed channel", async () => {
    following.mockResolvedValue(
      feed([
        user("bio", { description: "Write to bio@example.com" }),
        user("lookup", { website: "https://lookup.example" }),
        user("none"),
      ]),
    );
    email.mockResolvedValue({ result: { email: "found@lookup.example", cost: 0.005 } });
    // Email only: the no-route candidate is dropped before classification or posts.
    let result = await withFinderChannels(["email"], () => run(opts));
    expect(result.dropsByReason["no email route"]).toBe(1);
    expect(model).toHaveBeenCalledTimes(2);
    expect(posts.mock.calls.map(([i]) => i.socialMediaUrl)).not.toContain("https://x.com/none");
    expect(queued().map((r) => [r.dedupe_key, r.channel])).toEqual([
      ["audience-influencers:bio", "email"],
      ["audience-influencers:lookup", "email"],
    ]);
    // X only, or X listed first: no email lookup and no email in the payload.
    for (const channels of [["x"], ["x", "email"]] as const) {
      ledger.close();
      ledger = new Ledger(":memory:");
      for (const handle of ["buyerone", "buyertwo", "buyerthree"]) buyer(handle);
      email.mockClear();
      result = await withFinderChannels([...channels], () => run(opts));
      expect(email).not.toHaveBeenCalled();
      expect(result.enqueued).toBe(3);
      expect(queued().every((r) => r.channel === "x")).toBe(true);
      expect(payloads().some((p) => "email" in p)).toBe(false);
    }
    // Neither email nor X: nothing is bought at all.
    following.mockClear();
    result = await withFinderChannels(["linkedin"], () => run(opts));
    expect(result).toMatchObject({ enqueued: 0, costUsd: 0, halted: "no email or x channel" });
    expect(following).not.toHaveBeenCalled();
  });

  it("drops a candidate whose email lookup finds nothing when X is excluded", async () => {
    following.mockResolvedValue(feed([user("lookup", { website: "https://lookup.example" })]));
    let result = await withFinderChannels(["email"], () => run(opts));
    expect(email).toHaveBeenCalledTimes(1);
    expect(result.dropsByReason).toEqual({ "no email found": 1 });
    expect(queued()).toHaveLength(0);
    // A failed lookup is counted once, and only when X cannot carry the row.
    email.mockRejectedValue(new Error("unavailable"));
    result = await withFinderChannels(["email"], () => run(opts));
    expect(result.dropsByReason).toEqual({ "email lookup failed": 1 });
    result = await run(opts);
    expect(result).toMatchObject({ enqueued: 1, dropsByReason: {} });
    expect(queued()[0]?.channel).toBe("x");
  });

  it("accepts uppercase-scheme dossier profile URLs and still rejects post URLs", async () => {
    buyer("upper", {
      source_profile_url: null,
      dossier_json: JSON.stringify({
        person: {
          articles: [{ url: "HTTPS://x.com/other/status/1" }],
          social_profiles: [{ url: "HTTPS://X.com/Upper" }],
        },
      }),
    });
    buyer("postonly", {
      source_profile_url: null,
      dossier_json: JSON.stringify({ person: { articles: ["HTTP://twitter.com/other/status/2"] } }),
    });
    await run(opts);
    const urls = following.mock.calls.map(([input]) => input.socialMediaUrl);
    expect(urls).toContain("https://x.com/upper");
    expect(urls).not.toContain("https://x.com/other");
    expect(urls).not.toContain("https://x.com/postonly");
  });

  it("never counts an unlabelled LinkedIn opt-out as engagement", async () => {
    const replies = {
      optout: "Please remove me from your list",
      engaged: "Sounds interesting, tell me more",
    };
    const ids = Object.entries(replies).map(([handle, body]) => {
      const id = buyer(handle);
      ledger.recordLinkedInReply({
        prospectId: id,
        source: "oneshot-linkedin",
        externalEventId: handle,
        occurredAt: new Date().toISOString(),
        body,
      });
      return id;
    });
    expect(ledger.listAudienceBuyers(true).map((p) => p.id)).toEqual([ids[1]]);
    await run({ ...opts, buyers: { engagedOnly: true }, minBuyers: 1 });
    expect(following.mock.calls.map(([input]) => input.socialMediaUrl)).toEqual([
      "https://x.com/engaged",
    ]);
  });
});
