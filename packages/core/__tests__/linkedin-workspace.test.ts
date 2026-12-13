import { afterEach, describe, expect, it, vi } from "vitest";

// The time limit callLinkedInAs gives the worker it spawns for another
// workspace's account: listing invitations gets the longer read limit, every
// other operation (sends and writes included) keeps 45 s. No worker runs:
// Bun.spawn is stubbed with a child that answers at once.

// Vitest leaves Bun's `import.meta.dir` undefined, which the worker path is
// joined from; the stubbed spawn never reads that path.
vi.mock("node:path", async () => {
  const actual = await vi.importActual<typeof import("node:path")>("node:path");
  const join = (...parts: Array<string | undefined>) =>
    actual.join(...parts.map((p) => p ?? "/tmp"));
  return { ...actual, default: { ...actual, join }, join };
});
vi.mock("../src/shared-db.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/shared-db.ts")>("../src/shared-db.ts");
  return { ...actual, currentWorkspaceName: () => "requester" };
});
vi.mock("../src/workspaces.ts", async () => {
  const actual =
    await vi.importActual<typeof import("../src/workspaces.ts")>("../src/workspaces.ts");
  return { ...actual, resolveWorkspaceHome: () => "/tmp/oneshot-gtm-test-owner-home" };
});

const {
  callLinkedInAs,
  linkedInWorkerTimeoutMs,
  LINKEDIN_WORKER_READ_TIMEOUT_MS,
  LINKEDIN_WORKER_TIMEOUT_MS,
} = await import("../src/linkedin-workspace.ts");

/** A child process that writes `{result: "ok"}` and exits 0. */
function answeringChild() {
  return {
    stdin: { write: () => {}, end: () => {} },
    stdout: new Response(JSON.stringify({ result: "ok" })).body,
    stderr: new Response("").body,
    exited: Promise.resolve(0),
    kill: () => {},
  };
}

/** The delay callLinkedInAs armed its kill timer with, for one operation. */
async function killDelayFor(operation: Parameters<typeof callLinkedInAs>[1]): Promise<number> {
  vi.spyOn(Bun, "spawn").mockImplementation((() =>
    answeringChild()) as unknown as typeof Bun.spawn);
  const timeout = vi.spyOn(globalThis, "setTimeout");
  expect(await callLinkedInAs("owner", operation)).toBe("ok");
  const delays = timeout.mock.calls.map((c) => c[1]);
  timeout.mockRestore();
  expect(delays).toHaveLength(1);
  return delays[0] as number;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LinkedIn worker time limits", () => {
  it("the read limit is longer than 45 s and well under the sweep's 5 minutes", () => {
    expect(LINKEDIN_WORKER_TIMEOUT_MS).toBe(45_000);
    expect(LINKEDIN_WORKER_READ_TIMEOUT_MS).toBeGreaterThan(LINKEDIN_WORKER_TIMEOUT_MS);
    expect(LINKEDIN_WORKER_READ_TIMEOUT_MS).toBeLessThanOrEqual(150_000);
  });

  it("listing invitations gets the read limit; writes and sends keep 45 s", () => {
    expect(linkedInWorkerTimeoutMs({ kind: "invitations", accountId: "a" })).toBe(
      LINKEDIN_WORKER_READ_TIMEOUT_MS,
    );
    for (const op of [
      { kind: "withdraw", accountId: "a", invitationId: "i", idempotencyKey: "k", playName: "p" },
      { kind: "invite", accountId: "a", profile: "x", idempotencyKey: "k", playName: "p" },
      {
        kind: "message",
        accountId: "a",
        profile: "x",
        text: "t",
        idempotencyKey: "k",
        playName: "p",
      },
      { kind: "reply", accountId: "a", conversationId: "c", text: "t", idempotencyKey: "k" },
    ] as const)
      expect(linkedInWorkerTimeoutMs(op)).toBe(LINKEDIN_WORKER_TIMEOUT_MS);
  });

  it("the worker for an invitations list is killed only after the read limit", async () => {
    expect(await killDelayFor({ kind: "invitations", accountId: "a", limit: 100 })).toBe(
      LINKEDIN_WORKER_READ_TIMEOUT_MS,
    );
  });

  it("the worker for a withdrawal is still killed after 45 s", async () => {
    expect(
      await killDelayFor({
        kind: "withdraw",
        accountId: "a",
        invitationId: "i",
        idempotencyKey: "k",
        playName: "p",
      }),
    ).toBe(LINKEDIN_WORKER_TIMEOUT_MS);
  });
});
