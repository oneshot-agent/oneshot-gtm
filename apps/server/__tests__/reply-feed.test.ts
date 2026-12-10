import { beforeEach, expect, it, vi } from "vitest";
import type { ReplyThread } from "@oneshot-gtm/shared-types";
const buy = vi.fn();
vi.mock("@oneshot-gtm/find", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/find")>("@oneshot-gtm/find")),
  safePersonNewsfeed: (...a: unknown[]) => buy(...a),
}));
const { getSharedDb, paidCacheKey } = await import("@oneshot-gtm/core");
const { ensureReplyFeed, replyFeedSeed, storedReplyPosts, _resetReplyFeed } =
  await import("../src/api/reply-feed.ts");

const PROFILE = "https://www.linkedin.com/in/mara-quist";
const thread = (body: string, profileUrl = PROFILE): ReplyThread =>
  ({
    key: "linkedin:w:a:chat",
    channel: "linkedin",
    name: "Mara Quist",
    workspace: null,
    prospectId: null,
    profileUrl,
    intent: null,
    messages: [
      {
        id: "n",
        direction: "outbound",
        body: "hey Mara - good to connect.",
        at: "2026-10-01",
        human: true,
      },
      { id: "r", direction: "inbound", body, at: "2026-10-02", human: true },
    ],
  }) as unknown as ReplyThread;

function storeCapture(fetchedAt: string) {
  getSharedDb().setPaidCache({
    key: paidCacheKey("research.newsfeed", { socialMediaUrl: PROFILE }),
    callType: "research.newsfeed",
    status: "ok",
    resultJson: JSON.stringify({
      status: "completed",
      result: [{ content: "Moving dispatch off spreadsheets", posted_at: "2026-09-20T00:00:00Z" }],
    }),
    costUsd: 0.07,
    fetchedAt,
  });
}

beforeEach(() => {
  _resetReplyFeed();
  getSharedDb().clearPaidCache();
  buy.mockReset().mockResolvedValue({ status: "skipped", reason: "spend-ceiling", costUsd: 0 });
});

it("buys one read for a pleasantry with no capture stored, once per person", async () => {
  await ensureReplyFeed(thread("Definitely"));
  await ensureReplyFeed(thread("Definitely"));
  expect(buy).toHaveBeenCalledTimes(1);
  expect(buy.mock.calls[0]![0]).toBe(PROFILE);
});

it("reads a stored capture at any age and never buys again", async () => {
  storeCapture("2026-09-21T00:00:00Z");
  await ensureReplyFeed(thread("Mara reacted 👍"));
  expect(buy).not.toHaveBeenCalled();
  expect(storedReplyPosts(thread("Definitely"), new Date("2026-12-10"))).toEqual({
    capturedAt: "2026-09-21T00:00:00.000Z",
    lines: ["- 2026-09-20: Moving dispatch off spreadsheets"],
  });
});

it("buys nothing for a real message or a chat known only by a provider id", async () => {
  await ensureReplyFeed(thread("How does billing work?"));
  expect(
    replyFeedSeed(
      thread("Definitely", "https://www.linkedin.com/in/ACoAAAAvhzQB9JoOPD8cBLgWsDf8Hh"),
    ),
  ).toBeNull();
  await ensureReplyFeed(
    thread("Definitely", "https://www.linkedin.com/in/ACoAAAAvhzQB9JoOPD8cBLgWsDf8Hh"),
  );
  expect(buy).not.toHaveBeenCalled();
});
