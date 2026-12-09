import type { LinkedInOperation } from "@oneshot-gtm/core";
import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A member reconnected under another wallet: the invites the first connection
// sent are still that member's connections, so the follow-ups go out from the
// selected connection. A different member never inherits them.
it("a message follows an invite sent by another connection of the same member", async () => {
  const originalHome = process.env["ONESHOT_GTM_HOME"]!;
  const originalWorkspace = process.env["ONESHOT_GTM_WORKSPACE"];
  try {
    vi.resetModules();
    process.env["ONESHOT_GTM_HOME"] = join(originalHome, "sdk");
    process.env["ONESHOT_GTM_WORKSPACE"] = "sdk";
    mkdirSync(process.env["ONESHOT_GTM_HOME"]!, { recursive: true });
    const core = await import("@oneshot-gtm/core");
    const senders = await import("../src/_linkedin-invites.ts");
    const store = core.getLinkedInInboxStore();
    const save = (key: string, workspace: string, id: string, member: string, removed = false) =>
      store.saveAccount({
        key,
        wallet: key.split(":")[0]!,
        workspace,
        account: {
          id,
          status: "connected",
          member_urn: member,
          allowed_actions: ["invite", "reply", "view_profile"],
        } as never,
        sync: null,
        checkedAt: null,
        error: null,
        ...(removed ? { removedAt: "2026-12-07T00:00:00.000Z" } : {}),
      });
    save("old:acct-old", "gtm", "acct-old", "member-a", true);
    save("new:acct-new", "sdk", "acct-new", "member-a");
    save("other:acct-other", "gtm", "acct-other", "member-b");
    core.saveConfig({ ...core.loadConfig(), linkedin: { accountKey: "new:acct-new" } });

    const ledger = core.getLedger();
    const invitedBy = (accountWorkspace: string, accountId: string, n: number) => {
      const prospectId = ledger.upsertProspect({
        name: `Dana ${n}`,
        email: `dana${n}@example.com`,
        linkedin_url: `https://www.linkedin.com/in/dana-${n}`,
        source: "repo-interest",
      });
      ledger.recordLinkedInInviteEvent({
        prospectId,
        playName: "repo-interest",
        stepIndex: 1,
        status: "sent",
        metadata: { invitationId: `inv-${n}`, accountId, accountWorkspace },
      });
      return prospectId;
    };

    const selected = { workspace: "sdk", accountId: "acct-new" };
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("gtm", "acct-old", 1), "repo-interest"),
    ).toEqual(expect.objectContaining(selected));
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("sdk", "acct-new", 2), "repo-interest"),
    ).toEqual(expect.objectContaining(selected));
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("gtm", "acct-other", 3), "repo-interest"),
    ).toBeNull();
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("gtm", "acct-unknown", 4), "repo-interest"),
    ).toBeNull();
    // Recovery of a past dispatch stays with the connection that sent it.
    expect(senders.linkedInSenderFor(invitedBy("gtm", "acct-old", 5), "repo-interest")).toBeNull();
    expect(
      core.sameLinkedInMember(
        { workspace: "gtm", accountId: "acct-old" },
        { workspace: "sdk", accountId: "acct-new" },
      ),
    ).toBe(true);
  } finally {
    process.env["ONESHOT_GTM_HOME"] = originalHome;
    if (originalWorkspace === undefined) delete process.env["ONESHOT_GTM_WORKSPACE"];
    else process.env["ONESHOT_GTM_WORKSPACE"] = originalWorkspace;
  }
});

// A message whose send under the current key may have gone out stays with the
// connection it went to: a retry never switches wallet under the same key.
it("a retry of a dispatched message stays with the connection it went to", async () => {
  const originalHome = process.env["ONESHOT_GTM_HOME"]!;
  const originalWorkspace = process.env["ONESHOT_GTM_WORKSPACE"];
  try {
    vi.resetModules();
    process.env["ONESHOT_GTM_HOME"] = join(originalHome, "sdk-retry");
    process.env["ONESHOT_GTM_WORKSPACE"] = "sdk";
    mkdirSync(process.env["ONESHOT_GTM_HOME"]!, { recursive: true });
    const core = await import("@oneshot-gtm/core");
    const cadence = await import("../src/_cadence.ts");
    await import("../src/repo-interest.ts");
    const store = core.getLinkedInInboxStore();
    for (const [key, workspace, id] of [
      ["old:acct-old", "gtm", "acct-old"],
      ["new:acct-new", "sdk", "acct-new"],
    ] as const) {
      store.saveAccount({
        key,
        wallet: key.split(":")[0]!,
        workspace,
        account: {
          id,
          status: "connected",
          member_urn: "member-a",
          allowed_actions: ["invite", "reply", "view_profile"],
        } as never,
        sync: null,
        checkedAt: null,
        error: null,
      });
    }
    core.saveConfig({
      ...core.loadConfig(),
      linkedinContinuation: true,
      linkedin: { accountKey: "new:acct-new" },
    });
    const ledger = core.getLedger();
    const playName = "repo-interest";
    const due = (n: number) => {
      const prospectId = ledger.upsertProspect({
        name: `Dana ${n}`,
        email: `retry${n}@example.com`,
        linkedin_url: `https://www.linkedin.com/in/retry-${n}`,
        source: "repo-interest",
      });
      ledger.recordSequenceEvent({
        prospectId,
        playName,
        stepIndex: 0,
        channel: "email",
        status: "sent",
        metadata: { body: "Hello." },
      });
      cadence.enrollInCadence({ prospectId, playName });
      ledger.recordLinkedInInviteEvent({
        prospectId,
        playName,
        stepIndex: 1,
        status: "sent",
        metadata: {
          invitationId: `inv-${n}`,
          accountId: "acct-old",
          accountWorkspace: "gtm",
          acceptedAt: "2026-12-01T00:00:00.000Z",
        },
      });
      ledger.advanceCadence({
        prospectId,
        playName,
        newStep: 2,
        nextDueAt: "2000-01-01T00:00:00.000Z",
      });
      return prospectId;
    };
    const calls: Array<{ owner: string; op: LinkedInOperation }> = [];
    const linkedIn = async (owner: string, op: LinkedInOperation) => {
      calls.push({ owner, op });
      if (op.kind === "message") return { status: "sent", conversation_id: `chat-${calls.length}` };
      throw new Error(`unexpected ${op.kind}`);
    };
    const send = (prospectId: number) =>
      cadence.runCadenceStepForProspect({
        prospectId,
        playName,
        dryRun: false,
        persistedPayload: { kind: "linkedin_message", text: "Hello again." },
        linkedIn,
      });

    // Never sent: the selected connection of the same member sends it.
    const fresh = due(1);
    expect((await send(fresh)).action).toBe("step-sent");
    const first = calls.find((c) => c.op.kind === "message")!;
    expect(first).toMatchObject({ owner: "sdk", op: { accountId: "acct-new" } });
    expect(
      ledger.linkedInSendAttempts.dispatchSender(
        (first.op as { idempotencyKey: string }).idempotencyKey,
      ),
    ).toEqual({
      workspace: "sdk",
      accountId: "acct-new",
    });

    const keyFor = (prospectId: number) =>
      (first.op as { idempotencyKey: string }).idempotencyKey.replace(
        `:${fresh}:`,
        `:${prospectId}:`,
      );
    const sendVia = (prospectId: number, caller: typeof linkedIn) =>
      cadence.runCadenceStepForProspect({
        prospectId,
        playName,
        dryRun: false,
        persistedPayload: { kind: "linkedin_message", text: "Hello again." },
        linkedIn: caller,
      });
    const refusingFor = (refused: string) => async (owner: string, op: LinkedInOperation) => {
      calls.push({ owner, op });
      if (owner === refused)
        throw core.linkedInNotSubmitted("Reconnect this LinkedIn account with permission to reply");
      return linkedIn(owner, op);
    };

    // This try refused before submission: the connection it reserved is
    // released, and the next try resolves the sender again.
    const refused = due(3);
    calls.length = 0;
    await sendVia(refused, refusingFor("sdk")).catch(() => undefined);
    expect(calls.find((c) => c.op.kind === "message")).toMatchObject({ owner: "sdk" });
    expect(ledger.linkedInSendAttempts.dispatchSender(keyFor(refused))).toBeNull();
    calls.length = 0;
    expect((await sendVia(refused, linkedIn)).action).toBe("step-sent");
    expect(calls.find((c) => c.op.kind === "message")).toMatchObject({
      owner: "sdk",
      op: { accountId: "acct-new" },
    });

    // An earlier send whose answer was lost, then a refused retry: the
    // earlier connection keeps the key, and no retry moves to another wallet.
    const lost = due(4);
    ledger.linkedInSendAttempts.noteDispatch(
      keyFor(lost),
      { workspace: "gtm", accountId: "acct-old" },
      { kind: "message" },
    );
    calls.length = 0;
    await sendVia(lost, refusingFor("gtm")).catch(() => undefined);
    await sendVia(lost, refusingFor("gtm")).catch(() => undefined);
    expect(ledger.linkedInSendAttempts.dispatchSender(keyFor(lost))).toEqual({
      workspace: "gtm",
      accountId: "acct-old",
    });
    expect(
      calls.filter((c) => c.op.kind === "message" || c.op.kind === "reply").map((c) => c.owner),
    ).toEqual(["gtm", "gtm"]);

    // A conversation on another connection never takes over an unresolved key.
    const talked = due(5);
    ledger.linkedInSendAttempts.noteDispatch(
      keyFor(talked),
      { workspace: "gtm", accountId: "acct-old" },
      { kind: "message" },
    );
    ledger.recordSequenceEvent({
      prospectId: talked,
      playName,
      stepIndex: 1,
      channel: "linkedin",
      status: "sent",
      metadata: {
        body: "Earlier.",
        conversationId: "chat-new",
        accountId: "acct-new",
        accountWorkspace: "sdk",
      },
    });
    calls.length = 0;
    expect((await sendVia(talked, linkedIn)).action).toBe("step-sent");
    expect(calls.find((c) => c.op.kind === "message" || c.op.kind === "reply")).toMatchObject({
      owner: "gtm",
      op: { kind: "message", accountId: "acct-old", idempotencyKey: keyFor(talked) },
    });

    // Sent before under this key from the old connection: the retry goes there too.
    const retried = due(2);
    const key = (first.op as { idempotencyKey: string }).idempotencyKey.replace(
      `:${fresh}:`,
      `:${retried}:`,
    );
    ledger.linkedInSendAttempts.noteDispatch(
      key,
      { workspace: "gtm", accountId: "acct-old" },
      { kind: "message" },
    );
    calls.length = 0;
    expect((await send(retried)).action).toBe("step-sent");
    expect(calls.find((c) => c.op.kind === "message")).toMatchObject({
      owner: "gtm",
      op: { accountId: "acct-old", idempotencyKey: key },
    });
  } finally {
    process.env["ONESHOT_GTM_HOME"] = originalHome;
    if (originalWorkspace === undefined) delete process.env["ONESHOT_GTM_WORKSPACE"];
    else process.env["ONESHOT_GTM_WORKSPACE"] = originalWorkspace;
  }
});

/**
 * Two connections of one member (`gtm`/acct-prior, `sdk`/acct-next; the
 * account store is shared with the tests above, so these are their own), and
 * prospects due a LinkedIn message.
 */
async function twoConnections(home: string) {
  vi.resetModules();
  process.env["ONESHOT_GTM_HOME"] = home;
  process.env["ONESHOT_GTM_WORKSPACE"] = "sdk";
  mkdirSync(home, { recursive: true });
  const core = await import("@oneshot-gtm/core");
  const cadence = await import("../src/_cadence.ts");
  await import("../src/repo-interest.ts");
  const store = core.getLinkedInInboxStore();
  for (const [key, workspace, id] of [
    ["prior:acct-prior", "gtm", "acct-prior"],
    ["next:acct-next", "sdk", "acct-next"],
  ] as const) {
    store.saveAccount({
      key,
      wallet: key.split(":")[0]!,
      workspace,
      account: {
        id,
        status: "connected",
        member_urn: "member-a",
        allowed_actions: ["invite", "reply", "view_profile"],
      } as never,
      sync: null,
      checkedAt: null,
      error: null,
    });
  }
  const select = (accountKey: string) =>
    core.saveConfig({ ...core.loadConfig(), linkedinContinuation: true, linkedin: { accountKey } });
  select("next:acct-next");
  const ledger = core.getLedger();
  const playName = "repo-interest";
  const due = (n: number) => {
    const prospectId = ledger.upsertProspect({
      name: `Dana ${n}`,
      email: `pinned${n}@example.com`,
      linkedin_url: `https://www.linkedin.com/in/pinned-${n}`,
      source: playName,
    });
    ledger.recordSequenceEvent({
      prospectId,
      playName,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { body: "Hello." },
    });
    cadence.enrollInCadence({ prospectId, playName });
    ledger.recordLinkedInInviteEvent({
      prospectId,
      playName,
      stepIndex: 1,
      status: "sent",
      metadata: {
        invitationId: `inv-${n}`,
        accountId: "acct-prior",
        accountWorkspace: "gtm",
        acceptedAt: "2026-12-01T00:00:00.000Z",
      },
    });
    ledger.advanceCadence({
      prospectId,
      playName,
      newStep: 2,
      nextDueAt: "2000-01-01T00:00:00.000Z",
    });
    return prospectId;
  };
  /** A conversation the cadence has with the prospect on a connection. */
  const talkedOn = (prospectId: number, workspace: string, accountId: string, id: string) =>
    ledger.recordSequenceEvent({
      prospectId,
      playName,
      stepIndex: 1,
      channel: "linkedin",
      status: "sent",
      metadata: { body: "Earlier.", conversationId: id, accountId, accountWorkspace: workspace },
    });
  /** The key of the message due: the step after the two already sent. */
  const keyFor = (prospectId: number) =>
    cadence.cadenceLinkedInMessageKey("sdk", prospectId, playName, 3);
  /** Makes every dispatch old enough that no request of it can still be on its way. */
  const settle = () =>
    (ledger as unknown as { db: Database }).db.exec(
      "UPDATE linkedin_send_attempts SET updated_at = datetime('now', '-10 minutes')",
    );
  type Caller = (owner: string, op: LinkedInOperation) => Promise<unknown>;
  const calls: Array<{ owner: string; op: LinkedInOperation }> = [];
  const via = (answer: Caller): Caller => {
    return async (owner, op) => {
      calls.push({ owner, op });
      return answer(owner, op);
    };
  };
  const send = (prospectId: number, caller: Caller) =>
    cadence.runCadenceStepForProspect({
      prospectId,
      playName,
      dryRun: false,
      persistedPayload: { kind: "linkedin_message", text: "Hello again." },
      linkedIn: via(caller),
    });
  const sends = () => calls.filter((c) => c.op.kind === "message" || c.op.kind === "reply");
  return { core, ledger, select, due, talkedOn, keyFor, settle, calls, send, sends };
}

async function inHome(name: string, run: (home: string) => Promise<void>) {
  const originalHome = process.env["ONESHOT_GTM_HOME"]!;
  const originalWorkspace = process.env["ONESHOT_GTM_WORKSPACE"];
  try {
    await run(join(originalHome, name));
  } finally {
    process.env["ONESHOT_GTM_HOME"] = originalHome;
    if (originalWorkspace === undefined) delete process.env["ONESHOT_GTM_WORKSPACE"];
    else process.env["ONESHOT_GTM_WORKSPACE"] = originalWorkspace;
  }
}

const PRIOR = { workspace: "gtm", accountId: "acct-prior" };
const NOT_FOUND = { status: "unknown", acceptance: "unknown", submission: "not_found" };

// A connection reserved for a send that never reached OneShot (the process
// died before the request) and can no longer send: the step moves to another
// connection only on OneShot's word that the wallet has no such submission.
it("a reservation proven never submitted moves to another connection, one that may have been submitted stays", () =>
  inHome("sdk-reserved", async (home) => {
    const t = await twoConnections(home);
    const attempts = t.ledger.linkedInSendAttempts;
    /** The old connection can no longer send; its wallet answers the lookup with `recover`. */
    const oldRefuses =
      (recover: unknown) =>
      async (owner: string, op: LinkedInOperation): Promise<unknown> => {
        if (op.kind === "recover") return recover;
        if (owner === "gtm")
          throw t.core.linkedInNotSubmitted("Reconnect this LinkedIn account to reply");
        return { status: "sent", conversation_id: "chat-new" };
      };
    const reserved = (n: number) => {
      const prospectId = t.due(n);
      attempts.noteDispatch(t.keyFor(prospectId), PRIOR, { kind: "message" });
      return prospectId;
    };

    const never = reserved(1);
    t.settle();
    await expect(t.send(never, oldRefuses(NOT_FOUND))).rejects.toThrow(/Reconnect/);
    expect(t.calls.map((c) => [c.owner, c.op.kind])).toEqual([
      ["gtm", "message"],
      ["gtm", "recover"],
    ]);
    expect(t.calls[1]!.op).toMatchObject({
      endpoint: "linkedin/message",
      idempotencyKey: t.keyFor(never),
    });
    expect(attempts.dispatch(t.keyFor(never))).toBeNull();
    t.calls.length = 0;
    expect((await t.send(never, oldRefuses(NOT_FOUND))).action).toBe("step-sent");
    expect(t.sends()).toMatchObject([
      { owner: "sdk", op: { kind: "message", accountId: "acct-next" } },
    ]);

    // OneShot has a submission under the key, or the answer proves nothing
    // (another 404, an unreadable answer, a failed lookup): the key stays.
    let n = 2;
    for (const recover of [
      { status: "processing", request_id: "job-1" },
      { status: "unknown", acceptance: "unknown" },
      {},
    ]) {
      const maybe = reserved(n++);
      t.settle();
      t.calls.length = 0;
      await expect(t.send(maybe, oldRefuses(recover))).rejects.toThrow(/Reconnect/);
      await expect(t.send(maybe, oldRefuses(recover))).rejects.toThrow(/Reconnect/);
      expect(attempts.dispatchSender(t.keyFor(maybe))).toEqual(PRIOR);
      expect(t.sends().map((c) => c.owner)).toEqual(["gtm", "gtm"]);
    }

    // Reserved a moment ago: its request may still be on its way, so even
    // "no such submission" is not asked for, and proves nothing.
    const recent = reserved(n);
    t.calls.length = 0;
    await expect(t.send(recent, oldRefuses(NOT_FOUND))).rejects.toThrow(/Reconnect/);
    expect(attempts.dispatchSender(t.keyFor(recent))).toEqual(PRIOR);
    expect(t.calls.map((c) => c.op.kind)).toEqual(["message"]);
  }));

/** A send whose answer never came back. */
const lost = async (): Promise<unknown> => {
  throw new Error("socket hang up");
};
const answered = async (_owner: string, op: LinkedInOperation): Promise<unknown> =>
  op.kind === "message" ? { status: "sent", conversation_id: "chat-opened" } : { status: "sent" };

// The answer to a send was lost and the selection changed: the retry repeats
// what was sent, into the same conversation or to the profile, never the other.
it("a retry of a reply stays a reply into its conversation, and a first message stays a first message", () =>
  inHome("sdk-operation", async (home) => {
    const t = await twoConnections(home);
    const attempts = t.ledger.linkedInSendAttempts;
    // A reply into the old connection's conversation, its answer lost; then
    // the other connection is selected, and has a conversation of its own.
    t.select("prior:acct-prior");
    const replied = t.due(1);
    t.talkedOn(replied, "gtm", "acct-prior", "chat-old");
    await expect(t.send(replied, lost)).rejects.toThrow(/socket/);
    expect(t.sends()).toMatchObject([
      { owner: "gtm", op: { kind: "reply", conversationId: "chat-old" } },
    ]);
    t.select("next:acct-next");
    t.talkedOn(replied, "sdk", "acct-next", "chat-new");
    t.calls.length = 0;
    expect((await t.send(replied, answered)).action).toBe("step-sent");
    expect(t.sends()).toMatchObject([
      {
        owner: "gtm",
        op: {
          kind: "reply",
          accountId: "acct-prior",
          conversationId: "chat-old",
          idempotencyKey: t.keyFor(replied),
        },
      },
    ]);
    expect(attempts.dispatch(t.keyFor(replied))).toMatchObject({
      sender: PRIOR,
      operation: { kind: "reply", conversationId: "chat-old" },
    });

    // A first message, its answer lost; then a conversation shows up on the
    // same connection: a reply into it would be a second message.
    const messaged = t.due(2);
    t.calls.length = 0;
    await expect(t.send(messaged, lost)).rejects.toThrow(/socket/);
    t.talkedOn(messaged, "sdk", "acct-next", "chat-late");
    t.calls.length = 0;
    expect((await t.send(messaged, answered)).action).toBe("step-sent");
    expect(t.sends()).toMatchObject([
      {
        owner: "sdk",
        op: { kind: "message", accountId: "acct-next", idempotencyKey: t.keyFor(messaged) },
      },
    ]);
    expect(attempts.dispatch(t.keyFor(messaged))).toMatchObject({
      sender: { workspace: "sdk", accountId: "acct-next" },
      operation: { kind: "message" },
    });

    // What an older ledger's dispatch sent is not on record: nothing is sent
    // in its place while OneShot may have it; with no submission under the
    // key for either operation, the step is sent afresh.
    const unrecorded = t.due(3);
    attempts.noteDispatch(t.keyFor(unrecorded), PRIOR, { kind: "message" });
    (t.ledger as unknown as { db: Database }).db.exec(
      "UPDATE linkedin_send_attempts SET sender_kind = NULL WHERE sender_account_id = 'acct-prior'",
    );
    t.settle();
    t.calls.length = 0;
    const held = await t.send(unrecorded, async (_owner, op) =>
      op.kind === "recover" && op.endpoint === "linkedin/reply"
        ? { status: "completed", request_id: "job-2" }
        : NOT_FOUND,
    );
    expect(held).toMatchObject({ action: "skipped" });
    expect(held.note).toContain("linkedin reconcile");
    expect(t.sends()).toEqual([]);
    expect(attempts.dispatchSender(t.keyFor(unrecorded))).toEqual(PRIOR);
    t.calls.length = 0;
    const fresh = await t.send(unrecorded, async (owner, op) =>
      op.kind === "recover" ? NOT_FOUND : answered(owner, op),
    );
    expect(fresh.action).toBe("step-sent");
    expect(t.sends()).toMatchObject([{ owner: "sdk", op: { accountId: "acct-next" } }]);
  }));
