import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import type { Ledger as LedgerType } from "@oneshot-gtm/core";

// LinkedIn acceptance from OneShot's invitation status, the first message to a
// connection with no conversation, the unattended status sweep, and the email
// capacity gate, all against a real ledger and a stubbed LinkedIn caller.

let ledger: LedgerType;
let dbPath: string;
let conversation: { conversationId: string; accountId: string; workspace: string } | null = null;
let emailCapacity = true;
const modelInputs: string[] = [];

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
    linkedInConversationFor: () => conversation,
    linkedInOutreachAccount: () => ({ workspace: "alpha", accountId: "acct-1" }),
    hasAnySendCapacity: () => emailCapacity,
    listInbox: async () => ({ emails: [], has_more: false }),
    logEvent: vi.fn(),
  };
});
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: () => "prompt",
    complete: async (input: { messages: Array<{ content: string }> }) => {
      modelInputs.push(input.messages[1]!.content);
      return { content: "Thanks for connecting — how is review going?" };
    },
  };
});

const {
  computeLinkedInFunnel,
  SendDeferredError,
  LINKEDIN_WORKER_READ_TIMEOUT_MS,
  LINKEDIN_WORKER_TIMEOUT_MS,
  logEvent,
  _setLinkedInJobTimingForTests,
} = await import("@oneshot-gtm/core");
const { Ledger } = await import("@oneshot-gtm/core");
const {
  enrollInCadence,
  runCadenceStepForProspect,
  previewCadenceStep,
  advanceCadence,
  sweepLinkedInInvitations,
  LINKEDIN_INVITE_SWEEP_BUDGET_MS,
} = await import("../src/index.ts");
await import("../src/repo-interest.ts");

const PLAY = "luma-events";
let prospectId: number;
let calls: Array<Record<string, unknown>>;

type Reply = (op: Record<string, unknown>) => unknown;
/** A stub LinkedIn caller: `reply` answers each operation by kind; calls are recorded. */
function caller(replies: Partial<Record<string, Reply>>) {
  return async (_workspace: string, op: unknown) => {
    const o = op as Record<string, unknown>;
    calls.push(o);
    const reply = replies[o.kind as string];
    if (o.kind === "accounts" && !reply)
      return { accounts: [{ id: "acct-1", status: "connected" }] };
    if (!reply) throw new Error(`unexpected ${String(o.kind)}`);
    return reply(o);
  };
}
const kinds = () => calls.map((c) => c.kind);

function inviteSent(opts: { daysAgo?: number; inviteStatus?: string; prospect?: number } = {}) {
  const id = opts.prospect ?? prospectId;
  ledger.recordLinkedInInviteEvent({
    prospectId: id,
    playName: PLAY,
    stepIndex: 0,
    status: "sent",
    metadata: {
      note: "hello",
      body: "hello",
      invitationId: `inv-${id}`,
      accountId: "acct-1",
      accountWorkspace: "alpha",
      inviteStatus: opts.inviteStatus ?? "sent",
    },
  });
  const db = new Database(dbPath);
  db.exec(
    `UPDATE sequence_events SET created_at = datetime('now', '-${opts.daysAgo ?? 3} days') WHERE prospect_id = ${id}`,
  );
  db.close();
  enrollInCadence({ prospectId: id, playName: PLAY, channel: "linkedin" });
  makeDue(id);
}

function makeDue(id: number = prospectId): void {
  const db = new Database(dbPath);
  db.exec(
    `UPDATE cadence_state SET next_due_at = '2000-01-01T00:00:00.000Z' WHERE prospect_id = ${id}`,
  );
  db.close();
}

function inviteMeta(id: number = prospectId): Record<string, unknown> {
  const e = ledger.listLinkedInInviteEvents(id, PLAY).at(-1)!;
  return JSON.parse(e.metadata_json ?? "{}") as Record<string, unknown>;
}

const run = (linkedIn: ReturnType<typeof caller>, extra: Record<string, unknown> = {}) =>
  runCadenceStepForProspect({
    prospectId,
    playName: PLAY,
    dryRun: false,
    persistedPayload: { kind: "linkedin_message", text: "reviewed message" },
    linkedIn,
    ...extra,
  });

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-test-li-status-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(dbPath);
  prospectId = ledger.upsertProspect({
    name: "Dana Lee",
    email: null,
    linkedin_url: "https://www.linkedin.com/in/dana-lee/?utm=1",
    source: PLAY,
  });
  conversation = null;
  emailCapacity = true;
  calls = [];
  vi.mocked(logEvent).mockClear();
  modelInputs.length = 0;
});

afterEach(() => {
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

describe("acceptance from invitation status", () => {
  it("accepted with no conversation: sends the first message with `message` and stores its conversation id", async () => {
    inviteSent();
    const li = caller({
      invitation: () => ({
        invitation_id: `inv-${prospectId}`,
        status: "accepted",
        accepted_at: "2026-10-01T09:00:00Z",
      }),
      message: () => ({ status: "sent", conversation_id: "conv-new" }),
    });
    const out = await run(li);
    expect(out.action).toBe("step-sent");
    expect(kinds()).toEqual(["invitation", "message"]);
    expect(calls[1]).toMatchObject({
      kind: "message",
      accountId: "acct-1",
      profile: "https://www.linkedin.com/in/dana-lee",
      text: "reviewed message",
      idempotencyKey: `gtm:alpha:cadence:${prospectId}:${PLAY}:1`,
    });
    expect(inviteMeta()).toMatchObject({ acceptedAt: "2026-10-01T09:00:00Z" });
    const sent = ledger
      .listSequenceEventsForProspectPlay(prospectId, PLAY)
      .find((e) => e.step_index === 1)!;
    expect(JSON.parse(sent.metadata_json!)).toMatchObject({
      conversationId: "conv-new",
      accountId: "acct-1",
      accountWorkspace: "alpha",
    });
    expect(ledger.getCadence(prospectId, PLAY)!.current_step).toBe(1);
  });

  it("stores `now` as acceptedAt when the API's accepted_at is null", async () => {
    inviteSent();
    const before = Date.now();
    await run(
      caller({
        invitation: () => ({ invitation_id: "i", status: "accepted", accepted_at: null }),
        message: () => ({ status: "sent" }),
      }),
    );
    expect(Date.parse(inviteMeta().acceptedAt as string)).toBeGreaterThanOrEqual(before - 1000);
  });

  it("a missing conversation_id in the result is left empty for the next inbox sync", async () => {
    inviteSent();
    await run(
      caller({
        invitation: () => ({ invitation_id: "i", status: "accepted", accepted_at: null }),
        message: () => ({ status: "sent" }),
      }),
    );
    const sent = ledger
      .listSequenceEventsForProspectPlay(prospectId, PLAY)
      .find((e) => e.step_index === 1)!;
    expect(JSON.parse(sent.metadata_json!)).not.toHaveProperty("conversationId");
  });

  it("the close goes into the conversation the first message created", async () => {
    inviteSent();
    await run(
      caller({
        invitation: () => ({ invitation_id: "i", status: "accepted", accepted_at: null }),
        message: () => ({ status: "sent", conversation_id: "conv-new" }),
      }),
    );
    makeDue();
    calls = [];
    const li = caller({ reply: () => ({ status: "sent" }) });
    const out = await runCadenceStepForProspect({
      prospectId,
      playName: PLAY,
      dryRun: false,
      persistedPayload: { kind: "linkedin_message", text: "last note" },
      linkedIn: li,
    });
    expect(out.action).toBe("breakup");
    expect(calls[0]).toMatchObject({
      kind: "reply",
      conversationId: "conv-new",
      accountId: "acct-1",
      idempotencyKey: `gtm:alpha:cadence:${prospectId}:${PLAY}:2`,
    });
  });

  it("an invite that answered already_connected skips the wait and asks nothing", async () => {
    inviteSent({ inviteStatus: "already_connected" });
    const out = await run(caller({ message: () => ({ status: "sent", conversation_id: "c" }) }));
    expect(out.action).toBe("step-sent");
    expect(kinds()).toEqual(["message"]);
  });

  it("not_connected and rate_limited defer: the step stays due and nothing is recorded", async () => {
    for (const code of ["not_connected", "rate_limited"]) {
      calls = [];
      inviteSent({ prospect: prospectId });
      const li = caller({
        invitation: () => ({ invitation_id: "i", status: "accepted", accepted_at: null }),
        message: () => {
          throw Object.assign(new Error("Tool request failed"), { code });
        },
      });
      const err = await run(li).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SendDeferredError);
      const cadence = ledger.getCadence(prospectId, PLAY)!;
      expect(cadence.current_step).toBe(0);
      expect(cadence.status).toBe("active");
      expect(cadence.last_send_error).toBeNull();
      expect(
        ledger
          .listSequenceEventsForProspectPlay(prospectId, PLAY)
          .filter((e) => e.step_index === 1),
      ).toEqual([]);
    }
  });

  it("any other send error is a failure, recorded on the cadence", async () => {
    inviteSent();
    const li = caller({
      invitation: () => ({ invitation_id: "i", status: "accepted", accepted_at: null }),
      message: () => {
        throw new Error("upstream exploded");
      },
    });
    await expect(run(li)).rejects.toThrow("upstream exploded");
    expect(ledger.getCadence(prospectId, PLAY)!.last_send_error).toContain("upstream exploded");
  });

  it("a retry sends the same idempotency key, so it cannot post twice", async () => {
    inviteSent();
    const li = caller({
      invitation: () => ({ invitation_id: "i", status: "accepted", accepted_at: null }),
      message: () => {
        throw Object.assign(new Error("slow"), { code: "rate_limited" });
      },
    });
    await run(li).catch(() => {});
    await run(li).catch(() => {});
    const keys = calls.filter((c) => c.kind === "message").map((c) => c.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });

  it("a step already sent is reconciled, not sent again", async () => {
    inviteSent();
    const li = caller({
      invitation: () => ({ invitation_id: "i", status: "accepted", accepted_at: null }),
      message: () => ({ status: "sent", conversation_id: "c" }),
    });
    await run(li);
    // Crash after the send but before the cadence advanced: roll the step back.
    const db = new Database(dbPath);
    db.exec(`UPDATE cadence_state SET current_step = 0 WHERE prospect_id = ${prospectId}`);
    db.close();
    makeDue();
    calls = [];
    const out = await run(li);
    expect(out.action).toBe("skipped");
    expect(kinds()).toEqual([]);
  });

  it("withdrawn completes the cadence and records the withdrawal", async () => {
    inviteSent();
    const out = await run(
      caller({
        invitation: () => ({ invitation_id: "i", status: "withdrawn", accepted_at: null }),
      }),
    );
    expect(out.action).toBe("completed");
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("stopped");
    expect(ledger.listLinkedInInviteEvents(prospectId, PLAY).map((e) => e.status)).toEqual([
      "sent",
      "withdrawn",
    ]);
  });

  it("a terminal status completes the cadence while the runner holds its sending marker", async () => {
    // The due runner claims the marker before the step runs (see _cadence.ts);
    // a plain ledger.stopCadence is refused under it, which used to leave the
    // cadence active and due again next pass.
    inviteSent();
    expect(
      ledger.claimCadenceSendingMarker({
        prospectId,
        playName: PLAY,
        startedAtIso: new Date().toISOString(),
      }),
    ).toBe(true);
    const out = await run(
      caller({
        invitation: () => ({ invitation_id: "i", status: "withdrawn", accepted_at: null }),
      }),
    );
    expect(out.action).toBe("completed");
    const cadence = ledger.getCadence(prospectId, PLAY)!;
    expect(cadence.status).toBe("stopped");
    expect(cadence.sending_started_at).toBeNull();
  });

  it("a Stop from outside is still refused while a send is in flight", () => {
    inviteSent();
    ledger.claimCadenceSendingMarker({
      prospectId,
      playName: PLAY,
      startedAtIso: new Date().toISOString(),
    });
    expect(ledger.stopCadence({ prospectId, playName: PLAY, reason: "bad_timing" })).toBe(false);
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("active");
  });

  it("declined_or_unknown waits inside the window", async () => {
    inviteSent({ daysAgo: 5 });
    const out = await run(
      caller({
        invitation: () => ({
          invitation_id: "i",
          status: "declined_or_unknown",
          accepted_at: null,
        }),
      }),
    );
    expect(out.action).toBe("waiting");
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("active");
    expect(kinds()).toEqual(["invitation"]);
  });

  it("declined_or_unknown completes at the timeout WITHOUT a withdraw call", async () => {
    inviteSent({ daysAgo: 22 });
    const out = await run(
      caller({
        invitation: () => ({
          invitation_id: "i",
          status: "declined_or_unknown",
          accepted_at: null,
        }),
      }),
    );
    expect(out.action).toBe("completed");
    expect(kinds()).toEqual(["invitation"]);
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("stopped");
    expect(ledger.listLinkedInInviteEvents(prospectId, PLAY).map((e) => e.status)).toEqual([
      "sent",
    ]);
  });

  it("pending at the timeout is withdrawn", async () => {
    inviteSent({ daysAgo: 22 });
    const out = await run(
      caller({
        invitation: () => ({ invitation_id: "i", status: "pending", accepted_at: null }),
        withdraw: () => ({ status: "withdrawn" }),
      }),
    );
    expect(out.action).toBe("completed");
    expect(kinds()).toEqual(["invitation", "accounts", "withdraw"]);
  });

  it("waits without spending a withdrawal attempt until the sender reconnects", async () => {
    inviteSent({ daysAgo: 22 });
    let status = "reconnect_required";
    const li = caller({
      invitation: () => ({ invitation_id: "i", status: "pending" }),
      accounts: () => ({ accounts: [{ id: "acct-1", status }] }),
      withdraw: () => ({ status: "withdrawn" }),
    });
    expect((await run(li)).action).toBe("waiting");
    expect(kinds()).not.toContain("withdraw");
    expect(inviteMeta()).not.toHaveProperty("withdrawAttempts");
    expect(inviteMeta()).not.toHaveProperty("endedAt");

    status = "connected";
    makeDue();
    expect((await run(li)).action).toBe("completed");
    expect(kinds().at(-1)).toBe("withdraw");
  });

  it("not_sent records the invite as failed, so it never counts as an invite", async () => {
    inviteSent();
    const out = await run(
      caller({ invitation: () => ({ invitation_id: "i", status: "not_sent", accepted_at: null }) }),
    );
    expect(out.action).toBe("completed");
    const events = ledger.listLinkedInInviteEvents(prospectId, PLAY);
    expect(events.map((e) => e.status)).toEqual(["failed"]);
    expect(JSON.parse(events[0]!.metadata_json!)).toMatchObject({ failureReason: "not_sent" });
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("stopped");
  });

  it("a status call that errors falls back to the conversation check (none: waits)", async () => {
    inviteSent();
    const out = await run(
      caller({
        invitation: () => {
          throw new Error("boom");
        },
      }),
    );
    expect(out.action).toBe("waiting");
    expect(kinds()).toEqual(["invitation"]);
  });

  it("a status call that errors falls back to the conversation check (found: replies)", async () => {
    inviteSent();
    conversation = { conversationId: "conv-9", accountId: "acct-1", workspace: "alpha" };
    const out = await run(
      caller({
        invitation: () => {
          throw new Error("boom");
        },
        reply: () => ({ status: "sent" }),
      }),
    );
    expect(out.action).toBe("step-sent");
    expect(kinds()).toEqual(["invitation", "reply"]);
  });

  it("an invite event with no invitationId falls back to the conversation check without a call", async () => {
    ledger.recordLinkedInInviteEvent({
      prospectId,
      playName: PLAY,
      stepIndex: 0,
      status: "sent",
      metadata: { note: "hello" },
    });
    enrollInCadence({ prospectId, playName: PLAY, channel: "linkedin" });
    makeDue();
    const out = await run(caller({}));
    expect(out.action).toBe("waiting");
    expect(calls).toEqual([]);
  });
});

describe("/cadences preview", () => {
  it("says it is waiting for acceptance since a date, instead of throwing", async () => {
    inviteSent({ daysAgo: 3 });
    const out = await previewCadenceStep({ prospectId, playName: PLAY });
    expect(out).toMatchObject({
      waiting: true,
      since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect("message" in out && out.message).toMatch(
      /^waiting for acceptance since \d{4}-\d{2}-\d{2}$/,
    );
    // Nothing was drafted or persisted while waiting.
    expect(ledger.getCadenceDraft({ prospectId, playName: PLAY })).toBeNull();
  });

  it("drafts once the sweep has recorded the accept, with no conversation", async () => {
    inviteSent();
    const li = caller({
      invitations: () => ({
        invitations: [
          {
            invitation_id: `inv-${prospectId}`,
            status: "accepted",
            accepted_at: "2026-10-01T09:00:00Z",
          },
        ],
      }),
    });
    await sweepLinkedInInvitations({ linkedIn: li });
    const preview = await previewCadenceStep({ prospectId, playName: PLAY });
    expect(preview).toMatchObject({ subject: "LinkedIn message", flags: [] });
    expect("waiting" in preview).toBe(false);
    // A stranger who accepted: written as one, the note they saw among the prior touches.
    const input = modelInputs.at(-1)!;
    expect(input).not.toContain("ALREADY_CONNECTED");
    expect(input).toContain(
      "\nMESSAGE: first message after they accepted the connection request\nPRIOR TOUCHES:\n  STEP 0: hello\n",
    );
  });

  it("an invite that answered already_connected: drafted knowing it, without the undelivered note", async () => {
    inviteSent({ inviteStatus: "already_connected" });
    const preview = await previewCadenceStep({ prospectId, playName: PLAY });
    expect("waiting" in preview).toBe(false);
    const input = modelInputs.at(-1)!;
    expect(input).toContain(
      "\nALREADY_CONNECTED: you were already connected on LinkedIn before this sequence; no connection request was sent or accepted.\nMESSAGE: first message on LinkedIn — you were already connected\nPRIOR TOUCHES:\n  (none recorded)\n",
    );
    expect(input).not.toContain("accepted the connection request");
    expect(input).not.toContain("STEP 0");
    // The prompt says not to thank them for connecting; the returned draft is held
    // to it. This mock answers "Thanks for connecting — …", so the draft is flagged.
    expect((preview as { flags?: string[] }).flags).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^already-connected: "thanks for connecting"/),
      ]),
    );
  });

  it("an invite recorded before the kind marker existed still loses its undelivered note", async () => {
    // Invites from 2026-09-27 to 2026-10-08 carry `inviteStatus` but no `kind`.
    // The decision reads them, so the note filter must too, or the model is told
    // "no note was sent" while the note sits in PRIOR TOUCHES.
    inviteSent({ inviteStatus: "already_connected" });
    const db = new Database(dbPath);
    db.exec(
      `UPDATE sequence_events SET metadata_json = json_remove(metadata_json, '$.kind') WHERE prospect_id = ${prospectId}`,
    );
    expect(
      (
        db
          .query("SELECT metadata_json FROM sequence_events WHERE prospect_id = ?")
          .get(prospectId) as {
          metadata_json: string;
        }
      ).metadata_json,
    ).not.toContain('"kind"');
    db.close();
    await previewCadenceStep({ prospectId, playName: PLAY });
    const input = modelInputs.at(-1)!;
    expect(input).toContain("ALREADY_CONNECTED:");
    expect(input).toContain("PRIOR TOUCHES:\n  (none recorded)\n");
    expect(input).not.toContain("STEP 0");
  });
});

/** A withdrawal job that failed: nothing was withdrawn. */
const failedWithdrawal = (): never => {
  throw Object.assign(new Error("Job failed: internal_error"), {
    name: "JobError",
    code: "internal_error",
  });
};
const fullPage = () => ({
  invitations: Array.from({ length: 100 }, (_, n) => ({
    invitation_id: `other-${n}`,
    status: "pending",
    accepted_at: null,
  })),
});

/** A second prospect with an invite sent `daysAgo`, from acct-1 like the first. */
function anotherInvite(slug: string, daysAgo: number): number {
  const id = ledger.upsertProspect({
    name: slug,
    email: null,
    linkedin_url: `https://www.linkedin.com/in/${slug}/`,
    source: PLAY,
  });
  inviteSent({ daysAgo, prospect: id });
  return id;
}

/** Re-records a prospect's invite as sent from another account. */
function sentFrom(id: number, workspace: string, accountId: string): void {
  const event = ledger.listLinkedInInviteEvents(id, PLAY).at(-1)!;
  const db = new Database(dbPath);
  db.query("UPDATE sequence_events SET metadata_json = ? WHERE id = ?").run(
    JSON.stringify({
      ...JSON.parse(event.metadata_json ?? "{}"),
      accountId,
      accountWorkspace: workspace,
    }),
    event.id,
  );
  db.close();
}

type Seen = { workspace: string; kind: unknown; accountId: unknown };
/**
 * A caller that records which account each call went to and answers: an
 * empty list, a pending invite, a withdrawal. `before` runs first and may
 * throw or move a test clock.
 */
function accountCaller(seen: Seen[], before: (op: Record<string, unknown>) => void) {
  return async (workspace: string, op: unknown) => {
    const o = op as Record<string, unknown>;
    seen.push({ workspace, kind: o.kind, accountId: o.accountId });
    before(o);
    if (o.kind === "accounts")
      return {
        accounts: [{ id: workspace === "beta" ? "acct-2" : "acct-1", status: "connected" }],
      };
    if (o.kind === "invitations") return { invitations: [] };
    if (o.kind === "invitation") return { invitation_id: "i", status: "pending" };
    if (o.kind === "withdraw") return { status: "withdrawn" };
    throw new Error(`unexpected ${String(o.kind)}`);
  };
}

describe("unattended status sweep", () => {
  it("records an accept with acceptedAt and sends nothing", async () => {
    inviteSent();
    const li = caller({
      invitations: () => ({
        invitations: [
          {
            invitation_id: `inv-${prospectId}`,
            status: "accepted",
            accepted_at: "2026-10-01T09:00:00Z",
          },
        ],
      }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ pending: 1, accepted: 1 });
    expect(kinds()).toEqual(["invitations"]);
    expect(inviteMeta()).toMatchObject({ acceptedAt: "2026-10-01T09:00:00Z" });
    // Nothing drafted or sent: the cadence is still on its first message.
    const cadence = ledger.getCadence(prospectId, PLAY)!;
    expect(cadence).toMatchObject({ status: "active", current_step: 0 });
    expect(cadence.next_step_draft_json).toBeNull();
    expect(
      ledger.listSequenceEventsForProspectPlay(prospectId, PLAY).filter((e) => e.step_index > 0),
    ).toEqual([]);
  });

  it("reads only what changed since the last good look", async () => {
    inviteSent();
    const seen: Array<unknown> = [];
    const li = caller({
      invitations: (op) => {
        seen.push(op.changedSince);
        return { invitations: [] };
      },
    });
    await sweepLinkedInInvitations({ linkedIn: li });
    await sweepLinkedInInvitations({ linkedIn: li });
    expect(seen[0]).toBeUndefined();
    expect(typeof seen[1]).toBe("string");
  });

  it("the watermark sits an hour behind the sweep, to tolerate clock skew", async () => {
    inviteSent();
    const now = new Date("2026-10-12T12:00:00.000Z");
    await sweepLinkedInInvitations({
      linkedIn: caller({ invitations: () => ({ invitations: [] }) }),
      now,
    });
    expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBe(
      "2026-10-12T11:00:00.000Z",
    );
  });

  it("a failed list does not move the watermark", async () => {
    inviteSent();
    const bad = caller({
      invitations: () => {
        throw new Error("down");
      },
    });
    await sweepLinkedInInvitations({ linkedIn: bad });
    expect(ledger.getPollWatermark(`linkedin.invitations.since:alpha:acct-1`)).toBeNull();
  });

  it("a failed list ends that account's pass: no per-invite call, while another account still sweeps", async () => {
    // Two overdue invites on acct-1, one on acct-2 (sent from another workspace).
    inviteSent({ daysAgo: 22 });
    const second = anotherInvite("sam-roe", 22);
    const other = anotherInvite("kim-park", 22);
    sentFrom(other, "beta", "acct-2");

    const seen: Seen[] = [];
    const li = accountCaller(seen, (o) => {
      if (o.accountId === "acct-1") throw new Error("LinkedIn workspace worker stopped");
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });

    // acct-1: the list, then nothing: no status read, no withdrawal.
    expect(seen.filter((s) => s.accountId === "acct-1").map((s) => s.kind)).toEqual([
      "invitations",
    ]);
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("active");
    expect(ledger.getCadence(second, PLAY)!.status).toBe("active");
    expect(inviteMeta()).not.toHaveProperty("withdrawAttempts");
    expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBeNull();
    // acct-2 swept as usual: its overdue invite was withdrawn.
    expect(seen.filter((s) => s.accountId === "acct-2")).toEqual([
      { workspace: "beta", kind: "invitations", accountId: "acct-2" },
      { workspace: "beta", kind: "invitation", accountId: "acct-2" },
      { workspace: "beta", kind: "withdraw", accountId: "acct-2" },
    ]);
    expect(out).toMatchObject({ pending: 3, withdrawn: 1, stopped: 1, calls: 3 });
    expect(ledger.getCadence(other, PLAY)).toMatchObject({
      status: "stopped",
      stop_reason: "invite_timeout",
    });
    expect(ledger.getPollWatermark("linkedin.invitations.since:beta:acct-2")).not.toBeNull();
  });

  it("with no read limit left in the run budget, the next account is not listed", async () => {
    // A fresh invite on each account: one list each, no per-invite call.
    inviteSent({ daysAgo: 4 });
    sentFrom(anotherInvite("kim-park", 4), "beta", "acct-2");
    let t = 0;
    const seen: Seen[] = [];
    // The first list takes 20 s of a budget 10 s over one read limit.
    const li = accountCaller(seen, (o) => {
      if (o.kind === "invitations") t += 20_000;
    });
    await sweepLinkedInInvitations({
      linkedIn: li,
      clock: () => t,
      deadlineMs: LINKEDIN_WORKER_READ_TIMEOUT_MS + 10_000,
    });
    expect(seen.map((s) => s.kind)).toEqual(["invitations"]);
    const listed = `linkedin.invitations.since:${seen[0]!.workspace}:${String(seen[0]!.accountId)}`;
    const skipped = seen[0]!.accountId === "acct-1" ? "beta:acct-2" : "alpha:acct-1";
    expect(ledger.getPollWatermark(listed)).not.toBeNull();
    expect(ledger.getPollWatermark(`linkedin.invitations.since:${skipped}`)).toBeNull();
  });

  it("an account cut short by the run budget keeps its watermark, and its next invite is not read", async () => {
    inviteSent({ daysAgo: 22 });
    const second = anotherInvite("sam-roe", 22);
    let t = 0;
    const seen: Seen[] = [];
    // The first invite leaves too little time for the second.
    const li = accountCaller(seen, (o) => {
      t += o.kind === "invitations" ? 10_000 : o.kind === "invitation" ? 60_000 : 50_000;
    });
    const out = await sweepLinkedInInvitations({
      linkedIn: li,
      clock: () => t,
      deadlineMs: 200_000,
    });
    expect(seen.map((s) => s.kind)).toEqual(["invitations", "invitation", "accounts", "withdraw"]);
    expect(out).toMatchObject({ pending: 2, withdrawn: 1, stopped: 1 });
    const cadences = [prospectId, second].map((id) => ledger.getCadence(id, PLAY)!.status);
    expect(cadences.toSorted()).toEqual(["active", "stopped"]);
    expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBeNull();
  });

  it("the account a run's budget cut off is listed first by the next run", async () => {
    inviteSent({ daysAgo: 4 });
    sentFrom(anotherInvite("kim-park", 4), "beta", "acct-2");
    let t = 0;
    const seen: Seen[] = [];
    const li = accountCaller(seen, (o) => {
      if (o.kind === "invitations") t += 20_000;
    });
    const deadlineMs = LINKEDIN_WORKER_READ_TIMEOUT_MS + 10_000;
    await sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs });
    expect(seen).toHaveLength(1);
    const firstRun = seen[0]!.accountId;

    seen.length = 0;
    t = 0;
    await sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.accountId).not.toBe(firstRun);

    // A run that reaches every account starts from the top again.
    seen.length = 0;
    await sweepLinkedInInvitations({ linkedIn: li });
    expect(seen.map((s) => s.accountId)).toEqual([firstRun, seen[1]!.accountId]);
    expect(ledger.getPollWatermark("linkedin.invitations.resume")).toBe("");
  });

  it("a failed list still withdraws an opted-out person's invite, and reads nothing else", async () => {
    inviteSent({ daysAgo: 22 });
    const optedOut = anotherInvite("sam-roe", 4);
    ledger.setCadenceStatus({ prospectId: optedOut, playName: PLAY, status: "unsubscribed" });
    const seen: Seen[] = [];
    const li = accountCaller(seen, (o) => {
      if (o.kind === "invitations") throw new Error("LinkedIn workspace worker stopped");
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(seen.map((s) => s.kind)).toEqual(["invitations", "withdraw"]);
    expect(out).toMatchObject({ withdrawn: 1, optedOut: 1 });
    const optedOutEvent = ledger.listLinkedInInviteEvents(optedOut, PLAY).at(-1)!;
    expect(optedOutEvent.status).toBe("withdrawn");
    expect(JSON.parse(optedOutEvent.metadata_json ?? "{}")).toMatchObject({
      withdrawnBy: "opt_out",
    });
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("active");
    expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBeNull();
  });

  it("after a failed list, one failed opt-out withdrawal leaves the account's other opt-outs", async () => {
    const opted = [prospectId, anotherInvite("sam-roe", 4), anotherInvite("kim-park", 4)];
    inviteSent({ daysAgo: 4 });
    for (const id of opted)
      ledger.setCadenceStatus({ prospectId: id, playName: PLAY, status: "unsubscribed" });
    const seen: Seen[] = [];
    const li = accountCaller(seen, () => {
      throw new Error("LinkedIn workspace worker stopped");
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(seen.map((s) => s.kind)).toEqual(["invitations", "withdraw"]);
    expect(out).toMatchObject({ pending: 3, withdrawn: 0, stopped: 0 });
  });

  it("pending sends the budget cannot fit are left pending, unasked", async () => {
    ledger.linkedInPending.record({
      idempotencyKey: "k-reply",
      kind: "reply",
      requestId: "req-1",
      accountWorkspace: "alpha",
      accountId: "acct-1",
      prospectId,
      playName: PLAY,
      stepIndex: 1,
      queueId: null,
      detail: {},
    });
    const li = caller({});
    const out = await sweepLinkedInInvitations({ linkedIn: li, clock: () => 0, deadlineMs: 1_000 });
    expect(calls).toEqual([]);
    expect(out.pendingSends).toMatchObject({ checked: 1, pending: 1 });
    expect(ledger.linkedInPending.list()).toHaveLength(1);
  });

  /** A pending reply whose job read keeps failing short of an outcome. */
  function pendingReply(key: string): void {
    ledger.linkedInPending.record({
      idempotencyKey: key,
      kind: "reply",
      requestId: `req-${key}`,
      accountWorkspace: "alpha",
      accountId: "acct-1",
      prospectId,
      playName: PLAY,
      stepIndex: 1,
      queueId: null,
      detail: {},
    });
  }

  it("pending sends leave the invitation list its read limit", async () => {
    for (const key of ["k-a", "k-b", "k-c"]) pendingReply(key);
    inviteSent({ daysAgo: 4 });
    let t = 0;
    const li = caller({
      wait: () => {
        t += 70_000;
        throw new Error("still running");
      },
      invitations: () => ({ invitations: [] }),
    });
    const out = await sweepLinkedInInvitations({
      linkedIn: li,
      clock: () => t,
      deadlineMs: LINKEDIN_INVITE_SWEEP_BUDGET_MS,
    });
    expect(kinds()).toEqual(["wait", "wait", "invitations"]);
    expect(out.pendingSends).toMatchObject({ checked: 3, pending: 3 });
    expect(ledger.linkedInPending.list()).toHaveLength(3);
  });

  it("after pending sends ran out of budget, the next run sweeps the invitations first", async () => {
    for (const key of ["k-a", "k-b", "k-c"]) pendingReply(key);
    // Overdue and not in the list: its read and withdrawal need three call limits.
    inviteSent({ daysAgo: 22 });
    let t = 0;
    const li = caller({
      wait: () => {
        t += 70_000;
        throw new Error("still running");
      },
      invitations: () => {
        t += 10_000;
        return { invitations: [] };
      },
      invitation: () => ({ invitation_id: `inv-${prospectId}`, status: "pending" }),
      withdraw: () => ({ status: "withdrawn" }),
    });
    const sweep = () => {
      t = 0;
      calls.length = 0;
      return sweepLinkedInInvitations({
        linkedIn: li,
        clock: () => t,
        deadlineMs: LINKEDIN_INVITE_SWEEP_BUDGET_MS,
      });
    };
    // Pending sends leave the list its limit, but not the invite its three.
    const first = await sweep();
    expect(kinds()).toEqual(["wait", "wait", "invitations"]);
    expect(first.pendingSends).toMatchObject({ pending: 3, unreached: 1 });
    // Invitations first: the invite is withdrawn, then the pending sends are asked.
    const second = await sweep();
    expect(kinds()).toEqual([
      "invitations",
      "invitation",
      "accounts",
      "withdraw",
      "wait",
      "wait",
      "wait",
    ]);
    expect(second).toMatchObject({ withdrawn: 1, pendingSends: { checked: 3, unreached: 0 } });
    // Nothing was cut short: pending sends go first again.
    await sweep();
    expect(kinds()[0]).toBe("wait");
  });

  it("an invite stage the budget cut short goes first next run, though every pending send was asked", async () => {
    for (const key of ["k-a", "k-b"]) pendingReply(key);
    inviteSent({ daysAgo: 22 });
    let t = 0;
    const li = caller({
      wait: () => {
        t += 70_000;
        throw new Error("still running");
      },
      invitations: () => {
        t += 10_000;
        return { invitations: [] };
      },
      invitation: () => ({ invitation_id: `inv-${prospectId}`, status: "pending" }),
      withdraw: () => ({ status: "withdrawn" }),
    });
    const sweep = () => {
      t = 0;
      calls.length = 0;
      return sweepLinkedInInvitations({
        linkedIn: li,
        clock: () => t,
        deadlineMs: LINKEDIN_INVITE_SWEEP_BUDGET_MS,
      });
    };
    // Both pending sends asked, leaving the list but not the overdue invite.
    const first = await sweep();
    expect(kinds()).toEqual(["wait", "wait", "invitations"]);
    expect(first.pendingSends).toMatchObject({ checked: 2, unreached: 0 });
    const second = await sweep();
    expect(kinds().slice(0, 4)).toEqual(["invitations", "invitation", "accounts", "withdraw"]);
    expect(second.withdrawn).toBe(1);
  });

  it("a budget that reaches one pending send asks the one checked least recently next time", async () => {
    for (const key of ["k-a", "k-b"]) pendingReply(key);
    let t = 0;
    const li = caller({
      wait: () => {
        t += 10_000;
        throw new Error("still running");
      },
    });
    const deadlineMs = LINKEDIN_WORKER_READ_TIMEOUT_MS + 45_000;
    await sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs });
    t = 0;
    await sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs });
    // The second run, cut short before, has the whole budget and asks k-b first.
    expect(calls.map((c) => c.requestId)).toEqual(["req-k-a", "req-k-b", "req-k-a"]);
  });

  /** A caller answering a full page, then each invite pending; each list costs 10 s, each read 60 s. */
  function slowFullPage(tick: (ms: number) => void, readFails?: (id: unknown) => boolean) {
    return caller({
      invitations: () => {
        tick(10_000);
        return fullPage();
      },
      invitation: (o) => {
        tick(60_000);
        if (readFails?.(o.invitationId)) throw new Error("down");
        return { invitation_id: o.invitationId, status: "pending", accepted_at: null };
      },
    });
  }

  it("an account the budget cuts off mid-way resumes at the invite it reached, then moves on", async () => {
    // A full page: every invite is read on its own. Each run fits one read.
    inviteSent({ daysAgo: 2 });
    const second = anotherInvite("sam-roe", 2);
    const third = anotherInvite("kim-park", 2);
    const other = anotherInvite("lee-chan", 2);
    sentFrom(other, "beta", "acct-2");
    let t = 0;
    const li = slowFullPage((ms) => (t += ms));
    for (let run = 0; run < 3; run++) {
      t = 0;
      await sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs: 200_000 });
      expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toEqual(
        run < 2 ? null : expect.any(String),
      );
    }
    const reads = calls.map((c) => (c.kind === "invitation" ? c.invitationId : c.accountId));
    expect(reads).toEqual([
      "acct-1",
      `inv-${prospectId}`,
      "acct-1",
      `inv-${second}`,
      "acct-1",
      `inv-${third}`,
      // The pass over acct-1 is done: the third run lists the next account.
      "acct-2",
    ]);
  });

  it("a resumed pass still withdraws an earlier invite whose person opted out since, and reads nothing else of it", async () => {
    inviteSent({ daysAgo: 2 });
    const second = anotherInvite("sam-roe", 2);
    anotherInvite("kim-park", 2);
    let t = 0;
    const li = caller({
      invitations: () => {
        t += 10_000;
        return fullPage();
      },
      invitation: (o) => {
        t += 60_000;
        return { invitation_id: o.invitationId, status: "pending", accepted_at: null };
      },
      withdraw: () => ({ status: "withdrawn" }),
    });
    const sweep = () => {
      t = 0;
      calls.length = 0;
      return sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs: 200_000 });
    };
    await sweep();
    expect(calls.map((c) => c.invitationId ?? c.kind)).toEqual([
      "invitations",
      `inv-${prospectId}`,
    ]);
    // The first invite was read; its person opts out before the next run.
    ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
    const out = await sweep();
    expect(calls.map((c) => [c.kind, c.invitationId])).toEqual([
      ["invitations", undefined],
      ["withdraw", `inv-${prospectId}`],
      ["invitation", `inv-${second}`],
    ]);
    expect(out).toMatchObject({ withdrawn: 1, optedOut: 1 });
  });

  it("defers the poll without counting a failure if checking the sender spent its budget", async () => {
    inviteSent({ daysAgo: 22 });
    let elapsed = 0;
    const li = caller({
      invitations: () => ({
        invitations: [{ invitation_id: `inv-${prospectId}`, status: "pending" }],
      }),
      accounts: () => {
        elapsed += LINKEDIN_WORKER_TIMEOUT_MS;
        return { accounts: [{ id: "acct-1", status: "connected" }] };
      },
      withdraw: () => {
        elapsed += LINKEDIN_WORKER_TIMEOUT_MS;
        return { status: "pending", request_id: "job-w" };
      },
    });
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweepLinkedInInvitations({
        linkedIn: li,
        clock: () => elapsed,
        deadlineMs: LINKEDIN_WORKER_READ_TIMEOUT_MS,
      });
    } finally {
      _setLinkedInJobTimingForTests();
    }
    expect(kinds()).toEqual(["invitations", "accounts", "withdraw"]);
    expect(inviteMeta()).not.toHaveProperty("withdrawAttempts");
  });

  it("a withdrawal still running when its poll stops gets no day-long wait", async () => {
    inviteSent({ daysAgo: 22 });
    // Polling stops after one `wait`: the job is left running.
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      const li = caller({
        invitations: () => ({ invitations: [] }),
        invitation: () => ({ invitation_id: `inv-${prospectId}`, status: "pending" }),
        withdraw: () => ({ status: "pending", request_id: "job-w" }),
        wait: () => {
          throw Object.assign(new Error("Job timed out"), { name: "JobTimeoutError" });
        },
      });
      await sweepLinkedInInvitations({ linkedIn: li });
      expect(kinds()).toEqual(["invitations", "invitation", "accounts", "withdraw", "wait"]);
      expect(inviteMeta()).not.toHaveProperty("lastWithdrawAttemptAt");
      expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("active");
      // The next run checks the same job again, under the same key.
      await sweepLinkedInInvitations({ linkedIn: li });
      const withdraws = calls.filter((c) => c.kind === "withdraw");
      expect(withdraws).toHaveLength(2);
      expect(withdraws[1]!.idempotencyKey).toBe(withdraws[0]!.idempotencyKey);
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  /**
   * A full page, each invite pending on its own read (60 s), and the first
   * prospect's withdrawal never finishing: each look at its job costs `lookMs`.
   */
  function withdrawalStillRunning(tick: (ms: number) => void, lookMs: number) {
    return caller({
      invitations: () => {
        tick(10_000);
        return fullPage();
      },
      invitation: (o) => {
        tick(60_000);
        return { invitation_id: o.invitationId, status: "pending", accepted_at: null };
      },
      withdraw: (o) =>
        o.invitationId === `inv-${prospectId}`
          ? { status: "pending", request_id: "job-w" }
          : { status: "withdrawn" },
      wait: () => {
        tick(lookMs);
        throw Object.assign(new Error("Job timed out"), { name: "JobTimeoutError" });
      },
    });
  }

  it("a resumed pass moves on past an earlier opt-out withdrawal that is still running", async () => {
    inviteSent({ daysAgo: 2 });
    const second = anotherInvite("sam-roe", 2);
    const third = anotherInvite("kim-park", 2);
    let t = 0;
    const li = withdrawalStillRunning((ms) => (t += ms), 20_000);
    const sweep = () => {
      t = 0;
      calls.length = 0;
      return sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs: 200_000 });
    };
    // Cut off at the second invite, after the first was read.
    await sweep();
    expect(ledger.getPollWatermark("linkedin.invitations.resume")).toContain(`inv-${second}`);
    for (const id of [prospectId, third])
      ledger.setCadenceStatus({ prospectId: id, playName: PLAY, status: "unsubscribed" });
    // A poll that runs on takes the whole budget, 20 s a look.
    _setLinkedInJobTimingForTests({ deadlineMs: 100, pauseMs: 10 });
    try {
      const out = await sweep();
      // One look at the running job, then the invites the pass had not reached.
      expect(calls.slice(0, 6).map((c) => [c.kind, c.invitationId ?? c.requestId])).toEqual([
        ["invitations", undefined],
        ["withdraw", `inv-${prospectId}`],
        ["wait", "job-w"],
        ["invitation", `inv-${second}`],
        ["withdraw", `inv-${third}`],
        // Polled again last, under the same key.
        ["withdraw", `inv-${prospectId}`],
      ]);
      expect(calls[5]!.idempotencyKey).toBe(calls[1]!.idempotencyKey);
      expect(out).toMatchObject({ withdrawn: 1, optedOut: 1 });
      expect(ledger.listLinkedInInviteEvents(third, PLAY).at(-1)!.status).toBe("withdrawn");
      expect(ledger.getPollWatermark("linkedin.invitations.resume")).toBe("");
      expect(inviteMeta()).not.toHaveProperty("lastWithdrawAttemptAt");
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("a running withdrawal the budget cannot poll last still lets the pass finish", async () => {
    inviteSent({ daysAgo: 2 });
    const second = anotherInvite("sam-roe", 2);
    let t = 0;
    const li = withdrawalStillRunning((ms) => (t += ms), 45_000);
    const sweep = () => {
      t = 0;
      calls.length = 0;
      return sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs: 200_000 });
    };
    await sweep();
    ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
    // The look and the second invite's read leave 85 s: short of the poll's two call limits.
    await sweep();
    expect(calls.map((c) => [c.kind, c.invitationId ?? c.requestId])).toEqual([
      ["invitations", undefined],
      ["withdraw", `inv-${prospectId}`],
      ["wait", "job-w"],
      ["invitation", `inv-${second}`],
    ]);
    // The pass is over: the next run starts a new one, not the same reads again.
    expect(ledger.getPollWatermark("linkedin.invitations.resume")).toBe("");
    expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).not.toBeNull();
  });

  /**
   * One run of the sweep on its production budget, returning its calls. Every
   * call takes its full worker limit (`listMs` for the list, `withdrawMs` to
   * start a withdrawal, `waitMs` for a look at a job, `replyMs` for a pending
   * reply's), the list is a full page
   * unless `list` answers otherwise, and a withdrawal for anyone in `running`
   * never finishes. `keyMs`: how long the ledger takes to find a withdrawal's key.
   * `unreadable`: invites whose own status read fails.
   */
  function sweepAtWorkerLimits(
    running: number[],
    {
      listMs = LINKEDIN_WORKER_READ_TIMEOUT_MS,
      readMs = LINKEDIN_WORKER_TIMEOUT_MS,
      withdrawMs = LINKEDIN_WORKER_TIMEOUT_MS,
      waitMs = LINKEDIN_WORKER_TIMEOUT_MS,
      replyMs = waitMs,
      keyMs = 0,
      list = fullPage,
      unreadable = [],
    }: {
      listMs?: number;
      readMs?: number;
      withdrawMs?: number;
      waitMs?: number;
      replyMs?: number;
      keyMs?: number;
      list?: Reply;
      unreadable?: number[];
    } = {},
  ) {
    let t = 0;
    const slow = <T>(answer: () => T): T => {
      t += readMs;
      return answer();
    };
    const li = caller({
      invitations: (op) => {
        t += listMs;
        return list(op);
      },
      invitation: (o) =>
        slow(() => {
          if (unreadable.some((id) => o.invitationId === `inv-${id}`)) throw new Error("down");
          return { invitation_id: o.invitationId, status: "pending", accepted_at: null };
        }),
      withdraw: (o) => {
        t += withdrawMs;
        return running.some((id) => o.invitationId === `inv-${id}`)
          ? { status: "pending", request_id: `job-${String(o.invitationId)}` }
          : { status: "withdrawn" };
      },
      wait: (o) => {
        t += String(o.requestId).startsWith("req-") ? replyMs : waitMs;
        throw Object.assign(new Error("Job timed out"), { name: "JobTimeoutError" });
      },
    });
    return async () => {
      t = 0;
      calls.length = 0;
      const attempts = ledger.linkedInSendAttempts;
      const findKey = attempts.key.bind(attempts);
      const lookup = vi.spyOn(attempts, "key").mockImplementation((base) => {
        t += keyMs;
        return findKey(base);
      });
      try {
        await sweepLinkedInInvitations({
          linkedIn: li,
          clock: () => t,
          deadlineMs: LINKEDIN_INVITE_SWEEP_BUDGET_MS,
        });
      } finally {
        lookup.mockRestore();
      }
      return calls.map((c) => [c.kind, c.invitationId ?? c.requestId]);
    };
  }
  /** The invite a cut-off run saved as its position ("": the pass finished). */
  const resumeInvite = () =>
    (ledger.getPollWatermark("linkedin.invitations.resume") ?? "").split("\n")[1] ?? "";
  const optOut = (...ids: number[]) => {
    for (const id of ids)
      ledger.setCadenceStatus({ prospectId: id, playName: PLAY, status: "unsubscribed" });
  };

  it("at full worker limits a resumed run still reads past an earlier withdrawal that is running", async () => {
    inviteSent({ daysAgo: 2 });
    const second = anotherInvite("sam-roe", 2);
    const third = anotherInvite("kim-park", 2);
    const sweep = sweepAtWorkerLimits([prospectId]);
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      // The list and one read are all a run has room for.
      await sweep();
      expect(resumeInvite()).toBe(`inv-${second}`);
      optOut(prospectId);
      // The withdrawal's two calls would leave the unread invite short of its three: it waits.
      expect(await sweep()).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${second}`],
      ]);
      expect(resumeInvite()).toBe(`inv-${third}`);
      expect(await sweep()).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${third}`],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(resumeInvite()).toBe("");
      expect(inviteMeta()).not.toHaveProperty("lastWithdrawAttemptAt");
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("at full worker limits every run advances past several earlier withdrawals that are running", async () => {
    inviteSent({ daysAgo: 2 });
    const second = anotherInvite("sam-roe", 2);
    const third = anotherInvite("kim-park", 2);
    const fourth = anotherInvite("ana-lima", 2);
    const sweep = sweepAtWorkerLimits([prospectId, second]);
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      await sweep();
      expect(resumeInvite()).toBe(`inv-${third}`);
      optOut(prospectId, second);
      expect(await sweep()).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${third}`],
      ]);
      // The rest of this pass, then a whole new one: no run ends where it began.
      const reached = [resumeInvite()];
      for (let n = 0; n < 5; n++) {
        await sweep();
        reached.push(resumeInvite());
      }
      expect(reached).toEqual([
        `inv-${fourth}`,
        "",
        `inv-${second}`,
        `inv-${third}`,
        `inv-${fourth}`,
        "",
      ]);
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("an earlier withdrawal started ahead gets its look only when the unread invite still fits", async () => {
    inviteSent({ daysAgo: 2 });
    const second = anotherInvite("sam-roe", 2);
    const third = anotherInvite("kim-park", 2);
    const fourth = anotherInvite("ana-lima", 2);
    // An 80 s list leaves room to start one withdrawal ahead, not to wait on it.
    const sweep = sweepAtWorkerLimits([prospectId, second], { listMs: 80_000 });
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      expect(resumeInvite()).toBe(`inv-${third}`);
      optOut(prospectId, second);
      expect(await sweep()).toEqual([
        ["invitations", undefined],
        ["withdraw", `inv-${prospectId}`],
        ["invitation", `inv-${third}`],
      ]);
      expect(resumeInvite()).toBe(`inv-${fourth}`);
      expect(inviteMeta()).not.toHaveProperty("lastWithdrawAttemptAt");
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("a withdrawal ahead is not started when local work around it would take the unread invite's time", async () => {
    inviteSent({ daysAgo: 2 });
    anotherInvite("sam-roe", 2);
    const third = anotherInvite("kim-park", 2);
    // A 90 s list leaves exactly four worker limits; the worker's stop adds 1 ms to the withdrawal's.
    const sweep = sweepAtWorkerLimits([prospectId], {
      listMs: 90_000,
      withdrawMs: LINKEDIN_WORKER_TIMEOUT_MS + 1,
    });
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      expect(resumeInvite()).toBe(`inv-${third}`);
      optOut(prospectId);
      expect(await sweep()).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${third}`],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(resumeInvite()).toBe("");
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("a withdrawal ahead is not started once its own setup has taken the unread invite's time", async () => {
    inviteSent({ daysAgo: 2 });
    anotherInvite("sam-roe", 2);
    const third = anotherInvite("kim-park", 2);
    const first = sweepAtWorkerLimits([prospectId], { listMs: 90_000 });
    // An 80 s list leaves 190 s, room for a call ahead; finding its key then takes 11 s.
    const sweep = sweepAtWorkerLimits([prospectId], { listMs: 80_000, keyMs: 11_000 });
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await first();
      expect(resumeInvite()).toBe(`inv-${third}`);
      optOut(prospectId);
      // 179 s at dispatch: the withdrawal's call would leave the unread invite 134 s of its 135.
      expect(await sweep()).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${third}`],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(resumeInvite()).toBe("");
      // Not started is not a failed try: no day's wait.
      expect(inviteMeta()).not.toHaveProperty("lastWithdrawAttemptAt");
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("a look ahead that outlives its worker limit ends only one run at the saved position", async () => {
    inviteSent({ daysAgo: 2 });
    anotherInvite("sam-roe", 2);
    anotherInvite("kim-park", 2);
    const fourth = anotherInvite("ana-lima", 2);
    // A quick list leaves room to look ahead; the look takes twice its limit.
    const sweep = sweepAtWorkerLimits([prospectId], { listMs: 30_000, waitMs: 90_000 });
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      expect(resumeInvite()).toBe(`inv-${fourth}`);
      optOut(prospectId);
      expect(await sweep()).toEqual([
        ["invitations", undefined],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(resumeInvite()).toBe(`inv-${fourth}`);
      // Held there once: this run makes no call ahead of the unread invite.
      expect(await sweep()).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${fourth}`],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(resumeInvite()).toBe("");
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("a position held after a look ahead stays held through a run pending sends cut short", async () => {
    inviteSent({ daysAgo: 2 });
    anotherInvite("sam-roe", 2);
    anotherInvite("kim-park", 2);
    const fourth = anotherInvite("ana-lima", 2);
    const sweep = sweepAtWorkerLimits([prospectId], {
      listMs: 30_000,
      waitMs: 90_000,
      replyMs: 40_000,
    });
    const held = () =>
      (ledger.getPollWatermark("linkedin.invitations.resume") ?? "").split("\n")[3] ?? "";
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      expect(resumeInvite()).toBe(`inv-${fourth}`);
      optOut(prospectId);
      for (const key of ["k-a", "k-b", "k-c"]) pendingReply(key);
      // Invitations first: the look ahead outlives its limit and ends the run where it began.
      expect((await sweep()).slice(0, 3)).toEqual([
        ["invitations", undefined],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect([resumeInvite(), held()]).toEqual([`inv-${fourth}`, "1"]);
      // Pending sends first: they and the list leave 120 s, short of the invite's three calls.
      expect((await sweep()).map((c) => c[0])).toEqual(["wait", "wait", "wait", "invitations"]);
      expect([resumeInvite(), held()]).toEqual([`inv-${fourth}`, "1"]);
      // Still held: the unread invite is read before anything ahead of it.
      expect((await sweep()).slice(0, 4)).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${fourth}`],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(resumeInvite()).toBe("");
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("a held position survives whole a run pending sends cut short before the list", async () => {
    inviteSent({ daysAgo: 2 });
    anotherInvite("sam-roe", 2);
    anotherInvite("kim-park", 2);
    const fourth = anotherInvite("ana-lima", 2);
    const sweep = sweepAtWorkerLimits([prospectId], {
      listMs: 30_000,
      waitMs: 90_000,
      replyMs: 51_000,
    });
    const position = () => ledger.getPollWatermark("linkedin.invitations.resume") ?? "";
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      optOut(prospectId);
      for (const key of ["k-a", "k-b", "k-c"]) pendingReply(key);
      // Invitations first: the look ahead outlives its limit and ends the run where it began.
      await sweep();
      const saved = position();
      const [, invite, since, held] = saved.split("\n");
      expect([invite, held]).toEqual([`inv-${fourth}`, "1"]);
      expect(since).not.toBe("");
      // Pending sends first: each outlives its limit, and 117 s are left, short of a list's.
      expect((await sweep()).map((c) => c[0])).toEqual(["wait", "wait", "wait"]);
      expect(position()).toBe(saved);
      // Still held: the unread invite is read before anything ahead of it.
      expect((await sweep()).slice(0, 4)).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${fourth}`],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(position()).toBe("");
      expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBe(since!);
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("a held position survives a run whose list failed, until its invite is read", async () => {
    inviteSent({ daysAgo: 2 });
    anotherInvite("sam-roe", 2);
    anotherInvite("kim-park", 2);
    const fourth = anotherInvite("ana-lima", 2);
    const sweep = sweepAtWorkerLimits([prospectId], { listMs: 30_000, waitMs: 90_000 });
    const listDown = sweepAtWorkerLimits([prospectId], {
      listMs: 30_000,
      waitMs: 90_000,
      list: () => {
        throw new Error("LinkedIn workspace worker stopped");
      },
    });
    const position = () => ledger.getPollWatermark("linkedin.invitations.resume") ?? "";
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      optOut(prospectId);
      // The look ahead outlives its limit and ends the run where it began.
      await sweep();
      const saved = position();
      const [, invite, since, held] = saved.split("\n");
      expect([invite, held]).toEqual([`inv-${fourth}`, "1"]);
      // The list fails: the unread invite cannot be read, the opt-out is still tried.
      expect(await listDown()).toEqual([
        ["invitations", undefined],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(position()).toBe(saved);
      // Still held: the unread invite is read before anything ahead of it.
      expect(await sweep()).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${fourth}`],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(position()).toBe("");
      expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBe(since!);
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("a failed held read keeps its position without losing an earlier listed acceptance", async () => {
    inviteSent({ daysAgo: 2 });
    const second = anotherInvite("sam-roe", 2);
    anotherInvite("kim-park", 2);
    const fourth = anotherInvite("ana-lima", 2);
    const sweep = sweepAtWorkerLimits([prospectId], { listMs: 30_000, waitMs: 90_000 });
    // The list answers and shows the second invite accepted; the fourth's own read fails.
    const readDown = sweepAtWorkerLimits([prospectId], {
      listMs: 30_000,
      waitMs: 90_000,
      unreadable: [fourth],
      list: () => ({
        invitations: [
          ...fullPage().invitations.slice(1),
          {
            invitation_id: `inv-${second}`,
            status: "accepted",
            accepted_at: "2026-10-10T09:00:00.000Z",
          },
        ],
      }),
    });
    const position = () => ledger.getPollWatermark("linkedin.invitations.resume") ?? "";
    const watermark = () => ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1");
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      optOut(prospectId);
      // The look ahead outlives its limit and ends the run where it began.
      await sweep();
      const saved = position();
      const [, invite, since, held] = saved.split("\n");
      expect([invite, held]).toEqual([`inv-${fourth}`, "1"]);
      const before = watermark();
      // Held: the unread invite gets its read before anything ahead of it. It fails.
      expect(await readDown()).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${fourth}`],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(position()).toBe(saved);
      expect(watermark()).toBe(before);
      expect(inviteMeta(second).acceptedAt).toBe("2026-10-10T09:00:00.000Z");
      expect((await sweep()).slice(0, 2)).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${fourth}`],
      ]);
      expect(position()).toBe("");
      expect(watermark()).toBe(since!);
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  function holdInvite(id: number) {
    const saved = ["alpha:acct-1", `inv-${id}`, "2026-10-01T09:00:00Z", "1"].join("\n");
    ledger.setPollWatermark("linkedin.invitations.resume", saved);
    return () => {
      expect(ledger.getPollWatermark("linkedin.invitations.resume")).toBe(saved);
      expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBeNull();
    };
  }

  it("a slow list and failed held read leave later overdue invites and accounts a turn", async () => {
    inviteSent({ daysAgo: 2 });
    const later = anotherInvite("sam-roe", 22);
    const other = anotherInvite("kim-park", 22);
    sentFrom(other, "beta", "acct-2");
    const stillHeld = holdInvite(prospectId);
    const sweep = sweepAtWorkerLimits([], { unreadable: [prospectId] });
    expect(await sweep()).toContainEqual(["invitation", `inv-${prospectId}`]);
    stillHeld();
    expect(await sweep()).toContainEqual(["withdraw", `inv-${later}`]);
    stillHeld();
    expect(await sweep()).toContainEqual(["withdraw", `inv-${other}`]);
    stillHeld();
    expect(await sweep()).toContainEqual(["invitation", `inv-${prospectId}`]);
  });

  it("an overrunning held read yields to a deferred earlier opt-out", async () => {
    inviteSent({ daysAgo: 2 });
    const held = anotherInvite("sam-roe", 2);
    optOut(prospectId);
    const stillHeld = holdInvite(held);
    const sweep = sweepAtWorkerLimits([], { unreadable: [held], readMs: 65_000 });
    expect(await sweep()).toEqual([
      ["invitations", undefined],
      ["invitation", `inv-${held}`],
    ]);
    stillHeld();
    expect(await sweep()).toContainEqual(["withdraw", `inv-${prospectId}`]);
    stillHeld();
  });

  it("a failed held read lets earlier invites time out, listed or not", async () => {
    inviteSent({ daysAgo: 22 });
    const second = anotherInvite("sam-roe", 22);
    const held = anotherInvite("kim-park", 2);
    const stillHeld = holdInvite(held);
    const sweep = sweepAtWorkerLimits([], {
      unreadable: [held],
      list: () => ({
        invitations: [
          ...fullPage().invitations.slice(1),
          { invitation_id: `inv-${prospectId}`, status: "pending" },
        ],
      }),
    });
    expect(await sweep()).toEqual([
      ["invitations", undefined],
      ["invitation", `inv-${held}`],
      ["accounts", undefined],
      ["withdraw", `inv-${prospectId}`],
    ]);
    stillHeld();
    expect(await sweep()).toContainEqual(["withdraw", `inv-${second}`]);
    expect(ledger.getCadence(second, PLAY)!.stop_reason).toBe("invite_timeout");
    stillHeld();
  });

  it.each(["list", "read"])(
    "a running tail withdrawal yields to the next opt-out while the held %s keeps failing",
    async (failure) => {
      inviteSent({ daysAgo: 2 });
      const second = anotherInvite("sam-roe", 2);
      anotherInvite("kim-park", 2);
      const fourth = anotherInvite("ana-lima", 2);
      const sweep = sweepAtWorkerLimits([prospectId], { listMs: 30_000, waitMs: 90_000 });
      const outage = sweepAtWorkerLimits([prospectId], {
        listMs: 80_000,
        waitMs: 90_000,
        list: () => {
          if (failure === "list") throw new Error("list down");
          return fullPage();
        },
        unreadable: [fourth],
      });
      const position = () => ledger.getPollWatermark("linkedin.invitations.resume") ?? "";
      _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
      try {
        await sweep();
        optOut(prospectId);
        await sweep();
        const saved = position();
        const [, invite, , held] = saved.split("\n");
        expect([invite, held]).toEqual([`inv-${fourth}`, "1"]);
        optOut(second);
        const reads = [["invitations", undefined]];
        if (failure === "read") reads.push(["invitation", `inv-${fourth}`]);
        expect(await outage()).toEqual([
          ...reads,
          ["withdraw", `inv-${prospectId}`],
          ["wait", `job-inv-${prospectId}`],
        ]);
        expect(position()).toBe(saved);
        expect(await outage()).toEqual([...reads, ["withdraw", `inv-${second}`]]);
        expect(position()).toBe(saved);
        expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBeNull();
      } finally {
        _setLinkedInJobTimingForTests();
      }
    },
  );

  it.each(["opt-out", "account"] as const)(
    "a held position survives failed lists while a later %s gets a turn",
    async (later) => {
      inviteSent({ daysAgo: 2 });
      anotherInvite("sam-roe", 2);
      anotherInvite("kim-park", 2);
      const fourth = anotherInvite("ana-lima", 2);
      const fifth = anotherInvite("lee-wong", 2);
      const sixth = anotherInvite("joe-diaz", 2);
      if (later === "account") sentFrom(sixth, "beta", "acct-2");
      const running = [prospectId, fifth, sixth];
      const sweep = sweepAtWorkerLimits(running, { listMs: 30_000, waitMs: 90_000 });
      const listDown = sweepAtWorkerLimits(running, {
        listMs: 80_000,
        waitMs: 90_000,
        list: (op) => {
          if (op.accountId === "acct-2") return { invitations: [] };
          throw new Error("LinkedIn workspace worker stopped");
        },
      });
      const position = () => ledger.getPollWatermark("linkedin.invitations.resume") ?? "";
      _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
      try {
        await sweep();
        optOut(prospectId);
        // The look ahead outlives its limit and ends the run where it began.
        await sweep();
        const saved = position();
        const [, invite, since, held] = saved.split("\n");
        expect([invite, held]).toEqual([`inv-${fourth}`, "1"]);
        optOut(fifth, ...(later === "opt-out" ? [sixth] : []));
        // The running withdrawal leaves only 55 s for the next opt-out or account.
        expect(await listDown()).toEqual([
          ["invitations", undefined],
          ["withdraw", `inv-${fifth}`],
          ["wait", `job-inv-${fifth}`],
        ]);
        expect(position()).toBe(saved);
        const retry = await listDown();
        expect(position()).toBe(saved);
        expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBeNull();
        if (later === "opt-out") {
          expect(retry).toContainEqual(["withdraw", `inv-${sixth}`]);
          expect(retry).toContainEqual(["wait", `job-inv-${sixth}`]);
        } else {
          expect(ledger.getPollWatermark("linkedin.invitations.since:beta:acct-2")).not.toBeNull();
        }
        // The list is back and the position still held: the unread invite is read first.
        expect(await sweep()).toEqual([
          ["invitations", undefined],
          ["invitation", `inv-${fourth}`],
          ["withdraw", `inv-${fifth}`],
          ["wait", `job-inv-${fifth}`],
        ]);
        // Read at last: the position moves on to where this run was cut off.
        expect(position()).toBe(
          later === "opt-out" ? ["alpha:acct-1", `inv-${sixth}`, since].join("\n") : "beta:acct-2",
        );
      } finally {
        _setLinkedInJobTimingForTests();
      }
    },
  );

  it("a list outage that does not end keeps giving every opt-out and other account its turn", async () => {
    inviteSent({ daysAgo: 2 });
    anotherInvite("sam-roe", 2);
    anotherInvite("kim-park", 2);
    const fourth = anotherInvite("ana-lima", 2);
    const fifth = anotherInvite("lee-wong", 2);
    const sixth = anotherInvite("joe-diaz", 2);
    const seventh = anotherInvite("eva-mora", 2);
    const eighth = anotherInvite("ian-cole", 2);
    sentFrom(seventh, "beta", "acct-2");
    sentFrom(eighth, "gamma", "acct-3");
    // No withdrawal ever finishes, and the first account's list stops answering.
    const running = [prospectId, fifth, sixth, seventh];
    const sweep = sweepAtWorkerLimits(running, { listMs: 30_000, waitMs: 90_000 });
    const listDown = sweepAtWorkerLimits(running, {
      listMs: 80_000,
      waitMs: 90_000,
      list: (op) => {
        if (op.accountId !== "acct-1") return { invitations: [] };
        throw new Error("LinkedIn workspace worker stopped");
      },
    });
    const position = () => ledger.getPollWatermark("linkedin.invitations.resume") ?? "";
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      optOut(prospectId);
      // The look ahead outlives its limit and ends the run where it began.
      await sweep();
      const saved = position();
      const [, invite, since, held] = saved.split("\n");
      expect([invite, held]).toEqual([`inv-${fourth}`, "1"]);
      optOut(fifth, sixth, seventh);
      // Each run has room for one withdrawal. What it withdrew, and which other account it listed:
      const turns: unknown[][] = [];
      for (let run = 0; run < 14; run++) {
        await listDown();
        turns.push(
          calls
            .filter(
              (c) =>
                c.kind === "withdraw" || (c.kind === "invitations" && c.accountId !== "acct-1"),
            )
            .map((c) => c.invitationId ?? c.accountId),
        );
        expect(position()).toBe(saved);
      }
      expect(turns.slice(0, 7)).toEqual([
        [`inv-${fifth}`],
        [`inv-${sixth}`],
        ["acct-2", `inv-${seventh}`],
        ["acct-3"],
        [`inv-${prospectId}`],
        ["acct-2", `inv-${seventh}`],
        ["acct-3"],
      ]);
      // The same round again: nobody's turn depends on the outage ending.
      expect(turns.slice(7)).toEqual(turns.slice(0, 7));
      expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBeNull();
      // The list is back: the unread invite is read first, and its pass keeps its watermark.
      expect((await sweep()).slice(0, 2)).toEqual([
        ["invitations", undefined],
        ["invitation", `inv-${fourth}`],
      ]);
      expect(position()).toBe(["alpha:acct-1", `inv-${sixth}`, since].join("\n"));
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("after a failed list, a withdrawal left running ahead does not stop the account's other opt-outs", async () => {
    inviteSent({ daysAgo: 2 });
    anotherInvite("sam-roe", 2);
    const third = anotherInvite("kim-park", 2);
    const sweep = sweepAtWorkerLimits([prospectId], { listMs: 80_000 });
    const listDown = sweepAtWorkerLimits([prospectId], {
      listMs: 80_000,
      list: () => {
        throw new Error("LinkedIn workspace worker stopped");
      },
    });
    _setLinkedInJobTimingForTests({ deadlineMs: 0, pauseMs: 0 });
    try {
      await sweep();
      expect(resumeInvite()).toBe(`inv-${third}`);
      optOut(prospectId, third);
      // The withdrawal ahead starts with 190 s left; its look, at 145 s, is
      // withheld for the unread invite. That is no outage: the next opt-out
      // is withdrawn, then the running job gets its look.
      expect(await listDown()).toEqual([
        ["invitations", undefined],
        ["withdraw", `inv-${prospectId}`],
        ["withdraw", `inv-${third}`],
        ["withdraw", `inv-${prospectId}`],
        ["wait", `job-inv-${prospectId}`],
      ]);
      expect(ledger.listLinkedInInviteEvents(third, PLAY).at(-1)!.status).toBe("withdrawn");
      expect(inviteMeta()).not.toHaveProperty("lastWithdrawAttemptAt");
    } finally {
      _setLinkedInJobTimingForTests();
    }
  });

  it("a pass whose first run left an invite unread keeps its watermark when resumed", async () => {
    inviteSent({ daysAgo: 2 });
    anotherInvite("sam-roe", 2);
    anotherInvite("kim-park", 2);
    let t = 0;
    const li = slowFullPage(
      (ms) => (t += ms),
      (id) => id === `inv-${prospectId}`,
    );
    await sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs: 200_000 });
    expect(kinds()).toEqual(["invitations", "invitation"]);
    t = 0;
    // Room for the rest of the pass.
    await sweepLinkedInInvitations({ linkedIn: li, clock: () => t, deadlineMs: 400_000 });
    expect(kinds()).toEqual([
      "invitations",
      "invitation",
      "invitations",
      "invitation",
      "invitation",
    ]);
    expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBeNull();
  });

  it("a full page of 100 may hide an accept: the invite is read on its own", async () => {
    inviteSent({ daysAgo: 2 });
    const li = caller({
      invitations: fullPage,
      invitation: () => ({
        invitation_id: `inv-${prospectId}`,
        status: "accepted",
        accepted_at: "2026-10-10T09:00:00.000Z",
      }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ accepted: 1 });
    expect(kinds()).toEqual(["invitations", "invitation"]);
    expect(inviteMeta().acceptedAt).toBe("2026-10-10T09:00:00.000Z");
    expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).not.toBeNull();
  });

  it("a full page whose invite cannot be read leaves the watermark where it was", async () => {
    inviteSent({ daysAgo: 2 });
    const li = caller({
      invitations: fullPage,
      invitation: () => {
        throw new Error("down");
      },
    });
    await sweepLinkedInInvitations({ linkedIn: li });
    expect(kinds()).toEqual(["invitations", "invitation"]);
    expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).toBeNull();
  });

  it("a short page is trusted: no per-invite read", async () => {
    inviteSent({ daysAgo: 2 });
    const li = caller({ invitations: () => ({ invitations: [] }) });
    await sweepLinkedInInvitations({ linkedIn: li });
    expect(kinds()).toEqual(["invitations"]);
    expect(ledger.getPollWatermark("linkedin.invitations.since:alpha:acct-1")).not.toBeNull();
  });

  it("withdraws a 21-day-old pending invite, and sends no message", async () => {
    inviteSent({ daysAgo: 22 });
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: "i", status: "pending", accepted_at: null }),
      withdraw: () => ({ status: "withdrawn" }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ withdrawn: 1, stopped: 1 });
    expect(kinds()).toEqual(["invitations", "invitation", "accounts", "withdraw"]);
    expect(kinds()).not.toContain("message");
    expect(kinds()).not.toContain("reply");
    expect(ledger.getCadence(prospectId, PLAY)).toMatchObject({
      status: "stopped",
      stop_reason: "invite_timeout",
    });
    expect(ledger.listLinkedInInviteEvents(prospectId, PLAY).map((e) => e.status)).toEqual([
      "sent",
      "withdrawn",
    ]);
  });

  it("keeps an overdue invite that turns out to be accepted", async () => {
    inviteSent({ daysAgo: 30 });
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: "i", status: "accepted", accepted_at: null }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ accepted: 1, withdrawn: 0 });
    expect(kinds()).not.toContain("withdraw");
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("active");
  });

  it("does not withdraw an overdue invite OneShot calls declined_or_unknown", async () => {
    inviteSent({ daysAgo: 30 });
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: "i", status: "declined_or_unknown", accepted_at: null }),
    });
    await sweepLinkedInInvitations({ linkedIn: li });
    expect(kinds()).not.toContain("withdraw");
  });

  it("leaves a fresh pending invite alone", async () => {
    inviteSent({ daysAgo: 4 });
    const li = caller({
      invitations: () => ({
        invitations: [{ invitation_id: `inv-${prospectId}`, status: "pending", accepted_at: null }],
      }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ accepted: 0, stopped: 0 });
    expect(kinds()).toEqual(["invitations"]);
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("active");
  });

  it("makes no API call when no invite is pending", async () => {
    const li = caller({});
    expect(await sweepLinkedInInvitations({ linkedIn: li })).toMatchObject({
      pending: 0,
      calls: 0,
    });
    // An accepted invite is not pending either.
    inviteSent({ inviteStatus: "already_connected" });
    expect(await sweepLinkedInInvitations({ linkedIn: li })).toMatchObject({ pending: 0 });
    expect(calls).toEqual([]);
  });

  it.each(["revoked", "connection_deleted", "grant revoked during withdrawal"])(
    "ends an overdue invite once when its original sender is gone: %s",
    async (status) => {
      inviteSent({ daysAgo: 22 });
      sentFrom(prospectId, "beta", "original");
      const duringWithdraw = status === "grant revoked during withdrawal";
      const li = vi.fn(
        caller({
          invitations: () => ({ invitations: [] }),
          invitation: () => ({ invitation_id: "i", status: "pending" }),
          accounts: () => ({
            accounts: [
              { id: "acct-1", status: "connected" },
              { id: "original", status: duringWithdraw ? "connected" : status },
            ],
          }),
          withdraw: () => {
            throw new Error("Tool request failed: LinkedIn grant was revoked");
          },
        }),
      );
      const result = await sweepLinkedInInvitations({ linkedIn: li });
      expect(result).toMatchObject({ stopped: 1, withdrawn: 0 });
      expect(ledger.getCadence(prospectId, PLAY)).toMatchObject({
        status: "stopped",
        stop_reason: "invite_timeout",
      });
      expect(inviteMeta()).toMatchObject({
        withdrawStatus: "sender_gone",
        endedAt: expect.any(String),
        endedNote: expect.stringContaining("withdraw it by hand on LinkedIn"),
      });
      expect((await sweepLinkedInInvitations({ linkedIn: li })).pending).toBe(0);
      expect(li).toHaveBeenCalledWith("beta", { kind: "accounts" });
      expect(kinds().filter((kind) => kind === "withdraw")).toHaveLength(duringWithdraw ? 1 : 0);
      expect(
        vi
          .mocked(logEvent)
          .mock.calls.filter(([name]) => name === "cadence.linkedin_withdraw_sender_gone"),
      ).toHaveLength(1);
    },
  );

  it.each(["reconnect_required", "error"])(
    "keeps an overdue invite open at the retry cap while the sender reports %s",
    async (status) => {
      inviteSent({ daysAgo: 22 });
      ledger.updateLinkedInInviteEvent({
        id: ledger.listLinkedInInviteEvents(prospectId, PLAY)[0]!.id,
        metadata: { withdrawAttempts: 3 },
      });
      const li = caller({
        invitations: () => ({ invitations: [] }),
        invitation: () => ({ invitation_id: "i", status: "pending" }),
        accounts: () => ({ accounts: [{ id: "acct-1", status }] }),
      });
      await sweepLinkedInInvitations({ linkedIn: li });
      expect(kinds()).toEqual(["invitations", "invitation", "accounts"]);
      expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("active");
      expect(inviteMeta().withdrawAttempts).toBe(3);
      expect(inviteMeta()).not.toHaveProperty("withdrawStatus");
      expect(inviteMeta()).not.toHaveProperty("endedAt");
    },
  );

  it("ends after three failed timeout withdrawals without a fourth call", async () => {
    inviteSent({ daysAgo: 22 });
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: "i", status: "pending" }),
      accounts: () => ({ accounts: [{ id: "acct-1", status: "connected" }] }),
      withdraw: failedWithdrawal,
    });
    for (let day = 0; day < 4; day++) {
      await sweepLinkedInInvitations({
        linkedIn: li,
        now: new Date(Date.now() + day * 25 * 3600_000),
      });
    }
    expect(kinds().filter((kind) => kind === "withdraw")).toHaveLength(3);
    expect(ledger.getCadence(prospectId, PLAY)).toMatchObject({
      status: "stopped",
      stop_reason: "invite_timeout",
    });
    expect(inviteMeta()).toMatchObject({
      withdrawAttempts: 3,
      withdrawStatus: "attempts_exhausted",
      endedNote: expect.stringContaining("withdraw it by hand on LinkedIn"),
    });
  });

  it("honors failures recorded before the cap even if the account list is unavailable", async () => {
    inviteSent({ daysAgo: 30 });
    ledger.updateLinkedInInviteEvent({
      id: ledger.listLinkedInInviteEvents(prospectId, PLAY)[0]!.id,
      metadata: { withdrawAttempts: 10 },
    });
    const li = caller({
      invitations: () => ({
        invitations: [{ invitation_id: `inv-${prospectId}`, status: "pending" }],
      }),
      accounts: () => {
        throw new Error("unavailable");
      },
    });
    await sweepLinkedInInvitations({ linkedIn: li });
    expect(kinds()).not.toContain("withdraw");
    expect(inviteMeta()).toMatchObject({
      withdrawStatus: "attempts_exhausted",
      endedAt: expect.any(String),
    });
  });

  it("a failed withdraw is tried once, then not again for a day", async () => {
    inviteSent({ daysAgo: 22 });
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: "i", status: "pending", accepted_at: null }),
      withdraw: () => {
        throw new Error("Tool request failed");
      },
    });
    const first = await sweepLinkedInInvitations({ linkedIn: li });
    expect(first).toMatchObject({ withdrawn: 0, stopped: 0 });
    expect(kinds()).toEqual(["invitations", "invitation", "accounts", "withdraw"]);
    expect(inviteMeta()).toMatchObject({ withdrawAttempts: 1 });
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("active");

    calls = [];
    await sweepLinkedInInvitations({ linkedIn: li, now: new Date(Date.now() + 23 * 3600_000) });
    expect(kinds()).toEqual(["invitations"]);

    calls = [];
    await sweepLinkedInInvitations({ linkedIn: li, now: new Date(Date.now() + 25 * 3600_000) });
    expect(kinds()).toEqual(["invitations", "invitation", "accounts", "withdraw"]);
    expect(inviteMeta()).toMatchObject({ withdrawAttempts: 2 });
  });

  it("a failed withdraw job is retried the next day under a new key; a lost answer keeps it", async () => {
    inviteSent({ daysAgo: 22 });
    let answer: () => unknown = failedWithdrawal;
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: "i", status: "pending", accepted_at: null }),
      withdraw: () => answer(),
    });
    const keys = () => calls.filter((c) => c.kind === "withdraw").map((c) => c.idempotencyKey);
    const base = `gtm:alpha:cadence:${prospectId}:${PLAY}:withdraw:inv-${prospectId}`;
    await sweepLinkedInInvitations({ linkedIn: li });
    // OneShot replays a failed job under its key: the next try needs a new one.
    answer = () => {
      throw new Error("LinkedIn workspace worker stopped before returning a result");
    };
    await sweepLinkedInInvitations({ linkedIn: li, now: new Date(Date.now() + 25 * 3600_000) });
    // An answer that never arrived proves nothing: the same key, which finds that job.
    answer = () => ({ status: "withdrawn" });
    await sweepLinkedInInvitations({ linkedIn: li, now: new Date(Date.now() + 50 * 3600_000) });
    expect(keys()).toEqual([base, `${base}:r1`, `${base}:r1`]);
    expect(ledger.listLinkedInInviteEvents(prospectId, PLAY).at(-1)!.status).toBe("withdrawn");
  });

  it("a failed withdraw is retried within the day when the invitation changed", async () => {
    inviteSent({ daysAgo: 22 });
    ledger.updateLinkedInInviteEvent({
      id: ledger.listLinkedInInviteEvents(prospectId, PLAY).at(-1)!.id,
      metadata: { lastWithdrawAttemptAt: new Date().toISOString(), withdrawAttempts: 1 },
    });
    const li = caller({
      invitations: () => ({
        invitations: [{ invitation_id: `inv-${prospectId}`, status: "pending", accepted_at: null }],
      }),
      withdraw: () => ({ status: "withdrawn" }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(kinds()).toEqual(["invitations", "accounts", "withdraw"]);
    expect(out).toMatchObject({ withdrawn: 1, stopped: 1 });
  });

  it("counts an invite withdrawn elsewhere as stopped, not as a withdrawal it made", async () => {
    inviteSent({ daysAgo: 22 });
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: "i", status: "withdrawn", accepted_at: null }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ withdrawn: 0, stopped: 1 });
    expect(kinds()).not.toContain("withdraw");
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("stopped");
  });

  it("withdraws at the workspace's linkedin.inviteTimeoutDays", async () => {
    const core = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
    const saved = core.loadConfig();
    core.saveConfig({ ...saved, linkedin: { inviteTimeoutDays: 7 } });
    try {
      inviteSent({ daysAgo: 8 });
      const young = ledger.upsertProspect({
        name: "Sam Roe",
        email: null,
        linkedin_url: "https://www.linkedin.com/in/sam-roe",
        source: PLAY,
      });
      inviteSent({ daysAgo: 6, prospect: young });
      const li = caller({
        invitations: () => ({ invitations: [] }),
        invitation: () => ({ invitation_id: "i", status: "pending", accepted_at: null }),
        withdraw: () => ({ status: "withdrawn" }),
      });
      const out = await sweepLinkedInInvitations({ linkedIn: li });
      expect(out).toMatchObject({ pending: 2, withdrawn: 1, stopped: 1 });
      expect(calls.filter((c) => c.kind === "withdraw")).toEqual([
        expect.objectContaining({ invitationId: `inv-${prospectId}` }),
      ]);
      expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("stopped");
      expect(ledger.getCadence(young, PLAY)!.status).toBe("active");
    } finally {
      core.saveConfig(saved);
    }
  });

  it("asks once per account, however many invites it sent", async () => {
    inviteSent();
    const second = ledger.upsertProspect({
      name: "Sam Roe",
      email: null,
      linkedin_url: "https://www.linkedin.com/in/sam-roe",
      source: PLAY,
    });
    inviteSent({ prospect: second });
    const li = caller({ invitations: () => ({ invitations: [] }) });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out.pending).toBe(2);
    expect(kinds()).toEqual(["invitations"]);
  });
});

describe("invites whose cadence already ended", () => {
  const pendingList = (status = "pending") =>
    caller({
      invitations: () => ({
        invitations: [{ invitation_id: `inv-${prospectId}`, status, accepted_at: null }],
      }),
      invitation: () => ({ invitation_id: `inv-${prospectId}`, status, accepted_at: null }),
      withdraw: () => ({ status: "withdrawn" }),
    });
  const withdrawals = () =>
    ledger
      .listLinkedInInviteEvents(prospectId, PLAY)
      .filter((e) => e.status === "withdrawn")
      .map((e) => JSON.parse(e.metadata_json ?? "{}") as Record<string, unknown>);

  async function handOff(reason: "sender_gone" | "attempts_exhausted") {
    inviteSent({ daysAgo: 22 });
    const linkedIn = caller({
      invitations: () => ({
        invitations: [{ invitation_id: `inv-${prospectId}`, status: "pending" }],
      }),
      accounts: () => ({
        accounts: [{ id: "acct-1", status: reason === "sender_gone" ? "revoked" : "connected" }],
      }),
      withdraw: failedWithdrawal,
    });
    for (let day = 0; day < (reason === "sender_gone" ? 1 : 3); day++) {
      await sweepLinkedInInvitations({ linkedIn, now: new Date(Date.now() + day * 25 * 3600_000) });
    }
    expect(inviteMeta()).toMatchObject({ withdrawStatus: reason, endedAt: expect.any(String) });
    calls = [];
  }

  it.each(["sender_gone", "attempts_exhausted"] as const)(
    "honors a later opt-out after the %s handoff without resuming timeout withdrawals",
    async (reason) => {
      await handOff(reason);
      const sweep = () =>
        sweepLinkedInInvitations({
          linkedIn: pendingList(),
          now: new Date(Date.now() + 25 * 3600_000),
        });
      await sweep();
      expect(kinds()).not.toContain("withdraw");
      ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
      expect(await sweep()).toMatchObject({ withdrawn: 1, optedOut: 1 });
      await sweep();
      expect(kinds().filter((kind) => kind === "withdraw")).toHaveLength(1);
      expect(withdrawals()).toEqual([expect.objectContaining({ withdrawnBy: "opt_out" })]);
    },
  );

  it("marks an invite failed when OneShot reports not_sent after handoff", async () => {
    await handOff("sender_gone");
    const linkedIn = pendingList("not_sent");
    expect(await sweepLinkedInInvitations({ linkedIn })).toMatchObject({ stopped: 0 });
    const events = ledger.listLinkedInInviteEvents(prospectId, PLAY);
    expect(events.map((event) => event.status)).toEqual(["failed"]);
    expect(inviteMeta()).toMatchObject({ failureReason: "not_sent", invitationStatus: "not_sent" });
    expect((await sweepLinkedInInvitations({ linkedIn })).calls).toBe(0);
  });

  it.each(["pending", "declined_or_unknown"])(
    "checks a handed-off invite still reported as %s only once a day",
    async (status) => {
      await handOff("attempts_exhausted");
      const linkedIn = caller({
        invitations: () => ({ invitations: [] }),
        invitation: () => ({ invitation_id: `inv-${prospectId}`, status }),
      });
      const start = Date.now() + 75 * 3600_000;
      const sweep = (minutes: number) =>
        sweepLinkedInInvitations({ linkedIn, now: new Date(start + minutes * 60_000) });
      await sweep(0);
      expect(kinds()).toEqual(["invitations", "invitation"]);
      ledger.close();
      ledger = new Ledger(dbPath);
      expect((await sweep(30)).calls).toBe(0);
      expect((await sweep(24 * 60 - 1)).calls).toBe(0);
      await sweep(24 * 60);
      expect(kinds()).toEqual(["invitations", "invitation", "invitations", "invitation"]);
      expect((await sweep(24 * 60 + 30)).calls).toBe(0);
    },
  );

  it("backs off a revoked sender's failed list without delaying a new opt-out", async () => {
    await handOff("sender_gone");
    const linkedIn = caller({
      invitations: () => {
        throw new Error("LinkedIn grant was revoked");
      },
      withdraw: () => ({ status: "withdrawn" }),
    });
    const start = Date.now();
    const sweep = (minutes: number) =>
      sweepLinkedInInvitations({ linkedIn, now: new Date(start + minutes * 60_000) });
    await sweep(0);
    expect((await sweep(30)).calls).toBe(0);
    expect(kinds()).toEqual(["invitations"]);
    ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
    expect(await sweep(60)).toMatchObject({ withdrawn: 1, optedOut: 1 });
    expect(kinds()).toEqual(["invitations", "invitations", "withdraw"]);
  });

  it("does not keep bypassing the daily check after a declined opt-out handoff", async () => {
    await handOff("sender_gone");
    ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
    const linkedIn = pendingList("declined_or_unknown");
    await sweepLinkedInInvitations({ linkedIn });
    await sweepLinkedInInvitations({ linkedIn, now: new Date(Date.now() + 30 * 60_000) });
    expect(kinds()).toEqual(["invitations"]);
  });

  it.each([true, false])(
    "backs off an unconfirmed opt-out without blocking other withdrawals (handoff: %s)",
    async (handedOff) => {
      if (handedOff) await handOff("sender_gone");
      else inviteSent();
      const second = anotherInvite("sam-roe", 4);
      for (const id of [prospectId, second]) {
        ledger.setCadenceStatus({ prospectId: id, playName: PLAY, status: "unsubscribed" });
      }
      const linkedIn = caller({
        invitations: () => {
          throw new Error("list unavailable");
        },
        withdraw: ({ invitationId }) =>
          invitationId !== `inv-${prospectId}`
            ? { status: "withdrawn" }
            : handedOff
              ? {}
              : { status: "unknown" },
      });
      const start = Date.now();
      const sweep = (hours: number) =>
        sweepLinkedInInvitations({ linkedIn, now: new Date(start + hours * 3600_000) });
      expect(await sweep(0)).toMatchObject({ stopped: 1, withdrawn: 1, optedOut: 1 });
      expect(withdrawals()).toEqual([]);
      expect(inviteMeta().invitationStatus).not.toBe("not_pending");
      expect(Boolean(inviteMeta().endedAt)).toBe(handedOff);
      await sweep(23);
      expect(kinds().filter((kind) => kind === "withdraw")).toHaveLength(2);
      await sweep(24);
      expect(kinds().filter((kind) => kind === "withdraw")).toHaveLength(3);
    },
  );

  it.each([true, false])(
    "rechecks the invite despite a replayed unconfirmed opt-out (handoff: %s)",
    async (handedOff) => {
      if (handedOff) await handOff("sender_gone");
      else inviteSent();
      ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
      const keys = new Set<unknown>();
      let status = "pending";
      const linkedIn = caller({
        invitations: () => ({ invitations: [] }),
        invitation: ({ invitationId }) => ({ invitation_id: invitationId, status }),
        withdraw: ({ idempotencyKey }) => {
          if (keys.has(idempotencyKey)) {
            throw Object.assign(new Error("Duplicate request"), {
              statusCode: 409,
              code: "duplicate_request",
              requestId: "original",
            });
          }
          keys.add(idempotencyKey);
          return { status: "pending", request_id: "original" };
        },
        wait: () => ({ status: "unknown" }),
      });
      const start = Date.now();
      const sweep = (hours: number) =>
        sweepLinkedInInvitations({ linkedIn, now: new Date(start + hours * 3600_000) });
      await sweep(0);
      await sweep(24);
      expect(withdrawals()).toEqual([]);
      expect(kinds().filter((kind) => kind === "wait")).toHaveLength(2);
      status = "withdrawn";
      calls = [];
      expect(await sweep(48)).toMatchObject({ withdrawn: 0, optedOut: 0 });
      expect(kinds()).toEqual(["invitations", "invitation"]);
      expect(keys.size).toBe(1);
      expect(withdrawals()).toEqual([expect.objectContaining({ withdrawnBy: "manual" })]);
      expect((await sweep(72)).calls).toBe(0);
    },
  );

  it("checks a declined_or_unknown invite only daily after an unconfirmed opt-out", async () => {
    inviteSent();
    ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
    const linkedIn = caller({
      invitations: () => ({ invitations: [] }),
      invitation: ({ invitationId }) => ({
        invitation_id: invitationId,
        status: "declined_or_unknown",
      }),
      withdraw: () => ({ status: "unknown" }),
    });
    const start = Date.now();
    const sweep = (hours: number) =>
      sweepLinkedInInvitations({ linkedIn, now: new Date(start + hours * 3600_000) });
    const perInvite = () => kinds().filter((kind) => kind !== "invitations");
    await sweep(0);
    await sweep(24);
    expect(perInvite()).toEqual(["withdraw", "invitation"]);
    ledger.close();
    ledger = new Ledger(dbPath);
    await sweep(24.5);
    await sweep(47.5);
    expect(perInvite()).toEqual(["withdraw", "invitation"]);
    await sweep(48);
    await sweep(48.5);
    expect(perInvite()).toEqual(["withdraw", "invitation", "invitation"]);
  });

  it("does not repeat a late opt-out withdrawal that found nothing pending", async () => {
    await handOff("sender_gone");
    ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
    const linkedIn = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: `inv-${prospectId}`, status: "declined_or_unknown" }),
      withdraw: () => ({ status: "not_pending" }),
    });
    await sweepLinkedInInvitations({ linkedIn });
    await sweepLinkedInInvitations({ linkedIn });
    expect(kinds().filter((kind) => kind === "withdraw")).toHaveLength(1);
    expect(withdrawals()).toEqual([]);
  });

  it("recovers a withdrawal missed during handoff cooldown after the timeout increases", async () => {
    await handOff("sender_gone");
    const core = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
    const saved = core.loadConfig();
    core.saveConfig({ ...saved, linkedin: { inviteTimeoutDays: 30 } });
    try {
      anotherInvite("sam-roe", 2);
      const start = Date.now();
      await sweepLinkedInInvitations({ linkedIn: pendingList(), now: new Date(start) });
      await sweepLinkedInInvitations({
        linkedIn: pendingList("withdrawn"),
        now: new Date(start + 3600_000),
      });
      expect(withdrawals()).toEqual([]);
      const linkedIn = caller({
        invitations: () => ({ invitations: [] }),
        invitation: ({ invitationId }) => ({ invitation_id: invitationId, status: "withdrawn" }),
      });
      await sweepLinkedInInvitations({ linkedIn, now: new Date(start + 24 * 3600_000) });
      expect(kinds()).toEqual(["invitations", "invitations", "invitations", "invitation"]);
      expect(withdrawals()).toEqual([expect.objectContaining({ withdrawnBy: "manual" })]);
    } finally {
      core.saveConfig(saved);
    }
  });

  it.each(["sender_gone", "attempts_exhausted"] as const)(
    "reconciles an external withdrawal after the %s handoff without another timeout",
    async (reason) => {
      await handOff(reason);
      const report = () =>
        computeLinkedInFunnel({
          source: ledger.readLinkedInFunnelSource(),
          workspace: "alpha",
          now: new Date(),
          conversationFor: () => null,
        });
      let now = new Date(Date.now() + 75 * 3600_000);
      const sweep = (linkedIn: ReturnType<typeof caller>) =>
        sweepLinkedInInvitations({ linkedIn, now });
      expect(await sweep(pendingList())).toMatchObject({ pending: 0, stopped: 0, withdrawn: 0 });
      expect(report().rows[0]?.state).toBe("needs_manual_withdraw");
      const confirmation =
        reason === "sender_gone"
          ? pendingList("withdrawn")
          : caller({
              invitations: () => ({ invitations: [] }),
              invitation: () => ({ invitation_id: `inv-${prospectId}`, status: "withdrawn" }),
            });
      expect((await sweep(confirmation)).calls).toBe(0);
      now = new Date(now.getTime() + 24 * 3600_000);
      expect(await sweep(confirmation)).toMatchObject({ stopped: 0, withdrawn: 0 });
      expect(report().rows[0]).toMatchObject({ state: "withdrawn", withdrawnBy: "manual" });
      expect(report().view.funnel.withdrawn).toMatchObject({ manual: 1, needsManualWithdraw: 0 });
      expect(ledger.getCadence(prospectId, PLAY)!.stop_reason).toBe("invite_timeout");
      expect(kinds()).not.toContain("accounts");
      expect(kinds()).not.toContain("withdraw");
      expect((await sweep(confirmation)).calls).toBe(0);
      now = new Date(now.getTime() + 24 * 3600_000);
      expect((await sweep(confirmation)).calls).toBe(0);
      expect(withdrawals()).toHaveLength(1);
    },
  );

  it("still records an accept after a reply ended the cadence, and advances nothing", async () => {
    inviteSent();
    ledger.recordProspectReply(prospectId);
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("replied");
    const out = await sweepLinkedInInvitations({ linkedIn: pendingList("accepted") });
    expect(out).toMatchObject({ pending: 1, accepted: 1 });
    expect(inviteMeta()).toHaveProperty("acceptedAt");
    expect(ledger.getCadence(prospectId, PLAY)).toMatchObject({
      status: "replied",
      current_step: 0,
      next_due_at: null,
    });
  });

  it("still withdraws at the timeout after a reply, leaving the cadence replied", async () => {
    inviteSent({ daysAgo: 22 });
    ledger.recordProspectReply(prospectId);
    const out = await sweepLinkedInInvitations({ linkedIn: pendingList() });
    expect(out.withdrawn).toBe(1);
    expect(withdrawals()).toEqual([expect.objectContaining({ withdrawnBy: "timeout" })]);
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("replied");
    // Closed out: the next sweep has nothing to look at.
    calls = [];
    expect(await sweepLinkedInInvitations({ linkedIn: pendingList() })).toMatchObject({
      pending: 0,
    });
    expect(calls).toEqual([]);
  });

  it("a plain reply or a founder stop never withdraws early", async () => {
    inviteSent();
    ledger.stopCadence({ prospectId, playName: PLAY, reason: "bad_timing" });
    const second = ledger.upsertProspect({
      name: "Sam Roe",
      email: null,
      linkedin_url: "https://www.linkedin.com/in/sam-roe",
      source: PLAY,
    });
    inviteSent({ prospect: second });
    ledger.recordProspectReply(second);
    const li = caller({ invitations: () => ({ invitations: [] }) });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ pending: 2, withdrawn: 0 });
    expect(kinds()).toEqual(["invitations"]);
  });

  it("withdraws at once when the person opted out, recorded withdrawnBy opt_out", async () => {
    inviteSent();
    ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
    const li = caller({
      invitations: () => ({ invitations: [] }),
      withdraw: () => ({ status: "withdrawn" }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ pending: 1, withdrawn: 1, optedOut: 1 });
    expect(kinds()).toEqual(["invitations", "withdraw"]);
    expect(withdrawals()).toEqual([expect.objectContaining({ withdrawnBy: "opt_out" })]);
    expect(calls.find((c) => c.kind === "withdraw")).toMatchObject({
      idempotencyKey: `gtm:alpha:cadence:${prospectId}:${PLAY}:withdraw:inv-${prospectId}`,
    });
    expect(ledger.getCadence(prospectId, PLAY)!.status).toBe("unsubscribed");
    calls = [];
    expect(await sweepLinkedInInvitations({ linkedIn: li })).toMatchObject({ pending: 0 });
    expect(calls).toEqual([]);
  });

  it("a do-not-contact stop withdraws at once too, and stops nothing else", async () => {
    inviteSent();
    ledger.stopCadence({ prospectId, playName: PLAY, reason: "do_not_contact" });
    const li = caller({
      invitations: () => ({ invitations: [] }),
      withdraw: () => ({ status: "withdrawn" }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ withdrawn: 1, optedOut: 1 });
    expect(ledger.getCadence(prospectId, PLAY)).toMatchObject({
      status: "stopped",
      stop_reason: "do_not_contact",
    });
  });

  it("an opted-out person's invite the list shows accepted is recorded, never withdrawn", async () => {
    inviteSent();
    ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
    const out = await sweepLinkedInInvitations({ linkedIn: pendingList("accepted") });
    expect(out).toMatchObject({ accepted: 1, withdrawn: 0 });
    expect(kinds()).not.toContain("withdraw");
  });

  it("an opt-out withdrawal that fails waits a day; one no longer pending is closed out", async () => {
    inviteSent();
    ledger.setCadenceStatus({ prospectId, playName: PLAY, status: "unsubscribed" });
    let answer: () => unknown = failedWithdrawal;
    const li = caller({ invitations: () => ({ invitations: [] }), withdraw: () => answer() });
    expect((await sweepLinkedInInvitations({ linkedIn: li })).withdrawn).toBe(0);
    expect(inviteMeta()).toMatchObject({ withdrawAttempts: 1 });
    calls = [];
    await sweepLinkedInInvitations({ linkedIn: li, now: new Date(Date.now() + 23 * 3600_000) });
    expect(kinds()).toEqual(["invitations"]);
    answer = () => ({ status: "not_pending" });
    calls = [];
    const later = await sweepLinkedInInvitations({
      linkedIn: li,
      now: new Date(Date.now() + 25 * 3600_000),
    });
    expect(kinds()).toEqual(["invitations", "withdraw"]);
    expect(later).toMatchObject({ withdrawn: 0, stopped: 1 });
    expect(withdrawals()).toEqual([]);
    expect(inviteMeta()).toHaveProperty("endedAt");
  });
});

describe("email capacity", () => {
  it("still processes a due LinkedIn step when no email identity has capacity", async () => {
    emailCapacity = false;
    inviteSent();
    conversation = { conversationId: "conv-9", accountId: "acct-1", workspace: "alpha" };
    const li = caller({ reply: () => ({ status: "sent" }) });
    const result = await advanceCadence({ dryRun: false, linkedIn: li });
    expect(result.stepsExecuted).toBe(1);
    expect(kinds().filter((k) => k !== "invitation")).toEqual(["reply"]);
  });

  it("holds an email step in the same pass", async () => {
    emailCapacity = false;
    inviteSent();
    const emailer = ledger.upsertProspect({
      name: "Pat",
      email: "pat@example.com",
      source: PLAY,
    });
    enrollInCadence({ prospectId: emailer, playName: "repo-interest", channel: "email" });
    makeDue(emailer);
    conversation = { conversationId: "conv-9", accountId: "acct-1", workspace: "alpha" };
    const li = caller({ reply: () => ({ status: "sent" }) });
    const result = await advanceCadence({ dryRun: false, linkedIn: li });
    const held = result.details.find((d) => d.prospectEmail === "pat@example.com");
    expect(held).toMatchObject({ action: "skipped", note: "deferred: daily send caps reached" });
    expect(result.stepsExecuted).toBe(1);
  });
});

describe("friend invites in the unattended sweep (#791)", () => {
  const FRIEND = "linkedin:friend";
  function friendSent(daysAgo = 3): number {
    const id = ledger.upsertProspect({
      name: "Sam Roe",
      email: "sam@example.com",
      linkedin_url: "https://www.linkedin.com/in/sam-roe",
      source: PLAY,
    });
    ledger.recordLinkedInInviteEvent({
      prospectId: id,
      playName: FRIEND,
      stepIndex: 1,
      status: "sent",
      metadata: {
        note: "hello",
        invitationId: `inv-${id}`,
        accountId: "acct-1",
        accountWorkspace: "alpha",
        inviteStatus: "sent",
      },
    });
    const db = new Database(dbPath);
    db.exec(
      `UPDATE sequence_events SET created_at = datetime('now', '-${daysAgo} days') WHERE prospect_id = ${id}`,
    );
    db.close();
    return id;
  }
  const friendMeta = (id: number): Record<string, unknown> =>
    JSON.parse(ledger.listLinkedInInviteEvents(id, FRIEND).at(-1)!.metadata_json ?? "{}");

  it("records an accept on a friend invite that has no cadence, and sends nothing", async () => {
    const id = friendSent();
    const li = caller({
      invitations: () => ({
        invitations: [
          { invitation_id: `inv-${id}`, status: "accepted", accepted_at: "2026-10-01T09:00:00Z" },
        ],
      }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out).toMatchObject({ pending: 1, accepted: 1 });
    expect(kinds()).toEqual(["invitations"]);
    expect(friendMeta(id)).toMatchObject({ acceptedAt: "2026-10-01T09:00:00Z" });
    // No cadence appeared, and no step beyond the invite exists.
    expect(ledger.getCadence(id, FRIEND)).toBeNull();
    expect(ledger.listSequenceEventsForProspectPlay(id, FRIEND)).toHaveLength(1);
  });

  it("withdraws a friend invite still pending after the timeout, recorded on its own step", async () => {
    const id = friendSent(22);
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: `inv-${id}`, status: "pending", accepted_at: null }),
      withdraw: () => ({ status: "withdrawn" }),
    });
    const out = await sweepLinkedInInvitations({ linkedIn: li });
    expect(out.withdrawn).toBe(1);
    const events = ledger.listLinkedInInviteEvents(id, FRIEND);
    expect(events.map((e) => [e.status, e.step_index])).toEqual([
      ["sent", 1],
      ["withdrawn", 1],
    ]);
    expect(ledger.getCadence(id, FRIEND)).toBeNull();
  });

  it("closes out an overdue declined friend invite so later sweeps stop polling it", async () => {
    const id = friendSent(22);
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({
        invitation_id: `inv-${id}`,
        status: "declined_or_unknown",
        accepted_at: null,
      }),
    });
    const first = await sweepLinkedInInvitations({ linkedIn: li });
    expect(first).toMatchObject({ pending: 1, stopped: 1, withdrawn: 0 });
    expect(friendMeta(id)).toHaveProperty("endedAt");
    expect(kinds()).not.toContain("withdraw");

    const callsBefore = kinds().length;
    const second = await sweepLinkedInInvitations({ linkedIn: li });
    expect(second.pending).toBe(0);
    expect(kinds()).toHaveLength(callsBefore);
  });

  it("re-reads a friend invite whose withdraw came back not_pending, then closes it out", async () => {
    const id = friendSent(22);
    let status = "pending";
    const li = caller({
      invitations: () => ({ invitations: [] }),
      invitation: () => ({ invitation_id: `inv-${id}`, status, accepted_at: null }),
      withdraw: () => {
        status = "declined_or_unknown";
        return { status: "not_pending" };
      },
    });
    const first = await sweepLinkedInInvitations({ linkedIn: li });
    expect(first.stopped).toBe(0);
    expect(friendMeta(id)).not.toHaveProperty("endedAt");
    const second = await sweepLinkedInInvitations({ linkedIn: li });
    expect(second.stopped).toBe(1);
    expect(friendMeta(id)).toHaveProperty("endedAt");
    expect((await sweepLinkedInInvitations({ linkedIn: li })).pending).toBe(0);
  });
});
