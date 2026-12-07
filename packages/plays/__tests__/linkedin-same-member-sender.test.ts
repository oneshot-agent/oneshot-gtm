import type { LinkedInOperation } from "@oneshot-gtm/core";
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
    ledger.linkedInSendAttempts.noteDispatch(keyFor(lost), {
      workspace: "gtm",
      accountId: "acct-old",
    });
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
    ledger.linkedInSendAttempts.noteDispatch(keyFor(talked), {
      workspace: "gtm",
      accountId: "acct-old",
    });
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
    ledger.linkedInSendAttempts.noteDispatch(key, { workspace: "gtm", accountId: "acct-old" });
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
