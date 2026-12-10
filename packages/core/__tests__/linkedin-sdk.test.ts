import { expect, it, vi } from "vitest";

const {
  tool,
  recordReceipt,
  connect,
  reconnect,
  account,
  revoke,
  message,
  invitation,
  invitations,
  route,
} = vi.hoisted(() => ({
  route: vi.fn(),
  account: vi.fn(),
  revoke: vi.fn(),
  tool: vi.fn(),
  recordReceipt: vi.fn(),
  connect: vi.fn(),
  reconnect: vi.fn(),
  message: vi.fn(),
  invitation: vi.fn(),
  invitations: vi.fn(),
}));
vi.mock("../src/oneshot.ts", () => ({
  getAgent: async () => ({
    tool,
    linkedinConnect: connect,
    reconnectLinkedInAccount: reconnect,
    getLinkedInAccount: account,
    revokeLinkedInAccount: revoke,
    linkedinMessage: message,
    linkedinInvitation: invitation,
    linkedinInvitations: invitations,
    route,
  }),
  buildAuditOpts: () => ({}),
}));
vi.mock("../src/demo.ts", () => ({ demoMode: () => false }));
vi.mock("../src/ledger.ts", () => ({ getLedger: () => ({ recordReceipt }) }));
const { linkedInSdk } = await import("../src/linkedin-sdk.ts");

it("submits a bounded history import without the rejected SDK timeout field and records acceptance", async () => {
  const accepted = { status: "pending", request_id: "history-job", cost: 0.01 };
  tool.mockImplementation(async (name, body) => {
    expect(name).toBe("linkedin/sync");
    expect(body).toEqual({ account_id: "account", mode: "continue", max_pages: 10, wait: false });
    if ("timeout" in body) throw new Error("Unrecognized key: timeout");
    return accepted;
  });
  expect(await linkedInSdk({ kind: "sync", accountId: "account" })).toEqual(accepted);
  expect(recordReceipt).toHaveBeenCalledWith(
    expect.objectContaining({
      callType: "linkedin.sync",
      oneshotRequestId: "history-job",
      signedReceipt: accepted,
    }),
  );
});

it("adds permissions by reconnecting the same account with the full grant, never a second connection", async () => {
  await linkedInSdk({ kind: "connect", accountId: "account", upgrade: true });
  expect(reconnect).toHaveBeenLastCalledWith("account", {
    requestedActions: ["read", "reply", "view_profile", "invite"],
  });
  // A plain reconnect leaves the grant as it is.
  await linkedInSdk({ kind: "connect", accountId: "account" });
  expect(reconnect).toHaveBeenLastCalledWith("account", {});
  expect(connect).not.toHaveBeenCalled();
  // Only a first connection opens a new one.
  await linkedInSdk({ kind: "connect" });
  expect(connect).toHaveBeenCalledWith({
    requestedActions: ["read", "reply", "view_profile", "invite"],
  });
});
it("resolves profiles silently with a persisted idempotency key and no unsupported timeout", async () => {
  tool.mockResolvedValueOnce({ status: "pending", request_id: "lookup" });
  await linkedInSdk({
    kind: "profile",
    accountId: "account",
    identifier: "internal",
    idempotencyKey: "stable",
  });
  expect(tool).toHaveBeenLastCalledWith("linkedin/profile-view", {
    account_id: "account",
    identifier: "internal",
    notify: false,
    wait: false,
    idempotencyKey: "stable",
  });
});

it("reads a profile's Experience list silently, without the rejected timeout field, and records the read", async () => {
  const accepted = { status: "pending", request_id: "read-job", cost: 0.01 };
  tool.mockResolvedValueOnce(accepted);
  recordReceipt.mockClear();
  await linkedInSdk({
    kind: "profile-read",
    accountId: "account",
    identifier: "https://www.linkedin.com/in/ada-quill",
    idempotencyKey: "gtm:profile-read:ada",
    playName: "luma-events",
  });
  expect(tool).toHaveBeenLastCalledWith("linkedin/profile-view", {
    account_id: "account",
    identifier: "https://www.linkedin.com/in/ada-quill",
    notify: false,
    sections: ["experience"],
    wait: false,
    idempotencyKey: "gtm:profile-read:ada",
  });
  expect(recordReceipt).toHaveBeenCalledWith(
    expect.objectContaining({
      playName: "luma-events",
      callType: "linkedin.profile_read",
      oneshotRequestId: "read-job",
      costUsd: 0.01,
    }),
  );
});

it("requests read, reply, profile and invite access on the very first login", async () => {
  connect.mockClear();
  await linkedInSdk({ kind: "connect" });
  expect(connect).toHaveBeenCalledExactlyOnceWith({
    requestedActions: ["read", "reply", "view_profile", "invite"],
  });
});

it("sends replies through the SDK transport without the rejected timeout field", async () => {
  account.mockResolvedValue({ status: "connected", allowed_actions: ["reply"] });
  const accepted = { status: "processing", request_id: "reply-job" };
  tool.mockImplementationOnce(async (name, body) => {
    expect(name).toBe("linkedin/reply");
    expect(body).toEqual({
      account_id: "account",
      conversation_id: "conversation",
      text: "Hello",
      idempotencyKey: "stable-send",
      wait: false,
    });
    return accepted;
  });
  expect(
    await linkedInSdk({
      kind: "reply",
      accountId: "account",
      conversationId: "conversation",
      text: "Hello",
      idempotencyKey: "stable-send",
    }),
  ).toEqual(accepted);
  expect(recordReceipt).toHaveBeenLastCalledWith(
    expect.objectContaining({ callType: "linkedin.reply", oneshotRequestId: "reply-job" }),
  );
});

it("rejects unauthorized replies before submitting a send", async () => {
  tool.mockClear();
  account.mockResolvedValue({ status: "connected", allowed_actions: ["read"] });
  await expect(
    linkedInSdk({
      kind: "reply",
      accountId: "account",
      conversationId: "conversation",
      text: "Hello",
      idempotencyKey: "stable-send",
    }),
  ).rejects.toThrow("permission to reply");
  expect(tool).not.toHaveBeenCalled();
});

it("revokes a connection through the SDK without deleting local messages or invoking paid tools", async () => {
  const calls = tool.mock.calls.length;
  revoke.mockResolvedValueOnce({ status: "revoked", upstream_deleted: true });
  expect(await linkedInSdk({ kind: "revoke", accountId: "account" })).toMatchObject({
    status: "revoked",
  });
  expect(revoke).toHaveBeenCalledWith("account");
  expect(tool.mock.calls).toHaveLength(calls);
});

it("starts a first message without waiting, keyed for a safe retry", async () => {
  account.mockResolvedValue({ status: "connected", allowed_actions: ["reply"] });
  tool.mockResolvedValueOnce({ status: "sent", conversation_id: "conv-1", cost: 0.02 });
  const result = await linkedInSdk({
    kind: "message",
    accountId: "account",
    profile: "https://www.linkedin.com/in/someone",
    text: "Hello",
    idempotencyKey: "stable-first",
    playName: "luma-events",
  });
  expect(result).toMatchObject({ conversation_id: "conv-1" });
  expect(tool).toHaveBeenLastCalledWith("linkedin/message", {
    account_id: "account",
    profile: "https://www.linkedin.com/in/someone",
    text: "Hello",
    idempotencyKey: "stable-first",
    // OneShot paces sends: the caller polls the job (awaitLinkedInJob).
    wait: false,
  });
  expect(recordReceipt).toHaveBeenLastCalledWith(
    expect.objectContaining({ callType: "linkedin.message", playName: "luma-events" }),
  );
});

it("refuses a first message without the reply grant, a disconnected account, or bad text", async () => {
  tool.mockClear();
  const base = {
    kind: "message" as const,
    accountId: "account",
    profile: "https://www.linkedin.com/in/someone",
    idempotencyKey: "k",
    playName: "luma-events",
  };
  account.mockResolvedValue({ status: "connected", allowed_actions: ["read"] });
  await expect(linkedInSdk({ ...base, text: "Hello" })).rejects.toThrow("permission to reply");
  account.mockResolvedValue({ status: "revoked", allowed_actions: ["reply"] });
  await expect(linkedInSdk({ ...base, text: "Hello" })).rejects.toThrow("permission to reply");
  account.mockResolvedValue({ status: "connected", allowed_actions: ["reply"] });
  await expect(linkedInSdk({ ...base, text: "   " })).rejects.toThrow("1–4000 characters");
  await expect(linkedInSdk({ ...base, text: "x".repeat(4001) })).rejects.toThrow(
    "1–4000 characters",
  );
  expect(tool).not.toHaveBeenCalled();
});

it("starts invites and withdrawals without the SDK's rejected timeout field, or a wait", async () => {
  account.mockResolvedValue({ status: "connected", allowed_actions: ["invite"] });
  tool.mockResolvedValueOnce({ status: "sent", invitation_id: "inv-1", request_id: "invite-job" });
  await linkedInSdk({
    kind: "invite",
    accountId: "account",
    profile: "https://www.linkedin.com/in/someone",
    note: "Hi",
    idempotencyKey: "stable-invite",
    playName: "luma-events",
  });
  expect(tool).toHaveBeenLastCalledWith("linkedin/invite", {
    account_id: "account",
    profile: "https://www.linkedin.com/in/someone",
    note: "Hi",
    idempotencyKey: "stable-invite",
    wait: false,
  });
  tool.mockResolvedValueOnce({ status: "withdrawn", request_id: "withdraw-job" });
  await linkedInSdk({
    kind: "withdraw",
    accountId: "account",
    invitationId: "inv-1",
    idempotencyKey: "stable-withdraw",
    playName: "luma-events",
  });
  expect(tool).toHaveBeenLastCalledWith("linkedin/invite/withdraw", {
    account_id: "account",
    invitation_id: "inv-1",
    idempotencyKey: "stable-withdraw",
    wait: false,
  });
  expect(recordReceipt).toHaveBeenLastCalledWith(
    expect.objectContaining({ callType: "linkedin.withdraw", oneshotRequestId: "withdraw-job" }),
  );
});

it("a failed account check refuses an invite, a message or a reply before submission, sending nothing", async () => {
  tool.mockClear();
  const unavailable = Object.assign(
    new Error(
      "LinkedIn account failed: The replay-protection store is unavailable, so the agent proof could not be checked. Nothing was run or charged; retry shortly.",
    ),
    { name: "ToolError", statusCode: 503 },
  );
  account.mockRejectedValue(unavailable);
  const ops = [
    {
      kind: "invite" as const,
      accountId: "account",
      profile: "https://www.linkedin.com/in/someone",
      note: "Hi",
      idempotencyKey: "k-invite",
      playName: "luma-events",
    },
    {
      kind: "message" as const,
      accountId: "account",
      profile: "https://www.linkedin.com/in/someone",
      text: "Hello",
      idempotencyKey: "k-message",
      playName: "luma-events",
    },
    {
      kind: "reply" as const,
      accountId: "account",
      conversationId: "conversation",
      text: "Hello",
      idempotencyKey: "k-reply",
    },
  ];
  for (const op of ops) {
    const err = await linkedInSdk(op).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "not_submitted" });
    expect((err as Error).message).toContain("replay-protection store is unavailable");
  }
  expect(tool).not.toHaveBeenCalled();
  account.mockReset();
});

it("reads one invitation's status through the SDK", async () => {
  invitation.mockResolvedValueOnce({ invitation_id: "inv", status: "accepted" });
  expect(
    await linkedInSdk({ kind: "invitation", accountId: "account", invitationId: "inv" }),
  ).toEqual({ invitation_id: "inv", status: "accepted" });
  expect(invitation).toHaveBeenLastCalledWith({ accountId: "account", invitationId: "inv" });
});

it("lists changed invitations, passing only the filters given", async () => {
  invitations.mockResolvedValue({ invitations: [] });
  await linkedInSdk({ kind: "invitations", accountId: "account" });
  expect(invitations).toHaveBeenLastCalledWith({ accountId: "account" });
  await linkedInSdk({
    kind: "invitations",
    accountId: "account",
    status: "pending",
    changedSince: "2026-10-01T00:00:00Z",
    limit: 100,
  });
  expect(invitations).toHaveBeenLastCalledWith({
    accountId: "account",
    status: "pending",
    changedSince: "2026-10-01T00:00:00Z",
    limit: 100,
  });
});

it("reads a submission's outcome by idempotency key from the recover route, never sending", async () => {
  tool.mockClear();
  const completed = {
    tool: "linkedin",
    status: "completed",
    linkedin: { action: "message", scheduled_for: "2026-11-03T01:48:21.125Z" },
    receipt_id: "rcpt_1",
    request_id: "job-1",
  };
  route.mockResolvedValueOnce(completed);
  expect(
    await linkedInSdk({
      kind: "recover",
      endpoint: "linkedin/message",
      idempotencyKey: "gtm:acme:cadence:7:accelerator-batch:4",
    }),
  ).toMatchObject({ status: "completed", request_id: "job-1" });
  expect(route).toHaveBeenLastCalledWith("GET", "/v1/submissions/recover", {
    query: { endpoint: "linkedin/message", key: "gtm:acme:cadence:7:accelerator-batch:4" },
  });
  // An unknown key is a 404 `submission_not_found`: unknown, not failed.
  route.mockRejectedValueOnce(
    Object.assign(new Error("GET /v1/submissions/recover failed"), {
      statusCode: 404,
      responseBody: JSON.stringify({ error: "submission_not_found", acceptance: "unknown" }),
    }),
  );
  expect(
    await linkedInSdk({ kind: "recover", endpoint: "linkedin/invite", idempotencyKey: "k" }),
  ).toEqual({ status: "unknown", acceptance: "unknown" });
  expect(tool).not.toHaveBeenCalled();
});

// The process that submits a reserved send admits it in the reserving ledger
// after every check that can still refuse it, immediately before the request.
it("admits a reserved send as the last step before its request, and submits nothing once the reservation is gone", async () => {
  const { Ledger } = await vi.importActual<typeof import("../src/ledger.ts")>("../src/ledger.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), "reserved-")), "ledger.db"));
  try {
    const attempts = ledger.linkedInSendAttempts;
    const sender = { workspace: "workspace-a", accountId: "account" };
    const reserve = (key: string, kind: "message" | "reply") => {
      const token = attempts.noteDispatch(
        key,
        sender,
        kind === "reply" ? { kind, conversationId: "chat" } : { kind, profile: "dana" },
      )!;
      const reserved = {
        accountId: "account",
        text: "Hi",
        idempotencyKey: key,
        reservation: { ledger: ledger.ledgerFile(), token },
      };
      const send = () =>
        linkedInSdk(
          kind === "reply"
            ? { kind, conversationId: "chat", ...reserved }
            : { kind, profile: "dana", playName: "accelerator-batch", ...reserved },
        );
      return { token, send };
    };
    const connected = { status: "connected", allowed_actions: ["reply"] };
    tool.mockReset();
    for (const kind of ["message", "reply"] as const) {
      // Released while the try was held at its account read: the try wakes
      // up, is not admitted, and its request never leaves.
      const held = reserve(`${kind}-held`, kind);
      account.mockImplementationOnce(async () => {
        expect(attempts.releaseDispatch(`${kind}-held`, held.token)).toBe(true);
        return connected;
      });
      await expect(held.send()).rejects.toMatchObject({ code: "not_submitted" });
      expect(tool).not.toHaveBeenCalled();

      // A refusal before the request leaves the reservation releasable.
      const refused = reserve(`${kind}-refused`, kind);
      account.mockResolvedValueOnce({ status: "revoked", allowed_actions: ["reply"] });
      await expect(refused.send()).rejects.toMatchObject({ code: "not_submitted" });
      expect(attempts.releaseDispatch(`${kind}-refused`, refused.token)).toBe(true);

      // By the time the request leaves, the reservation can no longer be released.
      const sent = reserve(`${kind}-sent`, kind);
      account.mockResolvedValueOnce(connected);
      tool.mockImplementationOnce(async () => {
        expect(attempts.releaseDispatch(`${kind}-sent`, sent.token)).toBe(false);
        return { status: "pending", request_id: "job" };
      });
      await sent.send();
      expect(tool).toHaveBeenCalledTimes(1);
      expect(tool.mock.calls[0]![1]).not.toHaveProperty("reservation");
      tool.mockReset();
    }
  } finally {
    ledger.close();
    account.mockReset();
  }
});
