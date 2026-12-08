import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _resetInviteLimitsCacheForTests, loadConfig, saveConfig } from "@oneshot-gtm/core";

// The LinkedIn channel's per-row routes: send a reviewed note as an invite,
// withdraw a sent invite, and move an unsent row between channels.

interface FakeRow {
  id: number;
  play_name: string;
  channel: string;
  payload_json: string;
  status: string;
  prospect_id: number | null;
  notes: string | null;
  last_draft_json: string | null;
}

let row: FakeRow;
let seqEvents: Array<Record<string, unknown>> = [];
const recorded: Array<Record<string, unknown>> = [];
const statusCalls: Array<Record<string, unknown>> = [];
const channelCalls: Array<[number, string]> = [];
let channelBusy = false;
const linkedInCalls: Array<Record<string, unknown>> = [];
const stopCalls: Array<Record<string, unknown>> = [];
let stopResult = true;
const inviteUpdates: Array<Record<string, unknown>> = [];
let linkedInResult: unknown = { invitation_id: "inv-1", status: "sent" };
let accountResult: unknown = {};
let accountSeq = 0;
let account: { workspace: string; accountId: string } | null = {
  workspace: "alpha",
  accountId: "acct-1",
};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    currentWorkspaceName: () => "alpha",
    isDraining: () => false,
    linkedInOutreachAccount: () => account,
    getLedger: () => ({
      getQueueRow: () => ({ ...row }),
      claimQueueSendingMarker: () => true,
      ledgerFile: () => ":memory:",
      inTransaction: <T>(fn: () => T): T => fn(),
      clearQueueSendingMarker: () => {},
      upsertProspect: () => 42,
      recordLinkedInInviteEvent: (input: Record<string, unknown>) => {
        recorded.push(input);
        return 1;
      },
      setQueueProspectId: () => {},
      setQueueStatus: (input: Record<string, unknown>) => {
        statusCalls.push(input);
      },
      closeQueueDraftVersion: () => true,
      enrollCadence: () => {},
      getCadence: () => ({ enrolled_at: "2026-09-27 00:00:00", channel: "linkedin" }),
      getCadencePlan: () => null,
      saveCadencePlan: () => {},
      listLinkedInInviteEvents: () => seqEvents,
      stopCadence: (input: Record<string, unknown>) => {
        stopCalls.push(input);
        return stopResult;
      },
      updateLinkedInInviteEvent: (input: Record<string, unknown>) => {
        inviteUpdates.push(input);
        return true;
      },
      linkedInPending: { get: () => null, record: () => {}, clear: () => {} },
      linkedInSendAttempts: { key: (base: string) => base, noteFailed: () => false },
      setQueueChannel: (id: number, channel: string) => {
        channelCalls.push([id, channel]);
        return row.status === "sent" ? "sent" : channelBusy ? "busy" : "changed";
      },
    }),
  };
});
vi.mock("../src/linkedin-client.ts", () => ({
  callLinkedIn: async (_workspace: string, op: Record<string, unknown>) => {
    linkedInCalls.push(op);
    if (op["kind"] === "account") return accountResult;
    if (linkedInResult instanceof Error) throw linkedInResult;
    return linkedInResult;
  },
}));

const { sendDraftRoute, withdrawInviteRoute, setQueueChannelRoute } =
  await import("../src/api/queue.ts");
const { queueDraftConfigKey } = await import("@oneshot-gtm/plays");

const post = (body?: unknown) =>
  new Request("http://localhost/api/queue/1/x", {
    method: "POST",
    ...(body
      ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
      : {}),
  });

beforeEach(() => {
  // A fresh shared DB per test: the guard refuses a profile that was already invited.
  process.env["ONESHOT_GTM_SHARED"] = mkdtempSync(join(tmpdir(), "linkedin-queue-routes-"));
  row = {
    id: 1,
    play_name: "luma-events",
    channel: "linkedin",
    payload_json: JSON.stringify({
      name: "Dana Lee",
      linkedinUrl: "https://www.linkedin.com/in/dana-lee",
      email: "dana@acme.com",
    }),
    status: "approved",
    prospect_id: null,
    notes: null,
    last_draft_json: JSON.stringify({
      subject: "LinkedIn invite → Dana Lee",
      body: "reviewed",
      flags: [],
    }),
  };
  seqEvents = [];
  recorded.length = 0;
  statusCalls.length = 0;
  channelCalls.length = 0;
  channelBusy = false;
  linkedInCalls.length = 0;
  stopCalls.length = 0;
  stopResult = true;
  inviteUpdates.length = 0;
  linkedInResult = { invitation_id: "inv-1", status: "sent" };
  accountResult = {};
  _resetInviteLimitsCacheForTests();
  saveConfig({ ...loadConfig(), linkedin: undefined });
  // Reviewed under today's setup: sent as it stands.
  row.last_draft_json = JSON.stringify({
    ...JSON.parse(row.last_draft_json!),
    configKey: queueDraftConfigKey("luma-events", "linkedin"),
  });
  account = { workspace: "alpha", accountId: `acct-${++accountSeq}` };
});

describe("send-draft on a LinkedIn row", () => {
  it("defers (429) and leaves the row approved once the workspace share is used", async () => {
    saveConfig({ ...loadConfig(), linkedin: { invitesPerDay: 1 } });
    const first = await sendDraftRoute(post(), { id: "1" });
    expect(first.status).toBe(200);
    expect(statusCalls).toHaveLength(1);
    // A different person: the same profile is refused earlier, as already invited (#787).
    row.payload_json = JSON.stringify({
      name: "Sam Park",
      linkedinUrl: "https://www.linkedin.com/in/sam-park",
      email: "sam@acme.com",
    });
    const second = await sendDraftRoute(post(), { id: "1" });
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ error: expect.stringMatching(/share of 1 used/) });
    // Only the first send reached OneShot, and the row was not marked sent again.
    expect(linkedInCalls.filter((c) => c["kind"] === "invite")).toHaveLength(1);
    expect(statusCalls).toHaveLength(1);
  });

  it("defers (429) without calling the invite route when the account has none left", async () => {
    accountResult = { limits: { invites: { limit: 25, used: 25, pending: 0, remaining: 0 } } };
    const res = await sendDraftRoute(post(), { id: "1" });
    expect(res.status).toBe(429);
    expect(linkedInCalls.filter((c) => c["kind"] === "invite")).toHaveLength(0);
    expect(statusCalls).toHaveLength(0);
  });

  it("releases the slot when OneShot refuses the invite", async () => {
    saveConfig({ ...loadConfig(), linkedin: { invitesPerDay: 1 } });
    linkedInResult = Object.assign(new Error("job failed"), { code: "email_required" });
    const refused = await sendDraftRoute(post(), { id: "1" });
    expect(refused.status).toBe(409);
    linkedInResult = { invitation_id: "inv-1", status: "sent" };
    const retry = await sendDraftRoute(post(), { id: "1" });
    expect(retry.status).toBe(200);
  });

  it("sends the reviewed note as an invite and marks the row sent", async () => {
    const res = await sendDraftRoute(post(), { id: "1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, invitationId: "inv-1", status: "sent" });
    expect(linkedInCalls.find((c) => c["kind"] === "invite")).toMatchObject({
      kind: "invite",
      accountId: account?.accountId,
      note: "reviewed",
    });
    expect(recorded[0]).toMatchObject({ stepIndex: 0, status: "sent" });
    expect(statusCalls[0]).toMatchObject({ status: "sent", decidedBy: "human" });
  });

  it("refuses without a connected LinkedIn account", async () => {
    account = null;
    const res = await sendDraftRoute(post(), { id: "1" });
    expect(res.status).toBe(409);
    expect(linkedInCalls).toHaveLength(0);
  });

  describe("invite guard (#787)", () => {
    const setPayload = (over: Record<string, unknown>) => {
      row.payload_json = JSON.stringify({
        name: "Dana Lee",
        linkedinUrl: "https://www.linkedin.com/in/dana-lee",
        email: "dana@acme.com",
        ...over,
      });
    };

    it("refuses a name that is a repo or company, with the reason, and calls nothing", async () => {
      setPayload({ name: "SWE-agent" });
      const res = await sendDraftRoute(post(), { id: "1" });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { flags: string[] };
      expect(body.flags[0]).toMatch(/^not-a-person:/);
      expect(linkedInCalls).toHaveLength(0);
      expect(statusCalls).toHaveLength(0);
    });

    it("refuses an X or GitHub URL stored as the profile", async () => {
      setPayload({ linkedinUrl: "https://github.com/dana-lee" });
      const res = await sendDraftRoute(post(), { id: "1" });
      expect(res.status).toBe(409);
      expect(linkedInCalls).toHaveLength(0);
    });

    it("refuses a profile another workspace sharing the account already invited", async () => {
      const first = await sendDraftRoute(post(), { id: "1" });
      expect(first.status).toBe(200);
      // Same person, spelled differently, from the other workspace's row.
      setPayload({ linkedinUrl: "https://it.linkedin.com/in/Dana-Lee/en?trk=x" });
      const second = await sendDraftRoute(post(), { id: "1" });
      expect(second.status).toBe(409);
      expect(await second.json()).toMatchObject({
        flags: [expect.stringMatching(/^already-invited:/)],
      });
      expect(linkedInCalls.filter((c) => c["kind"] === "invite")).toHaveLength(1);
    });

    it("sends the normalised profile URL, not the stored spelling", async () => {
      setPayload({ linkedinUrl: "https://it.linkedin.com/in/dana-lee/en/?utm=1" });
      const res = await sendDraftRoute(post(), { id: "1" });
      expect(res.status).toBe(200);
      expect(linkedInCalls.find((c) => c["kind"] === "invite")).toMatchObject({
        profile: "https://www.linkedin.com/in/dana-lee",
      });
    });

    it("a failed invite frees the profile so the row can be resent", async () => {
      linkedInResult = Object.assign(new Error("job failed"), { code: "email_required" });
      expect((await sendDraftRoute(post(), { id: "1" })).status).toBe(409);
      linkedInResult = { invitation_id: "inv-1", status: "sent" };
      expect((await sendDraftRoute(post(), { id: "1" })).status).toBe(200);
    });
  });

  it("reports a refusal the founder can fix and leaves the row unsent", async () => {
    linkedInResult = Object.assign(new Error("failed"), { code: "note_too_long" });
    const res = await sendDraftRoute(post(), { id: "1" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ flags: ["linkedin-note-too-long"] });
    expect(statusCalls).toHaveLength(0);
  });
});

describe("withdraw-invite", () => {
  beforeEach(() => {
    row.status = "sent";
    row.prospect_id = 42;
    seqEvents = [
      {
        id: 7,
        channel: "linkedin",
        step_index: 0,
        status: "sent",
        metadata_json: JSON.stringify({ invitationId: "inv-1" }),
      },
    ];
    linkedInResult = { status: "withdrawn" };
  });

  it("stops the cadence and marks the invite ended once withdrawn", async () => {
    const res = await withdrawInviteRoute(post(), { id: "1" });
    expect(res.status).toBe(200);
    // A Stop click, not the send worker: a send in flight keeps the cadence.
    expect(stopCalls).toEqual([
      expect.objectContaining({
        prospectId: 42,
        playName: "luma-events",
        note: "LinkedIn invite withdrawn by hand",
        holdingSendingMarker: false,
      }),
    ]);
    expect(inviteUpdates).toEqual([
      { id: 7, metadata: expect.objectContaining({ endedAt: expect.any(String) }) },
    ]);
  });

  it("still answers 200 when the cadence was not stopped: the withdrawal is recorded", async () => {
    stopResult = false;
    const res = await withdrawInviteRoute(post(), { id: "1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "withdrawn" });
    expect(recorded[0]).toMatchObject({ status: "withdrawn" });
  });

  it("refuses a row whose invite a later row replaced", async () => {
    seqEvents[0]!.metadata_json = JSON.stringify({ invitationId: "inv-9", queueId: 2 });
    const res = await withdrawInviteRoute(post(), { id: "1" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      "a later invite replaced this row's",
    );
    expect(linkedInCalls).toHaveLength(0);
    expect(recorded).toHaveLength(0);
  });

  it("withdraws the row's own invite when it carries this row's id", async () => {
    seqEvents[0]!.metadata_json = JSON.stringify({ invitationId: "inv-1", queueId: 1 });
    const res = await withdrawInviteRoute(post(), { id: "1" });
    expect(res.status).toBe(200);
    expect(linkedInCalls[0]).toMatchObject({ kind: "withdraw", invitationId: "inv-1" });
  });

  it("withdraws through OneShot and records a withdrawn step-0 event", async () => {
    const res = await withdrawInviteRoute(post(), { id: "1" });
    expect(res.status).toBe(200);
    expect(linkedInCalls[0]).toMatchObject({ kind: "withdraw", invitationId: "inv-1" });
    expect(recorded[0]).toMatchObject({
      stepIndex: 0,
      status: "withdrawn",
      metadata: { invitationId: "inv-1", withdrawStatus: "withdrawn" },
    });
  });

  it("withdraws through the account that sent the invite", async () => {
    seqEvents[0]!.metadata_json = JSON.stringify({
      invitationId: "inv-1",
      accountId: "acct-old",
      accountWorkspace: "beta",
    });
    const res = await withdrawInviteRoute(post(), { id: "1" });
    expect(res.status).toBe(200);
    expect(linkedInCalls[0]).toMatchObject({ kind: "withdraw", accountId: "acct-old" });
  });

  it("withdraws the newest invite after an earlier one was withdrawn", async () => {
    seqEvents.push(
      { channel: "linkedin", step_index: 0, status: "withdrawn", metadata_json: "{}" },
      {
        channel: "linkedin",
        step_index: 0,
        status: "sent",
        metadata_json: JSON.stringify({ invitationId: "inv-2" }),
      },
    );
    const res = await withdrawInviteRoute(post(), { id: "1" });
    expect(res.status).toBe(200);
    expect(linkedInCalls[0]).toMatchObject({ kind: "withdraw", invitationId: "inv-2" });
  });

  it("withdraws a step-N invite and records the withdrawal on that step", async () => {
    seqEvents = [
      {
        channel: "linkedin",
        step_index: 2,
        status: "sent",
        metadata_json: JSON.stringify({ kind: "linkedin_invite", invitationId: "inv-n" }),
      },
    ];
    const res = await withdrawInviteRoute(post(), { id: "1" });
    expect(res.status).toBe(200);
    expect(linkedInCalls[0]).toMatchObject({ kind: "withdraw", invitationId: "inv-n" });
    expect(recorded[0]).toMatchObject({
      status: "withdrawn",
      stepIndex: 2,
      metadata: { invitationId: "inv-n" },
    });
  });

  it("records nothing when the invite was no longer pending", async () => {
    linkedInResult = { status: "not_pending" };
    const res = await withdrawInviteRoute(post(), { id: "1" });
    expect(res.status).toBe(409);
    expect(recorded).toHaveLength(0);
  });

  it("refuses a second withdrawal and an unsent row", async () => {
    seqEvents.push({
      channel: "linkedin",
      step_index: 0,
      status: "withdrawn",
      metadata_json: "{}",
    });
    expect((await withdrawInviteRoute(post(), { id: "1" })).status).toBe(409);
    row.status = "approved";
    expect((await withdrawInviteRoute(post(), { id: "1" })).status).toBe(400);
    expect(linkedInCalls).toHaveLength(0);
  });
});

describe("channel", () => {
  it("moves an unsent row to a channel the person has an address for", async () => {
    const res = await setQueueChannelRoute(post({ channel: "email" }), { id: "1" });
    expect(res.status).toBe(200);
    expect(channelCalls).toEqual([[1, "email"]]);
  });

  it("refuses a channel with no address, and an unknown channel", async () => {
    expect((await setQueueChannelRoute(post({ channel: "x" }), { id: "1" })).status).toBe(400);
    expect((await setQueueChannelRoute(post({ channel: "fax" }), { id: "1" })).status).toBe(400);
    expect(channelCalls).toHaveLength(0);
  });

  it("refuses while a drain or send holds the row", async () => {
    channelBusy = true;
    const res = await setQueueChannelRoute(post({ channel: "email" }), { id: "1" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/being drained or sent/);
  });
});
