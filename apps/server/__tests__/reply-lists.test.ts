import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RepliesResult, ReplyThread, UnmatchedRepliesResult } from "@oneshot-gtm/shared-types";
import { Ledger } from "../../../packages/core/src/ledger.ts";
import type { MailboxMessage } from "../../../packages/core/src/mailbox-store.ts";

// The default Replies list leaves out mailbox email nobody is matched to: a
// sending mailbox holds tens of thousands of those threads. They are listed as
// summaries when asked for, and read in full one at a time.

let ledger: Ledger;
vi.mock("../src/linkedin-client.ts", () => ({ callLinkedIn: vi.fn() }));
vi.mock("../src/linkedin-sync.ts", () => ({ refreshLinkedInInbox: async () => {} }));
const sync = vi.fn(async (_force?: boolean, _only?: string[]) => {});
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  getLedger: () => ledger,
  syncSmartleadMailboxes: (force?: boolean, only?: string[]) => sync(force, only),
  currentWorkspaceName: () => "default",
  listInbox: async () => ({ emails: [], has_more: false }),
  listRepliesFrom: async () => [],
  mailboxHealth: () => [
    { identityId: IDENTITY, address: "me@example.com", status: "connected", error: null },
  ],
}));
const IDENTITY = "smartlead:me@example.com";
const { getReplyReviewStore } = await import("@oneshot-gtm/core");
const { repliesRoute, replyStateRoute, replyThreadRoute, unmatchedRepliesRoute } =
  await import("../src/api/replies.ts");
const { collectReplies, repliesCollectedAt } = await import("../src/api/replies-view.ts");
const review = getReplyReviewStore();

const LONG = `Interested. ${"word ".repeat(200)}`;
function receive(id: string, over: Partial<MailboxMessage> = {}): string {
  const threadKey = over.threadKey ?? `mailbox:${id}`;
  ledger.mailboxes.put({
    id: `mailbox:message:${id}`,
    identityId: IDENTITY,
    threadKey,
    messageId: `<${id}@example.org>`,
    references: [],
    gmailThreadId: null,
    from: `${id}@example.org`,
    to: ["me@example.com"],
    replyTo: null,
    subject: `Subject ${id}`,
    body: LONG,
    at: "2026-12-01T10:00:00.000Z",
    direction: "inbound",
    kind: "human",
    autoSubmitted: null,
    prospectId: null,
    ...over,
  });
  return `email:default:mailbox:${threadKey}`;
}
const get = (path: string) =>
  new Request(`http://127.0.0.1:3030${path}`, { headers: { host: "127.0.0.1:3030" } });
const body = async <T>(res: Promise<Response>) => (await (await res).json()) as T;
const listed = async () =>
  (await body<RepliesResult>(repliesRoute(get("/api/replies")))).threads.map((t) => t.key);
const unmatched = async () =>
  (await body<UnmatchedRepliesResult>(unmatchedRepliesRoute(get("/api/replies/unmatched"))))
    .threads;
const open = (key: string) =>
  replyThreadRoute(get(`/api/replies/thread?key=${encodeURIComponent(key)}`));
const archive = (key: string, observedReplyIds: string[]) =>
  replyStateRoute(
    new Request("http://127.0.0.1:3030/api/replies/state", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3030",
        origin: "http://127.0.0.1:3030",
        "content-type": "application/json",
      },
      body: JSON.stringify({ key, action: "archive", observedReplyIds }),
    }),
  );

beforeEach(() => {
  ledger = new Ledger(":memory:");
  review.db.exec("DELETE FROM review_threads; DELETE FROM review_sends");
});
afterEach(() => {
  ledger.close();
  vi.useRealTimers();
});

it("lists a prospect's reply by default and everyone else's only when asked", async () => {
  const id = ledger.upsertProspect({ email: "known@example.org", name: "Known" });
  const known = receive("known", { prospectId: id });
  const stranger = receive("stranger");
  expect(await listed()).toEqual([known]);

  const [row, ...others] = await unmatched();
  expect(others).toEqual([]);
  expect(row).toMatchObject({ key: stranger, summary: true, needsReply: true, prospectId: null });
  expect(row!.email).toBeUndefined();
  expect(row!.messages[0]!.body.length).toBeLessThan(LONG.length);
  // Listing it has not put it in the default list.
  expect(await listed()).toEqual([known]);
});

it("opens an unmatched thread in full, with mail that arrived since it was listed", async () => {
  const key = receive("stranger");
  await unmatched();
  receive("later", {
    threadKey: "mailbox:stranger",
    body: "One more thing",
    at: "2026-12-01T11:00:00.000Z",
  });
  const t = await body<ReplyThread>(open(key));
  expect(t.summary).toBeUndefined();
  expect(t.messages.map((m) => m.body)).toEqual([LONG, "One more thing"]);
  expect(t.email?.fromEmail).toBe("later@example.org");
  expect((await open("email:default:mailbox:nowhere")).status).toBe(400);
});

it("syncs the opened thread's mailbox first, and shows stored mail when that fails", async () => {
  const key = receive("stranger");
  await unmatched();
  sync.mockImplementationOnce(async () => {
    receive("later", { threadKey: "mailbox:stranger", at: "2026-12-01T11:00:00.000Z" });
  });
  expect((await body<ReplyThread>(open(key))).messages).toHaveLength(2);
  expect(sync).toHaveBeenLastCalledWith(false, [IDENTITY]);
  sync.mockRejectedValueOnce(new Error("offline"));
  expect((await body<ReplyThread>(open(key))).messages).toHaveLength(2);
});

it("reads and saves only the thread it opens", async () => {
  const id = ledger.upsertProspect({ email: "known@example.org", name: "Known" });
  const known = receive("known", { prospectId: id });
  const other = receive("other", { prospectId: id });
  await listed();
  for (const name of ["known", "other"])
    receive(`${name}-later`, {
      threadKey: `mailbox:${name}`,
      prospectId: id,
      at: "2026-12-01T11:00:00.000Z",
    });
  const read = vi.spyOn(ledger.mailboxes, "inThreads");
  const t = await body<ReplyThread>(open(known));
  expect(t.messages).toHaveLength(2);
  expect(t.matchedProspect?.name).toBe("Known");
  expect(read.mock.results.flatMap((r) => r.value)).toHaveLength(2);
  expect(review.get(other)?.messages).toHaveLength(1);
});

it("moves a thread to the default list once it is matched", async () => {
  const key = receive("stranger");
  expect((await unmatched()).map((t) => t.key)).toEqual([key]);
  const id = ledger.upsertProspect({ email: "someone@example.org", name: "Someone" });
  ledger.mailboxes.associate("mailbox:stranger", id);
  expect(await listed()).toEqual([key]);
  expect(await unmatched()).toEqual([]);
});

it("reads the whole mailbox once, then only threads with newly stored mail", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T12:00:00Z") });
  const old = receive("old");
  expect((await unmatched()).map((t) => t.key)).toEqual([old]);
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
  await unmatched();
  // Backfilled: its own date is older than anything read so far.
  const backfilled = receive("backfilled", { at: "2026-10-01T10:00:00.000Z" });
  const read = vi.spyOn(ledger.mailboxes, "inThreads");
  expect((await unmatched()).map((t) => t.key)).toEqual([old, backfilled]);
  expect(read.mock.results[0]!.value).toHaveLength(1);
});

it("reads an old thread again when its stored mail changed without a new message", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T12:00:00Z") });
  receive("old", { bounces: [] });
  receive("untouched", { bounces: [] });
  expect((await unmatched()).map((t) => t.needsReply)).toEqual([true, true]);
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
  await unmatched();
  const message = ledger.mailboxes.get("mailbox:message:old")!;
  ledger.mailboxes.reclassify(message, "auto", []);
  const read = vi.spyOn(ledger.mailboxes, "inThreads");
  expect((await unmatched()).filter((t) => t.needsReply).map((t) => t.name)).toEqual([
    "untouched@example.org",
  ]);
  expect(read.mock.results[0]!.value).toHaveLength(1);

  vi.setSystemTime(new Date("2026-12-20T12:00:00Z"));
  await unmatched();
  ledger.mailboxes.markHistoryComplete("mailbox:untouched");
  await unmatched();
  expect(read.mock.results.at(-1)!.value).toHaveLength(1);
});

it("reads the whole mailbox again after a restart, so a restored ledger wins", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T12:00:00Z") });
  const key = receive("stranger");
  await unmatched();
  // The review store keeps a reply the restored ledger does not have.
  receive("later", { threadKey: "mailbox:stranger", at: "2026-12-01T11:00:00.000Z" });
  await unmatched();
  expect(review.get(key)?.messages).toHaveLength(2);
  ledger.close();
  ledger = new Ledger(":memory:");
  receive("stranger");
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
  await unmatched();
  expect(review.get(key)?.messages).toHaveLength(1);
});

it("does not hide an unmatched thread whose new reply the page has not shown", async () => {
  const key = receive("stranger");
  await unmatched();
  receive("later", { threadKey: "mailbox:stranger", at: "2026-12-01T11:00:00.000Z" });
  expect((await archive(key, ["mailbox:message:stranger"])).status).toBe(409);
  const both = ["mailbox:message:stranger", "mailbox:message:later"];
  expect((await archive(key, both)).status).toBe(200);
  expect((await unmatched())[0]!.archivedAt).not.toBeNull();
});

it("counts as a full read for background drafts only when new unmatched mail was read", async () => {
  const key = receive("stranger");
  const before = repliesCollectedAt();
  await listed();
  expect(repliesCollectedAt()).toBe(before);
  expect(review.get(key)).toBeNull();
  await collectReplies(get("/api/replies"), null, "new");
  expect(repliesCollectedAt()).toBeGreaterThan(before);
  expect(review.get(key)?.canGenerate).toBe(true);
});
