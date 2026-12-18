import { beforeEach, describe, expect, it, vi } from "vitest";
import { getLedger, SendDeferredError } from "@oneshot-gtm/core";
import type { RunPlayEvent } from "@oneshot-gtm/shared-types";

// A /run batch loaded from /queue whose send defers for one target on missing
// mailbox credentials: the real route, play runners and per-file ledger run;
// the model, enrichment, paid verification and the send itself are stubbed.

const mocks = vi.hoisted(() => ({ sendEmail: vi.fn() }));

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      llmProvider: "anthropic",
      llmModel: "test",
      telemetryEnabled: false,
      founderName: "Jane Doe",
      founderEmail: "jane@acme.example",
      productOneLiner: "TestProduct",
      icpOneLiner: "Engineers",
      clientId: "test",
    }),
    enrichProfile: async () => ({ result: { profile: {} }, receiptId: 1 }),
    sendEmail: (input: { to: string }) => mocks.sendEmail(input),
  };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: () => "system prompt",
    complete: async () => ({
      content: JSON.stringify({
        subject: "Quick note on your pipeline",
        body: "Saw your update and thought this could help.\n\nWorth a quick look?",
      }),
    }),
  };
});

vi.mock("@oneshot-gtm/plays", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
  return {
    ...actual,
    verifyAndFilterTargets: async (targets: unknown[]) => ({
      verified: targets,
      dropped: [],
      receiptIds: [],
      costUsd: 0,
    }),
  };
});

const { runPlay } = await import("../src/api/run.ts");

const MISSING = "smartlead:missing@acme.example";

async function run(playName: string, body: unknown): Promise<RunPlayEvent[]> {
  const res = await runPlay(
    new Request(`http://127.0.0.1:3030/api/run/${playName}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:3030" },
      body: JSON.stringify(body),
    }),
    { playName },
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  return text
    .split("\n\n")
    .map((block) => block.split("\n").find((line) => line.startsWith("data: ")))
    .filter((line): line is string => Boolean(line))
    .map((line) => JSON.parse(line.slice(6)) as RunPlayEvent);
}

/** An approved queue row whose draft the founder has reviewed. */
function reviewedRow(playName: string, key: string, payload: object): void {
  const ledger = getLedger();
  const id = ledger.enqueueTarget({ playName, payload, dedupeKey: key, source: "test" })!;
  ledger.setQueueDraft({
    id,
    draft: {
      subject: "reviewed subject",
      body: "reviewed body",
      flags: [],
      sent: false,
      receiptIds: [],
      dryRun: true,
    },
  });
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
}

function saved(playName: string, key: string): { status: string; subject: unknown } {
  const row = getLedger().getQueueRowByDedupe(playName, key)!;
  const draft = JSON.parse(row.last_draft_json ?? "{}") as Record<string, unknown>;
  return { status: row.status, subject: draft["subject"] };
}

beforeEach(() => {
  mocks.sendEmail.mockReset();
  mocks.sendEmail.mockImplementation(async (input: { to: string }) => {
    if (input.to === "pinned-missing@target.example") {
      throw new SendDeferredError(
        `sender identity '${MISSING}' is missing direct mailbox credentials`,
        { reason: "credentials_missing", identityId: MISSING },
      );
    }
    return { receiptId: 42 };
  });
});

const PLAY = "stack-consolidation";

const target = (email: string) => ({
  name: "Alex Kim",
  email,
  company: "Acme",
  vendorStack: "stripe, twilio",
  yourEdge: "One API replaces both vendors.",
});

describe("a /run batch from /queue with one send deferred on missing mailbox credentials", () => {
  it("keeps the deferred row's reviewed draft and still sends the other row", async () => {
    const deferred = target("pinned-missing@target.example");
    const healthy = target("healthy@target.example");
    reviewedRow(PLAY, "row-deferred", deferred);
    reviewedRow(PLAY, "row-healthy", healthy);

    const events = await run(PLAY, {
      dryRun: false,
      targets: [deferred, healthy],
      dedupeKeys: ["row-deferred", "row-healthy"],
    });

    // The deferral stays per-target: the run finishes and the other row sends.
    expect(events.find((e) => e.kind === "done")).toMatchObject({ total: 2, sent: 1 });
    expect(saved(PLAY, "row-healthy").status).toBe("sent");
    // The founder still sees why the deferred target did not send.
    const shown = events.find((e) => e.kind === "draft" && e.index === 0);
    expect(shown).toMatchObject({ flags: [expect.stringMatching(/^error: sender identity/)] });
    expect(saved(PLAY, "row-deferred")).toEqual({
      status: "approved",
      subject: "reviewed subject",
    });
  });

  it("still saves the stub of a send that failed for any other reason", async () => {
    const failed = target("broken@target.example");
    reviewedRow(PLAY, "row-failed", failed);
    mocks.sendEmail.mockRejectedValue(new Error("smtp connection refused"));

    await run(PLAY, { dryRun: false, targets: [failed], dedupeKeys: ["row-failed"] });

    expect(saved(PLAY, "row-failed")).toEqual({ status: "approved", subject: "(error)" });
  });
});
