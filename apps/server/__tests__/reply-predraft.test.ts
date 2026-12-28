import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyDraftSet, ReplyThread } from "@oneshot-gtm/shared-types";
const generate = vi.fn();
const collect = vi.fn();
let collectedAt = 0;
vi.mock("../src/linkedin-client.ts", () => ({ callLinkedIn: vi.fn() }));
vi.mock("../src/linkedin-sync.ts", () => ({ refreshLinkedInInbox: async () => {} }));
vi.mock("../src/api/replies-view.ts", () => ({
  collectReplies: (...a: unknown[]) => collect(...a),
  repliesCollectedAt: () => collectedAt,
  sharedThreadContext: () => ({}),
  threadContextVersion: (t: { contextVersion: string }) => t.contextVersion,
}));
vi.mock("@oneshot-gtm/plays", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays")),
  generateReplyOptions: (...a: unknown[]) => generate(...a),
}));
const { getReplyReviewStore, getLinkedInInboxStore, loadConfig, saveConfig } =
  await import("@oneshot-gtm/core");
const { predraftCandidates, predraftReplies, _resetReplyPredraft } =
  await import("../src/reply-predraft.ts");
const review = getReplyReviewStore();
const linkedin = getLinkedInInboxStore();
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

function seed(key: string, over: Partial<ReplyThread> = {}, scope = "email:default"): ReplyThread {
  const at = over.lastActivityAt ?? ago(1);
  const t: ReplyThread = {
    key,
    channel: "email",
    name: "Ada",
    company: null,
    address: "ada@example.com",
    subject: "Question",
    workspace: "default",
    prospectId: 1,
    messages: [{ id: `${key}:in`, direction: "inbound", body: "How?", at, human: true }],
    lastActivityAt: at,
    archivedAt: null,
    snoozedUntil: null,
    needsReply: true,
    canGenerate: true,
    canSend: true,
    contextVersion: "now",
    drafts: null,
    send: null,
    ...over,
  };
  review.upsert(scope, t);
  return t;
}
const generatedSet = (over: Partial<ReplyDraftSet> = {}): ReplyDraftSet => ({
  id: "earlier",
  revision: 0,
  contextVersion: "now",
  read: "",
  originals: { direct: "A", technical: "B", warm: "C" },
  edits: { direct: "A", technical: "B", warm: "C" },
  moves: {},
  flags: { direct: [], technical: [], warm: [] },
  setFlags: [],
  selected: "direct",
  steer: "",
  generated: true,
  ...over,
});
function linkedInThread(key: string, owner: { workspace: string; prospectId: number } | null) {
  linkedin.db
    .query("INSERT INTO conversations VALUES(?,?,?)")
    .run(
      key,
      "wallet:account",
      JSON.stringify({ key, accountKey: "wallet:account", conversation: { id: key }, owner }),
    );
  return seed(
    key,
    {
      channel: "linkedin",
      workspace: owner?.workspace ?? null,
      prospectId: owner?.prospectId ?? null,
      accountKey: "wallet:account",
      conversationId: key,
    },
    "linkedin",
  );
}

beforeEach(() => {
  _resetReplyPredraft();
  review.db.exec("DELETE FROM review_threads; DELETE FROM review_sends; DELETE FROM review_leases");
  linkedin.db.exec("DELETE FROM accounts; DELETE FROM conversations");
  linkedin.db.query("INSERT INTO accounts VALUES(?,?)").run(
    "wallet:account",
    JSON.stringify({
      key: "wallet:account",
      wallet: "wallet",
      workspace: "default",
      account: { id: "account", status: "connected", allowed_actions: ["read", "reply"] },
      sync: null,
      checkedAt: null,
      error: null,
    }),
  );
  const { replyPredraft: _off, ...cfg } = loadConfig();
  saveConfig(cfg);
  collectedAt = Date.now();
  collect.mockReset().mockResolvedValue({ threads: [] });
  generate.mockReset().mockResolvedValue({
    drafts: { direct: "First", technical: "Second", warm: "Third" },
    read: "A question",
    moves: { direct: "answer", technical: "check", warm: "ask" },
    flags: { perVariant: { direct: [], technical: [], warm: [] }, set: [] },
  });
});

describe("background reply drafts", () => {
  it("drafts a pleasantry again once its drafts are stale, unless the founder edited them", () => {
    const pleasantry: Partial<ReplyThread> = {
      messages: [
        {
          id: "n",
          direction: "outbound",
          body: "hey Ada - good to connect.",
          at: ago(2),
          human: true,
        },
        { id: "r", direction: "inbound", body: "Definitely", at: ago(1), human: true },
      ],
    };
    const before = generatedSet({ contextVersion: "before-curious-mode" });
    review.saveDrafts(seed("email:default:untouched", pleasantry).key, before, null);
    review.saveDrafts(
      seed("email:default:edited", pleasantry).key,
      { ...before, edits: { ...before.edits, warm: "my own words" } },
      null,
    );
    expect(predraftCandidates().map((t) => t.key)).toEqual(["email:default:untouched"]);
  });

  it("picks only conversations that newly need a reply, newest first", () => {
    seed("email:default:older", { lastActivityAt: ago(3) });
    seed("email:default:newest", { lastActivityAt: ago(0.5) });
    seed("email:default:backlog", { lastActivityAt: ago(20) });
    seed("email:default:archived", { archivedAt: ago(0.1) });
    seed("email:default:answered", {
      messages: [
        { id: "q", direction: "inbound", body: "How?", at: ago(2), human: true },
        { id: "a", direction: "outbound", body: "Like this.", at: ago(1), human: true },
      ],
    });
    seed("email:default:manual", { canGenerate: false });
    seed("email:default:stranger", { prospectId: null });
    seed("email:other:foreign", { workspace: "other" }, "email:other");
    seed("email:default:sending", {
      send: {
        id: "s",
        status: "pending",
        body: "x",
        variant: "direct",
        generationId: "g",
      },
    });
    review.saveDrafts(seed("email:default:drafted").key, generatedSet(), null);
    review.saveDrafts(
      seed("email:default:edited").key,
      generatedSet({
        contextVersion: "before",
        edits: { direct: "Mine", technical: "B", warm: "C" },
      }),
      null,
    );
    review.saveDrafts(
      seed("email:default:stale").key,
      generatedSet({ contextVersion: "before" }),
      null,
    );
    review.db.query("UPDATE review_threads SET send=? WHERE key=?").run(
      JSON.stringify({
        id: "s",
        status: "pending",
        body: "x",
        variant: "direct",
        generationId: "g",
      }),
      "email:default:sending",
    );
    linkedInThread("linkedin:assigned", { workspace: "default", prospectId: 7 });
    linkedInThread("linkedin:elsewhere", { workspace: "other", prospectId: 8 });
    linkedInThread("linkedin:unassigned", null);
    review.saveDrafts(
      linkedInThread("linkedin:unassigned-drafted", null).key,
      generatedSet({ contextVersion: "another workspace" }),
      null,
    );
    expect(predraftCandidates().map((t) => t.key)).toEqual([
      "email:default:newest",
      "email:default:stale",
      "linkedin:assigned",
      "linkedin:unassigned",
      "email:default:older",
    ]);
  });

  it("drafts up to the cap one at a time and saves each result", async () => {
    seed("email:default:a", { lastActivityAt: ago(0.1) });
    seed("email:default:b", { lastActivityAt: ago(0.2) });
    seed("email:default:c", { lastActivityAt: ago(0.3) });
    let inFlight = 0;
    generate.mockImplementation(async () => {
      inFlight++;
      expect(inFlight).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return {
        drafts: { direct: "First", technical: "Second", warm: "Third" },
        read: "",
        moves: {},
        flags: { perVariant: { direct: [], technical: [], warm: [] }, set: [] },
      };
    });
    expect(await predraftReplies({ limit: 2 })).toEqual({
      drafted: 2,
      unsaved: 0,
      busy: 0,
      failed: 0,
    });
    expect(review.get("email:default:a")!.drafts).toMatchObject({ generated: true, revision: 1 });
    expect(review.get("email:default:b")!.drafts).toMatchObject({ generated: true });
    expect(review.get("email:default:c")!.drafts).toBeNull();
    expect(collect).not.toHaveBeenCalled();
    // Drafted conversations are done; the next run takes the one left.
    expect(predraftCandidates().map((t) => t.key)).toEqual(["email:default:c"]);
  });

  it("skips a conversation the founder is drafting and reads the inbox when nothing listed it", async () => {
    collectedAt = 0;
    seed("email:default:open", { lastActivityAt: ago(0.1) });
    seed("email:default:next", { lastActivityAt: ago(0.2) });
    const lease = review.claim("generate:email:default:open")!;
    expect(await predraftReplies()).toMatchObject({ drafted: 1, busy: 1 });
    expect(collect).toHaveBeenCalledWith(expect.any(Request), null, "new");
    expect(review.get("email:default:open")!.drafts).toBeNull();
    expect(review.get("email:default:next")!.drafts).toMatchObject({ generated: true });
    review.release("generate:email:default:open", lease);
  });

  it("reads each conversation again before drafting it", async () => {
    seed("email:default:a", { lastActivityAt: ago(0.1) });
    seed("email:default:b", { lastActivityAt: ago(0.2) });
    generate.mockImplementationOnce(async () => {
      // Hidden while the first one was drafted.
      review.setState("email:default:b", "archive", ["email:default:b:in"]);
      return {
        drafts: { direct: "First", technical: "Second", warm: "Third" },
        read: "",
        moves: {},
        flags: { perVariant: { direct: [], technical: [], warm: [] }, set: [] },
      };
    });
    expect(await predraftReplies()).toMatchObject({ drafted: 1 });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(review.get("email:default:b")!.drafts).toBeNull();
  });

  it("stops at a failure and does not try the same state again straight away", async () => {
    seed("email:default:a", { lastActivityAt: ago(0.1) });
    seed("email:default:b", { lastActivityAt: ago(0.2) });
    generate.mockRejectedValueOnce(new Error("model down"));
    expect(await predraftReplies()).toMatchObject({ drafted: 0, failed: 1 });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await predraftReplies()).toMatchObject({ drafted: 1, failed: 0 });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(review.get("email:default:a")!.drafts).toBeNull();
  });

  it("runs once at a time and not at all when switched off", async () => {
    seed("email:default:a");
    const first = predraftReplies();
    expect(await predraftReplies()).toBeNull();
    await first;
    saveConfig({ ...loadConfig(), replyPredraft: false });
    seed("email:default:b");
    expect(await predraftReplies()).toBeNull();
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
