import { afterEach, beforeEach, expect, it, vi } from "vitest";

// `linkedin attendees`: copies what a removed connection knew, then asks
// OneShot to fill the participants of the chats still missing them. The
// steps themselves are tested in packages/core (linkedin-chat-attendees.test.ts)
// and apps/server (linkedin-replaced-chats.test.ts).

const mocks = vi.hoisted(() => ({ adopt: vi.fn(), fill: vi.fn(), call: vi.fn() }));
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  adoptReplacedLinkedInDetails: mocks.adopt,
  fillLinkedInChatAttendees: mocks.fill,
  callLinkedInAs: mocks.call,
}));
const { getLinkedInInboxStore } = await import("@oneshot-gtm/core");
const { commandLinkedInAttendees } = await import("../src/commands/linkedin-attendees.ts");

const store = getLinkedInInboxStore();
let out = "";
beforeEach(() => {
  out = "";
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, "write").mockImplementation((s: string | Uint8Array) => {
      out += String(s);
      return true;
    });
  store.db.exec("DELETE FROM accounts");
  for (const [key, removed] of [
    ["w:live", false],
    ["w:old", true],
  ] as const)
    store.saveAccount({
      key,
      wallet: "w",
      workspace: "alpha",
      account: {
        id: key.slice(2),
        display_name: `Account ${key.slice(2)}`,
        status: "connected",
        allowed_actions: ["read"],
      } as never,
      sync: null,
      checkedAt: null,
      error: null,
      ...(removed ? { removedAt: "2026-12-01T00:00:00Z" } : {}),
    });
  mocks.adopt
    .mockReset()
    .mockReturnValue({ identities: 12, attendees: 3, waiting: { "w:live": 2 } });
  mocks.fill
    .mockReset()
    .mockResolvedValue({ accountKey: "w:live", waiting: 2, outcome: "would_request" });
});
afterEach(() => vi.restoreAllMocks());

it("a dry run counts what it would copy and buy, for live accounts only", async () => {
  await commandLinkedInAttendees({});
  expect(mocks.adopt).toHaveBeenCalledWith(store, { write: false });
  expect(mocks.fill).toHaveBeenCalledTimes(1);
  expect(mocks.fill.mock.calls[0]![0]).toMatchObject({ accountKey: "w:live", write: false });
  expect(out).toContain("Would copy 12 identified people and the participants of 3 chats");
  expect(out).toContain("Account live (alpha):");
  expect(out).toContain("2 after the copy");
  expect(out).toContain("would buy one sync run");
  expect(out).toContain("pass --write");
});

it("--write copies, buys, and says why it held back", async () => {
  mocks.fill.mockResolvedValue({
    accountKey: "w:live",
    waiting: 2,
    outcome: "backoff",
    detail: "the last run filled no chat",
  });
  await commandLinkedInAttendees({ write: true });
  expect(mocks.adopt).toHaveBeenCalledWith(store, { write: true });
  expect(mocks.fill.mock.calls[0]![0]).toMatchObject({ write: true, call: mocks.call });
  expect(out).toContain("Copied 12 identified people");
  expect(out).toContain("backing off · the last run filled no chat");
  expect(out).not.toContain("pass --write");
});
