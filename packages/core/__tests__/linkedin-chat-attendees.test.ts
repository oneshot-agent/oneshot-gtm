import { beforeEach, expect, it, vi } from "vitest";

// OneShot lists some chats before it has read who is in them: no attendees,
// no name. The store keeps participants it learns elsewhere, a removed
// connection's identified people carry over, and a bounded paid sync run
// asks OneShot to fill the rest.

const paused = vi.hoisted(() => ({ value: false }));
vi.mock("../src/platform-health.ts", async () => ({
  ...(await vi.importActual<typeof import("../src/platform-health.ts")>(
    "../src/platform-health.ts",
  )),
  isPlatformPaused: () => paused.value,
  platformPauseReason: () => (paused.value ? "OneShot is paused" : null),
}));

const { getLinkedInInboxStore, rememberLinkedInViewIdentity } =
  await import("../src/linkedin-inbox.ts");
const { getReplyReviewStore } = await import("../src/reply-review-store.ts");
const {
  ATTENDEE_NO_PROGRESS_MS,
  ATTENDEE_RETRY_MS,
  ATTENDEE_RUN_INTERVAL_MS,
  fillLinkedInChatAttendees,
  linkedInChatsAwaitingAttendees,
} = await import("../src/linkedin-chat-attendees.ts");

const store = getLinkedInInboxStore();
const LIVE = "wallet-b:live";
const OLD = "wallet-a:old";
const PEER = "ACoAAPeerProviderId0001";
const NOW = Date.parse("2026-12-10T12:00:00Z");

function account(key: string, o: { removed?: boolean; actions?: string[] } = {}) {
  const [wallet, id] = key.split(":") as [string, string];
  store.saveAccount({
    key,
    wallet,
    workspace: "alpha",
    account: {
      id,
      member_urn: "member-a",
      status: "connected",
      allowed_actions: o.actions ?? ["read", "reply", "view_profile"],
    } as never,
    sync: null,
    checkedAt: null,
    error: null,
    ...(o.removed ? { removedAt: "2026-12-01T00:00:00Z" } : {}),
  });
}

const peerAttendee = {
  is_self: false,
  provider_id: PEER,
  name: "Pat Peer",
  profile_url: "https://www.linkedin.com/in/pat-peer",
  occupation: "Head of Data at Example Co",
  headline: null,
  location: null,
  network_distance: null,
};

function conversation(id: string, o: { synced?: boolean; at?: string } = {}) {
  return {
    id,
    provider_chat_id: `${id}-provider`,
    name: o.synced ? "Pat Peer" : null,
    subject: null,
    type: o.synced ? 0 : null,
    attendees: o.synced ? [peerAttendee] : [],
    attendees_synced: !!o.synced,
    unread_count: 0,
    archived: false,
    read_only: 0,
    muted_until: null,
    last_message_at: o.at ?? "2026-12-01T10:00:00.000Z",
    updated_at: o.at ?? "2026-12-01T10:00:00.000Z",
  } as never;
}

function reply(accountKey: string, chat: string, at = "2026-12-01T10:00:00.000Z") {
  store.saveMessages(accountKey, [
    {
      id: `${chat}-in`,
      conversation_id: chat,
      provider_message_id: `${chat}-in-p`,
      direction: "inbound",
      sender_provider_id: PEER,
      sender_name: null,
      text: "Sounds good",
      sent_at: at,
      attachments: [],
    },
  ] as never);
}

beforeEach(() => {
  store.db.exec(
    "DELETE FROM accounts;DELETE FROM conversations;DELETE FROM messages;DELETE FROM identities;DELETE FROM progress;",
  );
  getReplyReviewStore().db.exec("DELETE FROM review_leases");
  paused.value = false;
  account(LIVE);
});

it("keeps known participants when a listing arrives without them", () => {
  store.saveConversation(LIVE, conversation("c1", { synced: true }), []);
  store.saveConversation(LIVE, conversation("c1"), []);
  const c = store.threadForConversation(LIVE, "c1")!.conversation;
  expect(c.attendees_synced).toBe(true);
  expect(c.attendees.map((a) => a.name)).toEqual(["Pat Peer"]);
  expect(c.name).toBe("Pat Peer");
});

it("fills a chat's participants only while its own have not synced", () => {
  store.saveConversation(LIVE, conversation("stub"), []);
  store.saveConversation(LIVE, conversation("synced", { synced: true }), []);
  const other = { attendees: [{ ...peerAttendee, name: "Someone Else" }], type: 0, name: null };
  expect(store.fillAttendees(store.threadForConversation(LIVE, "stub")!.key, other)).toBe(true);
  expect(store.fillAttendees(store.threadForConversation(LIVE, "synced")!.key, other)).toBe(false);
  const stub = store.threadForConversation(LIVE, "stub")!.conversation;
  expect(stub.attendees_synced).toBe(true);
  expect(stub.type).toBe(0);
  expect(store.threadForConversation(LIVE, "synced")!.conversation.attendees[0]!.name).toBe(
    "Pat Peer",
  );
  // The filled participant is identified on this connection too.
  expect(store.identity(LIVE, PEER)?.profile).toBe("linkedin.com/in/pat-peer");
});

it("lets a synced participant replace a send's inference, never a verified identity", () => {
  store.saveIdentity(LIVE, {
    providerId: PEER,
    profile: "linkedin.com/in/someone-sent-to",
    name: null,
    resolvedAt: "2026-12-01T00:00:00Z",
    fromSend: true,
  });
  store.saveConversation(LIVE, conversation("c1", { synced: true }), []);
  expect(store.identity(LIVE, PEER)).toMatchObject({ profile: "linkedin.com/in/pat-peer" });
  expect(store.identity(LIVE, PEER)?.fromSend).toBeUndefined();
  store.saveConversation(
    LIVE,
    {
      ...(conversation("c2", { synced: true }) as object),
      attendees: [{ ...peerAttendee, profile_url: "https://www.linkedin.com/in/other-slug" }],
    } as never,
    [],
  );
  expect(store.identity(LIVE, PEER)?.profile).toBe("linkedin.com/in/pat-peer");
});

it("copies verified identities from another connection, not inferences or failures", () => {
  account(OLD, { removed: true });
  const at = "2026-12-01T00:00:00Z";
  store.saveIdentity(OLD, {
    providerId: "a",
    profile: "linkedin.com/in/a",
    name: "A",
    resolvedAt: at,
  });
  store.saveIdentity(OLD, {
    providerId: "b",
    profile: "linkedin.com/in/b",
    name: null,
    resolvedAt: at,
    fromSend: true,
  });
  store.saveIdentity(OLD, {
    providerId: "c",
    profile: null,
    name: null,
    resolvedAt: at,
    failure: { code: "target_not_found", message: "gone" },
  });
  store.saveIdentity(OLD, {
    providerId: "d",
    profile: "linkedin.com/in/d",
    name: "D",
    resolvedAt: at,
  });
  store.saveIdentity(OLD, {
    providerId: "e",
    profile: "linkedin.com/in/e",
    name: "E",
    resolvedAt: at,
  });
  // The live connection already knows d (kept) and holds only an inference for e (replaced).
  store.saveIdentity(LIVE, {
    providerId: "d",
    profile: "linkedin.com/in/d2",
    name: null,
    resolvedAt: at,
  });
  store.saveIdentity(LIVE, {
    providerId: "e",
    profile: "linkedin.com/in/x",
    name: null,
    resolvedAt: at,
    fromSend: true,
  });
  expect(store.inheritIdentities(OLD, LIVE)).toBe(2);
  expect(store.identity(LIVE, "a")?.name).toBe("A");
  expect(store.identity(LIVE, "b")).toBeNull();
  expect(store.identity(LIVE, "c")).toBeNull();
  expect(store.identity(LIVE, "d")?.profile).toBe("linkedin.com/in/d2");
  expect(store.identity(LIVE, "e")).toMatchObject({ profile: "linkedin.com/in/e", name: "E" });
  expect(store.inheritIdentities(OLD, LIVE)).toBe(0);
});

it("lists chats with a reply whose participants have not synced, newest first", () => {
  store.saveConversation(LIVE, conversation("old", { at: "2026-11-01T00:00:00.000Z" }), []);
  store.saveConversation(LIVE, conversation("new", { at: "2026-12-05T00:00:00.000Z" }), []);
  store.saveConversation(LIVE, conversation("quiet"), []);
  store.saveConversation(LIVE, conversation("known", { synced: true }), []);
  for (const id of ["old", "new", "known"]) reply(LIVE, id);
  expect(linkedInChatsAwaitingAttendees(store, LIVE).map((t) => t.conversation.id)).toEqual([
    "new",
    "old",
  ]);
});

function caller(answers: Record<string, unknown> = {}) {
  return vi.fn(async (_workspace: string, op: { kind: string }) => {
    const answer = answers[op.kind];
    if (answer instanceof Error) throw answer;
    return (answer ?? {}) as never;
  });
}
const idle = { sync_state: "complete", active_run: null };

it("does nothing without chats waiting, or on an account that cannot read", async () => {
  const call = caller({ status: idle });
  expect(
    (await fillLinkedInChatAttendees({ store, accountKey: LIVE, call, write: true, now: NOW }))
      .outcome,
  ).toBe("none");
  account(LIVE, { actions: ["reply"] });
  store.saveConversation(LIVE, conversation("c1"), []);
  reply(LIVE, "c1");
  expect(
    (await fillLinkedInChatAttendees({ store, accountKey: LIVE, call, write: true, now: NOW }))
      .outcome,
  ).toBe("unavailable");
  expect(call).not.toHaveBeenCalled();
});

it("buys one sync run under a saved key, then waits for it to land", async () => {
  store.saveConversation(LIVE, conversation("c1"), []);
  reply(LIVE, "c1");
  const call = caller({ status: idle, sync: { request_id: "req-1", status: "processing" } });
  const dry = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: false,
    now: NOW,
  });
  expect(dry).toMatchObject({ outcome: "would_request", waiting: 1 });
  expect(call.mock.calls.map((c) => c[1].kind)).toEqual(["status"]);
  expect(store.progress(`attendees:${LIVE}`)).toBeNull();

  const r = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: NOW,
  });
  expect(r).toMatchObject({ outcome: "requested", requestId: "req-1", waiting: 1 });
  const sync = call.mock.calls.find((c) => c[1].kind === "sync")![1] as never as {
    accountId: string;
    idempotencyKey: string;
  };
  expect(sync.accountId).toBe("live");
  expect(sync.idempotencyKey).toMatch(/[0-9a-f-]{36}/);
  expect(store.progress(`attendees:${LIVE}`)).toMatchObject({
    lastRunAt: new Date(NOW).toISOString(),
    waitingAtLastRun: ["c1"],
  });

  call.mockClear();
  const soon = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: NOW + ATTENDEE_RUN_INTERVAL_MS - 1,
  });
  expect(soon.outcome).toBe("waiting");
  expect(call).not.toHaveBeenCalled();
});

it("backs off for a day when the last run filled nothing, then tries once more", async () => {
  store.saveConversation(LIVE, conversation("c1"), []);
  reply(LIVE, "c1");
  const call = caller({ status: idle, sync: { request_id: "req-1" } });
  await fillLinkedInChatAttendees({ store, accountKey: LIVE, call, write: true, now: NOW });
  const later = NOW + ATTENDEE_RUN_INTERVAL_MS + 1;
  const stalled = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: later,
  });
  expect(stalled).toMatchObject({ outcome: "backoff", detail: "the last run filled no chat" });
  call.mockClear();
  const again = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: later + ATTENDEE_NO_PROGRESS_MS + 1,
  });
  expect(again.outcome).toBe("requested");
  expect(call.mock.calls.map((c) => c[1].kind)).toEqual(["status", "sync"]);
});

it("buys again once the last run filled chats", async () => {
  for (const id of ["c1", "c2"]) {
    store.saveConversation(LIVE, conversation(id), []);
    reply(LIVE, id);
  }
  const call = caller({ status: idle, sync: { request_id: "req-1" } });
  await fillLinkedInChatAttendees({ store, accountKey: LIVE, call, write: true, now: NOW });
  store.saveConversation(LIVE, conversation("c1", { synced: true }), []);
  const r = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: NOW + ATTENDEE_RUN_INTERVAL_MS + 1,
  });
  expect(r).toMatchObject({ outcome: "requested", waiting: 1 });
});

it("counts a run that filled a chat as progress even when another chat started waiting", async () => {
  store.saveConversation(LIVE, conversation("c1"), []);
  reply(LIVE, "c1");
  const call = caller({ status: idle, sync: { request_id: "req-1" } });
  await fillLinkedInChatAttendees({ store, accountKey: LIVE, call, write: true, now: NOW });
  store.saveConversation(LIVE, conversation("c1", { synced: true }), []);
  store.saveConversation(LIVE, conversation("c2"), []);
  reply(LIVE, "c2");
  const r = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: NOW + ATTENDEE_RUN_INTERVAL_MS + 1,
  });
  expect(r).toMatchObject({ outcome: "requested", waiting: 1 });
});

it("retries a key another process left pending, and judges its run by the chats waiting then", async () => {
  for (const id of ["c1", "c2"]) store.saveConversation(LIVE, conversation(id), []);
  reply(LIVE, "c1");
  store.saveProgress(`attendees:${LIVE}`, {
    pending: { idempotencyKey: "key-k", at: new Date(NOW).toISOString(), waiting: ["c1"] },
  });
  // The run filled c1 before its answer was lost; c2 started waiting since.
  store.saveConversation(LIVE, conversation("c1", { synced: true }), []);
  reply(LIVE, "c2");
  const call = caller({ status: idle, sync: { request_id: "req-k" } });
  const r = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: NOW,
  });
  expect(r.outcome).toBe("requested");
  expect(call.mock.calls.map((c) => c[1])).toEqual([
    { kind: "sync", accountId: "live", idempotencyKey: "key-k" },
  ]);
  expect(store.progress(`attendees:${LIVE}`)).toMatchObject({ waitingAtLastRun: ["c1"] });
  const next = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: NOW + ATTENDEE_RUN_INTERVAL_MS + 1,
  });
  expect(next.outcome).toBe("requested");
});

it("waits while a sync run is in progress, and buys nothing", async () => {
  store.saveConversation(LIVE, conversation("c1"), []);
  reply(LIVE, "c1");
  const call = caller({ status: { sync_state: "syncing", active_run: { run_id: "r" } } });
  const r = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: NOW,
  });
  expect(r.outcome).toBe("waiting");
  expect(call.mock.calls.map((c) => c[1].kind)).toEqual(["status"]);
});

it("keeps the key through a failure and retries under it; a consumed key is dropped", async () => {
  store.saveConversation(LIVE, conversation("c1"), []);
  reply(LIVE, "c1");
  const down = caller({ status: idle, sync: new Error("tool unavailable") });
  const failed = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call: down,
    write: true,
    now: NOW,
  });
  expect(failed).toMatchObject({ outcome: "backoff", detail: "tool unavailable" });
  const key = (
    down.mock.calls.find((c) => c[1].kind === "sync")![1] as never as {
      idempotencyKey: string;
    }
  ).idempotencyKey;
  const held = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call: down,
    write: true,
    now: NOW + 60_000,
  });
  expect(held.outcome).toBe("backoff");

  const used = caller({
    status: idle,
    sync: new Error("Idempotency-Key was already used for a different request"),
  });
  const retried = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call: used,
    write: true,
    now: NOW + 3600_000,
  });
  // The retry goes straight to the run under the saved key.
  expect(used.mock.calls.map((c) => c[1].kind)).toEqual(["sync"]);
  expect((used.mock.calls[0]![1] as never as { idempotencyKey: string }).idempotencyKey).toBe(key);
  // A consumed key is not a bought run: the key is dropped and the next try checks runs first.
  expect(retried.outcome).toBe("backoff");
  expect(
    store.progress<{ pending?: unknown; lastRunAt?: string }>(`attendees:${LIVE}`),
  ).toMatchObject({
    error: expect.stringMatching(/already used/),
  });
  expect(store.progress<{ pending?: unknown }>(`attendees:${LIVE}`)?.pending).toBeUndefined();
  const fresh = caller({ status: idle, sync: { request_id: "req-2" } });
  const after = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call: fresh,
    write: true,
    now: NOW + 3600_000 + ATTENDEE_RETRY_MS + 1,
  });
  expect(after.outcome).toBe("requested");
  expect(fresh.mock.calls.map((c) => c[1].kind)).toEqual(["status", "sync"]);
  expect((fresh.mock.calls[1]![1] as never as { idempotencyKey: string }).idempotencyKey).not.toBe(
    key,
  );
});

it("buys nothing while OneShot is paused", async () => {
  store.saveConversation(LIVE, conversation("c1"), []);
  reply(LIVE, "c1");
  paused.value = true;
  const call = caller({ status: idle });
  const r = await fillLinkedInChatAttendees({
    store,
    accountKey: LIVE,
    call,
    write: true,
    now: NOW,
  });
  expect(r).toMatchObject({ outcome: "backoff", detail: "OneShot is paused" });
  expect(call).not.toHaveBeenCalled();
});

it("remembers who a profile view named, under the profile it returned", () => {
  expect(
    rememberLinkedInViewIdentity("live", {
      provider_id: PEER,
      public_identifier: "pat-peer-renamed",
      name: "Pat Peer",
    }),
  ).toBe(true);
  expect(store.identity(LIVE, PEER)).toMatchObject({
    // The profile the view returned, not the URL it was asked for.
    profile: "linkedin.com/in/pat-peer-renamed",
    name: "Pat Peer",
  });
  // Viewed by provider id: the public identifier names the profile.
  expect(
    rememberLinkedInViewIdentity("live", {
      external_id: "ACoAAOther0000000001",
      public_identifier: "other-person",
    }),
  ).toBe(true);
  expect(store.identity(LIVE, "ACoAAOther0000000001")?.profile).toBe(
    "linkedin.com/in/other-person",
  );
  // No provider id, no public profile, or an account this store does not hold: nothing.
  expect(rememberLinkedInViewIdentity("live", { name: "X", public_identifier: "x" })).toBe(false);
  expect(rememberLinkedInViewIdentity("live", { provider_id: "ACoAAY" })).toBe(false);
  expect(
    rememberLinkedInViewIdentity("gone", {
      provider_id: "ACoAAX",
      public_identifier: "x",
    }),
  ).toBe(false);
});

it("records a reply once when a live copy of the chat matches after a removed one did", async () => {
  const { Ledger } = await import("../src/ledger.ts");
  const { join } = await import("node:path");
  const { mkdirSync } = await import("node:fs");
  const home = join(process.env.ONESHOT_GTM_HOME!, `copies-${Date.now()}`);
  mkdirSync(home, { recursive: true });
  const ledger = new Ledger(join(home, "ledger.sqlite"));
  const prospectId = ledger.upsertProspect({
    name: "Pat Peer",
    email: "pat@example.com",
    linkedin_url: "https://www.linkedin.com/in/pat-peer",
  });
  const matches = [
    { workspace: "alpha", home, prospectId, name: "Pat Peer", profile: "linkedin.com/in/pat-peer" },
  ];
  const say = (accountKey: string, chat: string, id: string, text: string, at: string) =>
    store.saveMessages(accountKey, [
      {
        id,
        conversation_id: chat,
        provider_message_id: `${id}-p`,
        direction: "inbound",
        sender_provider_id: PEER,
        sender_name: null,
        text,
        sent_at: at,
        attachments: [],
      },
    ] as never);
  const replies = () =>
    ledger
      .listChannelEventsForProspect(prospectId)
      .filter((e) => e.event_type === "reply")
      .map((e) => e.external_event_id)
      .toSorted();
  account(OLD, { removed: true });
  store.saveConversation(OLD, conversation("old-chat", { synced: true }), matches);
  say(OLD, "old-chat", "old-1", "Happy to talk next week", "2026-12-01T10:00:00.000Z");
  store.deliverAll(store.threads(OLD), matches);
  expect(replies()).toEqual([`${OLD}:old-1`]);

  // The live copy, its participants unsynced, matches once the identity carries over.
  store.saveConversation(LIVE, conversation("live-chat"), matches);
  say(LIVE, "live-chat", "live-1", "Happy to talk next week", "2026-12-01T10:00:01.500Z");
  store.inheritIdentities(OLD, LIVE);
  store.saveConversation(
    LIVE,
    store.threadForConversation(LIVE, "live-chat")!.conversation,
    matches,
  );
  expect(store.threadForConversation(LIVE, "live-chat")!.owner).toMatchObject({ prospectId });
  store.deliverAll(store.threads(LIVE), matches);
  expect(replies()).toEqual([`${OLD}:old-1`]);

  // A new reply only the live connection holds is recorded.
  say(LIVE, "live-chat", "live-2", "Tuesday works", "2026-12-02T10:00:00.000Z");
  store.deliverAll(store.threads(LIVE), matches);
  expect(replies()).toEqual([`${LIVE}:live-2`, `${OLD}:old-1`].toSorted());

  // A second identical message on the live copy does not stand for the same old one.
  say(LIVE, "live-chat", "live-3", "Happy to talk next week", "2026-12-01T10:00:02.000Z");
  store.deliverAll(store.threads(LIVE), matches);
  expect(replies()).toContain(`${LIVE}:live-3`);

  // Reassigned to another prospect, the live copy's reply stays the first prospect's.
  expect(store.messageEventIds(LIVE, "live-1")).toContain(`${OLD}:old-1`);
  const other = ledger.upsertProspect({ name: "Sam Other", email: "sam@example.com" });
  store.assign(store.threadForConversation(LIVE, "live-chat")!.key, {
    workspace: "alpha",
    prospectId: other,
  });
  store.deliverAll(store.threads(LIVE), [...matches, { ...matches[0]!, prospectId: other }]);
  expect(
    ledger.listChannelEventsForProspect(other).filter((e) => e.event_type === "reply"),
  ).toEqual([]);
  expect(replies()).toContain(`${OLD}:old-1`);

  // An event a message adopted only for suppression (another prospect owns the chat) is
  // not adopted again by a second identical message.
  say(OLD, "old-chat", "old-2", "See you then", "2026-12-03T10:00:00.000Z");
  store.deliverAll(store.threads(OLD), matches);
  store.saveConversation(LIVE, conversation("live-chat-2"), matches);
  store.assign(store.threadForConversation(LIVE, "live-chat-2")!.key, {
    workspace: "alpha",
    prospectId: other,
  });
  say(LIVE, "live-chat-2", "live-a", "See you then", "2026-12-03T10:00:01.000Z");
  say(LIVE, "live-chat-2", "live-b", "See you then", "2026-12-03T10:00:02.000Z");
  store.deliverAll(
    [store.threadForConversation(LIVE, "live-chat-2")!],
    [...matches, { ...matches[0]!, prospectId: other }],
  );
  const adopters = ["live-a", "live-b"].filter((id) =>
    store.messageEventIds(LIVE, id).includes(`${OLD}:old-2`),
  );
  expect(adopters).toHaveLength(1);

  // Another LinkedIn member's identical message is that member's own reply.
  const OTHER = "wallet-c:other";
  store.saveAccount({
    ...store.account(LIVE)!,
    key: OTHER,
    account: { ...store.account(LIVE)!.account, id: "other", member_urn: "member-b" },
  });
  store.saveConversation(OTHER, conversation("other-chat", { synced: true }), matches);
  say(OTHER, "other-chat", "other-1", "Tuesday works", "2026-12-02T10:00:01.000Z");
  store.deliverAll(store.threads(OTHER), matches);
  expect(replies()).toContain(`${OTHER}:other-1`);
  ledger.close();
});

it.each([LIVE, "wallet-b:replacement"])(
  "defers a merge while %s waits for status",
  async (active) => {
    const replacement = "wallet-b:replacement";
    account(replacement);
    store.saveConversation(active, conversation("merge-chat"), []);
    reply(active, "merge-chat");
    let resume!: () => void;
    const held = new Promise<void>((resolve) => (resume = resolve));
    const call = vi.fn(async (workspace, op) => {
      if (op.kind === "status") {
        await held;
        return { sync_state: "idle" };
      }
      return { request_id: "merge-run" };
    });
    const filling = fillLinkedInChatAttendees({
      store,
      accountKey: active,
      call: call as never,
      write: true,
      now: NOW,
    });
    try {
      expect(() => store.replaceAccount(LIVE, store.account(replacement)!.account, [])).toThrow(
        /participant|fill/i,
      );
    } finally {
      resume();
      await filling;
    }
    store.replaceAccount(LIVE, store.account(replacement)!.account, []);
    call.mockClear();
    expect(
      (
        await fillLinkedInChatAttendees({
          store,
          accountKey: LIVE,
          call: call as never,
          write: true,
          now: NOW + 1000,
        })
      ).outcome,
    ).toBe("waiting");
    expect(call).not.toHaveBeenCalled();
    expect(store.progress(`attendees:${replacement}`)).toBeNull();
  },
);

it.each([true, false])(
  "keeps the later run and its waiting snapshot (source later=%s)",
  async (sourceLater) => {
    const replacement = "wallet-b:replacement";
    account(replacement);
    store.saveConversation(LIVE, conversation("c1"), []);
    reply(LIVE, "c1");
    const recent = {
      lastRunAt: new Date(NOW - 1000).toISOString(),
      waitingAtLastRun: ["recent"],
      lastRequestId: "recent-run",
    };
    const old = {
      lastRunAt: new Date(NOW - 7 * 3600_000).toISOString(),
      waitingAtLastRun: ["old"],
    };
    store.saveProgress(`attendees:${LIVE}`, sourceLater ? old : recent);
    store.saveProgress(`attendees:${replacement}`, sourceLater ? recent : old);
    store.replaceAccount(LIVE, store.account(replacement)!.account, []);
    expect(store.progress(`attendees:${LIVE}`)).toMatchObject(recent);
    const call = vi.fn();
    expect(
      (await fillLinkedInChatAttendees({ store, accountKey: LIVE, call, write: true, now: NOW }))
        .outcome,
    ).toBe("waiting");
    expect(call).not.toHaveBeenCalled();
  },
);

it("settles both pending keys on their original connections before merging, even after chats fill", async () => {
  const replacement = "wallet-b:replacement";
  account(replacement);
  for (const key of [LIVE, replacement]) {
    store.saveProgress(`attendees:${key}`, {
      pending: {
        idempotencyKey: `run:${key}`,
        at: new Date(NOW).toISOString(),
        waiting: ["filled"],
      },
    });
  }
  const next = store.account(replacement)!.account;
  expect(() => store.replaceAccount(LIVE, next, [])).toThrow(/pending/i);
  const call = vi.fn(async () => ({ request_id: "settled" }));
  for (const key of [LIVE, replacement]) {
    expect(store.progress(`attendees:${key}`)).toMatchObject({
      pending: { idempotencyKey: `run:${key}` },
    });
    expect(
      (
        await fillLinkedInChatAttendees({
          store,
          accountKey: key,
          call: call as never,
          write: true,
          now: NOW,
        })
      ).outcome,
    ).toBe("requested");
  }
  expect(call.mock.calls).toEqual([
    ["alpha", { kind: "sync", accountId: "live", idempotencyKey: `run:${LIVE}` }],
    ["alpha", { kind: "sync", accountId: "replacement", idempotencyKey: `run:${replacement}` }],
  ]);
  store.replaceAccount(LIVE, next, []);
  expect(store.progress(`attendees:${replacement}`)).toBeNull();
});

it.each([
  { active: false, error: "older sync failed" },
  { active: true, error: "older sync failed" },
  { active: false, error: "the last run filled no chat" },
])(
  "keeps an older merged error separate from the latest run's no-progress check (active=$active, error=$error)",
  async ({ active, error }) => {
    const replacement = "wallet-b:replacement";
    account(replacement);
    store.saveConversation(LIVE, conversation("c1"), []);
    reply(LIVE, "c1");
    store.saveProgress(`attendees:${LIVE}`, {
      lastRunAt: new Date(NOW).toISOString(),
      waitingAtLastRun: ["c1"],
    });
    const checkAt = NOW + ATTENDEE_RUN_INTERVAL_MS;
    const retryAt = active ? checkAt + ATTENDEE_RETRY_MS : NOW - 1;
    store.saveProgress(`attendees:${replacement}`, {
      lastRunAt: new Date(NOW - ATTENDEE_RUN_INTERVAL_MS).toISOString(),
      waitingAtLastRun: ["old-chat"],
      noProgressChecked: true,
      error,
      nextAttemptAt: new Date(retryAt).toISOString(),
    });
    store.replaceAccount(LIVE, store.account(replacement)!.account, []);
    const call = caller({ status: idle, sync: { request_id: "next-run" } });
    const fill = (now: number) =>
      fillLinkedInChatAttendees({
        store,
        accountKey: LIVE,
        call,
        write: true,
        now,
      });
    if (active) {
      expect(await fill(checkAt)).toMatchObject({
        outcome: "backoff",
        detail: "older sync failed",
      });
      expect(store.progress(`attendees:${LIVE}`)).toMatchObject({
        nextAttemptAt: new Date(retryAt).toISOString(),
      });
    }
    const assessAt = Math.max(checkAt, retryAt);
    expect(await fill(assessAt)).toMatchObject({
      outcome: "backoff",
      detail: "the last run filled no chat",
    });
    expect(call).not.toHaveBeenCalled();
    expect(store.progress(`attendees:${LIVE}`)).toMatchObject({
      nextAttemptAt: new Date(assessAt + ATTENDEE_NO_PROGRESS_MS).toISOString(),
    });
    expect((await fill(assessAt + ATTENDEE_NO_PROGRESS_MS)).outcome).toBe("requested");
    expect(call.mock.calls.map((c) => c[1].kind)).toEqual(["status", "sync"]);
  },
);

it.each([false, true])("keeps a completed legacy no-progress check (merged=%s)", async (merged) => {
  store.saveConversation(LIVE, conversation("c1"), []);
  reply(LIVE, "c1");
  store.saveProgress(`attendees:${LIVE}`, {
    lastRunAt: new Date(NOW - ATTENDEE_NO_PROGRESS_MS - ATTENDEE_RUN_INTERVAL_MS).toISOString(),
    waitingAtLastRun: ["c1"],
    error: "the last run filled no chat",
    nextAttemptAt: new Date(NOW - 1).toISOString(),
  });
  if (merged) {
    const replacement = "wallet-b:replacement";
    account(replacement);
    store.saveProgress(`attendees:${replacement}`, {
      error: "older sync failed",
      nextAttemptAt: new Date(NOW).toISOString(),
    });
    store.replaceAccount(LIVE, store.account(replacement)!.account, []);
  }
  const call = caller({ status: idle, sync: { request_id: "next-run" } });
  expect(
    (
      await fillLinkedInChatAttendees({
        store,
        accountKey: LIVE,
        call,
        write: true,
        now: NOW,
      })
    ).outcome,
  ).toBe("requested");
  expect(call.mock.calls.map((c) => c[1].kind)).toEqual(["status", "sync"]);
});

it.each(["status", "sync"])(
  "keeps a legacy no-progress check after a failed %s call",
  async (failedKind) => {
    store.saveConversation(LIVE, conversation("c1"), []);
    reply(LIVE, "c1");
    store.saveProgress(`attendees:${LIVE}`, {
      lastRunAt: new Date(NOW - ATTENDEE_NO_PROGRESS_MS - ATTENDEE_RUN_INTERVAL_MS).toISOString(),
      waitingAtLastRun: ["c1"],
      error: "the last run filled no chat",
      nextAttemptAt: new Date(NOW).toISOString(),
    });
    const error = new Error(
      failedKind === "status" ? "status timed out" : "Idempotency-Key was already used",
    );
    const failed = caller({ status: idle, [failedKind]: error });
    expect(
      await fillLinkedInChatAttendees({
        store,
        accountKey: LIVE,
        call: failed,
        write: true,
        now: NOW,
      }),
    ).toMatchObject({ outcome: "backoff", detail: error.message });
    const retry = caller({ status: idle, sync: { request_id: "next-run" } });
    expect(
      (
        await fillLinkedInChatAttendees({
          store,
          accountKey: LIVE,
          call: retry,
          write: true,
          now: NOW + ATTENDEE_RETRY_MS,
        })
      ).outcome,
    ).toBe("requested");
    expect(retry.mock.calls.map((c) => c[1].kind)).toEqual(["status", "sync"]);
  },
);

it.each(["connected", "revoked"] as const)(
  "settles a pending run without read access on a %s original before merging",
  async (status) => {
    const original = store.account(LIVE)!;
    store.saveAccount({
      ...original,
      account: { ...original.account, status, allowed_actions: [] },
    });
    const pending = {
      idempotencyKey: "original-run",
      at: new Date(NOW).toISOString(),
      waiting: ["filled"],
    };
    store.saveProgress(`attendees:${LIVE}`, { pending });
    const call = caller({ sync: { request_id: "original-request" } });
    const fill = (write: boolean, now = NOW) =>
      fillLinkedInChatAttendees({ store, accountKey: LIVE, call, write, now });
    expect((await fill(false)).outcome).toBe("would_request");
    expect(call).not.toHaveBeenCalled();
    expect(store.progress(`attendees:${LIVE}`)).toEqual({ pending });

    call.mockRejectedValueOnce(new Error("answer lost"));
    expect((await fill(true)).outcome).toBe("backoff");
    expect(store.progress(`attendees:${LIVE}`)).toMatchObject({ pending });
    const next = { ...original.account, id: "replacement" };
    expect(() => store.replaceAccount(LIVE, next, [])).toThrow(/pending/i);
    expect((await fill(true, NOW + ATTENDEE_RETRY_MS)).outcome).toBe("requested");
    expect(call.mock.calls).toEqual([
      ["alpha", { kind: "sync", accountId: "live", idempotencyKey: "original-run" }],
      ["alpha", { kind: "sync", accountId: "live", idempotencyKey: "original-run" }],
    ]);
    expect(store.progress(`attendees:${LIVE}`)).toEqual({
      lastRunAt: new Date(NOW + ATTENDEE_RETRY_MS).toISOString(),
      waitingAtLastRun: ["filled"],
      lastRequestId: "original-request",
    });
    call.mockClear();
    expect((await fill(true, NOW + ATTENDEE_RUN_INTERVAL_MS)).outcome).toBe("unavailable");
    expect(call).not.toHaveBeenCalled();
    store.replaceAccount(LIVE, next, []);
    expect(store.account(LIVE)?.account.id).toBe("replacement");
    expect(store.progress(`attendees:${LIVE}`)).toMatchObject({
      lastRunAt: new Date(NOW + ATTENDEE_RETRY_MS).toISOString(),
      waitingAtLastRun: ["filled"],
    });
  },
);

it.each([false, true])(
  "a status response after an expired lease cannot revive merged progress (error=%s)",
  async (fails) => {
    const replacement = "wallet-b:replacement";
    account(replacement);
    store.saveConversation(replacement, conversation("late"), []);
    reply(replacement, "late");
    let resume!: () => void;
    const held = new Promise<void>((resolve) => (resume = resolve));
    const call = vi.fn(async () => {
      await held;
      if (fails) throw new Error("status timed out");
      return { sync_state: "idle" };
    });
    const filling = fillLinkedInChatAttendees({
      store,
      accountKey: replacement,
      call: call as never,
      write: true,
      now: NOW,
    });
    getReplyReviewStore()
      .db.query("UPDATE review_leases SET until_ms=0 WHERE key=?")
      .run(`attendees:${replacement}`);
    store.replaceAccount(LIVE, store.account(replacement)!.account, []);
    resume();
    expect((await filling).outcome).toBe("unavailable");
    expect(call).toHaveBeenCalledTimes(1);
    expect(store.progress(`attendees:${replacement}`)).toBeNull();
  },
);

it("keeps an accepted run's key through repeated permission refusals after its response is lost", async () => {
  store.saveConversation(LIVE, conversation("c1"), []);
  reply(LIVE, "c1");
  const original = store.account(LIVE)!;
  const accepted = new Map<string, string>();
  const call = vi.fn(async (_workspace: string, op: { kind: string; idempotencyKey?: string }) => {
    if (op.kind === "status") return idle;
    if (store.account(LIVE)!.account.status === "revoked")
      throw Object.assign(new Error("Account access revoked"), {
        name: "ToolError",
        statusCode: 403,
      });
    const key = op.idempotencyKey!;
    if (!accepted.has(key)) {
      accepted.set(key, "accepted-before-revocation");
      throw new Error("response lost");
    }
    return { request_id: accepted.get(key) };
  });
  const fill = (now: number) =>
    fillLinkedInChatAttendees({
      store,
      accountKey: LIVE,
      call: call as never,
      write: true,
      now,
    });
  expect((await fill(NOW)).outcome).toBe("backoff");
  store.saveAccount({
    ...original,
    account: { ...original.account, status: "revoked", allowed_actions: [] },
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    expect(await fill(NOW + attempt * ATTENDEE_RETRY_MS)).toMatchObject({
      outcome: "backoff",
      detail: "Account access revoked",
    });
    expect(store.progress(`attendees:${LIVE}`)).toMatchObject({
      pending: { idempotencyKey: [...accepted.keys()][0] },
    });
  }
  expect(() => store.replaceAccount(LIVE, { ...original.account, id: "replacement" }, [])).toThrow(
    /pending/,
  );
  store.saveAccount(original);
  expect(await fill(NOW + 4 * ATTENDEE_RETRY_MS)).toMatchObject({
    outcome: "requested",
    requestId: "accepted-before-revocation",
  });
  expect(accepted.size).toBe(1);
  expect(
    new Set(
      call.mock.calls.filter(([, op]) => op.kind === "sync").map(([, op]) => op.idempotencyKey),
    ).size,
  ).toBe(1);
  expect(store.progress<{ pending?: unknown }>(`attendees:${LIVE}`)?.pending).toBeUndefined();
});

it.each(["status", "accepted", "timeout", "consumed"])(
  "a superseded fill cannot overwrite acceptance after its late %s response",
  async (response) => {
    store.saveConversation(LIVE, conversation("c1"), []);
    reply(LIVE, "c1");
    const key = `attendees:${LIVE}`;
    if (response !== "status")
      store.saveProgress(key, {
        pending: {
          idempotencyKey: "original-run",
          at: new Date(NOW).toISOString(),
          waiting: ["c1"],
        },
      });
    let resume!: () => void;
    const held = new Promise<void>((resolve) => (resume = resolve));
    const late = vi.fn(async () => {
      await held;
      if (response === "timeout") throw new Error("sync timed out");
      if (response === "consumed") throw new Error("Idempotency-Key was already used");
      return response === "status" ? idle : { request_id: "old-answer" };
    });
    const filling = fillLinkedInChatAttendees({
      store,
      accountKey: LIVE,
      call: late as never,
      write: true,
      now: NOW,
    });
    getReplyReviewStore().db.query("UPDATE review_leases SET until_ms=0 WHERE key=?").run(key);
    const current = caller({ status: idle, sync: { request_id: "accepted-run" } });
    try {
      expect(
        (
          await fillLinkedInChatAttendees({
            store,
            accountKey: LIVE,
            call: current,
            write: true,
            now: NOW + 120_001,
          })
        ).outcome,
      ).toBe("requested");
    } finally {
      resume();
    }
    const accepted = store.progress(key);
    expect((await filling).outcome).toBe("busy");
    expect(store.progress(key)).toEqual(accepted);
    expect(late).toHaveBeenCalledTimes(1);
    store.replaceAccount(LIVE, { ...store.account(LIVE)!.account, id: "replacement" }, []);
    expect(store.account(LIVE)?.account.id).toBe("replacement");
  },
);

it("keeps the pending key when the current fill times out after lease expiry", async () => {
  const key = `attendees:${LIVE}`;
  const pending = {
    idempotencyKey: "original-run",
    at: new Date(NOW).toISOString(),
    waiting: ["c1"],
  };
  store.saveProgress(key, { pending });
  const call = vi.fn(async () => {
    getReplyReviewStore().db.query("UPDATE review_leases SET until_ms=0 WHERE key=?").run(key);
    throw new Error("sync timed out");
  });
  expect(
    (
      await fillLinkedInChatAttendees({
        store,
        accountKey: LIVE,
        call,
        write: true,
        now: NOW,
      })
    ).outcome,
  ).toBe("backoff");
  expect(store.progress(key)).toMatchObject({ pending, error: "sync timed out" });
});
