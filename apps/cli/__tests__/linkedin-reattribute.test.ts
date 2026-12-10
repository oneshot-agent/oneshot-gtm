import { afterEach, beforeEach, expect, it, vi } from "vitest";

// `linkedin reattribute`: prints each prospect whose LinkedIn reply the
// cadence's own sends attribute; --write records them. The attribution itself
// is tested in packages/core (linkedin-sent-owners.test.ts).

const reattribute = vi.hoisted(() => vi.fn());
const linkInviteChats = vi.hoisted(() => vi.fn());
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  reattributeLinkedInReplies: reattribute,
  linkAcceptedLinkedInInviteChats: linkInviteChats,
}));
const { commandLinkedInReattribute } = await import("../src/commands/linkedin.ts");

let out = "";
beforeEach(() => {
  out = "";
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, "write").mockImplementation((s: string | Uint8Array) => {
      out += String(s);
      return true;
    });
  reattribute.mockReset();
  linkInviteChats.mockReset().mockReturnValue([]);
});
afterEach(() => vi.restoreAllMocks());

const row = (prospectId: number, name: string, more: Record<string, unknown> = {}) => ({
  workspace: "alpha",
  prospectId,
  name,
  replies: 2,
  alreadyReplied: false,
  cadences: 1,
  threadKeys: [],
  ...more,
});

it("a dry run lists each prospect and how many cadences recording stops", () => {
  reattribute.mockReturnValue([
    row(7, "Dana Lee"),
    row(9, "Sam Park", { replies: 1, alreadyReplied: true, cadences: 0 }),
  ]);
  commandLinkedInReattribute({});
  expect(reattribute).toHaveBeenCalledWith({ write: false, inviteChats: [] });
  expect(out).toContain("alpha #7 Dana Lee · 2 replies · stops 1 cadence");
  // More messages of a reply already recorded change nothing: listed apart.
  expect(out).not.toContain("alpha #9 Sam Park ·");
  expect(out).toContain("Further messages of replies already recorded: alpha #9 Sam Park (1)");
  expect(out).toContain("pass --write");
});

it("--write records, and reports nothing left on a second run", () => {
  reattribute.mockReturnValueOnce([row(7, "Dana Lee")]).mockReturnValueOnce([]);
  commandLinkedInReattribute({ write: true });
  expect(reattribute).toHaveBeenCalledWith({ write: true, inviteChats: [] });
  expect(out).toContain("alpha #7 Dana Lee · 2 replies · stopped 1 cadence");
  out = "";
  commandLinkedInReattribute({ write: true });
  expect(out).toContain("No unrecorded reply.");
});

it("lists accepted invites linked to their chat first, and hands them to the reply pass", () => {
  const link = {
    workspace: "alpha",
    prospectId: 7,
    name: "Dana Lee",
    eventId: 1,
    accountId: "acct-1",
    conversationId: "chat-1",
    via: "note",
    invitedAt: "2026-12-01 10:00:00",
    profile: "linkedin.com/in/dana-lee",
  };
  linkInviteChats.mockReturnValue([link]);
  reattribute.mockReturnValue([row(7, "Dana Lee")]);
  commandLinkedInReattribute({});
  expect(linkInviteChats).toHaveBeenCalledWith({ write: false });
  expect(reattribute).toHaveBeenCalledWith({ write: false, inviteChats: [link] });
  expect(out).toContain("Would link 1 accepted invite to the chat their note landed in:");
  expect(out).toContain("alpha #7 Dana Lee · by note");
  expect(out).toContain("pass --write");
});
