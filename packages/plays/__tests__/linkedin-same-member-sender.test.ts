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
    process.env["ONESHOT_GTM_HOME"] = join(originalHome, "workspace-b");
    process.env["ONESHOT_GTM_WORKSPACE"] = "workspace-b";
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
    save("old:acct-old", "workspace-a", "acct-old", "member-a", true);
    save("new:acct-new", "workspace-b", "acct-new", "member-a");
    save("other:acct-other", "workspace-a", "acct-other", "member-b");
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

    const selected = { workspace: "workspace-b", accountId: "acct-new" };
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("workspace-a", "acct-old", 1), "repo-interest"),
    ).toEqual(expect.objectContaining(selected));
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("workspace-b", "acct-new", 2), "repo-interest"),
    ).toEqual(expect.objectContaining(selected));
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("workspace-a", "acct-other", 3), "repo-interest"),
    ).toBeNull();
    expect(
      senders.linkedInFollowUpSenderFor(
        invitedBy("workspace-a", "acct-unknown", 4),
        "repo-interest",
      ),
    ).toBeNull();
    // Recovery of a past dispatch stays with the connection that sent it.
    expect(
      senders.linkedInSenderFor(invitedBy("workspace-a", "acct-old", 5), "repo-interest"),
    ).toBeNull();
    expect(
      core.sameLinkedInMember(
        { workspace: "workspace-a", accountId: "acct-old" },
        { workspace: "workspace-b", accountId: "acct-new" },
      ),
    ).toBe(true);
  } finally {
    process.env["ONESHOT_GTM_HOME"] = originalHome;
    if (originalWorkspace === undefined) delete process.env["ONESHOT_GTM_WORKSPACE"];
    else process.env["ONESHOT_GTM_WORKSPACE"] = originalWorkspace;
  }
}, 30_000);

// A message whose send under the current key may have gone out stays with the
// connection it went to: a retry never switches wallet under the same key.
it("a retry of a dispatched message stays with the connection it went to", async () => {
  const originalHome = process.env["ONESHOT_GTM_HOME"]!;
  const originalWorkspace = process.env["ONESHOT_GTM_WORKSPACE"];
  try {
    vi.resetModules();
    process.env["ONESHOT_GTM_HOME"] = join(originalHome, "sdk-retry");
    process.env["ONESHOT_GTM_WORKSPACE"] = "workspace-b";
    mkdirSync(process.env["ONESHOT_GTM_HOME"]!, { recursive: true });
    const core = await import("@oneshot-gtm/core");
    const cadence = await import("../src/_cadence.ts");
    await import("../src/repo-interest.ts");
    const store = core.getLinkedInInboxStore();
    for (const [key, workspace, id] of [
      ["old:acct-old", "workspace-a", "acct-old"],
      ["new:acct-new", "workspace-b", "acct-new"],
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
          accountWorkspace: "workspace-a",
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
    expect(first).toMatchObject({ owner: "workspace-b", op: { accountId: "acct-new" } });
    expect(
      ledger.linkedInSendAttempts.dispatchSender(
        (first.op as { idempotencyKey: string }).idempotencyKey,
      ),
    ).toEqual({
      workspace: "workspace-b",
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
    await sendVia(refused, refusingFor("workspace-b")).catch(() => undefined);
    expect(calls.find((c) => c.op.kind === "message")).toMatchObject({ owner: "workspace-b" });
    expect(ledger.linkedInSendAttempts.dispatchSender(keyFor(refused))).toBeNull();
    calls.length = 0;
    expect((await sendVia(refused, linkedIn)).action).toBe("step-sent");
    expect(calls.find((c) => c.op.kind === "message")).toMatchObject({
      owner: "workspace-b",
      op: { accountId: "acct-new" },
    });

    /** A send from the old connection that reached its request: it may have gone out. */
    const sentFromOld = (key: string) => {
      const attempts = ledger.linkedInSendAttempts;
      const token = attempts.noteDispatch(
        key,
        { workspace: "workspace-a", accountId: "acct-old" },
        { kind: "message", profile: "https://www.linkedin.com/in/dana" },
      )!;
      expect(attempts.admitDispatch(key, token)).toBe(true);
    };

    // An earlier send whose answer was lost, then a refused retry: the
    // earlier connection keeps the key, and no retry moves to another wallet.
    const lost = due(4);
    sentFromOld(keyFor(lost));
    calls.length = 0;
    await sendVia(lost, refusingFor("workspace-a")).catch(() => undefined);
    await sendVia(lost, refusingFor("workspace-a")).catch(() => undefined);
    expect(ledger.linkedInSendAttempts.dispatchSender(keyFor(lost))).toEqual({
      workspace: "workspace-a",
      accountId: "acct-old",
    });
    expect(
      calls.filter((c) => c.op.kind === "message" || c.op.kind === "reply").map((c) => c.owner),
    ).toEqual(["workspace-a", "workspace-a"]);

    // A conversation on another connection never takes over an unresolved key.
    const talked = due(5);
    sentFromOld(keyFor(talked));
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
        accountWorkspace: "workspace-b",
      },
    });
    calls.length = 0;
    expect((await sendVia(talked, linkedIn)).action).toBe("step-sent");
    expect(calls.find((c) => c.op.kind === "message" || c.op.kind === "reply")).toMatchObject({
      owner: "workspace-a",
      op: { kind: "message", accountId: "acct-old", idempotencyKey: keyFor(talked) },
    });

    // Sent before under this key from the old connection: the retry goes there too.
    const retried = due(2);
    const key = (first.op as { idempotencyKey: string }).idempotencyKey.replace(
      `:${fresh}:`,
      `:${retried}:`,
    );
    sentFromOld(key);
    calls.length = 0;
    expect((await send(retried)).action).toBe("step-sent");
    expect(calls.find((c) => c.op.kind === "message")).toMatchObject({
      owner: "workspace-a",
      op: { accountId: "acct-old", idempotencyKey: key },
    });
  } finally {
    process.env["ONESHOT_GTM_HOME"] = originalHome;
    if (originalWorkspace === undefined) delete process.env["ONESHOT_GTM_WORKSPACE"];
    else process.env["ONESHOT_GTM_WORKSPACE"] = originalWorkspace;
  }
});

/**
 * Two connections of one member (`workspace-a`/acct-prior, `workspace-b`/acct-next; the
 * account store is shared with the tests above, so these are their own), and
 * prospects due a LinkedIn message.
 */
async function twoConnections(home: string, agent?: object) {
  vi.resetModules();
  process.env["ONESHOT_GTM_HOME"] = home;
  process.env["ONESHOT_GTM_WORKSPACE"] = "workspace-b";
  mkdirSync(home, { recursive: true });
  // With an agent, `core.linkedInSdk` is the real provider boundary over it.
  if (agent)
    vi.doMock("../../core/src/oneshot.ts", async (original) => ({
      ...(await original<Record<string, unknown>>()),
      getAgent: async () => agent,
    }));
  else vi.doUnmock("../../core/src/oneshot.ts");
  const core = await import("@oneshot-gtm/core");
  const cadence = await import("../src/_cadence.ts");
  await import("../src/repo-interest.ts");
  const store = core.getLinkedInInboxStore();
  for (const [key, workspace, id] of [
    ["prior:acct-prior", "workspace-a", "acct-prior"],
    ["next:acct-next", "workspace-b", "acct-next"],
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
        accountWorkspace: "workspace-a",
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
    cadence.cadenceLinkedInMessageKey("workspace-b", prospectId, playName, 3);
  type Caller = (owner: string, op: LinkedInOperation) => Promise<unknown>;
  const calls: Array<{ owner: string; op: LinkedInOperation }> = [];
  const via = (answer: Caller): Caller => {
    return async (owner, op) => {
      calls.push({ owner, op });
      return answer(owner, op);
    };
  };
  const send = (prospectId: number, caller: Caller, text = "Hello again.") =>
    cadence.runCadenceStepForProspect({
      prospectId,
      playName,
      dryRun: false,
      persistedPayload: { kind: "linkedin_message", text },
      linkedIn: via(caller),
    });
  const sends = () => calls.filter((c) => c.op.kind === "message" || c.op.kind === "reply");
  return { core, ledger, select, due, talkedOn, keyFor, calls, send, sends };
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

const PRIOR = { workspace: "workspace-a", accountId: "acct-prior" };
const NEXT = { workspace: "workspace-b", accountId: "acct-next" };
const rawDb = (ledger: unknown) => (ledger as { db: Database }).db;

/** A promise settled from outside: a try held at one point of its send. */
function gate<T = void>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => (open = resolve));
  return { open, opened };
}

/**
 * OneShot as the SDK sees it: account reads and send requests, each of which
 * a test can hold. `requests` is every send request that reached OneShot.
 */
function oneShot() {
  const requests: Array<{ tool: string; account: string; key: string }> = [];
  const state = {
    revoked: new Set<string>(),
    holdRead: null as null | { reached: () => void; until: Promise<void> },
    holdRequest: null as null | { reached: () => void; until: Promise<void> },
  };
  const agent = {
    getLinkedInAccount: async (id: string) => {
      const answer = {
        status: state.revoked.has(id) ? "revoked" : "connected",
        allowed_actions: ["invite", "reply", "view_profile"],
      };
      const hold = state.holdRead;
      state.holdRead = null;
      hold?.reached();
      await hold?.until;
      return answer;
    },
    tool: async (tool: string, body: { account_id: string; idempotencyKey: string }) => {
      requests.push({ tool, account: body.account_id, key: body.idempotencyKey });
      const hold = state.holdRequest;
      state.holdRequest = null;
      hold?.reached();
      await hold?.until;
      return { status: "sent", conversation_id: "chat-opened" };
    },
  };
  return { agent, requests, state };
}

// A connection reserved for a send that never reached its request (the
// process died, or is still held before it) and can no longer send: the step
// moves to another connection, and the first try, when it wakes up, sends
// nothing. Once a request under the reservation may have left, the key never
// moves, whatever the retries are told.
it("a reservation whose request never left moves to another connection, and its held try then sends nothing", () =>
  inHome("b-reserved", async (home) => {
    const oneshot = oneShot();
    const t = await twoConnections(home, oneshot.agent);
    const attempts = t.ledger.linkedInSendAttempts;
    const real = (_owner: string, op: LinkedInOperation) => t.core.linkedInSdk(op);

    // The process died between reserving the old connection and the request.
    const died = t.due(1);
    attempts.noteDispatch(t.keyFor(died), PRIOR, {
      kind: "message",
      profile: "https://www.linkedin.com/in/pinned-1",
    });
    oneshot.state.revoked.add("acct-prior");
    await expect(t.send(died, real)).rejects.toThrow(/Reconnect/);
    expect(t.sends().map((c) => c.owner)).toEqual(["workspace-a"]);
    expect(attempts.dispatch(t.keyFor(died))).toBeNull();
    expect((await t.send(died, real)).action).toBe("step-sent");
    expect(oneshot.requests).toEqual([
      { tool: "linkedin/message", account: "acct-next", key: t.keyFor(died) },
    ]);
    expect(attempts.dispatchSender(t.keyFor(died))).toEqual(NEXT);

    // The first try is alive, held before its request while the old
    // connection was still good; the recovery runs meanwhile.
    oneshot.requests.length = 0;
    oneshot.state.revoked.clear();
    t.select("prior:acct-prior");
    const stalled = t.due(2);
    const reached = gate();
    const resume = gate();
    oneshot.state.holdRead = { reached: reached.open, until: resume.opened };
    const original = t.send(stalled, real);
    await reached.opened;
    expect(attempts.dispatchSender(t.keyFor(stalled))).toEqual(PRIOR);
    oneshot.state.revoked.add("acct-prior");
    t.select("next:acct-next");
    await expect(t.send(stalled, real)).rejects.toThrow(/Reconnect/);
    expect((await t.send(stalled, real)).action).toBe("step-sent");
    // Now the held try goes on, with an account read that allows the send.
    resume.open();
    const woke = await original;
    expect(woke).toMatchObject({ action: "skipped" });
    expect(woke.note).toContain("took this LinkedIn send over");
    expect(oneshot.requests).toEqual([
      { tool: "linkedin/message", account: "acct-next", key: t.keyFor(stalled) },
    ]);
    // Its own refusal does not release the other connection's reservation.
    expect(attempts.dispatchSender(t.keyFor(stalled))).toEqual(NEXT);
  }));

it("a reservation whose request may have left keeps its connection, whatever a retry is told", () =>
  inHome("b-admitted", async (home) => {
    const oneshot = oneShot();
    const t = await twoConnections(home, oneshot.agent);
    const attempts = t.ledger.linkedInSendAttempts;
    const real = (_owner: string, op: LinkedInOperation) => t.core.linkedInSdk(op);

    // The first try is held inside its request: OneShot may or may not have it.
    t.select("prior:acct-prior");
    const inFlight = t.due(1);
    const reached = gate();
    const resume = gate();
    oneshot.state.holdRequest = { reached: reached.open, until: resume.opened };
    const original = t.send(inFlight, real);
    await reached.opened;
    oneshot.state.revoked.add("acct-prior");
    t.select("next:acct-next");
    await expect(t.send(inFlight, real)).rejects.toThrow(/Reconnect/);
    await expect(t.send(inFlight, real)).rejects.toThrow(/Reconnect/);
    expect(attempts.dispatchSender(t.keyFor(inFlight))).toEqual(PRIOR);
    expect(t.sends().map((c) => c.owner)).toEqual(["workspace-a", "workspace-a", "workspace-a"]);
    resume.open();
    expect((await original).action).toBe("step-sent");
    expect(oneshot.requests).toEqual([
      { tool: "linkedin/message", account: "acct-prior", key: t.keyFor(inFlight) },
    ]);

    // The answer was lost after the request left: the same, with no process left.
    oneshot.requests.length = 0;
    oneshot.state.revoked.clear();
    t.select("prior:acct-prior");
    const lostAnswer = t.due(2);
    const dropped = t.core.linkedInSdk;
    await expect(
      t.send(lostAnswer, async (_owner, op) => {
        await dropped(op);
        throw new Error("socket hang up");
      }),
    ).rejects.toThrow(/socket/);
    oneshot.state.revoked.add("acct-prior");
    t.select("next:acct-next");
    await expect(t.send(lostAnswer, real)).rejects.toThrow(/Reconnect/);
    await expect(t.send(lostAnswer, real)).rejects.toThrow(/Reconnect/);
    expect(attempts.dispatchSender(t.keyFor(lostAnswer))).toEqual(PRIOR);
    expect(oneshot.requests.map((r) => r.account)).toEqual(["acct-prior"]);
  }));

// The pinned connection's workspace can no longer run a send at all: it left
// the registry, or its wallet credentials are gone. Such a try fails before
// its submitter runs, with an error that carries no code.
it("a reservation whose request never left moves on when its workspace or wallet is gone, and one that may have left does not", () =>
  inHome("b-unusable", async (home) => {
    const t = await twoConnections(home);
    const attempts = t.ledger.linkedInSendAttempts;
    const profile = "https://www.linkedin.com/in/pinned";
    const walletKeys = ["CDP_API_KEY_ID", "CDP_API_KEY_SECRET", "CDP_WALLET_SECRET"];
    const env = [...walletKeys, "AGENT_PRIVATE_KEY", "ONESHOT_GTM_WORKSPACES"];
    const before = env.map((name) => [name, process.env[name]] as const);
    for (const name of env) delete process.env[name];
    // A registry of this test's own, in which `workspace-a` was never registered.
    process.env["ONESHOT_GTM_WORKSPACES"] = join(home, "workspaces");
    /** The real send path for the workspace that cannot send; the other one answers. */
    const without =
      (gone: string) =>
      (owner: string, op: LinkedInOperation): Promise<unknown> =>
        owner === gone ? t.core.callLinkedInAs(owner, op) : answered(owner, op);
    try {
      // The process died after reserving `workspace-a`, whose registration is gone.
      const unregistered = t.due(1);
      attempts.noteDispatch(t.keyFor(unregistered), PRIOR, { kind: "message", profile });
      await expect(t.send(unregistered, without("workspace-a"))).rejects.toThrow(
        /no workspace named/,
      );
      expect(attempts.dispatch(t.keyFor(unregistered))).toBeNull();
      expect((await t.send(unregistered, without("workspace-a"))).action).toBe("step-sent");
      expect(t.sends().map((c) => c.owner)).toEqual(["workspace-a", "workspace-b"]);
      expect(attempts.dispatchSender(t.keyFor(unregistered))).toEqual(NEXT);

      // The same, reserved for this workspace, whose wallet credentials are gone.
      t.calls.length = 0;
      t.select("prior:acct-prior");
      const noWallet = t.due(2);
      attempts.noteDispatch(t.keyFor(noWallet), NEXT, { kind: "message", profile });
      await expect(t.send(noWallet, without("workspace-b"))).rejects.toThrow(
        /wallet credentials missing/,
      );
      expect(attempts.dispatch(t.keyFor(noWallet))).toBeNull();
      expect((await t.send(noWallet, without("workspace-b"))).action).toBe("step-sent");
      expect(t.sends().map((c) => c.owner)).toEqual(["workspace-b", "workspace-a"]);
      expect(attempts.dispatchSender(t.keyFor(noWallet))).toEqual(PRIOR);

      // A request under the reservation may have left: the key stays, in both cases.
      t.calls.length = 0;
      for (const [n, pinned] of [
        [3, PRIOR],
        [4, NEXT],
      ] as const) {
        const admitted = t.due(n);
        const token = attempts.noteDispatch(t.keyFor(admitted), pinned, {
          kind: "message",
          profile,
        })!;
        expect(attempts.admitDispatch(t.keyFor(admitted), token)).toBe(true);
        t.select(pinned === PRIOR ? "next:acct-next" : "prior:acct-prior");
        await expect(t.send(admitted, without(pinned.workspace))).rejects.toThrow();
        await expect(t.send(admitted, without(pinned.workspace))).rejects.toThrow();
        expect(attempts.dispatch(t.keyFor(admitted))).toMatchObject({ sender: pinned, token });
      }
      expect(t.sends().map((c) => c.owner)).toEqual([
        "workspace-a",
        "workspace-a",
        "workspace-b",
        "workspace-b",
      ]);

      // A try held before its request fails after the key moved on: its own
      // reservation is gone, and the other connection's is not released.
      t.calls.length = 0;
      t.select("prior:acct-prior");
      const stalled = t.due(5);
      const reached = gate();
      const resume = gate();
      const original = t.send(stalled, async () => {
        reached.open();
        await resume.opened;
        throw new Error("socket hang up");
      });
      await reached.opened;
      t.select("next:acct-next");
      await expect(t.send(stalled, without("workspace-a"))).rejects.toThrow(/no workspace named/);
      expect((await t.send(stalled, without("workspace-a"))).action).toBe("step-sent");
      const moved = attempts.dispatch(t.keyFor(stalled));
      expect(moved?.sender).toEqual(NEXT);
      resume.open();
      await expect(original).rejects.toThrow(/socket/);
      expect(attempts.dispatch(t.keyFor(stalled))).toEqual(moved);
      // The step it failed on was sent since: its failure is not that cadence's.
      expect(t.ledger.getCadence(stalled, "repo-interest")).toMatchObject({
        current_step: 3,
        last_send_error: null,
      });
      expect(t.sends().map((c) => c.owner)).toEqual(["workspace-a", "workspace-a", "workspace-b"]);
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }));

/** A send whose request left (its submitter admits it first) and whose answer never came back. */
const lost = async (_owner: string, op: LinkedInOperation): Promise<unknown> => {
  const { admitLinkedInDispatch } = await import("@oneshot-gtm/core");
  if ((op.kind === "message" || op.kind === "reply") && op.reservation)
    admitLinkedInDispatch({ ...op.reservation, key: op.idempotencyKey });
  throw new Error("socket hang up");
};
const answered = async (_owner: string, op: LinkedInOperation): Promise<unknown> =>
  op.kind === "message" ? { status: "sent", conversation_id: "chat-opened" } : { status: "sent" };

it.each(["message", "reply"] as const)(
  "a %s retry records the submitted text after a worker dies and the preview changes",
  (kind) =>
    inHome(`text-${kind}`, async (home) => {
      const t = await twoConnections(home);
      const prospectId = t.due(1);
      if (kind === "reply") t.talkedOn(prospectId, "workspace-b", "acct-next", "chat-old");
      await expect(t.send(prospectId, lost, "submitted before crash")).rejects.toThrow(/socket/);
      expect(t.ledger.linkedInPending.get(t.keyFor(prospectId))).toBeNull();
      t.ledger.setCadenceDraft({
        prospectId,
        playName: "repo-interest",
        draft: {
          subject: "LinkedIn message",
          body: "regenerated preview",
          flags: [],
          payload: { kind: "linkedin_message", text: "regenerated preview" },
        },
      });
      t.calls.length = 0;
      expect((await t.send(prospectId, answered, "regenerated preview")).action).toBe("step-sent");
      expect(t.sends()).toMatchObject([
        { op: { kind, idempotencyKey: t.keyFor(prospectId), text: "submitted before crash" } },
      ]);
      const sent = t.ledger
        .listSequenceEventsForProspectPlay(prospectId, "repo-interest")
        .filter((e) => e.step_index === 3 && e.status === "sent");
      expect(sent).toHaveLength(1);
      expect(JSON.parse(sent[0]!.metadata_json!)).toMatchObject({ body: "submitted before crash" });
    }),
  30_000,
);

// The answer to a send was lost and the selection changed: the retry repeats
// what was sent, into the same conversation or to the same profile, never the other.
it("a retry of a reply stays a reply into its conversation, and a first message stays a first message to its profile", () =>
  inHome("b-operation", async (home) => {
    const t = await twoConnections(home);
    const attempts = t.ledger.linkedInSendAttempts;
    // A reply into the old connection's conversation, its answer lost; then
    // the other connection is selected, and has a conversation of its own.
    t.select("prior:acct-prior");
    const replied = t.due(1);
    t.talkedOn(replied, "workspace-a", "acct-prior", "chat-old");
    await expect(t.send(replied, lost)).rejects.toThrow(/socket/);
    expect(t.sends()).toMatchObject([
      { owner: "workspace-a", op: { kind: "reply", conversationId: "chat-old" } },
    ]);
    t.select("next:acct-next");
    t.talkedOn(replied, "workspace-b", "acct-next", "chat-new");
    t.calls.length = 0;
    expect((await t.send(replied, answered)).action).toBe("step-sent");
    expect(t.sends()).toMatchObject([
      {
        owner: "workspace-a",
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
    // same connection and the prospect's profile is corrected: a reply would
    // be a second message, and so would a message to the other profile.
    const messaged = t.due(2);
    t.calls.length = 0;
    await expect(t.send(messaged, lost)).rejects.toThrow(/socket/);
    const first = t.sends()[0]!.op as Extract<LinkedInOperation, { kind: "message" }>;
    expect(first.profile).toContain("/in/pinned-2");
    t.talkedOn(messaged, "workspace-b", "acct-next", "chat-late");
    rawDb(t.ledger)
      .prepare("UPDATE prospects SET linkedin_url = ? WHERE id = ?")
      .run("https://www.linkedin.com/in/someone-else", messaged);
    t.calls.length = 0;
    expect((await t.send(messaged, answered)).action).toBe("step-sent");
    expect(t.sends()).toMatchObject([
      {
        owner: "workspace-b",
        op: {
          kind: "message",
          accountId: "acct-next",
          profile: first.profile,
          idempotencyKey: t.keyFor(messaged),
          reservation: first.reservation,
        },
      },
    ]);
    expect(attempts.dispatch(t.keyFor(messaged))).toMatchObject({
      sender: NEXT,
      operation: { kind: "message", profile: first.profile },
    });
  }));

// The prospect's profile was removed after a first message's answer was lost:
// the step still has a send to repeat, to the profile on record. With nothing
// on record, a step with no profile is skipped as before.
it("a lost first message is repeated to its recorded profile after the prospect's profile is removed", () =>
  inHome("b-profile-removed", async (home) => {
    const t = await twoConnections(home);
    const clearProfile = (prospectId: number) =>
      rawDb(t.ledger)
        .prepare("UPDATE prospects SET linkedin_url = NULL WHERE id = ?")
        .run(prospectId);
    const messaged = t.due(1);
    await expect(t.send(messaged, lost)).rejects.toThrow(/socket/);
    const first = t.sends()[0]!.op as Extract<LinkedInOperation, { kind: "message" }>;
    clearProfile(messaged);
    t.calls.length = 0;
    expect((await t.send(messaged, answered)).action).toBe("step-sent");
    expect(t.sends()).toMatchObject([
      {
        owner: "workspace-b",
        op: { kind: "message", profile: first.profile, idempotencyKey: t.keyFor(messaged) },
      },
    ]);

    const fresh = t.due(2);
    clearProfile(fresh);
    t.calls.length = 0;
    const skipped = await t.send(fresh, answered);
    expect(skipped).toMatchObject({ action: "skipped" });
    expect(skipped.note).toContain("no LinkedIn profile");
    expect(t.calls).toEqual([]);
  }));

// A dispatch that does not say what it sent (an older ledger's, or a row
// missing its kind or target) may have gone out and cannot be repeated:
// nothing is sent in its place, from any connection.
it("a dispatch whose operation or target was not recorded is skipped, never sent as a guess", () =>
  inHome("b-unrecorded", async (home) => {
    const t = await twoConnections(home);
    const attempts = t.ledger.linkedInSendAttempts;
    const stripped: Array<[string, string]> = [
      [
        "an older ledger's",
        "sender_kind = NULL, sender_profile = NULL, sender_token = NULL, sender_write = NULL",
      ],
      ["no kind", "sender_kind = NULL"],
      ["an unknown kind", "sender_kind = 'post'"],
      ["a message without its profile", "sender_profile = NULL"],
      ["a reply without its conversation", "sender_kind = 'reply', sender_profile = NULL"],
    ];
    let n = 1;
    for (const [what, columns] of stripped) {
      const prospectId = t.due(n++);
      const key = t.keyFor(prospectId);
      const token = attempts.noteDispatch(key, PRIOR, {
        kind: "message",
        profile: "https://www.linkedin.com/in/dana",
      })!;
      attempts.admitDispatch(key, token);
      rawDb(t.ledger)
        .prepare(`UPDATE linkedin_send_attempts SET ${columns} WHERE sender_reserved_key = ?`)
        .run(key);
      t.talkedOn(prospectId, "workspace-a", "acct-prior", "chat-old");
      t.calls.length = 0;
      const held = await t.send(prospectId, answered);
      expect(held, what).toMatchObject({ action: "skipped" });
      expect(held.note, what).toContain("what it sent was not recorded");
      expect(t.calls, what).toEqual([]);
      expect(attempts.dispatchSender(key), what).toEqual(PRIOR);
    }

    // Unreadable, but its request provably never left: nothing to repeat, so
    // the step is sent afresh from the selected connection.
    const unsent = t.due(n);
    attempts.noteDispatch(t.keyFor(unsent), PRIOR, {
      kind: "message",
      profile: "https://www.linkedin.com/in/dana",
    });
    rawDb(t.ledger)
      .prepare("UPDATE linkedin_send_attempts SET sender_kind = NULL WHERE sender_reserved_key = ?")
      .run(t.keyFor(unsent));
    t.calls.length = 0;
    expect((await t.send(unsent, answered)).action).toBe("step-sent");
    expect(t.sends()).toMatchObject([{ owner: "workspace-b", op: { accountId: "acct-next" } }]);
  }));
