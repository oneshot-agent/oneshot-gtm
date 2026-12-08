import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { ReplyPreferences } from "../src/components/ReplyPreferences.tsx";
import {
  adoptReplyImprovement,
  replyLearningSummary,
  replyDraftFingerprint,
  savedGenerationAction,
} from "../src/lib/replyLearning.ts";
import type { ReplyDraftSet, ReplyLearningStatus } from "@oneshot-gtm/shared-types";

const status: ReplyLearningStatus = {
  enabled: true,
  version: 1,
  pending: false,
  imported: true,
  lastRefreshedAt: null,
  error: null,
  preferences: [
    {
      id: "plain",
      instruction: "Keep language plain.",
      source: "edits",
      enabled: true,
      evidence: [
        {
          id: "sent",
          threadKey: "one",
          name: "Ada",
          original: "Let's book a meeting",
          body: "How are you approaching this?",
          feedback: [],
          historical: true,
          at: "2026-09-18T12:00:00Z",
        },
      ],
    },
  ],
};
it("renders one line: active count, the review link and the pause switch, never the list", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(["reply-learning", "default"], status);
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ReplyPreferences, { workspace: "default" }),
    ),
  );
  expect(html).toContain("Writing preferences · 1 active");
  client.setQueryData(["reply-learning", "default"], { ...status, enabled: false });
  const paused = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ReplyPreferences, { workspace: "default" }),
    ),
  );
  expect(paused).toContain("Writing preferences · 1 paused");
  expect(paused).toContain("Resume learning");
  expect(html).toContain("Manage on queue");
  expect(html).toContain("/queue?learning=preference");
  expect(html).toContain("Pause learning");
  // The preferences and their evidence live in the Learning strip on /queue.
  expect(html).not.toContain("Keep language plain.");
  expect(html).not.toContain("How are you approaching this?");
  expect(html).not.toContain("Disable");
  // The plain state carries no explanatory sentence.
  expect(html).not.toContain("Applied to new email");
  client.clear();
});
it("explains paused, pending, empty, and failed states", () => {
  expect(replyLearningSummary({ ...status, enabled: false })).toContain("not used");
  expect(replyLearningSummary({ ...status, pending: true })).toContain("next refresh");
  expect(replyLearningSummary({ ...status, preferences: [] })).toContain("No active preferences");
  expect(replyLearningSummary({ ...status, error: "Will retry" })).toBe("Will retry");
});
it("associates adopted improvements with the edited variant without changing original suggestions", () => {
  const draft: ReplyDraftSet = {
    id: "generation",
    revision: 1,
    contextVersion: "v",
    read: "",
    originals: { direct: "before", technical: "detail", warm: "hello" },
    edits: { direct: "my edit", technical: "detail", warm: "hello" },
    selected: "direct",
    moves: {},
    flags: { direct: [], technical: [], warm: [] },
    setFlags: [],
    steer: "",
    generated: true,
  };
  const next = adoptReplyImprovement(draft, "technical", "improved detail", "server-id");
  expect(next.improvementIds).toEqual({ technical: ["server-id"] });
  expect(next.selected).toBe("technical");
  expect(next.originals).toEqual(draft.originals);
  expect(draft.edits.technical).toBe("detail");
  expect(next.edits.direct).toBe("my edit");
});

it("treats reordered or omitted empty improvement IDs as the same saved draft", () => {
  const d: ReplyDraftSet = {
    id: "generation",
    revision: 1,
    contextVersion: "v",
    read: "",
    originals: { direct: "before", technical: "detail", warm: "hello" },
    edits: { direct: "my edit", technical: "detail", warm: "hello" },
    selected: "direct",
    moves: {},
    flags: { direct: [], technical: [], warm: [] },
    setFlags: [],
    steer: "",
    generated: true,
  };
  expect(replyDraftFingerprint(d)).toBe(replyDraftFingerprint({ ...d, improvementIds: {} }));
  expect(replyDraftFingerprint(d)).toBe(
    replyDraftFingerprint({ ...d, improvementIds: { warm: [], direct: [], technical: [] } }),
  );
  const adopted = { ...d, improvementIds: { technical: ["a"], direct: ["b"] } };
  expect(replyDraftFingerprint(adopted)).toBe(
    replyDraftFingerprint({ ...d, improvementIds: { direct: ["b"], technical: ["a"] } }),
  );
  expect(replyDraftFingerprint(adopted)).not.toBe(replyDraftFingerprint(d));
  expect(replyDraftFingerprint({ ...d, edits: { ...d.edits, direct: "new edit" } })).not.toBe(
    replyDraftFingerprint(d),
  );
});

const set = (over: Partial<ReplyDraftSet> = {}): ReplyDraftSet => ({
  id: "g",
  revision: 2,
  contextVersion: "v",
  read: "",
  originals: { direct: "a", technical: "b", warm: "c" },
  edits: { direct: "a", technical: "b", warm: "c" },
  moves: {},
  flags: { direct: [], technical: [], warm: [] },
  setFlags: [],
  selected: "direct",
  steer: "",
  generated: true,
  ...over,
});

it("rebases edits typed while a generation saved, and never adopts someone else's edits", () => {
  const before = set({ id: "old", revision: 1, contextVersion: "earlier" });
  // Clean editor: show the saved set.
  expect(savedGenerationAction(set(), before, true, "")).toBe("replace");
  // Edits typed while it was drafted, the stored set untouched since: later
  // saves build on its revision, so "Keep my edits" saves instead of conflicting.
  expect(savedGenerationAction(set(), before, false, "")).toBe("rebase");
  // A single email draft kept as the first option is still untouched.
  expect(
    savedGenerationAction(
      set({ edits: { direct: "mine", technical: "b", warm: "c" } }),
      null,
      false,
      "mine",
    ),
  ).toBe("rebase");
  // Another window edited the stored set: only offered.
  expect(
    savedGenerationAction(
      set({ edits: { direct: "theirs", technical: "b", warm: "c" } }),
      before,
      false,
      "",
    ),
  ).toBe("candidate");
  // Older than the set this editor saves against.
  expect(savedGenerationAction(set({ revision: 1 }), set({ revision: 3 }), true, "")).toBe(
    "ignore",
  );
});
