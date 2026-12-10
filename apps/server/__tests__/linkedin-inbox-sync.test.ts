import { beforeEach, expect, it, vi } from "vitest";
const sdk = vi.fn();
vi.mock("../src/linkedin-client.ts", () => ({
  callLinkedIn: (...args: unknown[]) => sdk(...args),
}));
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  oneshotEnvReady: () => true,
  linkedInMatches: () => [],
}));
const { getLinkedInInboxStore, getReplyReviewStore } = await import("@oneshot-gtm/core");
const { refreshLinkedInInbox } = await import("../src/linkedin-sync.ts");
const store = getLinkedInInboxStore();
const conversation = {
  id: "chat",
  provider_chat_id: "provider-chat",
  name: "Ada",
  subject: null,
  type: 0,
  attendees: [{ is_self: false, profile_url: "https://linkedin.com/in/ada", name: "Ada" }],
  unread_count: 1,
  archived: false,
  read_only: 0,
  muted_until: null,
  last_message_at: "2026-09-17T12:00:00Z",
  attendees_synced: true,
  updated_at: "2026-09-17T12:00:00Z",
};
const message = (id: string) => ({
  id,
  conversation_id: "chat",
  provider_message_id: `provider-${id}`,
  direction: "inbound",
  sender_provider_id: "ada",
  sender_name: "Ada",
  text: "Hello",
  sent_at: "2026-09-17T12:00:00Z",
  seen: false,
  edited: false,
  deleted: false,
  attachments: [],
  source: "webhook",
  ingested_at: "2026-09-17T12:00:00Z",
  updated_at: "2026-09-17T12:00:00Z",
});
beforeEach(() => {
  store.db.exec(
    "DELETE FROM accounts;DELETE FROM conversations;DELETE FROM messages;DELETE FROM progress;",
  );
  getReplyReviewStore().db.exec("DELETE FROM review_leases");
  sdk.mockReset();
});

it("resumes an interrupted message window without skipping pages or buying a sync", async () => {
  let fail = true;
  sdk.mockImplementation(async (_workspace, op) => {
    if (op.kind === "accounts")
      return {
        wallet: "wallet",
        accounts: [{ id: "account", status: "connected", allowed_actions: ["read", "reply"] }],
      };
    if (op.kind === "status") return { sync_state: "partial", coverage: { complete: false } };
    if (op.kind === "conversations")
      return {
        conversations: op.options.archived ? [] : [conversation],
        has_more: false,
        next_cursor: null,
      };
    if (op.kind === "messages") {
      if (!op.options.cursor)
        return { messages: [message("one")], has_more: true, next_cursor: "page-two" };
      if (fail) throw new Error("Provider unavailable on page two");
      return { messages: [message("two")], has_more: false, next_cursor: null };
    }
    throw new Error(`Unexpected operation ${op.kind}`);
  });
  await refreshLinkedInInbox(true);
  expect(store.messages("wallet:account", "chat")).toHaveLength(1);
  expect(store.progress("wallet:account:messages")).toMatchObject({
    cursor: "page-two",
    complete: false,
  });
  expect(store.account("wallet:account")?.checkedAt).toBeNull();
  expect(store.account("wallet:account")?.error).toContain("page two");
  const before = sdk.mock.calls.length;
  fail = false;
  await refreshLinkedInInbox(true);
  expect(store.messages("wallet:account", "chat")).toHaveLength(2);
  expect(store.progress("wallet:account:messages")).toMatchObject({ complete: true });
  const resumed = sdk.mock.calls.slice(before).find(([, op]) => op.kind === "messages");
  expect(resumed?.[1].options.cursor).toBe("page-two");
  expect(sdk.mock.calls.every(([, op]) => op.kind !== "sync")).toBe(true);
});

it("upserts edited/deleted messages and preserves a manual assignment", async () => {
  store.saveConversation("wallet:account", conversation as never, []);
  const key = "linkedin:wallet:account:chat";
  store.assign(key, { workspace: "chosen", prospectId: 7 });
  store.saveConversation("wallet:account", { ...conversation, name: "Updated" } as never, []);
  store.saveMessages("wallet:account", [message("one")] as never);
  store.saveMessages("wallet:account", [
    { ...message("one"), text: "Edited", edited: true, deleted: true },
  ] as never);
  expect(store.messages("wallet:account", "chat")).toHaveLength(1);
  expect(store.messages("wallet:account", "chat")[0]).toMatchObject({
    text: "Edited",
    deleted: true,
  });
  expect(store.thread(key)?.owner).toEqual({ workspace: "chosen", prospectId: 7, manual: true });
});

it("keeps a connection started by B owned by B when A syncs first, without browser polling", async () => {
  const { connectLinkedIn } = await import("../src/linkedin-connect.ts");
  const account = { id: "new", status: "connected", allowed_actions: ["invite", "view_profile"] };
  sdk.mockImplementation(async (_workspace, op) => {
    if (op.kind === "connect") return { intent_id: "from-b", url: "https://example.com/login" };
    if (op.kind === "connection") return { status: "completed", account };
    if (op.kind === "accounts") return { wallet: "shared-wallet", accounts: [account] };
    if (op.kind === "status") return { sync_state: "complete" };
    if (op.kind === "conversations") return { conversations: [], has_more: false };
    if (op.kind === "messages") return { messages: [], has_more: false };
    throw new Error(`Unexpected operation ${op.kind}`);
  });
  await connectLinkedIn("beta");
  process.env["ONESHOT_GTM_WORKSPACE"] = "alpha";
  try {
    await refreshLinkedInInbox(true);
    expect(store.account("shared-wallet:new")?.workspace).toBe("beta");
    expect(sdk.mock.calls).toContainEqual(["alpha", { kind: "accounts" }]);
    expect(sdk.mock.calls).toContainEqual(["beta", { kind: "connection", intentId: "from-b" }]);
    await refreshLinkedInInbox(true);
    expect(store.account("shared-wallet:new")?.workspace).toBe("beta");
    expect(sdk.mock.calls.filter(([, op]) => op.kind === "connection")).toHaveLength(1);
  } finally {
    delete process.env["ONESHOT_GTM_WORKSPACE"];
  }
});

it("defers discovery while ownership is unresolved and retries a failed intent lookup", async () => {
  const { connectLinkedIn } = await import("../src/linkedin-connect.ts");
  const account = { id: "new", status: "connected", allowed_actions: ["invite"] };
  let ready = false;
  sdk.mockImplementation(async (_workspace, op) => {
    if (op.kind === "connect") return { intent_id: "retry-b", url: "https://example.com/login" };
    if (op.kind === "connection") {
      if (!ready) throw new Error("temporary lookup failure");
      return { status: "completed", account };
    }
    if (op.kind === "accounts") return { wallet: "shared-wallet", accounts: [account] };
    if (op.kind === "status") return { sync_state: "complete" };
    if (op.kind === "conversations") return { conversations: [], has_more: false };
    if (op.kind === "messages") return { messages: [], has_more: false };
    throw new Error(`Unexpected operation ${op.kind}`);
  });
  await connectLinkedIn("beta");
  await refreshLinkedInInbox(true);
  expect(store.accounts()).toEqual([]);
  ready = true;
  await refreshLinkedInInbox(true);
  expect(store.account("shared-wallet:new")?.workspace).toBe("beta");
});

it("does not claim a new account when its connection starts during another workspace's discovery", async () => {
  const { connectLinkedIn } = await import("../src/linkedin-connect.ts");
  let started = false;
  const account = { id: "racing", status: "connected", allowed_actions: ["invite"] };
  sdk.mockImplementation(async (_workspace, op) => {
    if (op.kind === "connect") return { intent_id: "race-b", url: "https://example.com/login" };
    if (op.kind === "connection") return { status: "completed", account };
    if (op.kind === "accounts") {
      if (!started) {
        started = true;
        await connectLinkedIn("beta");
      }
      return { wallet: "shared-wallet", accounts: [account] };
    }
    if (op.kind === "status") return { sync_state: "complete" };
    if (op.kind === "conversations") return { conversations: [], has_more: false };
    if (op.kind === "messages") return { messages: [], has_more: false };
    throw new Error(`Unexpected operation ${op.kind}`);
  });
  await refreshLinkedInInbox(true);
  expect(store.account("shared-wallet:racing")).toBeNull();
  await refreshLinkedInInbox(true);
  expect(store.account("shared-wallet:racing")?.workspace).toBe("beta");
});

it("asks OneShot to fill participants only for accounts this workspace connected", async () => {
  const { currentWorkspaceName } = await import("@oneshot-gtm/core");
  const { fillLinkedInAttendees } = await import("../src/linkedin-sync.ts");
  for (const [key, workspace] of [
    ["wallet:mine", currentWorkspaceName()],
    ["wallet:theirs", "elsewhere"],
  ] as const) {
    store.saveAccount({
      key,
      wallet: "wallet",
      workspace,
      account: { id: key.slice(7), status: "connected", allowed_actions: ["read"] } as never,
      sync: null,
      checkedAt: null,
      error: null,
    });
    store.saveConversation(
      key,
      { ...conversation, attendees: [], attendees_synced: false, name: null, type: null },
      [],
    );
    store.saveMessages(key, [message(`${key}-in`)] as never);
  }
  sdk.mockImplementation(async (_workspace, op) =>
    op.kind === "status"
      ? { sync_state: "complete", active_run: null }
      : { request_id: "run-1", status: "processing" },
  );
  const results = await fillLinkedInAttendees();
  expect(results).toEqual([
    expect.objectContaining({ accountKey: "wallet:mine", outcome: "requested", waiting: 1 }),
  ]);
  expect(sdk.mock.calls.map(([w, op]) => [w, op.kind, op.accountId])).toEqual([
    [currentWorkspaceName(), "status", "mine"],
    [currentWorkspaceName(), "sync", "mine"],
  ]);
});

it("one account's failed fill leaves the next account to fill", async () => {
  const { currentWorkspaceName, ReplyReviewStore } = await import("@oneshot-gtm/core");
  const { fillLinkedInAttendees } = await import("../src/linkedin-sync.ts");
  for (const key of ["wallet:first", "wallet:second"]) {
    store.saveAccount({
      key,
      wallet: "wallet",
      workspace: currentWorkspaceName(),
      account: { id: key.slice(7), status: "connected", allowed_actions: ["read"] } as never,
      sync: null,
      checkedAt: null,
      error: null,
    });
    store.saveConversation(
      key,
      { ...conversation, attendees: [], attendees_synced: false, name: null, type: null },
      [],
    );
    store.saveMessages(key, [message(`${key}-in`)] as never);
  }
  const claim = vi.spyOn(ReplyReviewStore.prototype, "claim");
  claim.mockImplementationOnce(() => {
    throw new Error("database is locked");
  });
  sdk.mockImplementation(async (_workspace, op) =>
    op.kind === "status" ? { sync_state: "complete", active_run: null } : { request_id: "run-1" },
  );
  const results = await fillLinkedInAttendees();
  claim.mockRestore();
  expect(results).toEqual([
    expect.objectContaining({ accountKey: "wallet:second", outcome: "requested" }),
  ]);
});
