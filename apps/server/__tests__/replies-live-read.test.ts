import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RepliesResult } from "@oneshot-gtm/shared-types";
import { Ledger } from "../../../packages/core/src/ledger.ts";

// The Replies list answers from the last mailbox read and starts the next one
// behind it; anything that hides a conversation still waits for a live read.

type Opts = { onSourceFailed?: (message: string) => void };
type Window = { emails: unknown[]; has_more: boolean };
let ledger: Ledger;
const listInbox = vi.fn<(opts: Opts) => Promise<Window>>();
vi.mock("../src/linkedin-client.ts", () => ({ callLinkedIn: vi.fn() }));
vi.mock("../src/linkedin-sync.ts", () => ({ refreshLinkedInInbox: async () => {} }));
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  getLedger: () => ledger,
  currentWorkspaceName: () => "default",
  syncSmartleadMailboxes: async () => {},
  linkedInMatches: () => [],
  listInbox: (opts: Opts) => listInbox(opts),
  listRepliesFrom: async () => [],
}));
const { getLinkedInInboxStore, getReplyReviewStore, getSharedDb } =
  await import("@oneshot-gtm/core");
const { _resetLiveInboxCache } = await import("../src/api/inbox.ts");
const { noteWrite } = await import("../src/api/shared-list.ts");
const { buildFetchHandler } = await import("../src/server.ts");
const handle = buildFetchHandler();
const review = getReplyReviewStore();
const linkedin = getLinkedInInboxStore();

const HOST = "http://127.0.0.1:3030";
const LOCAL = { host: "127.0.0.1:3030" };
const get = async (headers: Record<string, string> = LOCAL) =>
  (await (await handle(new Request(`${HOST}/api/replies`, { headers }))).json()) as RepliesResult;
const post = async (path: string, body: unknown) =>
  handle(
    new Request(`${HOST}${path}`, {
      method: "POST",
      headers: { ...LOCAL, origin: HOST, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const mail = (id: string, at = "2026-12-01T10:00:00.000Z") => ({
  id,
  from: "Known <known@example.org>",
  subject: "Re: hello",
  body: `Reply ${id}`,
  received_at: at,
  thread_id: "t1",
});
const answered = (...emails: unknown[]): Window => ({ emails, has_more: false });
const bodies = (r: RepliesResult) => r.threads.flatMap((t) => t.messages.map((m) => m.body));
/** A provider read that finishes when told to. */
function held() {
  const p = Promise.withResolvers<Window>();
  listInbox.mockReturnValueOnce(p.promise);
  return p;
}
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-02T12:00:00Z") });
  ledger = new Ledger(":memory:");
  ledger.upsertProspect({ email: "known@example.org", name: "Known" });
  review.db.exec("DELETE FROM review_threads; DELETE FROM review_sends");
  linkedin.db.exec("DELETE FROM accounts; DELETE FROM conversations; DELETE FROM messages");
  _resetLiveInboxCache();
  noteWrite();
  listInbox.mockReset().mockResolvedValue(answered());
});
afterEach(() => {
  ledger.close();
  vi.useRealTimers();
});

it("answers from the last read while one refresh runs, then shows what it found", async () => {
  listInbox.mockResolvedValueOnce(answered(mail("one")));
  expect(bodies(await get())).toEqual(["Reply one"]);

  later(60_000);
  const slow = held();
  const during = await get();
  expect(bodies(during)).toEqual(["Reply one"]);
  expect(during.refreshing).toBe(true);
  later(60_000);
  await get();
  expect(listInbox).toHaveBeenCalledTimes(2);

  slow.resolve(answered(mail("one"), mail("two", "2026-12-01T11:00:00.000Z")));
  await vi.waitFor(async () => expect(bodies(await get())).toEqual(["Reply one", "Reply two"]));
  expect((await get()).refreshing).toBeUndefined();
  expect(listInbox).toHaveBeenCalledTimes(2);
});

it("answers from the ledger when the first read after a start is slow", async () => {
  const id = ledger.getProspectByEmail("known@example.org")!.id;
  ledger.recordInboxReply({
    id: "stored",
    threadKey: "t1",
    prospectId: id,
    playName: "acme-play",
    fromEmail: "known@example.org",
    subject: "Re: hello",
    body: "Stored reply",
    receivedAt: "2026-12-01T10:00:00.000Z",
    sourceIdentityId: null,
    threadId: "t1",
    messageId: null,
    kind: "human",
  });
  const slow = held();
  const first = await get();
  expect(bodies(first)).toEqual(["Stored reply"]);
  expect(first).toMatchObject({ refreshing: true });
  expect(first.error).toBeUndefined();
  slow.resolve(answered());
});

it("keeps the last mail and says so when a refresh fails", async () => {
  listInbox.mockResolvedValueOnce(answered(mail("one")));
  await get();
  later(60_000);
  listInbox.mockRejectedValueOnce(new Error("all inbox sources failed"));
  await get();
  const after = await get();
  expect(bodies(after)).toEqual(["Reply one"]);
  expect(after.error).toBe("couldn't reach the inbox");
  // An ordinary failure is read again at the usual spacing, and clears.
  later(31_000);
  await get();
  expect((await get()).error).toBeUndefined();
  expect(listInbox).toHaveBeenCalledTimes(3);
});

it("reads less often while a provider refuses for quota, and returns to normal after", async () => {
  const refused = async (opts: Opts) => {
    opts.onSourceFailed?.("Gmail API failed (403): PERMISSION_DENIED — quota metric 'Total'");
    return answered();
  };
  listInbox.mockImplementationOnce(refused).mockImplementationOnce(refused);
  await get();
  const readsAfter = async (ms: number) => {
    later(ms);
    await get();
    await get();
    return listInbox.mock.calls.length;
  };
  expect(await readsAfter(31_000)).toBe(1);
  expect(await readsAfter(30_000)).toBe(2);
  expect(await readsAfter(61_000)).toBe(2);
  // Failing for another reason says nothing about the quota.
  listInbox.mockRejectedValueOnce(new Error("offline"));
  expect(await readsAfter(60_000)).toBe(3);
  expect(await readsAfter(61_000)).toBe(3);
  expect(await readsAfter(60_000)).toBe(4);
  expect(await readsAfter(31_000)).toBe(5);
});

it("a manual refresh waits for mail read after it was asked for", async () => {
  await get();
  later(60_000);
  const earlier = held();
  await get();
  const slow = held();
  let done = false;
  const refresh = post("/api/inbox/mailbox-refresh", {}).then((r) => {
    done = true;
    return r;
  });
  earlier.resolve(answered());
  await vi.waitFor(() => expect(listInbox).toHaveBeenCalledTimes(3));
  expect(done).toBe(false);
  slow.resolve(answered(mail("fresh")));
  expect((await refresh).status).toBe(200);
  expect(bodies(await get())).toEqual(["Reply fresh"]);
});

it("does not archive over a reply the live mailbox has and the page has not shown", async () => {
  listInbox.mockResolvedValueOnce(answered(mail("one")));
  const [t] = (await get()).threads;
  later(60_000);
  const slow = held();
  await get();
  const archive = post("/api/replies/state", {
    key: t!.key,
    action: "archive",
    observedReplyIds: ["one"],
  });
  slow.resolve(answered(mail("one"), mail("two", "2026-12-01T11:00:00.000Z")));
  expect((await archive).status).toBe(409);
});

it("answers repeated requests from one read until something is written", async () => {
  await get();
  const reads = vi.spyOn(review, "list");
  const [a, b] = await Promise.all([get(), get()]);
  expect(b).toEqual(a);
  await get();
  expect(reads).toHaveBeenCalledTimes(1);
  await post("/api/inbox/mailbox-refresh", {});
  await get();
  expect(reads).toHaveBeenCalledTimes(2);
  later(5_001);
  await get();
  expect(reads).toHaveBeenCalledTimes(3);
  reads.mockRestore();
});

it("never answers one member with a list read for another", async () => {
  const TAILNET = "gtm-host.tail1234.ts.net";
  process.env["ONESHOT_GTM_SHARED"] = mkdtempSync(
    join(process.env["ONESHOT_GTM_HOME"]!, "shared-list-"),
  );
  const members = ["olive", "mia", "ned"];
  const db = getSharedDb();
  for (const [i, name] of members.entries()) {
    const email = `${name}@example.com`;
    db.addMember({ email, name, role: i === 0 ? "owner" : "member" });
    linkedin.saveAccount({
      key: `wallet:${name}`,
      wallet: "wallet",
      workspace: "default",
      account: { id: name, status: "connected", allowed_actions: ["read"] } as never,
      sync: null,
      checkedAt: null,
      error: null,
      ownerMember: email,
    });
    linkedin.saveConversation(
      `wallet:${name}`,
      { id: "chat", attendees: [], attendees_synced: true, type: 0 } as never,
      [],
    );
    linkedin.saveMessages(`wallet:${name}`, [
      {
        id: `${name}-message`,
        conversation_id: "chat",
        direction: "inbound",
        text: `A note to ${name}`,
        sent_at: "2026-12-01T10:00:00Z",
        attachments: [],
      },
    ] as never);
  }
  db.allowHost(TAILNET);
  const lists = await Promise.all(
    members.map((name) =>
      get({
        host: `${TAILNET}:3030`,
        "x-forwarded-host": `${TAILNET}:3030`,
        "x-forwarded-for": "100.64.0.7",
        "tailscale-user-login": `${name}@example.com`,
        origin: `https://${TAILNET}:3030`,
      }),
    ),
  );
  expect(lists.map(bodies)).toEqual(members.map((name) => [`A note to ${name}`]));
});
