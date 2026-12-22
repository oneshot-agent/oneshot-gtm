import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import type { Ledger as LedgerType } from "@oneshot-gtm/core";

// A LinkedIn send OneShot paces (or refuses) after accepting it: the cadence
// polls the job, records a slow one once it is done, records one past the
// deadline as pending (never failed), and the sweep resolves pending sends
// from OneShot's records without sending anything. A refused invite frees the
// profile and skips the LinkedIn steps. Real ledger, stubbed LinkedIn caller.

let ledger: LedgerType;
let dbPath: string;
/** The 1:1 conversation the synced inbox holds with the prospect, if any. */
let conversation: { conversationId: string; accountId: string; workspace: string } | null = null;

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    currentWorkspaceName: () => "alpha",
    loadConfig: () => ({
      founderName: "Founder",
      productOneLiner: "a GTM workspace",
      linkedinContinuation: true,
      linkedin: { writer: "model" },
    }),
    linkedInConversationFor: () => conversation,
    linkedInOutreachAccount: () => ({ workspace: "alpha", accountId: "acct-1" }),
    hasAnySendCapacity: () => true,
    listInbox: async () => ({ emails: [], has_more: false }),
    logEvent: () => {},
  };
});
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: () => "prompt",
    complete: async () => ({ content: "Hi Dana, good to see you working on review." }),
  };
});

const {
  Ledger,
  getSharedDb,
  _resetInviteLimitsCacheForTests,
  _setLinkedInJobTimingForTests,
  linkedInNotSubmitted,
} = await import("@oneshot-gtm/core");
const { LINKEDIN_SEND_PENDING } = await import("@oneshot-gtm/shared-types");
const {
  cadenceStepAttempted,
  enrollInCadence,
  runCadenceStepForProspect,
  sweepLinkedInInvitations,
} = await import("../src/index.ts");
await import("../src/repo-interest.ts"); // a one-step email sequence that continues on LinkedIn

const LI_PLAY = "luma-events";
const EMAIL_PLAY = "repo-interest";
let prospectId: number;
let calls: Array<Record<string, unknown>>;

type Reply = (op: Record<string, unknown>) => unknown;
function caller(replies: Partial<Record<string, Reply>>) {
  return async (_workspace: string, op: unknown) => {
    const o = op as Record<string, unknown>;
    calls.push(o);
    const reply = replies[o.kind as string];
    if (!reply) throw new Error(`unexpected ${String(o.kind)}`);
    return reply(o);
  };
}
const kinds = () => calls.map((c) => c.kind);
/** The operations that put something on LinkedIn. */
const SENDS = new Set(["message", "invite", "reply", "withdraw"]);

const stillRunning = () => {
  throw Object.assign(new Error("Job timed out"), { name: "JobTimeoutError" });
};
const jobFailed = (code: string, partialResult?: Record<string, unknown>) => () => {
  throw Object.assign(new Error(`Job failed: ${code}`), {
    name: "JobError",
    code,
    jobError: code,
    ...(partialResult ? { partialResult } : {}),
  });
};
const accepted = (id = "job-1") => ({ status: "processing", request_id: id, tool: "linkedin" });
const accountOk = () => ({ limits: { invites: { limit: 25, remaining: 20, resets_at: null } } });

function sql(statement: string): void {
  const db = new Database(dbPath);
  db.exec(statement);
  db.close();
}

/** A LinkedIn cadence whose invite was accepted: the first message is due. */
function acceptedInvite(): void {
  ledger.recordLinkedInInviteEvent({
    prospectId,
    playName: LI_PLAY,
    stepIndex: 0,
    status: "sent",
    metadata: {
      note: "hello",
      body: "hello",
      invitationId: "inv-0",
      accountId: "acct-1",
      accountWorkspace: "alpha",
      inviteStatus: "sent",
      acceptedAt: "2026-10-01T09:00:00Z",
    },
  });
  sql(
    `UPDATE sequence_events SET created_at = datetime('now', '-3 days') WHERE prospect_id = ${prospectId}`,
  );
  enrollInCadence({ prospectId, playName: LI_PLAY, channel: "linkedin" });
  sql(
    `UPDATE cadence_state SET next_due_at = '2000-01-01T00:00:00.000Z' WHERE prospect_id = ${prospectId}`,
  );
}

const sendMessage = (linkedIn: ReturnType<typeof caller>) =>
  runCadenceStepForProspect({
    prospectId,
    playName: LI_PLAY,
    dryRun: false,
    persistedPayload: { kind: "linkedin_message", text: "reviewed message" },
    linkedIn,
  });
const MESSAGE_KEY = () => `gtm:alpha:cadence:${prospectId}:${LI_PLAY}:1`;
const liState = () => ledger.getCadence(prospectId, LI_PLAY)!;
const messageEvents = () =>
  ledger
    .listSequenceEventsForProspectPlay(prospectId, LI_PLAY)
    .filter((e) => e.step_index === 1 && e.status === "sent");

/** An email cadence that ran out and is parked on its connection-request step (step 2). */
function emailCadenceRunOut(): void {
  ledger.recordSequenceEvent({
    prospectId,
    playName: EMAIL_PLAY,
    stepIndex: 0,
    channel: "email",
    status: "sent",
    metadata: { subject: "hello", body: "hello" },
  });
  enrollInCadence({ prospectId, playName: EMAIL_PLAY });
  ledger.advanceCadence({
    prospectId,
    playName: EMAIL_PLAY,
    newStep: 1,
    nextDueAt: "2000-01-01T00:00:00.000Z",
  });
}
const NOTE = "Hi Dana, good to see you working on review.";
const sendInvite = (linkedIn: ReturnType<typeof caller>) =>
  runCadenceStepForProspect({
    prospectId,
    playName: EMAIL_PLAY,
    dryRun: false,
    persistedPayload: { kind: "linkedin_invite", note: NOTE },
    linkedIn,
  });
const INVITE_KEY = () => `gtm:alpha:cadence:${prospectId}:${EMAIL_PLAY}:2:invite`;
const emailState = () => ledger.getCadence(prospectId, EMAIL_PLAY)!;
/** Invite slots this workspace holds on the account today. */
const slotsToday = () =>
  getSharedDb().inviteSlotsUsed("acct-1", "alpha", new Date().toISOString().slice(0, 10));

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-test-li-pending-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(dbPath);
  process.env["ONESHOT_GTM_SHARED"] = mkdtempSync(join(tmpdir(), "li-pending-"));
  _resetInviteLimitsCacheForTests();
  _setLinkedInJobTimingForTests({ pauseMs: 0 });
  prospectId = ledger.upsertProspect({
    name: "Dana Lee",
    email: "dana@example.com",
    linkedin_url: "https://www.linkedin.com/in/dana-lee",
    source: LI_PLAY,
  });
  calls = [];
  conversation = null;
});

afterEach(() => {
  _setLinkedInJobTimingForTests();
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

describe("a LinkedIn message OneShot paces", () => {
  it("is recorded once its job finishes, after polls that found it still running", async () => {
    acceptedInvite();
    let polls = 0;
    const out = await sendMessage(
      caller({
        message: () => accepted(),
        wait: () => {
          if (++polls < 3) stillRunning();
          return { status: "sent", conversation_id: "conv-new", message_id: "m-1" };
        },
      }),
    );
    expect(out.action).toBe("step-sent");
    expect(kinds()).toEqual(["message", "wait", "wait", "wait"]);
    expect(calls.filter((c) => c.kind === "wait").every((c) => c.requestId === "job-1")).toBe(true);
    expect(messageEvents()).toHaveLength(1);
    expect(JSON.parse(messageEvents()[0]!.metadata_json!)).toMatchObject({
      conversationId: "conv-new",
      accountWorkspace: "alpha",
    });
    expect(liState()).toMatchObject({ current_step: 1, last_send_error: null });
    expect(ledger.linkedInPending.list()).toEqual([]);
  });

  it("past the deadline is pending, never failed, and Send checks it instead of sending again", async () => {
    acceptedInvite();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    const err = await sendMessage(caller({ message: () => accepted(), wait: stillRunning })).catch(
      (e: unknown) => e,
    );
    expect((err as Error).name).toBe("LinkedInSendPendingError");
    expect(liState()).toMatchObject({ current_step: 0, last_send_error: LINKEDIN_SEND_PENDING });
    expect(messageEvents()).toEqual([]);
    expect(ledger.linkedInPending.get(MESSAGE_KEY())).toMatchObject({
      kind: "message",
      requestId: "job-1",
      accountWorkspace: "alpha",
      stepIndex: 1,
      detail: { text: "reviewed message" },
    });
    // Clicked again: the job is checked, `message` is never called a second time.
    calls = [];
    const again = await sendMessage(
      caller({ wait: () => ({ status: "sent", conversation_id: "conv-new" }) }),
    );
    expect(again.action).toBe("step-sent");
    expect(kinds()).toEqual(["wait"]);
    expect(messageEvents()).toHaveLength(1);
    expect(ledger.linkedInPending.list()).toEqual([]);
  });
});

describe("a pending job while their title names another employer", () => {
  const hold = () =>
    ledger.setProspectCurrentRole(prospectId, {
      title: "Controller at Cedar Craft",
      company: "Lumo",
    });
  const pendingThenHeld = async (send: typeof sendMessage) => {
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    await send(
      caller({
        account: accountOk,
        message: () => accepted(),
        invite: () => accepted(),
        wait: stillRunning,
      }),
    ).catch(() => {});
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    hold();
    calls = [];
  };

  it("a message is polled and recorded, never sent", async () => {
    acceptedInvite();
    await pendingThenHeld(sendMessage);
    const row = { prospectId, playName: LI_PLAY };
    expect(cadenceStepAttempted(row, { kind: "linkedin_message" })).toBe(true);
    // An invite in its place would be a new send.
    expect(cadenceStepAttempted(row, { kind: "linkedin_invite" })).toBe(false);
    await sendMessage(caller({ wait: () => ({ status: "sent", conversation_id: "conv-new" }) }));
    expect(kinds()).toEqual(["wait"]);
    expect(messageEvents()).toHaveLength(1);
  });

  it("an unattended run polls the message too, and holds a step with none", async () => {
    acceptedInvite();
    await pendingThenHeld(sendMessage);
    const run = (linkedIn: ReturnType<typeof caller>) =>
      runCadenceStepForProspect({ prospectId, playName: LI_PLAY, dryRun: false, linkedIn });
    await run(caller({ wait: () => ({ status: "sent", conversation_id: "conv-new" }) }));
    expect(kinds()).toEqual(["wait"]);
    expect(messageEvents()).toHaveLength(1);
    // The next message has no job of its own: held before anything is sent.
    calls = [];
    expect(await run(caller({}))).toMatchObject({
      action: "skipped",
      note: expect.stringContaining("title-company-conflict"),
    });
    expect(kinds()).toEqual([]);
  });

  it("sends nothing when the job was settled after the hold let it through", async () => {
    acceptedInvite();
    await pendingThenHeld(sendMessage);
    const store = ledger.linkedInPending;
    const get = store.get.bind(store);
    let reads = 0;
    const spy = vi.spyOn(store, "get").mockImplementation((key) => {
      // The sweep clears it between the hold's read (the second) and the dispatcher's.
      if (key === MESSAGE_KEY() && ++reads === 3) store.clear(key);
      return get(key);
    });
    const out = await sendMessage(caller({}));
    spy.mockRestore();
    expect(out).toMatchObject({ action: "skipped", note: expect.stringContaining("settled") });
    expect(kinds()).toEqual([]);
  });

  it("a connection request is polled and recorded, never sent", async () => {
    emailCadenceRunOut();
    await pendingThenHeld(sendInvite);
    const row = { prospectId, playName: EMAIL_PLAY };
    expect(cadenceStepAttempted(row, { kind: "linkedin_invite" })).toBe(true);
    await sendInvite(caller({ wait: () => ({ invitation_id: "inv-1", status: "sent" }) }));
    expect(kinds()).toEqual(["wait"]);
    expect(ledger.listLinkedInInviteEvents(prospectId, EMAIL_PLAY)).toHaveLength(1);
  });

  it("is held once the job failed, instead of a new message", async () => {
    acceptedInvite();
    await pendingThenHeld(sendMessage);
    await sendMessage(caller({ wait: jobFailed("content_rejected") })).catch(() => {});
    const row = { prospectId, playName: LI_PLAY };
    expect(cadenceStepAttempted(row, { kind: "linkedin_message" })).toBe(false);
    expect(await sendMessage(caller({}))).toMatchObject({
      action: "skipped",
      note: expect.stringContaining("title-company-conflict"),
    });
    expect(kinds()).toEqual(["wait"]);
    expect(messageEvents()).toEqual([]);
  });
});

describe("a resumed send records what LinkedIn received", () => {
  it("a message: the text it was sent with, not a draft edited since", async () => {
    acceptedInvite();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    await sendMessage(caller({ message: () => accepted(), wait: stillRunning })).catch(() => {});
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    await runCadenceStepForProspect({
      prospectId,
      playName: LI_PLAY,
      dryRun: false,
      persistedPayload: { kind: "linkedin_message", text: "edited since" },
      linkedIn: caller({ wait: () => ({ status: "sent", conversation_id: "conv-new" }) }),
    });
    expect(JSON.parse(messageEvents()[0]!.metadata_json!)).toMatchObject({
      body: "reviewed message",
    });
  });

  it("an invite: the note it was sent with, not a draft edited since", async () => {
    emailCadenceRunOut();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    await sendInvite(
      caller({ account: accountOk, invite: () => accepted("job-inv"), wait: stillRunning }),
    ).catch(() => {});
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    calls = [];
    const out = await runCadenceStepForProspect({
      prospectId,
      playName: EMAIL_PLAY,
      dryRun: false,
      persistedPayload: { kind: "linkedin_invite", note: "Hi Dana, edited since." },
      linkedIn: caller({
        account: accountOk,
        wait: () => ({ invitation_id: "inv-1", status: "sent" }),
      }),
    });
    expect(out.action).toBe("step-sent");
    expect(calls.some((c) => c.kind === "invite")).toBe(false);
    const invites = ledger.listLinkedInInviteEvents(prospectId, EMAIL_PLAY);
    expect(JSON.parse(invites.at(-1)!.metadata_json!)).toMatchObject({ note: NOTE, body: NOTE });
    // Resumed, not refused by its own claim: the cadence goes on to the message.
    expect(emailState()).toMatchObject({ status: "active", last_send_error: null });
  });
});

describe("a pending message whose conversation has since synced", () => {
  it("Send polls the stored job and never replies into that conversation", async () => {
    acceptedInvite();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    await sendMessage(caller({ message: () => accepted(), wait: stillRunning })).catch(() => {});
    sql("UPDATE linkedin_pending_sends SET created_at = '2026-12-01 10:00:00'");
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    // LinkedIn delivered it: the message's own conversation is now in the inbox.
    conversation = { conversationId: "conv-new", accountId: "acct-1", workspace: "alpha" };
    calls = [];
    const out = await sendMessage(
      caller({ wait: () => ({ status: "sent", conversation_id: "conv-new" }) }),
    );
    expect(out.action).toBe("step-sent");
    expect(kinds()).toEqual(["wait"]);
    expect(calls[0]).toMatchObject({ requestId: "job-1" });
    expect(messageEvents()).toHaveLength(1);
    expect(messageEvents()[0]!.created_at).toBe("2026-12-01 10:00:00");
    expect(ledger.linkedInPending.list()).toEqual([]);
  });
});

describe("the sweep resolves pending messages from OneShot's records", () => {
  async function pendingMessage(): Promise<void> {
    acceptedInvite();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    await sendMessage(caller({ message: () => accepted(), wait: stillRunning })).catch(() => {});
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    calls = [];
  }

  it("a completed job is recorded as the send would have recorded it, and the cadence moves on", async () => {
    await pendingMessage();
    sql("UPDATE linkedin_pending_sends SET created_at = '2026-12-01 10:00:00'");
    const out = await sweepLinkedInInvitations({
      linkedIn: caller({
        recover: () => ({
          tool: "linkedin",
          status: "completed",
          linkedin: {
            action: "message",
            headroom: { used: 2, limit: 50, pending: 1 },
            account_id: "acct-1",
            scheduled_for: "2026-11-03T01:48:21.125Z",
          },
          receipt_id: "rcpt_1",
          request_id: "job-1",
        }),
        wait: () => ({ status: "sent", conversation_id: "conv-new", message_id: "m-1" }),
        invitations: () => ({ invitations: [] }),
        invitation: () => ({ status: "accepted" }),
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 1, sent: 1, failed: 0, pending: 0 });
    expect(messageEvents()[0]!.created_at).toBe("2026-12-01 10:00:00");
    expect(calls[0]).toMatchObject({
      kind: "recover",
      endpoint: "linkedin/message",
      idempotencyKey: MESSAGE_KEY(),
    });
    expect(calls[1]).toMatchObject({ kind: "wait", requestId: "job-1" });
    expect(calls.some((c) => SENDS.has(c.kind as string))).toBe(false);
    expect(messageEvents()).toHaveLength(1);
    expect(JSON.parse(messageEvents()[0]!.metadata_json!)).toMatchObject({
      body: "reviewed message",
      conversationId: "conv-new",
      accountId: "acct-1",
    });
    expect(liState()).toMatchObject({ current_step: 1, last_send_error: null });
    expect(ledger.linkedInPending.list()).toEqual([]);
  });

  it("a failed job clears the pending marker and records the real error", async () => {
    await pendingMessage();
    const out = await sweepLinkedInInvitations({
      linkedIn: caller({
        recover: () => ({ tool: "linkedin", status: "failed", request_id: "job-1" }),
        wait: jobFailed("recipient_unavailable"),
        invitations: () => ({ invitations: [] }),
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 1, failed: 1 });
    expect(calls.some((c) => SENDS.has(c.kind as string))).toBe(false);
    expect(messageEvents()).toEqual([]);
    expect(liState()).toMatchObject({
      current_step: 0,
      last_send_error: "LinkedIn message not sent (recipient_unavailable)",
    });
    expect(ledger.linkedInPending.list()).toEqual([]);
    // Send again goes under a new key: OneShot answers the old one with the failure.
    expect(ledger.linkedInSendAttempts.key(MESSAGE_KEY())).toBe(`${MESSAGE_KEY()}:r1`);
  });

  it("a key OneShot does not know, or a job still running, stays pending", async () => {
    await pendingMessage();
    for (const answer of [
      { status: "unknown", acceptance: "unknown" },
      { tool: "linkedin", status: "processing", request_id: "job-1" },
    ]) {
      const out = await sweepLinkedInInvitations({
        linkedIn: caller({ recover: () => answer, invitations: () => ({ invitations: [] }) }),
      });
      expect(out.pendingSends).toMatchObject({ checked: 1, pending: 1 });
    }
    expect(kinds().filter((k) => k !== "recover" && k !== "invitations")).toEqual([]);
    expect(liState().last_send_error).toBe(LINKEDIN_SEND_PENDING);
    expect(ledger.linkedInPending.get(MESSAGE_KEY())!.checks).toBe(2);
  });
});

describe("an invite LinkedIn refused frees the profile", () => {
  const refused = () =>
    caller({
      account: accountOk,
      invite: () => accepted("job-inv"),
      wait: jobFailed("content_rejected", { invitation_id: "inv-x" }),
      invitation: () => ({ invitation_id: "inv-x", status: "not_sent", profile: "dana-lee" }),
    });

  it("content_rejected with a not_sent invitation: claim released, flagged, LinkedIn steps skipped", async () => {
    emailCadenceRunOut();
    const out = await sendInvite(refused());
    expect(out.action).toBe("completed");
    expect(out.note).toContain(
      "linkedin-invite-refused: LinkedIn refused this invite (content_rejected)",
    );
    expect(calls.find((c) => c.kind === "invitation")).toMatchObject({ invitationId: "inv-x" });
    expect(getSharedDb().linkedInTouch("dana-lee")).toBeNull();
    expect(emailState().status).toBe("completed");
    const skipped = ledger
      .listSequenceEventsForProspectPlay(prospectId, EMAIL_PLAY)
      .filter((e) => e.channel === "linkedin");
    expect(skipped.map((e) => [e.step_index, e.status])).toEqual([[2, "skipped"]]);
    expect(ledger.listLinkedInInviteEvents(prospectId, EMAIL_PLAY)).toEqual([]);
  });

  it("a failure without that proof keeps the claim", async () => {
    emailCadenceRunOut();
    const err = await sendInvite(
      caller({
        account: accountOk,
        invite: () => accepted("job-inv"),
        wait: jobFailed("content_rejected", { invitation_id: "inv-x" }),
        // The invitation may have gone out: no proof.
        invitation: () => ({ invitation_id: "inv-x", status: "pending" }),
      }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("JobError");
    expect(getSharedDb().linkedInTouch("dana-lee")?.status).toBe("dispatched");
    expect(emailState()).toMatchObject({ status: "active", current_step: 1 });
  });

  it("a pending invite whose job fails without proof keeps its slot and claim, and moves its key on", async () => {
    emailCadenceRunOut();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    await sendInvite(
      caller({ account: accountOk, invite: () => accepted("job-inv"), wait: stillRunning }),
    ).catch(() => {});
    expect(slotsToday()).toBe(1);
    expect(ledger.linkedInPending.get(INVITE_KEY())!.detail["slotId"]).toEqual(expect.any(Number));
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    const out = await sweepLinkedInInvitations({
      linkedIn: caller({
        recover: () => ({ tool: "linkedin", status: "failed", request_id: "job-inv" }),
        wait: failedWith("internal_error"),
        invitations: () => ({ invitations: [] }),
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 1, failed: 1 });
    // No proof nothing went out: the day's slot stays counted and the profile
    // stays held, as on a first send.
    expect(slotsToday()).toBe(1);
    expect(getSharedDb().linkedInTouch("dana-lee")?.status).toBe("dispatched");
    expect(ledger.linkedInSendAttempts.key(INVITE_KEY())).toBe(`${INVITE_KEY()}:r1`);
  });

  it("a pending invite the sweep finds refused is freed and its steps skipped, without inviting", async () => {
    emailCadenceRunOut();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    const err = await sendInvite(
      caller({ account: accountOk, invite: () => accepted("job-inv"), wait: stillRunning }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("LinkedInSendPendingError");
    expect(emailState().last_send_error).toBe(LINKEDIN_SEND_PENDING);
    expect(getSharedDb().linkedInTouch("dana-lee")?.status).toBe("dispatched");
    expect(ledger.linkedInPending.get(INVITE_KEY())).toMatchObject({ kind: "invite" });
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    calls = [];
    const out = await sweepLinkedInInvitations({
      linkedIn: caller({
        recover: () => ({
          tool: "linkedin",
          status: "failed",
          linkedin: { action: "invite", invitation_id: "inv-x" },
          request_id: "job-inv",
        }),
        wait: jobFailed("content_rejected", { invitation_id: "inv-x" }),
        invitation: () => ({ invitation_id: "inv-x", status: "not_sent" }),
        invitations: () => ({ invitations: [] }),
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 1, refused: 1 });
    expect(calls.some((c) => SENDS.has(c.kind as string))).toBe(false);
    expect(getSharedDb().linkedInTouch("dana-lee")).toBeNull();
    expect(emailState().status).toBe("completed");
    expect(ledger.linkedInPending.list()).toEqual([]);
    // Nothing went out: the day's slot it held is given back.
    expect(slotsToday()).toBe(0);
  });

  it("a pending invite the sweep finds sent is recorded, the claim confirmed and the cadence moved on", async () => {
    emailCadenceRunOut();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    await sendInvite(
      caller({ account: accountOk, invite: () => accepted("job-inv"), wait: stillRunning }),
    ).catch(() => {});
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    calls = [];
    const out = await sweepLinkedInInvitations({
      linkedIn: caller({
        recover: () => ({ tool: "linkedin", status: "completed", request_id: "job-inv" }),
        wait: () => ({ invitation_id: "inv-1", status: "sent" }),
        invitations: () => ({ invitations: [] }),
        invitation: () => ({ invitation_id: "inv-1", status: "pending" }),
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 1, sent: 1 });
    expect(calls.some((c) => SENDS.has(c.kind as string))).toBe(false);
    const invites = ledger.listLinkedInInviteEvents(prospectId, EMAIL_PLAY);
    expect(invites.map((e) => [e.step_index, e.status])).toEqual([[2, "sent"]]);
    expect(JSON.parse(invites[0]!.metadata_json!)).toMatchObject({
      invitationId: "inv-1",
      note: NOTE,
    });
    expect(getSharedDb().linkedInTouch("dana-lee")?.status).toBe("confirmed");
    expect(emailState()).toMatchObject({
      status: "active",
      current_step: 2,
      last_send_error: null,
    });
    // It went out: the slot stays spent, counted once.
    expect(slotsToday()).toBe(1);
  });
});

/** An invitation list the worker could not answer. */
const listDown = (): never => {
  throw new Error("LinkedIn workspace worker stopped");
};

describe("an invitations-first run whose pending stage records an invite", () => {
  /** A pending invite whose person has opted out since, on a run that sweeps invitations first. */
  async function optedOutPendingInvite(): Promise<void> {
    emailCadenceRunOut();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    await sendInvite(
      caller({ account: accountOk, invite: () => accepted("job-inv"), wait: stillRunning }),
    ).catch(() => {});
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    ledger.setCadenceStatus({ prospectId, playName: EMAIL_PLAY, status: "unsubscribed" });
    ledger.setPollWatermark("linkedin.invitations.first", "1");
    calls = [];
  }
  /** The invite's job finished: it went out. `tick` charges the recover read to a test clock. */
  const inviteWentOut = (
    tick: () => void = () => {},
    replies: Partial<Record<string, Reply>> = {},
  ) =>
    caller({
      recover: () => {
        tick();
        return { tool: "linkedin", status: "completed", request_id: "job-inv" };
      },
      wait: () => ({ invitation_id: "inv-1", status: "sent" }),
      invitations: () => ({ invitations: [] }),
      withdraw: () => ({ status: "withdrawn" }),
      ...replies,
    });
  const inviteStatuses = () =>
    ledger.listLinkedInInviteEvents(prospectId, EMAIL_PLAY).map((e) => e.status);
  const lateInviteMeta = (id: number = prospectId): Record<string, unknown> =>
    JSON.parse(ledger.listLinkedInInviteEvents(id, EMAIL_PLAY).at(-1)!.metadata_json ?? "{}");
  /** Someone else's invite, recorded before the run, from `accountId`. */
  function recordedInvite(opts: { optedOut: boolean; accountId?: string; workspace?: string }) {
    const other = ledger.upsertProspect({
      name: "Kim Park",
      email: null,
      linkedin_url: "https://www.linkedin.com/in/kim-park",
      source: LI_PLAY,
    });
    ledger.recordLinkedInInviteEvent({
      prospectId: other,
      playName: LI_PLAY,
      stepIndex: 0,
      status: "sent",
      metadata: {
        note: "hello",
        body: "hello",
        invitationId: "inv-0",
        accountId: opts.accountId ?? "acct-1",
        accountWorkspace: opts.workspace ?? "alpha",
        inviteStatus: "sent",
      },
    });
    if (!opts.optedOut) return;
    enrollInCadence({ prospectId: other, playName: LI_PLAY, channel: "linkedin" });
    ledger.setCadenceStatus({ prospectId: other, playName: LI_PLAY, status: "unsubscribed" });
  }

  it("withdraws it in the same run when the person had opted out", async () => {
    await optedOutPendingInvite();
    const out = await sweepLinkedInInvitations({ linkedIn: inviteWentOut() });
    expect(out.pendingSends).toMatchObject({ checked: 1, sent: 1 });
    expect(kinds()).toEqual(["recover", "wait", "withdraw"]);
    expect(calls.at(-1)).toMatchObject({ invitationId: "inv-1", accountId: "acct-1" });
    expect(out).toMatchObject({ withdrawn: 1, optedOut: 1, stopped: 1 });
    expect(inviteStatuses()).toEqual(["sent", "withdrawn"]);
    const withdrawn = ledger.listLinkedInInviteEvents(prospectId, EMAIL_PLAY).at(-1)!;
    expect(JSON.parse(withdrawn.metadata_json!)).toMatchObject({ withdrawnBy: "opt_out" });
  });

  it("leaves it to the next run when the budget has no room for the withdrawal", async () => {
    await optedOutPendingInvite();
    let t = 0;
    // The recover read leaves 60 s: short of the two call limits a withdrawal needs.
    const li = inviteWentOut(() => (t += 140_000));
    const out = await sweepLinkedInInvitations({
      linkedIn: li,
      clock: () => t,
      deadlineMs: 200_000,
    });
    expect(out.pendingSends).toMatchObject({ sent: 1 });
    expect(kinds()).toEqual(["recover", "wait"]);
    expect(inviteStatuses()).toEqual(["sent"]);
    // The next run's invitation stage finds it like any other invite.
    const next = await sweepLinkedInInvitations({ linkedIn: li });
    expect(next).toMatchObject({ pending: 1, withdrawn: 1, optedOut: 1 });
    expect(inviteStatuses()).toEqual(["sent", "withdrawn"]);
  });

  it("withdraws it in the same run though the bookkeeping after its record failed", async () => {
    await optedOutPendingInvite();
    const busy = vi.spyOn(ledger, "clearCadenceSendError").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    const out = await sweepLinkedInInvitations({ linkedIn: inviteWentOut() });
    expect(busy).toHaveBeenCalledTimes(1);
    // Recorded, but its resolution threw: counted pending, not sent.
    expect(out.pendingSends).toMatchObject({ checked: 1, sent: 0, pending: 1 });
    expect(kinds()).toEqual(["recover", "wait", "withdraw"]);
    expect(out).toMatchObject({ withdrawn: 1, optedOut: 1 });
    expect(inviteStatuses()).toEqual(["sent", "withdrawn"]);
  });

  it.each([0, 140_000])("keeps the listed acceptance after a %i ms late recovery", async (ms) => {
    await optedOutPendingInvite();
    recordedInvite({ optedOut: false });
    const acceptedAt = "2026-10-01T09:00:00Z";
    let elapsed = 0;
    const out = await sweepLinkedInInvitations({
      clock: () => elapsed,
      deadlineMs: 200_000,
      linkedIn: inviteWentOut(() => (elapsed += ms), {
        invitations: () => ({
          invitations: [{ invitation_id: "inv-1", status: "accepted", accepted_at: acceptedAt }],
        }),
        withdraw: () => ({ status: "not_pending" }),
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 1, sent: 1 });
    expect.soft(kinds()).toEqual(["invitations", "recover", "wait"]);
    expect.soft(out).toMatchObject({ accepted: 1, withdrawn: 0, stopped: 0 });
    expect.soft(lateInviteMeta()).toMatchObject({ invitationStatus: "accepted", acceptedAt });
    expect.soft(lateInviteMeta()).not.toHaveProperty("endedAt");
    // The next run's list starts after that answer: the invite is still not withdrawn or closed.
    calls = [];
    await sweepLinkedInInvitations({
      linkedIn: inviteWentOut(undefined, { withdraw: () => ({ status: "not_pending" }) }),
    });
    expect.soft(calls).toEqual([expect.objectContaining({ changedSince: expect.any(String) })]);
    expect.soft(lateInviteMeta()).toMatchObject({ invitationStatus: "accepted", acceptedAt });
    expect.soft(lateInviteMeta()).not.toHaveProperty("endedAt");
  });

  it("withdraws it though another account's open invite has the same invitation id", async () => {
    await optedOutPendingInvite();
    const other = ledger.upsertProspect({
      name: "Sam Roe",
      email: null,
      linkedin_url: "https://www.linkedin.com/in/sam-roe",
      source: LI_PLAY,
    });
    ledger.recordLinkedInInviteEvent({
      prospectId: other,
      playName: LI_PLAY,
      stepIndex: 0,
      status: "sent",
      metadata: {
        note: "hello",
        body: "hello",
        invitationId: "inv-1",
        accountId: "acct-2",
        accountWorkspace: "beta",
        inviteStatus: "sent",
      },
    });
    const out = await sweepLinkedInInvitations({ linkedIn: inviteWentOut() });
    expect(kinds()).toEqual(["invitations", "recover", "wait", "withdraw"]);
    expect(calls.at(-1)).toMatchObject({ invitationId: "inv-1", accountId: "acct-1" });
    expect(out).toMatchObject({ pending: 1, withdrawn: 1, optedOut: 1 });
    expect(inviteStatuses()).toEqual(["sent", "withdrawn"]);
    expect(ledger.listLinkedInInviteEvents(other, LI_PLAY).at(-1)!.status).toBe("sent");
  });

  it("leaves it alone when its account's list and an earlier opt-out withdrawal failed", async () => {
    await optedOutPendingInvite();
    recordedInvite({ optedOut: true });
    const out = await sweepLinkedInInvitations({
      linkedIn: inviteWentOut(undefined, {
        invitations: listDown,
        withdraw: jobFailed("internal_error"),
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 1, sent: 1 });
    // The outage the invitation stage saw still holds: no second withdrawal is tried.
    expect(kinds()).toEqual(["invitations", "withdraw", "recover", "wait"]);
    expect(calls[1]).toMatchObject({ invitationId: "inv-0" });
    expect(lateInviteMeta()).not.toHaveProperty("lastWithdrawAttemptAt");
    // Untried, it waits no day: the next run withdraws it.
    const next = await sweepLinkedInInvitations({ linkedIn: inviteWentOut() });
    expect(next).toMatchObject({ withdrawn: 1, optedOut: 1 });
    expect(inviteStatuses()).toEqual(["sent", "withdrawn"]);
  });

  it("withdraws it though another account is down", async () => {
    await optedOutPendingInvite();
    recordedInvite({ optedOut: true, accountId: "acct-2", workspace: "beta" });
    const out = await sweepLinkedInInvitations({
      linkedIn: inviteWentOut(undefined, {
        invitations: listDown,
        withdraw: (o) =>
          o.accountId === "acct-2" ? jobFailed("internal_error")() : { status: "withdrawn" },
      }),
    });
    expect(kinds()).toEqual(["invitations", "withdraw", "recover", "wait", "withdraw"]);
    expect(calls.at(-1)).toMatchObject({ invitationId: "inv-1", accountId: "acct-1" });
    expect(out).toMatchObject({ withdrawn: 1, optedOut: 1 });
    expect(inviteStatuses()).toEqual(["sent", "withdrawn"]);
  });

  /** Two late invites to people who opted out, from an account whose list failed. */
  async function twoLateInvitesAfterFailedList(withdraw: Reply) {
    await optedOutPendingInvite();
    const first = prospectId;
    prospectId = ledger.upsertProspect({
      name: "Sam Roe",
      email: "sam@example.com",
      linkedin_url: "https://www.linkedin.com/in/sam-roe",
      source: LI_PLAY,
    });
    await optedOutPendingInvite();
    const second = prospectId;
    prospectId = first;
    recordedInvite({ optedOut: false });
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    let recorded = 0;
    const out = await sweepLinkedInInvitations({
      linkedIn: inviteWentOut(undefined, {
        invitations: listDown,
        wait: (o) =>
          o.requestId === "job-w"
            ? stillRunning()
            : { invitation_id: `inv-${++recorded}`, status: "sent" },
        withdraw,
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 2, sent: 2 });
    return { second, withdrawals: calls.filter((c) => c.kind === "withdraw") };
  }

  it("after a failed list, the first late withdrawal to fail leaves the account's other late invite", async () => {
    const { second, withdrawals } = await twoLateInvitesAfterFailedList(
      jobFailed("internal_error"),
    );
    expect(withdrawals).toHaveLength(1);
    expect(lateInviteMeta()).toHaveProperty("lastWithdrawAttemptAt");
    expect(lateInviteMeta(second)).not.toHaveProperty("lastWithdrawAttemptAt");
  });

  it("after a failed list, a late withdrawal still running does not stop the account's other late invite", async () => {
    const { second, withdrawals } = await twoLateInvitesAfterFailedList(() => ({
      status: "pending",
      request_id: "job-w",
    }));
    expect(withdrawals).toHaveLength(2);
    expect(new Set(withdrawals.map((c) => c.invitationId)).size).toBe(2);
    for (const id of [prospectId, second])
      expect(lateInviteMeta(id)).not.toHaveProperty("lastWithdrawAttemptAt");
  });
});

/** A failed job carrying OneShot's reason fields. */
const failedWith =
  (code: string, extra: Record<string, unknown> = {}) =>
  () => {
    throw Object.assign(new Error(`Job failed: ${code}`), {
      name: "JobError",
      code,
      jobError: code,
      ...extra,
    });
  };
/** OneShot's answer to a message or reply whose key already ran, as the SDK throws it. */
const duplicate = (requestId: string) => () => {
  throw Object.assign(new Error("Tool request failed"), {
    name: "ToolError",
    statusCode: 409,
    responseBody: JSON.stringify({
      error: "duplicate_request",
      message: "A request with this idempotency key already exists",
      details: { request_id: requestId },
    }),
  });
};
const sentKeys = (kind: string) =>
  calls.filter((c) => c.kind === kind).map((c) => c.idempotencyKey);

describe("a send whose job failed is sent again under a new key", () => {
  it("a failed message: Send again goes under :r1 and sends", async () => {
    acceptedInvite();
    const err = await sendMessage(
      caller({ message: () => accepted(), wait: failedWith("internal_error") }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("JobError");
    expect(liState().last_send_error).toMatch(/internal_error/);
    calls = [];
    const out = await sendMessage(
      caller({
        message: () => accepted("job-2"),
        wait: () => ({ status: "sent", conversation_id: "conv-new" }),
      }),
    );
    expect(out.action).toBe("step-sent");
    expect(sentKeys("message")).toEqual([`${MESSAGE_KEY()}:r1`]);
    expect(messageEvents()).toHaveLength(1);
  });

  it("an outcome that may have gone out keeps the key: send_unverified, a 429, pending", async () => {
    acceptedInvite();
    await sendMessage(
      caller({ message: () => accepted(), wait: failedWith("send_unverified") }),
    ).catch(() => {});
    await sendMessage(
      caller({
        message: () => {
          throw Object.assign(new Error("Tool request failed"), {
            name: "ToolError",
            statusCode: 429,
          });
        },
      }),
    ).catch(() => {});
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    const err = await sendMessage(caller({ message: () => accepted(), wait: stillRunning })).catch(
      (e: unknown) => e,
    );
    expect((err as Error).name).toBe("LinkedInSendPendingError");
    expect(sentKeys("message")).toEqual([MESSAGE_KEY(), MESSAGE_KEY(), MESSAGE_KEY()]);
    expect(ledger.linkedInSendAttempts.key(MESSAGE_KEY())).toBe(MESSAGE_KEY());
    expect(ledger.linkedInPending.get(MESSAGE_KEY())).not.toBeNull();
  });

  it("a deferred message (rate_limited, recipient_not_connected) is retried under a new key each time", async () => {
    acceptedInvite();
    const first = await sendMessage(
      caller({ message: () => accepted(), wait: failedWith("rate_limited") }),
    ).catch((e: unknown) => e);
    expect((first as Error).name).toBe("SendDeferredError");
    // OneShot's new name for message's not_connected still waits for the acceptance.
    const second = await sendMessage(
      caller({ message: () => accepted(), wait: failedWith("recipient_not_connected") }),
    ).catch((e: unknown) => e);
    expect((second as Error).message).toBe("LinkedIn message deferred (not_connected)");
    expect(liState()).toMatchObject({ status: "active", current_step: 0 });
    const out = await sendMessage(
      caller({ message: () => accepted(), wait: () => ({ status: "sent" }) }),
    );
    expect(out.action).toBe("step-sent");
    expect(sentKeys("message")).toEqual([
      MESSAGE_KEY(),
      `${MESSAGE_KEY()}:r1`,
      `${MESSAGE_KEY()}:r2`,
    ]);
  });

  it("a deferred invite (rate_limited) is retried the next day under a new key", async () => {
    emailCadenceRunOut();
    const err = await sendInvite(
      caller({
        account: accountOk,
        invite: () => accepted("job-inv"),
        wait: failedWith("rate_limited"),
      }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("SendDeferredError");
    expect(getSharedDb().linkedInTouch("dana-lee")).toBeNull();
    // The next day: the account's limits are read again.
    _resetInviteLimitsCacheForTests();
    const out = await sendInvite(
      caller({
        account: accountOk,
        invite: () => accepted("job-inv-2"),
        wait: () => ({ invitation_id: "inv-1", status: "sent" }),
      }),
    );
    expect(out.action).toBe("step-sent");
    expect(sentKeys("invite")).toEqual([INVITE_KEY(), `${INVITE_KEY()}:r1`]);
    expect(ledger.listLinkedInInviteEvents(prospectId, EMAIL_PLAY)).toHaveLength(1);
  });
});

describe("a 409 duplicate_request: the key already ran", () => {
  it("its original job completed: recorded as sent, nothing sent again", async () => {
    acceptedInvite();
    const out = await sendMessage(
      caller({
        message: duplicate("job-orig"),
        wait: () => ({ status: "sent", conversation_id: "conv-orig" }),
      }),
    );
    expect(out.action).toBe("step-sent");
    expect(kinds()).toEqual(["message", "wait"]);
    expect(calls[1]).toMatchObject({ requestId: "job-orig" });
    expect(JSON.parse(messageEvents()[0]!.metadata_json!)).toMatchObject({
      conversationId: "conv-orig",
    });
    expect(ledger.linkedInSendAttempts.key(MESSAGE_KEY())).toBe(MESSAGE_KEY());
  });

  it("its original job failed: the failure is shown, and the next click sends under :r1", async () => {
    acceptedInvite();
    const err = await sendMessage(
      caller({ message: duplicate("job-orig"), wait: failedWith("internal_error") }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("JobError");
    // One message call in the click: the original's failure is not retried there.
    expect(kinds()).toEqual(["message", "wait"]);
    expect(liState().last_send_error).toMatch(/internal_error/);
    calls = [];
    const out = await sendMessage(
      caller({ message: () => accepted("job-2"), wait: () => ({ status: "sent" }) }),
    );
    expect(out.action).toBe("step-sent");
    expect(sentKeys("message")).toEqual([`${MESSAGE_KEY()}:r1`]);
  });

  it("its original job still running: pending under the key", async () => {
    acceptedInvite();
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    const err = await sendMessage(
      caller({ message: duplicate("job-orig"), wait: stillRunning }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("LinkedInSendPendingError");
    expect(ledger.linkedInPending.get(MESSAGE_KEY())).toMatchObject({ requestId: "job-orig" });
  });
});

describe("an invite to a recipient LinkedIn can't invite", () => {
  it("recipient_unavailable: refused without a lookup, the flag names LinkedIn's reason", async () => {
    emailCadenceRunOut();
    const out = await sendInvite(
      caller({
        account: accountOk,
        invite: () => accepted("job-inv"),
        wait: failedWith("recipient_unavailable", {
          reason: "recipient_unavailable",
          upstreamReason: "invalid_recipient",
        }),
      }),
    );
    expect(out.action).toBe("completed");
    expect(out.note).toContain(
      "linkedin-invite-refused: LinkedIn refused this invite (recipient_unavailable: invalid_recipient)",
    );
    expect(kinds()).not.toContain("invitation");
    expect(getSharedDb().linkedInTouch("dana-lee")).toBeNull();
    expect(emailState().status).toBe("completed");
    expect(ledger.listLinkedInInviteEvents(prospectId, EMAIL_PLAY)).toEqual([]);
  });
});

describe("a cadence reply into the conversation it already has", () => {
  const CONV = { conversationId: "conv-1", accountId: "acct-1", workspace: "alpha" };

  it("is polled: a failed job is not recorded, and Send again replies under :r1", async () => {
    acceptedInvite();
    conversation = CONV;
    const err = await sendMessage(
      caller({ reply: () => accepted("job-r"), wait: failedWith("internal_error") }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("JobError");
    expect(messageEvents()).toEqual([]);
    expect(liState()).toMatchObject({ current_step: 0 });
    const out = await sendMessage(
      caller({ reply: () => accepted("job-r2"), wait: () => ({ status: "sent" }) }),
    );
    expect(out.action).toBe("step-sent");
    expect(kinds().filter((k) => k === "message")).toEqual([]);
    expect(sentKeys("reply")).toEqual([MESSAGE_KEY(), `${MESSAGE_KEY()}:r1`]);
    expect(messageEvents()).toHaveLength(1);
    // The chat it went into is recorded: a reply there is attributed by this send.
    expect(JSON.parse(messageEvents()[0]!.metadata_json!)).toMatchObject({
      conversationId: "conv-1",
      accountId: "acct-1",
      accountWorkspace: "alpha",
    });
  });

  it("past the deadline is pending, and the sweep records it from the job without replying", async () => {
    acceptedInvite();
    conversation = CONV;
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    const err = await sendMessage(
      caller({ reply: () => accepted("job-r"), wait: stillRunning }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("LinkedInSendPendingError");
    expect(ledger.linkedInPending.get(MESSAGE_KEY())).toMatchObject({
      kind: "reply",
      requestId: "job-r",
    });
    expect(liState().last_send_error).toBe(LINKEDIN_SEND_PENDING);
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    calls = [];
    const out = await sweepLinkedInInvitations({
      linkedIn: caller({
        wait: () => ({ status: "sent" }),
        invitations: () => ({ invitations: [] }),
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 1, sent: 1 });
    expect(calls[0]).toMatchObject({ kind: "wait", requestId: "job-r" });
    expect(calls.some((c) => SENDS.has(c.kind as string))).toBe(false);
    expect(messageEvents()).toHaveLength(1);
    expect(JSON.parse(messageEvents()[0]!.metadata_json!)).toMatchObject({
      conversationId: "conv-1",
      accountId: "acct-1",
    });
    expect(liState()).toMatchObject({ current_step: 1, last_send_error: null });
    expect(ledger.linkedInPending.list()).toEqual([]);
  });

  it("a pending reply the sweep finds failed records the error and moves the key on", async () => {
    acceptedInvite();
    conversation = CONV;
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    await sendMessage(caller({ reply: () => accepted("job-r"), wait: stillRunning })).catch(
      () => {},
    );
    _setLinkedInJobTimingForTests({ pauseMs: 0 });
    const out = await sweepLinkedInInvitations({
      linkedIn: caller({
        wait: failedWith("internal_error", { upstreamReason: "conversation_closed" }),
        invitations: () => ({ invitations: [] }),
      }),
    });
    expect(out.pendingSends).toMatchObject({ checked: 1, failed: 1 });
    expect(liState().last_send_error).toBe(
      "LinkedIn reply not sent (internal_error: conversation_closed)",
    );
    expect(ledger.linkedInSendAttempts.key(MESSAGE_KEY())).toBe(`${MESSAGE_KEY()}:r1`);
    expect(ledger.linkedInPending.list()).toEqual([]);
  });
});

describe("OneShot's failed-job format and a 429 on a cadence invite", () => {
  it("a failed job read from its code: the flag names LinkedIn's error type and OneShot's sentence", async () => {
    emailCadenceRunOut();
    const sentence = "This person can't be invited; LinkedIn rate limits do not apply.";
    const out = await sendInvite(
      caller({
        account: accountOk,
        invite: () => accepted("job-inv"),
        // `jobError` is the sentence, which mentions a rate limit: the code decides.
        wait: failedWith("recipient_unavailable", {
          jobError: sentence,
          partialResult: { reason: sentence, upstream_reason: "invalid_recipient" },
        }),
      }),
    );
    expect(out.action).toBe("completed");
    expect(out.note).toContain(
      `linkedin-invite-refused: LinkedIn refused this invite (recipient_unavailable: invalid_recipient): ${sentence}`,
    );
    expect(kinds()).not.toContain("invitation");
    expect(getSharedDb().linkedInTouch("dana-lee")).toBeNull();
  });

  it("a 429 keeps the claim and defers; the next day's run sends under the same key", async () => {
    emailCadenceRunOut();
    const err = await sendInvite(
      caller({
        account: accountOk,
        invite: () => {
          throw Object.assign(new Error("Tool request failed"), {
            name: "ToolError",
            statusCode: 429,
          });
        },
      }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("SendDeferredError");
    expect(getSharedDb().linkedInTouch("dana-lee")?.status).toBe("dispatched");
    expect(emailState()).toMatchObject({ status: "active", current_step: 1 });
    // The sweep finds no record under the key yet: left as it is, nothing sent.
    calls = [];
    const swept = await sweepLinkedInInvitations({
      linkedIn: caller({
        recover: () => ({ status: "unknown", acceptance: "unknown" }),
        invitations: () => ({ invitations: [] }),
      }),
    });
    expect(swept.pendingSends).toMatchObject({ checked: 1, pending: 1 });
    expect(calls.some((c) => SENDS.has(c.kind as string))).toBe(false);
    _resetInviteLimitsCacheForTests();
    calls = [];
    const out = await sendInvite(
      caller({
        account: accountOk,
        invite: () => accepted("job-inv"),
        wait: () => ({ invitation_id: "inv-1", status: "sent" }),
      }),
    );
    expect(out.action).toBe("step-sent");
    expect(sentKeys("invite")).toEqual([INVITE_KEY()]);
    expect(getSharedDb().linkedInTouch("dana-lee")?.status).toBe("confirmed");
    expect(ledger.linkedInPending.list()).toEqual([]);
  });
});

describe("OneShot unavailable before a LinkedIn send", () => {
  const UNAVAILABLE =
    "LinkedIn account failed: The replay-protection store is unavailable, so the agent proof could not be checked. Nothing was run or charged; retry shortly.";
  const unavailable = () => {
    throw Object.assign(new Error(UNAVAILABLE), { name: "ToolError", statusCode: 503 });
  };
  /** What linkedInSdk throws when the account check before a send fails. */
  const accountCheckFailed = () => {
    throw linkedInNotSubmitted(`LinkedIn account check failed, nothing was sent: ${UNAVAILABLE}`);
  };
  const sentInvite = () =>
    caller({
      account: accountOk,
      invite: () => accepted("job-inv"),
      wait: () => ({ invitation_id: "inv-1", status: "sent" }),
    });

  it("an account read answered 503: no invite call, the claim and the day's slot freed, the step due with the error", async () => {
    emailCadenceRunOut();
    const err = await sendInvite(caller({ account: unavailable })).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "not_submitted" });
    expect(kinds()).not.toContain("invite");
    expect(getSharedDb().linkedInTouch("dana-lee")).toBeNull();
    expect(slotsToday()).toBe(0);
    expect(emailState()).toMatchObject({ status: "active", current_step: 1 });
    expect(emailState().last_send_error).toContain("replay-protection store is unavailable");
    // The next run sends it, under the same key.
    calls = [];
    expect((await sendInvite(sentInvite())).action).toBe("step-sent");
    expect(sentKeys("invite")).toEqual([INVITE_KEY()]);
    expect(slotsToday()).toBe(1);
  });

  it("the invite's own account check failing frees the claim and the day's slot too", async () => {
    emailCadenceRunOut();
    const err = await sendInvite(caller({ account: accountOk, invite: accountCheckFailed })).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: "not_submitted" });
    expect(getSharedDb().linkedInTouch("dana-lee")).toBeNull();
    expect(slotsToday()).toBe(0);
    expect(ledger.linkedInPending.list()).toEqual([]);
    expect(emailState()).toMatchObject({ status: "active", current_step: 1 });
    expect(emailState().last_send_error).toContain("nothing was sent");
    calls = [];
    expect((await sendInvite(sentInvite())).action).toBe("step-sent");
    expect(sentKeys("invite")).toEqual([INVITE_KEY()]);
  });

  it("a 503 on the invite call itself may have gone out: the claim stays dispatched and the slot counted", async () => {
    emailCadenceRunOut();
    const err = await sendInvite(caller({ account: accountOk, invite: unavailable })).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ statusCode: 503 });
    expect(getSharedDb().linkedInTouch("dana-lee")?.status).toBe("dispatched");
    expect(slotsToday()).toBe(1);
    expect(emailState()).toMatchObject({ status: "active", current_step: 1 });
  });

  it("a message whose account check failed releases its connection and stays due with the error", async () => {
    acceptedInvite();
    const err = await sendMessage(caller({ message: accountCheckFailed })).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "not_submitted" });
    expect(ledger.linkedInSendAttempts.dispatchSender(MESSAGE_KEY())).toBeNull();
    expect(liState()).toMatchObject({ current_step: 0 });
    expect(liState().last_send_error).toContain("nothing was sent");
    calls = [];
    const out = await sendMessage(
      caller({ message: () => ({ status: "sent", conversation_id: "conv-new" }) }),
    );
    expect(out.action).toBe("step-sent");
    expect(sentKeys("message")).toEqual([MESSAGE_KEY()]);
  });
});

it.each([false, true])(
  "keeps the dispatch time before a delayed response (pending=%s)",
  async (pending) => {
    acceptedInvite();
    if (pending) _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    let dispatchedAt: string | null = null;
    await sendMessage(
      caller({
        message: async () => {
          dispatchedAt = ledger.linkedInSendAttempts.dispatchStartedAt(MESSAGE_KEY());
          await new Promise((resolve) => setTimeout(resolve, 1100));
          return pending ? accepted() : { status: "sent", conversation_id: "conv-new" };
        },
        wait: stillRunning,
      }),
    ).catch((e) => {
      if (!pending) throw e;
    });
    const timestamp = pending
      ? ledger.linkedInPending.get(MESSAGE_KEY())!.createdAt
      : messageEvents()[0]!.created_at;
    expect(timestamp).toBe(dispatchedAt);
    if (pending) {
      await sendMessage(caller({ wait: () => ({ status: "sent", conversation_id: "conv-new" }) }));
      expect(messageEvents()[0]!.created_at).toBe(timestamp);
    }
  },
);
