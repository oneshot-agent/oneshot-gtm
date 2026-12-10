import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  linkedInMatches: () => [
    {
      workspace: "test",
      prospectId: 1,
      profile: "linkedin.com/in/ada",
      name: "Ada",
      home: "unused",
    },
  ],
  currentWorkspaceName: () => "test",
}));
const { getLinkedInInboxStore } = await import("@oneshot-gtm/core");
const { linkedInThreads, threadContextVersion } = await import("../src/api/replies-view.ts");
const store = getLinkedInInboxStore();
beforeEach(() => {
  store.db.exec(
    "DELETE FROM accounts; DELETE FROM conversations; DELETE FROM messages; DELETE FROM identities;",
  );
  store.saveAccount({
    key: "account",
    wallet: "wallet",
    workspace: "test",
    account: { id: "id", status: "connected", allowed_actions: ["read", "reply"] } as never,
    sync: null,
    checkedAt: null,
    error: null,
  });
  store.saveIdentity("account", {
    providerId: "internal",
    profile: "linkedin.com/in/ada",
    name: "Ada",
    resolvedAt: "2026-01-01",
  });
  store.saveMessages("account", [
    {
      id: "reply",
      conversation_id: "chat",
      direction: "inbound",
      sender_provider_id: "internal",
      sender_name: "Ada",
      text: "Tell me more",
      sent_at: "2020-01-01",
      attachments: [],
    },
  ] as never);
});
it.each([
  { attendees: [], attendees_synced: false, type: 0, expected: false },
  {
    attendees: [
      { is_self: false, provider_id: "internal", profile_url: "https://linkedin.com/in/ada" },
    ],
    attendees_synced: true,
    type: 1,
    expected: false,
  },
  {
    attendees: [
      { is_self: false, provider_id: "internal", profile_url: "https://linkedin.com/in/ada" },
    ],
    attendees_synced: true,
    type: 0,
    expected: true,
  },
  {
    // A direct chat that synced without a type: one other attendee, so it drafts.
    attendees: [
      { is_self: false, provider_id: "internal", profile_url: "https://linkedin.com/in/ada" },
    ],
    attendees_synced: true,
    type: null,
    expected: true,
  },
])("keeps sender resolution separate from generation eligibility: %j", ({ expected, ...c }) => {
  store.saveConversation("account", { id: "chat", ...c } as never, []);
  store.assign("linkedin:account:chat", { workspace: "test", prospectId: 1 });
  expect(linkedInThreads()[0]).toMatchObject({
    name: "Ada",
    profileUrl: "https://linkedin.com/in/ada",
    canGenerate: expected,
    matchStatus: "matched",
  });
});

it("distinguishes a restored account from a conversation still tied to the previous connection", () => {
  const a = store.account("account")!;
  store.saveAccount({
    ...a,
    account: { ...a.account, id: "replacement", status: "connected" },
    previousAccountIds: ["id"],
  });
  const conversation = {
    id: "chat",
    attendees: [
      { is_self: false, provider_id: "internal", profile_url: "https://linkedin.com/in/ada" },
    ],
    attendees_synced: true,
    type: 0,
  };
  store.saveConversation("account", conversation as never, [], "id");
  expect(linkedInThreads()[0]).toMatchObject({
    canSend: false,
    linkedinConnectionState: "restoring",
    unavailableReason: expect.stringContaining("LinkedIn is connected"),
  });
  store.saveConversation("account", conversation as never, [], "replacement");
  expect(linkedInThreads()[0]).toMatchObject({
    canSend: true,
    linkedinConnectionState: "connected",
  });
});

it("drafts an unassigned one-to-one conversation as this workspace, with a warning", () => {
  store.saveConversation(
    "account",
    {
      id: "chat",
      attendees: [
        { is_self: false, provider_id: "internal", profile_url: "https://linkedin.com/in/ada" },
      ],
      attendees_synced: true,
      type: 0,
    } as never,
    [],
  );
  const [unassigned] = linkedInThreads();
  expect(unassigned).toMatchObject({ canGenerate: true, canSend: true, workspace: null });
  expect(unassigned?.unavailableReason).toBeUndefined();
  expect(unassigned?.draftingWarning).toContain("the test workspace's product");

  store.assign("linkedin:account:chat", { workspace: "test", prospectId: 1 });
  expect(linkedInThreads()[0]?.draftingWarning).toBeUndefined();
});

it("shows no drafting warning on an unassigned conversation that cannot be drafted", () => {
  store.saveConversation(
    "account",
    { id: "chat", attendees: [], attendees_synced: false, type: 1 } as never,
    [],
  );
  const [group] = linkedInThreads();
  expect(group).toMatchObject({ canGenerate: false });
  expect(group?.draftingWarning).toBeUndefined();
});

it("versions an unassigned conversation's drafts per workspace, an assigned one's once", () => {
  store.saveConversation(
    "account",
    {
      id: "chat",
      attendees: [
        { is_self: false, provider_id: "internal", profile_url: "https://linkedin.com/in/ada" },
      ],
      attendees_synced: true,
      type: 0,
    } as never,
    [],
  );
  const [unassigned] = linkedInThreads();
  expect(threadContextVersion(unassigned!, "alpha")).not.toBe(
    threadContextVersion(unassigned!, "beta"),
  );

  store.assign("linkedin:account:chat", { workspace: "test", prospectId: 1 });
  const [assigned] = linkedInThreads();
  expect(threadContextVersion(assigned!, "alpha")).toBe(threadContextVersion(assigned!, "beta"));
});

const message = (id: string, direction: string, text: string, at: string) => ({
  id,
  conversation_id: "chat",
  direction,
  sender_provider_id: direction === "inbound" ? "internal" : "self",
  sender_name: direction === "inbound" ? "Ada Lindqvist" : "Founder",
  text,
  sent_at: at,
  attachments: [],
});

it("never treats a reaction as a reply that needs one", () => {
  const chat = {
    id: "chat",
    attendees: [
      { is_self: false, provider_id: "internal", profile_url: "https://linkedin.com/in/ada" },
    ],
    attendees_synced: true,
    type: 0,
  };
  store.saveConversation("account", chat as never, []);
  store.saveMessages("account", [
    message("note", "outbound", "hey Ada - would be good to connect.", "2020-01-02"),
    message("reaction", "inbound", "Ada reacted 👍", "2020-01-03"),
  ] as never);
  const [reacted] = linkedInThreads();
  // The earlier "Tell me more" was answered by the note; the reaction asks for nothing.
  expect(reacted).toMatchObject({ needsReply: false });
  expect(reacted!.messages.find((m) => m.id === "reaction")).toMatchObject({ human: false });

  // A reaction after their question leaves the question to answer.
  store.saveMessages("account", [
    message("question", "inbound", "What does it cost?", "2020-01-04"),
    message("reaction-2", "inbound", "Ada reacted ❤️", "2020-01-05"),
  ] as never);
  expect(linkedInThreads()[0]).toMatchObject({ needsReply: true, canGenerate: true });
});
