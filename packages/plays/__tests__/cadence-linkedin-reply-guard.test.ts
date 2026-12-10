import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import type { Ledger as LedgerType } from "@oneshot-gtm/core";

// Before any step sends, on LinkedIn or by email, the cadence looks in the
// stored inbox for a LinkedIn reply nobody recorded yet (its chat matched no
// profile). One found is recorded, which stops the cadence, and nothing goes out.

let ledger: LedgerType;
let dbPath: string;
const registry = vi.hoisted(() => ({ home: "" }));
vi.mock("../../core/src/workspaces.ts", async () => ({
  ...(await vi.importActual<typeof import("../../core/src/workspaces.ts")>(
    "../../core/src/workspaces.ts",
  )),
  listWorkspaces: () => (registry.home ? [["alpha", { home: registry.home }]] : []),
}));

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    currentWorkspaceName: () => "alpha",
    loadConfig: () => ({
      founderName: "Founder",
      productOneLiner: "a GTM workspace",
      linkedin: { writer: "model" },
    }),
    linkedInConversationFor: () => ({
      conversationId: "chat-1",
      accountId: "acct-1",
      workspace: "alpha",
    }),
    linkedInOutreachAccount: () => ({ workspace: "alpha", accountId: "acct-1" }),
    sendEmail: async () => {
      throw new Error("no email goes out in this test");
    },
    logEvent: () => {},
  };
});
vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  loadPrompt: () => "prompt",
  complete: async () => ({ content: "Following up on my note." }),
}));

const { Ledger, getLinkedInInboxStore } = await import("@oneshot-gtm/core");
const { enrollInCadence, previewCadenceStep, runCadenceStepForProspect } =
  await import("../src/_cadence.ts");
const { sweepLinkedInInvitations } = await import("../src/_linkedin-sweep.ts");
await import("../src/repo-interest.ts"); // registers a one-step email sequence

const ACCOUNT = "wallet:acct-1";
const PEER = "ACoAAPeerProviderId0001";
const store = getLinkedInInboxStore();
let prospectId: number;

function sql(statement: string) {
  const db = new Database(dbPath);
  db.exec(statement);
  db.close();
}

/** An earlier LinkedIn cadence sent a first message into chat-1, a day ago. */
function messagedOnLinkedIn() {
  ledger.recordSequenceEvent({
    prospectId,
    playName: "accelerator-batch",
    stepIndex: 1,
    channel: "linkedin",
    status: "sent",
    metadata: {
      subject: "LinkedIn message",
      body: "Hi Dana, what are you building right now?",
      conversationId: "chat-1",
      accountId: "acct-1",
      accountWorkspace: "alpha",
    },
  });
  sql(`UPDATE sequence_events SET created_at = datetime('now', '-1 days')`);
}

/** chat-1 as the inbox synced it: participants carry only a provider id. */
function chatWith(inbound: { id: string; text: string; deleted?: boolean }[]) {
  store.saveConversation(
    ACCOUNT,
    {
      id: "chat-1",
      provider_chat_id: "chat-1-provider",
      name: "Dana Lee",
      attendees: [
        {
          is_self: false,
          provider_id: PEER,
          name: "Dana Lee",
          profile_url: `https://www.linkedin.com/in/${PEER}`,
        },
      ],
      attendees_synced: true,
      type: 0,
    } as never,
    [],
  );
  store.saveMessages(
    ACCOUNT,
    inbound.map((m) => ({
      id: m.id,
      conversation_id: "chat-1",
      direction: "inbound",
      sender_provider_id: PEER,
      text: m.text,
      sent_at: new Date(Date.now() - 3_600_000).toISOString(),
      deleted: m.deleted ?? false,
      attachments: [],
    })) as never,
  );
}

function enroll(playName: string, channel?: "linkedin") {
  enrollInCadence({ prospectId, playName, ...(channel ? { channel } : {}) });
  sql(`UPDATE cadence_state SET next_due_at = '2000-01-01T00:00:00.000Z'`);
}

const linkedInReplies = () =>
  ledger
    .listChannelEventsForProspect(prospectId)
    .filter((e) => e.channel === "linkedin" && e.event_type === "reply");

beforeEach(() => {
  registry.home = join(tmpdir(), `oneshot-gtm-test-reply-guard-${Date.now()}-${Math.random()}`);
  mkdirSync(registry.home, { recursive: true });
  dbPath = join(registry.home, "ledger.sqlite");
  ledger = new Ledger(dbPath);
  prospectId = ledger.upsertProspect({
    name: "Dana Lee",
    email: "dana@example.test",
    linkedin_url: "https://www.linkedin.com/in/dana-lee",
    source: "repo-interest",
  });
  store.db.exec("DELETE FROM accounts; DELETE FROM conversations; DELETE FROM messages;");
  store.saveAccount({
    key: ACCOUNT,
    wallet: "wallet",
    workspace: "alpha",
    account: { id: "acct-1", member_urn: "member-1", status: "connected" } as never,
    sync: null,
    checkedAt: null,
    error: null,
  });
});
afterEach(() => {
  ledger.close();
  rmSync(registry.home, { recursive: true, force: true });
  registry.home = "";
});

it("an email follow-up records the unrecorded LinkedIn reply and stops instead of sending", async () => {
  messagedOnLinkedIn();
  chatWith([{ id: "reply-1", text: "Happy to talk next week." }]);
  enroll("repo-interest");

  const out = await runCadenceStepForProspect({
    prospectId,
    playName: "repo-interest",
    dryRun: false,
  });

  expect(out).toMatchObject({
    action: "skipped",
    note: expect.stringMatching(/^stopped: replied on LinkedIn/),
  });
  expect(ledger.getCadence(prospectId, "repo-interest")!.status).toBe("replied");
  expect(linkedInReplies().map((e) => e.external_event_id)).toEqual([`${ACCOUNT}:reply-1`]);
});

it("a LinkedIn step stops the same way and sends nothing", async () => {
  messagedOnLinkedIn();
  chatWith([{ id: "reply-1", text: "Happy to talk next week." }]);
  enroll("luma-events", "linkedin");
  const linkedIn = vi.fn(async () => ({ status: "sent" }));

  const out = await runCadenceStepForProspect({
    prospectId,
    playName: "luma-events",
    dryRun: false,
    persistedPayload: { kind: "linkedin_message", text: "Last one from me." },
    linkedIn,
  });

  expect(out.action).toBe("skipped");
  expect(linkedIn).not.toHaveBeenCalled();
  expect(ledger.getCadence(prospectId, "luma-events")!.status).toBe("replied");
});

it("a dry run reports the reply and writes nothing", async () => {
  messagedOnLinkedIn();
  chatWith([{ id: "reply-1", text: "Happy to talk next week." }]);
  enroll("repo-interest");

  const out = await runCadenceStepForProspect({
    prospectId,
    playName: "repo-interest",
    dryRun: true,
  });

  expect(out.note).toMatch(/^stopped: replied on LinkedIn/);
  expect(ledger.getCadence(prospectId, "repo-interest")!.status).toBe("active");
  expect(linkedInReplies()).toEqual([]);
});

it("a preview records the reply and drafts nothing", async () => {
  messagedOnLinkedIn();
  chatWith([{ id: "reply-1", text: "Happy to talk next week." }]);
  enroll("repo-interest");

  const out = await previewCadenceStep({ prospectId, playName: "repo-interest" });

  expect(out).toMatchObject({
    skipped: true,
    message: expect.stringMatching(/^Replied on LinkedIn/),
  });
  expect(ledger.getCadence(prospectId, "repo-interest")!.status).toBe("replied");
  expect(ledger.getCadenceDraft({ prospectId, playName: "repo-interest" })).toBeNull();
});

it("a deleted or automatic message is no reply: the step sends", async () => {
  messagedOnLinkedIn();
  chatWith([
    { id: "auto-1", text: "I am out of the office until Monday." },
    { id: "gone-1", text: "Sounds good", deleted: true },
  ]);
  enroll("luma-events", "linkedin");
  const linkedIn = vi.fn(async () => ({ status: "sent" }));

  const out = await runCadenceStepForProspect({
    prospectId,
    playName: "luma-events",
    dryRun: false,
    persistedPayload: { kind: "linkedin_message", text: "Following up." },
    linkedIn,
  });

  expect(out.action).toBe("step-sent");
  expect(linkedIn).toHaveBeenCalled();
  expect(linkedInReplies()).toEqual([]);
});

it("a reply already recorded does not hold a cadence resumed since", async () => {
  messagedOnLinkedIn();
  chatWith([{ id: "reply-1", text: "Happy to talk next week." }]);
  ledger.recordLinkedInReply({
    prospectId,
    accountKey: ACCOUNT,
    source: "oneshot-linkedin",
    externalEventId: `${ACCOUNT}:reply-1`,
    occurredAt: new Date(Date.now() - 3_600_000).toISOString(),
  });
  enroll("luma-events", "linkedin");
  const linkedIn = vi.fn(async () => ({ status: "sent" }));

  const out = await runCadenceStepForProspect({
    prospectId,
    playName: "luma-events",
    dryRun: false,
    persistedPayload: { kind: "linkedin_message", text: "Following up." },
    linkedIn,
  });

  expect(out.action).toBe("step-sent");
  expect(linkedInReplies()).toHaveLength(1);
});

const NOTE = "hey Dana - building in agent infra. Would be good to connect.";

/** The accepted connection request, recorded before its chat was known. */
function acceptedInvite() {
  ledger.recordLinkedInInviteEvent({
    prospectId,
    playName: "luma-events",
    stepIndex: 0,
    status: "sent",
    metadata: {
      label: "connection request",
      note: NOTE,
      invitationId: "inv-1",
      accountId: "acct-1",
      accountWorkspace: "alpha",
      acceptedAt: new Date(Date.now() - 3_000_000).toISOString(),
      invitationStatus: "accepted",
    },
  });
  sql(`UPDATE sequence_events SET created_at = datetime('now', '-1 days')`);
}

/** The note opened chat-1; their answer follows it. */
function noteAnswered() {
  chatWith([{ id: "reply-1", text: "Glad to connect. What are you building?" }]);
  store.saveMessages(ACCOUNT, [
    {
      id: "note-1",
      conversation_id: "chat-1",
      direction: "outbound",
      sender_provider_id: "ACoAASelfProviderId0001",
      text: NOTE,
      sent_at: new Date(Date.now() - 3_000_000).toISOString(),
      attachments: [],
    },
  ] as never);
}

it("a reply to an accepted invite's note blocks the first LinkedIn message, before its chat is recorded", async () => {
  enroll("luma-events", "linkedin");
  acceptedInvite();
  noteAnswered();
  const linkedIn = vi.fn(async () => ({ status: "sent" }));

  const out = await runCadenceStepForProspect({
    prospectId,
    playName: "luma-events",
    dryRun: false,
    persistedPayload: { kind: "linkedin_message", text: "Hi Dana, thanks for connecting." },
    linkedIn,
  });

  expect(out.note).toMatch(/^stopped: replied on LinkedIn/);
  expect(linkedIn).not.toHaveBeenCalled();
  expect(ledger.getCadence(prospectId, "luma-events")!.status).toBe("replied");
  expect(linkedInReplies().map((e) => e.external_event_id)).toEqual([`${ACCOUNT}:reply-1`]);
});

it("the invitation sweep records the chat the accepted note opened; its reply then blocks the first message", async () => {
  enroll("luma-events", "linkedin");
  acceptedInvite();
  noteAnswered();

  const out = await sweepLinkedInInvitations({ linkedIn: vi.fn(async () => ({})) });

  expect(out.chatsLinked).toBe(1);
  const invite = ledger
    .listLinkedInInviteEvents(prospectId, "luma-events")
    .map((e) => JSON.parse(e.metadata_json ?? "{}"));
  expect(invite).toMatchObject([{ conversationId: "chat-1", conversationVia: "note" }]);
  expect((await sweepLinkedInInvitations({ linkedIn: vi.fn(async () => ({})) })).chatsLinked).toBe(
    0,
  );

  const linkedIn = vi.fn(async () => ({ status: "sent" }));
  const step = await runCadenceStepForProspect({
    prospectId,
    playName: "luma-events",
    dryRun: false,
    persistedPayload: { kind: "linkedin_message", text: "Hi Dana, thanks for connecting." },
    linkedIn,
  });
  expect(step.note).toMatch(/^stopped: replied on LinkedIn/);
  expect(linkedIn).not.toHaveBeenCalled();
  expect(ledger.getCadence(prospectId, "luma-events")!.status).toBe("replied");
});
