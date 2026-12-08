// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReplyDraftSet, ReplyThread } from "@oneshot-gtm/shared-types";

// The composer mounted in a DOM: what it does when the server saves a
// generation while the founder is typing, in the order the requests land.

const mocks = vi.hoisted(() => ({ generate: vi.fn(), save: vi.fn() }));
vi.mock("../src/api/client.ts", () => ({
  api: {
    generateReplyOptions: mocks.generate,
    saveReplyOptions: mocks.save,
    checkReplySend: vi.fn(),
    improveReplyOption: vi.fn(),
    sendReplyOption: vi.fn(),
  },
}));
const { ReplyOptionsComposer } = await import("../src/components/ReplyOptionsComposer.tsx");

const thread: ReplyThread = {
  key: "email:default:t",
  channel: "email",
  name: "Ada",
  company: null,
  subject: "Question",
  address: "ada@example.com",
  workspace: "default",
  prospectId: null,
  messages: [
    { id: "in", direction: "inbound", body: "How?", at: "2026-12-08T00:00:00Z", human: true },
  ],
  lastActivityAt: "2026-12-08T00:00:00Z",
  archivedAt: null,
  snoozedUntil: null,
  needsReply: true,
  canSend: true,
  canGenerate: true,
  contextVersion: "v",
  drafts: null,
  send: null,
};
const stored: ReplyDraftSet = {
  id: "g",
  revision: 1,
  contextVersion: "v",
  read: "",
  originals: { direct: "First", technical: "Second", warm: "Third" },
  edits: { direct: "First", technical: "Second", warm: "Third" },
  moves: {},
  flags: { direct: [], technical: [], warm: [] },
  setFlags: [],
  selected: "direct",
  steer: "",
  generated: true,
};

let root: Root;
let host: HTMLElement;
let finish: (result: ReplyDraftSet & { saved: boolean }) => Promise<void>;

beforeEach(async () => {
  mocks.save.mockReset().mockImplementation(async (_key, d: ReplyDraftSet, expected) => ({
    ...d,
    revision: (expected ?? 0) + 1,
  }));
  let settle!: (r: ReplyDraftSet & { saved: boolean }) => void;
  mocks.generate.mockReset().mockReturnValue(new Promise((resolve) => (settle = resolve)));
  finish = (r) => act(async () => settle(r));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ReplyOptionsComposer thread={thread} />
      </QueryClientProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const direct = () =>
  host.querySelector<HTMLTextAreaElement>('textarea[aria-label="direct reply"]')!;
async function type(text: string) {
  await act(async () => {
    const el = direct();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("shows a saved generation in a clean editor without saving again", async () => {
  expect(mocks.generate).toHaveBeenCalledTimes(1);
  await finish({ ...stored, saved: true });
  expect(direct().value).toBe("First");
  expect(mocks.save).not.toHaveBeenCalled();
});

it("saves edits typed while the generation saved on top of its revision", async () => {
  await type("My own answer");
  // The generation saves before the autosave goes out.
  await finish({ ...stored, saved: true });
  await vi.waitFor(() => expect(mocks.save).toHaveBeenCalled());
  const [, snapshot, expected] = mocks.save.mock.calls[0]!;
  expect(expected).toBe(1);
  expect(snapshot.edits.direct).toBe("My own answer");
  expect(direct().value).toBe("My own answer");
  expect(host.textContent).toContain("Use new suggestions");
  // A later edit builds on the revision that save returned.
  await type("My own answer, longer");
  await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2), { timeout: 2000 });
  expect(mocks.save.mock.calls[1]![2]).toBe(2);
});

it("saves an accepted unsaved candidate even when its revision is newer", async () => {
  await type("My own answer");
  await finish({ ...stored, revision: 7, saved: false });
  const accept = [...host.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Use new suggestions"),
  )!;
  expect(accept).toBeTruthy();
  await act(async () => accept.click());
  expect(direct().value).toBe("First");
  await vi.waitFor(() => expect(mocks.save).toHaveBeenCalled(), { timeout: 2000 });
  const [, snapshot, expected] = mocks.save.mock.calls.at(-1)!;
  expect(snapshot.edits.direct).toBe("First");
  expect(expected).toBeNull();
});
